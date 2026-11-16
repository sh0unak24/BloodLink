import pg from 'pg';
import {validateFields,requireValid} from './validation.mjs';
import {getEmailConfig,prepareDonorAlert,retryDelay} from './resend-email.mjs';
import {NEARBY_MATCH_SQL} from './location.mjs';
import {REQUEST_PROGRESS_JOIN_SQL,REQUEST_NEEDS_DONATIONS_SQL} from './donation-progress.mjs';
const state=globalThis.bloodlinkDatabaseV2 ||= {pool:null,ready:null};
if(state.schemaVersion!==8){state.ready=null;state.schemaVersion=8;}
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
 CREATE INDEX IF NOT EXISTS notification_emails_due_idx ON bloodlink.notification_emails(status,next_attempt_at);`);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}})().catch(e=>{state.ready=undefined;throw e;});
 await state.ready;return state.pool;
}
export {groups} from './validation.mjs';
export function validate(data,fields){requireValid(validateFields(data,fields));}
export async function deliver(){const p=await db();return p.query(`UPDATE bloodlink.notifications n SET status=CASE WHEN r.status='open' AND d.available AND (${NEARBY_MATCH_SQL}) AND ${REQUEST_NEEDS_DONATIONS_SQL} THEN 'delivered' ELSE 'cancelled' END FROM bloodlink.requests r JOIN bloodlink.donors d ON true ${REQUEST_PROGRESS_JOIN_SQL} WHERE n.request_id=r.id AND n.donor_id=d.id AND n.status='pending' RETURNING n.id`);}

// Called inside the request transaction. Enabling email never backfills old alerts.
export async function queueNotificationEmails(connection,notificationIds,env=process.env){
 let config;
 try{config=getEmailConfig(env);}catch{return 0;}
 if(config.mode==='off'||!notificationIds.length)return 0;
 const source=await connection.query(`SELECT n.id AS "notificationId",a.email AS "donorEmail",d.name AS "donorName",
  r.blood,r.city,r.locality,r.hospital,r.requester_type,r.units_required FROM bloodlink.notifications n
  JOIN bloodlink.donors d ON d.id=n.donor_id JOIN bloodlink.accounts a ON a.id=d.account_id
  JOIN bloodlink.requests r ON r.id=n.request_id WHERE n.id=ANY($1::uuid[])`,[notificationIds]);
 const jobs=[];
 for(const {notificationId,...snapshot} of source.rows){
  try{
   const {mode,payload}=prepareDonorAlert({...snapshot,id:notificationId},{env});
   jobs.push({notification_id:notificationId,delivery_mode:mode,payload_snapshot:snapshot,delivery_payload:payload});
  }catch{/* A bad email configuration or recipient cannot reject a blood request. */}
 }
 if(!jobs.length)return 0;
 const result=await connection.query(`INSERT INTO bloodlink.notification_emails(notification_id,delivery_mode,payload_snapshot,delivery_payload)
  SELECT notification_id,delivery_mode,payload_snapshot,delivery_payload FROM jsonb_to_recordset($1::jsonb)
  AS jobs(notification_id uuid,delivery_mode text,payload_snapshot jsonb,delivery_payload jsonb)
  ON CONFLICT(notification_id) DO NOTHING`,[JSON.stringify(jobs)]);
 return result.rowCount;
}

export async function claimEmailJobs(pool,{mode,limit=5,notificationIds}={}){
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
   AND (r.status<>'open' OR NOT d.available OR n.response IS NOT NULL OR n.status='cancelled'
    OR a.email IS DISTINCT FROM (e.payload_snapshot->>'donorEmail') OR NOT (${NEARBY_MATCH_SQL}) OR NOT ${REQUEST_NEEDS_DONATIONS_SQL})`,[scope]);
  // Keep retries inside Resend's 24-hour idempotency window, including crashed leases.
  await connection.query(`UPDATE bloodlink.notification_emails SET status='failed',
   last_error_code=CASE WHEN attempts>=5 THEN 'attempts_exhausted' ELSE 'retry_window_expired' END,
   lease_until=NULL,lease_token=NULL
   WHERE (status='pending' OR (status='processing' AND lease_until<=now()))
   AND ($1::uuid[] IS NULL OR notification_id=ANY($1::uuid[]))
   AND (attempts>=5 OR created_at<=now()-interval '23 hours')`,[scope]);
  const result=await connection.query(`WITH due AS (
   SELECT e.id FROM bloodlink.notification_emails e
   JOIN bloodlink.notifications n ON n.id=e.notification_id
   JOIN bloodlink.requests r ON r.id=n.request_id JOIN bloodlink.donors d ON d.id=n.donor_id
   JOIN bloodlink.accounts a ON a.id=d.account_id
   ${REQUEST_PROGRESS_JOIN_SQL}
   WHERE e.delivery_mode=$1 AND e.attempts<5 AND e.created_at>now()-interval '23 hours'
   AND ($3::uuid[] IS NULL OR e.notification_id=ANY($3::uuid[]))
   AND ((e.status='pending' AND e.next_attempt_at<=now()) OR (e.status='processing' AND e.lease_until<=now()))
   AND n.status='delivered' AND n.response IS NULL AND r.status='open' AND d.available
   AND a.email=e.payload_snapshot->>'donorEmail' AND (${NEARBY_MATCH_SQL}) AND ${REQUEST_NEEDS_DONATIONS_SQL}
   ORDER BY e.created_at,e.id FOR UPDATE OF e SKIP LOCKED LIMIT $2
  ) UPDATE bloodlink.notification_emails e SET status='processing',attempts=e.attempts+1,
   lease_until=now()+interval '60 seconds',lease_token=gen_random_uuid()
   FROM due WHERE e.id=due.id
   RETURNING e.id,e.attempts,e.lease_token AS "leaseToken",e.delivery_mode AS "deliveryMode",
   e.delivery_payload AS "deliveryPayload",e.payload_snapshot->>'donorEmail' AS "donorEmail",
   e.payload_snapshot->>'donorName' AS "donorName",e.payload_snapshot->>'blood' AS blood,
   e.payload_snapshot->>'city' AS city,e.payload_snapshot->>'locality' AS locality,e.payload_snapshot->>'hospital' AS hospital`,[mode,Math.max(1,Math.min(5,Math.trunc(limit)||5)),scope]);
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
 const code=error?(typeof error.code==='string'&&/^[a-z0-9_-]{1,64}$/i.test(error.code)?error.code:'email_send_failed'):null;
 const delay=retry?retryDelay(job.attempts,error.retryAfter):0;
 const result=await pool.query(`UPDATE bloodlink.notification_emails SET status=$3,
  resend_email_id=COALESCE($4,resend_email_id),last_error_code=$5,
  next_attempt_at=now()+($6::double precision*interval '1 second'),
  accepted_at=CASE WHEN $3='accepted' THEN now() ELSE accepted_at END,lease_until=NULL,lease_token=NULL
  WHERE id=$1 AND lease_token=$2 AND status='processing'
  AND (NOT $7::boolean OR lease_until>now())`,[job.id,job.leaseToken,status,providerEmailId||null,code,delay,cancelled]);
 return {status,updated:result.rowCount===1};
}

export async function disconnect(){if(state.pool)await state.pool.end();state.pool=null;state.ready=null;}
