import pg from 'pg';
import {validateFields,requireValid} from './validation.mjs';
import {getEmailConfig,prepareDonorAlert,retryDelay} from './resend-email.mjs';
import {NOTIFICATION_OUTBOX_SCHEMA_SQL} from './notification-outbox-schema.mjs';
import {NEARBY_MATCH_SQL} from './location.mjs';
import {REQUEST_PROGRESS_JOIN_SQL,REQUEST_NEEDS_DONATIONS_SQL} from './donation-progress.mjs';
const state=globalThis.bloodlinkDatabaseV2 ||= {pool:null,ready:null};
if(state.schemaVersion!==9){state.ready=null;state.schemaVersion=9;}
export async function db(){
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL is required');
 if(!state.pool){
  state.pool=new pg.Pool({connectionString:process.env.DATABASE_URL.replace('sslmode=require','sslmode=verify-full'),max:4,connectionTimeoutMillis:10000});
  // Neon can close idle connections. Consume idle-client errors so the app
  // can open a fresh connection on its next request without dumping secrets.
  state.pool.on('error',()=>console.error('Database idle connection closed; reconnecting on the next request.'));
 }
 if(!state.ready)state.ready=(async()=>{const c=await state.pool.connect();try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('bloodlink_schema_v2'))");await c.query(`CREATE SCHEMA IF NOT EXISTS bloodlink;
 CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
 CREATE TABLE IF NOT EXISTS bloodlink.accounts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL,email text UNIQUE NOT NULL,password_hash text NOT NULL,created_at timestamptz DEFAULT now());
 ALTER TABLE bloodlink.accounts ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'donor';
 DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.accounts'::regclass AND conname='bloodlink_accounts_role_check') THEN
   ALTER TABLE bloodlink.accounts ADD CONSTRAINT bloodlink_accounts_role_check CHECK(role IN ('donor','requester'));
  END IF;
 END; $$;
 CREATE TABLE IF NOT EXISTS bloodlink.auth_sessions(token_hash text PRIMARY KEY,account_id uuid NOT NULL REFERENCES bloodlink.accounts(id) ON DELETE CASCADE,expires_at timestamptz NOT NULL,created_at timestamptz DEFAULT now());
 CREATE INDEX IF NOT EXISTS auth_sessions_account_idx ON bloodlink.auth_sessions(account_id);
 CREATE TABLE IF NOT EXISTS bloodlink.auth_attempts(key text PRIMARY KEY,attempts integer NOT NULL,window_start timestamptz NOT NULL);
 CREATE TABLE IF NOT EXISTS bloodlink.donors(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_key text NOT NULL,name text NOT NULL,phone text UNIQUE NOT NULL,blood text NOT NULL,city text NOT NULL,locality text NOT NULL,available boolean DEFAULT true,created_at timestamptz DEFAULT now());
 ALTER TABLE bloodlink.donors ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES bloodlink.accounts(id);
 CREATE UNIQUE INDEX IF NOT EXISTS donors_account_idx ON bloodlink.donors(account_id) WHERE account_id IS NOT NULL;
 CREATE TABLE IF NOT EXISTS bloodlink.requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_key text NOT NULL,hospital text NOT NULL,blood text NOT NULL,city text NOT NULL,locality text NOT NULL,phone text NOT NULL,status text DEFAULT 'open',created_at timestamptz DEFAULT now());
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES bloodlink.accounts(id);
 CREATE INDEX IF NOT EXISTS requests_account_idx ON bloodlink.requests(account_id);
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS requester_type text;
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS units_required integer;
 DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.requests'::regclass AND conname='bloodlink_requests_requester_type_check') THEN
   ALTER TABLE bloodlink.requests ADD CONSTRAINT bloodlink_requests_requester_type_check CHECK(requester_type IN ('individual','hospital','blood_bank'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.requests'::regclass AND conname='bloodlink_requests_units_required_check') THEN
   ALTER TABLE bloodlink.requests ADD CONSTRAINT bloodlink_requests_units_required_check CHECK(units_required>0);
  END IF;
 END; $$;
 ALTER TABLE bloodlink.donors ADD COLUMN IF NOT EXISTS latitude double precision;
 ALTER TABLE bloodlink.donors ADD COLUMN IF NOT EXISTS longitude double precision;
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS latitude double precision;
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS longitude double precision;
 DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.donors'::regclass AND conname='bloodlink_donors_location_check') THEN
   ALTER TABLE bloodlink.donors ADD CONSTRAINT bloodlink_donors_location_check CHECK((latitude IS NULL AND longitude IS NULL) OR (latitude IS NOT NULL AND longitude IS NOT NULL AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.requests'::regclass AND conname='bloodlink_requests_location_check') THEN
   ALTER TABLE bloodlink.requests ADD CONSTRAINT bloodlink_requests_location_check CHECK((latitude IS NULL AND longitude IS NULL) OR (latitude IS NOT NULL AND longitude IS NOT NULL AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180));
  END IF;
 END; $$;
 ALTER TABLE bloodlink.donors ADD COLUMN IF NOT EXISTS geo_location public.geography(Point,4326) GENERATED ALWAYS AS (CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL THEN public.ST_SetSRID(public.ST_MakePoint(longitude,latitude),4326)::public.geography END) STORED;
 ALTER TABLE bloodlink.requests ADD COLUMN IF NOT EXISTS geo_location public.geography(Point,4326) GENERATED ALWAYS AS (CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL THEN public.ST_SetSRID(public.ST_MakePoint(longitude,latitude),4326)::public.geography END) STORED;
 CREATE INDEX IF NOT EXISTS donors_geo_location_idx ON bloodlink.donors USING gist(geo_location);
 CREATE TABLE IF NOT EXISTS bloodlink.notifications(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),request_id uuid REFERENCES bloodlink.requests(id),donor_id uuid REFERENCES bloodlink.donors(id),status text DEFAULT 'pending',response text,created_at timestamptz DEFAULT now(),UNIQUE(request_id,donor_id));
 ALTER TABLE bloodlink.notifications ADD COLUMN IF NOT EXISTS donated_at timestamptz;
 DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.notifications'::regclass AND conname='bloodlink_notifications_donation_check') THEN
   ALTER TABLE bloodlink.notifications ADD CONSTRAINT bloodlink_notifications_donation_check CHECK(donated_at IS NULL OR (response IS NOT DISTINCT FROM 'yes' AND status IS NOT DISTINCT FROM 'delivered'));
  END IF;
 END; $$;
 CREATE INDEX IF NOT EXISTS notifications_confirmed_request_idx ON bloodlink.notifications(request_id) WHERE response='yes' AND donated_at IS NOT NULL;
 CREATE TABLE IF NOT EXISTS bloodlink.notification_emails(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid UNIQUE NOT NULL REFERENCES bloodlink.notifications(id) ON DELETE CASCADE,
  delivery_mode text NOT NULL CHECK(delivery_mode IN ('test','live')),
  payload_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivery_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','accepted','cancelled','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token uuid,
  resend_email_id text,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz
 );
 ALTER TABLE bloodlink.notification_emails ADD COLUMN IF NOT EXISTS payload_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
 ALTER TABLE bloodlink.notification_emails ADD COLUMN IF NOT EXISTS delivery_payload jsonb NOT NULL DEFAULT '{}'::jsonb;
 CREATE INDEX IF NOT EXISTS notification_emails_due_idx ON bloodlink.notification_emails(status,next_attempt_at);${NOTIFICATION_OUTBOX_SCHEMA_SQL}`);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}})().catch(e=>{state.ready=undefined;throw e;});
 await state.ready;return state.pool;
}
export {groups} from './validation.mjs';
export function validate(data,fields){requireValid(validateFields(data,fields));}
export async function deliver(){const p=await db();return p.query(`UPDATE bloodlink.notifications n SET status=CASE WHEN r.status='open' AND d.available AND (${NEARBY_MATCH_SQL}) AND ${REQUEST_NEEDS_DONATIONS_SQL} THEN 'delivered' ELSE 'cancelled' END FROM bloodlink.requests r JOIN bloodlink.donors d ON true ${REQUEST_PROGRESS_JOIN_SQL} WHERE n.request_id=r.id AND n.donor_id=d.id AND n.status='pending' RETURNING n.id`);}

// Called inside the request transaction. Enabling email never backfills old alerts.
export async function queueNotificationEmails(connection,notificationIds,env=process.env){
 const rawMode=typeof env.RESEND_EMAIL_MODE==='string'?env.RESEND_EMAIL_MODE.trim().toLowerCase()||'off':'off';
 if(rawMode==='off'||!notificationIds.length)return 0;
 const selectedTransport=env.NOTIFICATION_EMAIL_TRANSPORT||'direct';
 const transport=['direct','sqs'].includes(selectedTransport)?selectedTransport:'direct';
 let config,configurationError;
 try{
  if(selectedTransport!==transport)throw {code:'invalid_email_transport'};
  config=getEmailConfig(env,{requireApiKey:transport==='direct'});
 }catch(error){configurationError=error;}
 const source=await connection.query(`SELECT n.id AS "notificationId",a.email AS "donorEmail",d.name AS "donorName",
  r.blood,r.city,r.locality,r.hospital,r.requester_type,r.units_required FROM bloodlink.notifications n
  JOIN bloodlink.donors d ON d.id=n.donor_id JOIN bloodlink.accounts a ON a.id=d.account_id
  JOIN bloodlink.requests r ON r.id=n.request_id WHERE n.id=ANY($1::uuid[])`,[notificationIds]);
 const jobs=[];
 for(const {notificationId,...snapshot} of source.rows){
  const job={notification_id:notificationId,delivery_mode:config?.mode||(['test','live'].includes(rawMode)?rawMode:'live'),transport,payload_snapshot:snapshot,delivery_payload:{},status:'pending',last_error_code:null};
  try{
   if(configurationError)throw configurationError;
   job.delivery_payload=prepareDonorAlert({...snapshot,id:notificationId},{env}).payload;
  }catch(error){job.status='failed';job.last_error_code=safeErrorCode(error,'email_configuration_invalid');}
  jobs.push(job);
 }
 if(!jobs.length)return 0;
 // One statement means publication rows cannot be omitted even if this helper
 // is called outside the encompassing request transaction by a future caller.
 const result=await connection.query(`WITH inserted AS (
  INSERT INTO bloodlink.notification_emails(notification_id,delivery_mode,transport,payload_snapshot,delivery_payload,status,last_error_code)
  SELECT notification_id,delivery_mode,transport,payload_snapshot,delivery_payload,status,last_error_code FROM jsonb_to_recordset($1::jsonb)
  AS jobs(notification_id uuid,delivery_mode text,transport text,payload_snapshot jsonb,delivery_payload jsonb,status text,last_error_code text)
  ON CONFLICT(notification_id) DO NOTHING RETURNING notification_id,transport,status
 ), publications AS (
  INSERT INTO bloodlink.notification_email_publications(notification_id)
  SELECT notification_id FROM inserted WHERE transport='sqs' AND status='pending'
  RETURNING notification_id
 ) SELECT notification_id FROM inserted`,[JSON.stringify(jobs)]);
 return result.rowCount;
}
function safeErrorCode(error,fallback){return typeof error?.code==='string'&&/^[a-z0-9_-]{1,64}$/i.test(error.code)?error.code:fallback;}

export async function claimEmailJobs(pool,{mode,limit=5,notificationIds,transport='direct',publicationGeneration}={}){
 if(!['direct','sqs'].includes(transport))throw Error('Invalid email transport.');
 if(publicationGeneration!==undefined&&(!Number.isSafeInteger(publicationGeneration)||publicationGeneration<1||transport!=='sqs'))throw Error('Invalid publication generation.');
 const generation=publicationGeneration??null;
 if(!['test','live'].includes(mode))return [];
 const scope=Array.isArray(notificationIds)?notificationIds:null;
 if(scope&&!scope.length)return [];
 const connection=await pool.connect();
 try{
  await connection.query('BEGIN');
  // Do not touch an unexpired lease owned by another worker.
  await connection.query(`UPDATE bloodlink.notification_emails e SET status='cancelled',lease_until=NULL,lease_token=NULL
   FROM bloodlink.notifications n JOIN bloodlink.requests r ON r.id=n.request_id JOIN bloodlink.donors d ON d.id=n.donor_id
   LEFT JOIN bloodlink.accounts a ON a.id=d.account_id
   ${REQUEST_PROGRESS_JOIN_SQL}
   WHERE e.notification_id=n.id AND (e.status='pending' OR (e.status='processing' AND e.lease_until<=now()))
   AND ($1::uuid[] IS NULL OR e.notification_id=ANY($1::uuid[]))
   AND e.transport=$2 AND e.delivery_mode=$3
   AND ($4::integer IS NULL OR EXISTS(SELECT 1 FROM bloodlink.notification_email_publications p WHERE p.notification_id=e.notification_id AND p.generation=$4))
   AND (r.status<>'open' OR NOT d.available OR n.response IS NOT NULL OR n.status='cancelled'
    OR a.email IS DISTINCT FROM (e.payload_snapshot->>'donorEmail') OR NOT (${NEARBY_MATCH_SQL}) OR NOT ${REQUEST_NEEDS_DONATIONS_SQL})`,[scope,transport,mode,generation]);
  // Keep retries inside Resend's 24-hour idempotency window, including crashed leases.
  await connection.query(`UPDATE bloodlink.notification_emails e SET status='failed',
   last_error_code=CASE WHEN attempts>=5 THEN 'attempts_exhausted' ELSE 'retry_window_expired' END,
   lease_until=NULL,lease_token=NULL
   WHERE (status='pending' OR (status='processing' AND lease_until<=now()))
   AND ($1::uuid[] IS NULL OR e.notification_id=ANY($1::uuid[]))
   AND e.transport=$2 AND e.delivery_mode=$3
   AND ($4::integer IS NULL OR EXISTS(SELECT 1 FROM bloodlink.notification_email_publications p WHERE p.notification_id=e.notification_id AND p.generation=$4))
   AND (attempts>=5 OR created_at<=now()-interval '23 hours')`,[scope,transport,mode,generation]);
  const result=await connection.query(`WITH due AS (
   SELECT e.id FROM bloodlink.notification_emails e
   JOIN bloodlink.notifications n ON n.id=e.notification_id
   JOIN bloodlink.requests r ON r.id=n.request_id JOIN bloodlink.donors d ON d.id=n.donor_id
   JOIN bloodlink.accounts a ON a.id=d.account_id
   ${REQUEST_PROGRESS_JOIN_SQL}
   WHERE e.delivery_mode=$1 AND e.attempts<5 AND e.created_at>now()-interval '23 hours'
   AND ($3::uuid[] IS NULL OR e.notification_id=ANY($3::uuid[]))
   AND e.transport=$4
   AND ($5::integer IS NULL OR EXISTS(SELECT 1 FROM bloodlink.notification_email_publications p WHERE p.notification_id=e.notification_id AND p.generation=$5))
   AND ((e.status='pending' AND e.next_attempt_at<=now()) OR (e.status='processing' AND e.lease_until<=now()))
   AND n.status='delivered' AND n.response IS NULL AND r.status='open' AND d.available
   AND a.email=e.payload_snapshot->>'donorEmail' AND (${NEARBY_MATCH_SQL}) AND ${REQUEST_NEEDS_DONATIONS_SQL}
   ORDER BY e.created_at,e.id FOR UPDATE OF e SKIP LOCKED LIMIT $2
  ) UPDATE bloodlink.notification_emails e SET status='processing',attempts=e.attempts+1,
   lease_until=now()+interval '60 seconds',lease_token=gen_random_uuid()
   FROM due WHERE e.id=due.id
   RETURNING e.id,e.notification_id AS "notificationId",e.transport,e.attempts,e.lease_token AS "leaseToken",e.delivery_mode AS "deliveryMode",
   e.delivery_payload AS "deliveryPayload",e.payload_snapshot->>'donorEmail' AS "donorEmail",
   e.payload_snapshot->>'donorName' AS "donorName",e.payload_snapshot->>'blood' AS blood,
   e.payload_snapshot->>'city' AS city,e.payload_snapshot->>'locality' AS locality,e.payload_snapshot->>'hospital' AS hospital`,[mode,Math.max(1,Math.min(5,Math.trunc(limit)||5)),scope,transport,generation]);
  await connection.query('COMMIT');
  return result.rows;
 }catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}
}

export async function isEmailJobCurrent(pool,job){
 const result=await pool.query(`SELECT e.id FROM bloodlink.notification_emails e
  JOIN bloodlink.notifications n ON n.id=e.notification_id
  JOIN bloodlink.requests r ON r.id=n.request_id JOIN bloodlink.donors d ON d.id=n.donor_id
  JOIN bloodlink.accounts a ON a.id=d.account_id
  ${REQUEST_PROGRESS_JOIN_SQL}
  WHERE e.id=$1 AND e.lease_token=$2 AND e.status='processing' AND e.lease_until>now()
  AND r.status='open' AND d.available AND n.status='delivered' AND n.response IS NULL
  AND a.email=e.payload_snapshot->>'donorEmail' AND (${NEARBY_MATCH_SQL}) AND ${REQUEST_NEEDS_DONATIONS_SQL}`, [job.id,job.leaseToken]);
 return result.rowCount===1;
}

export async function finishEmailJob(pool,job,{providerEmailId,cancelled=false,error}={}){
 const retry=Boolean(error?.retryable)&&job.attempts<5;
 const status=cancelled?'cancelled':error?(retry?'pending':'failed'):'accepted';
 const code=error?safeErrorCode(error,'email_send_failed'):null;
 const delay=retry?retryDelay(job.attempts,error.retryAfter):0;
 const result=await pool.query(`WITH completed AS (
  UPDATE bloodlink.notification_emails SET status=$3,
   resend_email_id=COALESCE($4,resend_email_id),last_error_code=$5,
   next_attempt_at=now()+($6::double precision*interval '1 second'),
   accepted_at=CASE WHEN $3='accepted' THEN now() ELSE accepted_at END,lease_until=NULL,lease_token=NULL
   WHERE id=$1 AND lease_token=$2 AND status='processing'
   AND (NOT $7::boolean OR lease_until>now()) RETURNING notification_id,transport,next_attempt_at
 ), requeued AS (
  INSERT INTO bloodlink.notification_email_publications AS p(notification_id,next_attempt_at)
  SELECT notification_id,next_attempt_at FROM completed WHERE transport='sqs' AND $3='pending'
  ON CONFLICT(notification_id) DO UPDATE SET generation=p.generation+1,status='pending',attempts=0,
   next_attempt_at=EXCLUDED.next_attempt_at,lease_until=NULL,lease_token=NULL,message_id=NULL,last_error_code=NULL,published_at=NULL
  RETURNING notification_id
 ) SELECT notification_id FROM completed`,[job.id,job.leaseToken,status,providerEmailId||null,code,delay,cancelled]);
 return {status,updated:result.rowCount===1};
}

export async function getSqsEmailState(pool,{notificationId}){
 const result=await pool.query(`SELECT e.status,e.transport,e.delivery_mode AS "deliveryMode",e.next_attempt_at AS "nextAttemptAt",
  e.lease_until AS "leaseUntil",e.last_error_code AS "lastErrorCode",p.generation,p.status AS "publicationStatus",p.next_attempt_at AS "publicationNextAttemptAt"
  FROM bloodlink.notification_emails e LEFT JOIN bloodlink.notification_email_publications p ON p.notification_id=e.notification_id
  WHERE e.notification_id=$1`,[notificationId]);
 return result.rows[0]||null;
}

export async function claimEmailPublications(pool,{limit=5,mode}={}){
 if(!['test','live'].includes(mode))return [];
 // A publication lease is independent of the provider-delivery lease. An
 // expired publisher can only duplicate a stable identifier, never change it.
 const result=await pool.query(`WITH expired AS (
  UPDATE bloodlink.notification_emails SET status='failed',lease_until=NULL,lease_token=NULL,
   last_error_code=CASE WHEN attempts>=5 THEN 'attempts_exhausted' ELSE 'retry_window_expired' END
  WHERE transport='sqs' AND delivery_mode=$1 AND (status='pending' OR (status='processing' AND lease_until<=now()))
   AND (attempts>=5 OR created_at<=now()-interval '23 hours') RETURNING notification_id
 ), due AS (
  SELECT p.notification_id FROM bloodlink.notification_email_publications p
  JOIN bloodlink.notification_emails e ON e.notification_id=p.notification_id
  JOIN bloodlink.notifications n ON n.id=e.notification_id
  WHERE e.transport='sqs' AND e.delivery_mode=$1 AND e.status='pending' AND e.attempts<5 AND e.created_at>now()-interval '23 hours'
   AND n.status IN ('delivered','cancelled') AND p.next_attempt_at<=now()
   AND (p.status='pending' OR (p.status='publishing' AND p.lease_until<=now()))
  ORDER BY p.next_attempt_at,p.notification_id FOR UPDATE OF p SKIP LOCKED LIMIT $2
 ) UPDATE bloodlink.notification_email_publications p SET status='publishing',attempts=p.attempts+1,
  lease_until=now()+interval '60 seconds',lease_token=gen_random_uuid()
  FROM due,bloodlink.notification_emails e WHERE p.notification_id=due.notification_id AND e.notification_id=p.notification_id
  RETURNING p.notification_id AS "notificationId",p.generation,p.lease_token AS "leaseToken",p.attempts,e.delivery_mode AS "deliveryMode"`,[mode,Math.max(1,Math.min(5,Math.trunc(limit)||5))]);
 return result.rows;
}

export async function finishEmailPublication(pool,publication,{messageId,error,random=Math.random}={}){
 if(!error&&(typeof messageId!=='string'||!messageId||messageId.length>200))throw Error('SQS acknowledgment must contain a message identifier.');
 const status=error?'pending':'published';
 const delay=error?Math.min(3600,retryDelay(publication.attempts)+Math.floor(Math.max(0,Math.min(1,Number(random())||0))*15)):0;
 const result=await pool.query(`UPDATE bloodlink.notification_email_publications SET status=$4,
  next_attempt_at=now()+($5::double precision*interval '1 second'),last_error_code=$6,
  message_id=CASE WHEN $4='published' THEN $7 ELSE message_id END,
  published_at=CASE WHEN $4='published' THEN now() ELSE published_at END,lease_until=NULL,lease_token=NULL
  WHERE notification_id=$1 AND generation=$2 AND lease_token=$3 AND status='publishing' AND lease_until>now()`,
 [publication.notificationId,publication.generation,publication.leaseToken,status,delay,error?safeErrorCode(error,'sqs_publish_failed'):null,messageId||null]);
 return {status,updated:result.rowCount===1};
}

export async function disconnect(){if(state.pool)await state.pool.end();state.pool=null;state.ready=null;}
