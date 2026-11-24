import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect,queueNotificationEmails,claimEmailJobs,finishEmailJob,claimEmailPublications,finishEmailPublication,getSqsEmailState} from '../lib/db.mjs';
import {publishNotificationOutbox,QUEUE_URL} from '../lib/sqs-outbox-publisher.mjs';
import {consumeSqsNotification} from '../lib/sqs-notification-consumer.mjs';
import {sendDonorAlert} from '../lib/resend-email.mjs';
import {NOTIFICATION_OUTBOX_SCHEMA_SQL,NOTIFICATION_OUTBOX_MIGRATION_SQL} from '../lib/notification-outbox-schema.mjs';

const env={RESEND_EMAIL_MODE:'test',RESEND_DONOR_ALERT_TEMPLATE_ID:'offline-template',BLOODLINK_APP_URL:'http://127.0.0.1:3000',NOTIFICATION_EMAIL_TRANSPORT:'sqs'};
const notificationId='00000000-0000-4000-8000-000000000001';
const publication={notificationId,generation:1,leaseToken:randomUUID(),attempts:1};

test('manual outbox migration bounds lock waits inside its transaction and serializes with application initialization',()=>{
 assert.match(NOTIFICATION_OUTBOX_MIGRATION_SQL,/^BEGIN;/);
 assert.match(NOTIFICATION_OUTBOX_MIGRATION_SQL,/SET LOCAL lock_timeout='5s';/);
 assert.match(NOTIFICATION_OUTBOX_MIGRATION_SQL,/SET LOCAL statement_timeout='60s';/);
 assert.match(NOTIFICATION_OUTBOX_MIGRATION_SQL,/pg_advisory_xact_lock\(hashtext\('bloodlink_schema_v2'\)\)/);
 assert.ok(NOTIFICATION_OUTBOX_MIGRATION_SQL.includes(NOTIFICATION_OUTBOX_SCHEMA_SQL));
 assert.match(NOTIFICATION_OUTBOX_MIGRATION_SQL,/COMMIT;\s*$/);
 assert.doesNotMatch(NOTIFICATION_OUTBOX_SCHEMA_SQL,/^\s*(?:INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|TRUNCATE\s+|DROP\s+)/im,'Migration must not backfill or mutate existing jobs');
});

test('publication ACKs require a real SQS message id and are fenced by generation/token/lease',async()=>{
 let calls=0;
 const pool={query:async(sql,args)=>{calls++;assert.match(sql,/generation=\$2 AND lease_token=\$3/);assert.match(sql,/lease_until>now\(\)/);assert.deepEqual(args.slice(0,4),[notificationId,1,publication.leaseToken,'published']);assert.equal(args[6],'sqs-offline-message');return {rowCount:0};}};
 await assert.rejects(()=>finishEmailPublication(pool,publication,{}),/acknowledgment/);assert.equal(calls,0);
 assert.deepEqual(await finishEmailPublication(pool,publication,{messageId:'sqs-offline-message'}),{status:'published',updated:false});assert.equal(calls,1);
});

test('publication failures retain pending state with bounded exponential backoff and jitter',async()=>{
 const delays=[];
 const pool={query:async(sql,args)=>{assert.equal(args[3],'pending');assert.equal(args[5],'sqs_publish_failed');delays.push(args[4]);return {rowCount:1};}};
 assert.equal((await finishEmailPublication(pool,publication,{error:{message:'private transport diagnostics'},random:()=>0})).updated,true);
 await finishEmailPublication(pool,{...publication,attempts:3},{error:{},random:()=>0.5});
 await finishEmailPublication(pool,{...publication,attempts:100},{error:{},random:()=>1});
 assert.deepEqual(delays,[30,127,3600]);
});

test('disabled publication and invalid consumer transport/generation cannot query the database',async()=>{
 const pool={query:async()=>assert.fail('No database query expected'),connect:async()=>assert.fail('No database connection expected')};
 assert.deepEqual(await claimEmailPublications(pool,{mode:'off'}),[]);
 assert.equal(await queueNotificationEmails(pool,[notificationId],{}),0);
 await assert.rejects(()=>claimEmailJobs(pool,{mode:'test',transport:'other'}),/transport/);
 await assert.rejects(()=>claimEmailJobs(pool,{mode:'test',transport:'sqs',publicationGeneration:0}),/generation/);
});

test('a claim failure rolls back the database transaction without masking its error',async()=>{
 const queries=[];let released=false;
 const pool={connect:async()=>({query:async sql=>{queries.push(sql);if(sql.includes('WITH due AS'))throw Error('offline-database-failure');return {rows:[],rowCount:0};},release:()=>{released=true;}})};
 await assert.rejects(()=>claimEmailJobs(pool,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[notificationId]}),/offline-database-failure/);
 assert.equal(queries[0],'BEGIN');assert.equal(queries.at(-1),'ROLLBACK');assert.equal(released,true);
});

// Never connect these integration fixtures to Neon or another production DB.
// CI supplies the disposable loopback PostGIS database explicitly.
function localDatabase(){try{const url=new URL(process.env.DATABASE_URL);return ['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.pathname==='/bloodlink_ci';}catch{return false;}}
test('transactional SQS publication SQL on isolated local PostgreSQL',{skip:!localDatabase()?'requires disposable loopback bloodlink_ci database':false},async t=>{
 const schema='bloodlink_sqs_test_'+randomUUID().replaceAll('-',''),pool=await db();let created=false,number=0;
 const rewrite=sql=>sql.replaceAll('bloodlink.',`"${schema}".`);
 const isolated={query:(sql,args)=>pool.query(rewrite(sql),args),async connect(){const c=await pool.connect();return {query:(sql,args)=>c.query(rewrite(sql),args),release:()=>c.release()};}};
 async function reset(){await isolated.query('TRUNCATE bloodlink.notification_email_publications,bloodlink.notification_emails,bloodlink.notifications,bloodlink.requests,bloodlink.donors,bloodlink.accounts CASCADE');}
 async function fixture(connection=isolated){
  const accountId=randomUUID(),donorId=randomUUID(),requestId=randomUUID(),notificationId=randomUUID();number++;
  await connection.query('INSERT INTO bloodlink.accounts(id,name,email,password_hash) VALUES($1,$2,$3,$4)',[accountId,'Offline donor',`offline-${accountId}@example.test`,'no-login']);
  await connection.query("INSERT INTO bloodlink.donors(id,owner_key,account_id,name,phone,blood,city,locality,latitude,longitude) VALUES($1,'offline',$2,'Offline donor',$3,'B+','Fixture city','Central',-60,-140)",[donorId,accountId,String(1000000000+number)]);
  await connection.query("INSERT INTO bloodlink.requests(id,owner_key,hospital,phone,blood,city,locality,latitude,longitude) VALUES($1,'offline','Offline hospital','0000000000','B+','Fixture city','Central',-60,-140)",[requestId]);
  await connection.query("INSERT INTO bloodlink.notifications(id,request_id,donor_id,status) VALUES($1,$2,$3,'delivered')",[notificationId,requestId,donorId]);
  return {accountId,donorId,requestId,notificationId};
 }
 const email=id=>isolated.query('SELECT * FROM bloodlink.notification_emails WHERE notification_id=$1',[id]).then(r=>r.rows[0]);
 const pub=id=>isolated.query('SELECT * FROM bloodlink.notification_email_publications WHERE notification_id=$1',[id]).then(r=>r.rows[0]);
 const due=id=>isolated.query("UPDATE bloodlink.notification_email_publications SET next_attempt_at=now(),lease_until=now()-interval '1 second' WHERE notification_id=$1",[id]);
 try{
  await pool.query(`CREATE SCHEMA "${schema}"`);created=true;
  for(const table of ['accounts','donors','requests','notifications','notification_emails'])await pool.query(`CREATE TABLE "${schema}".${table} (LIKE bloodlink.${table} INCLUDING ALL)`);
  await isolated.query(NOTIFICATION_OUTBOX_SCHEMA_SQL);
  await t.test('request, email and publication commit together and roll back together',async()=>{
   await reset();const c=await isolated.connect();let rolled;
   try{await c.query('BEGIN');rolled=await fixture(c);assert.equal(await queueNotificationEmails(c,[rolled.notificationId],env),1);assert.ok(await c.query('SELECT notification_id FROM bloodlink.notification_email_publications WHERE notification_id=$1',[rolled.notificationId]).then(r=>r.rowCount===1));await c.query('ROLLBACK');}finally{c.release();}
   assert.equal(await email(rolled.notificationId),undefined);assert.equal(await pub(rolled.notificationId),undefined);assert.equal((await isolated.query('SELECT id FROM bloodlink.requests WHERE id=$1',[rolled.requestId])).rowCount,0);
   const committed=await fixture();assert.equal(await queueNotificationEmails(isolated,[committed.notificationId],env),1);assert.equal((await email(committed.notificationId)).transport,'sqs');assert.equal((await pub(committed.notificationId)).generation,1);
   assert.equal(await queueNotificationEmails(isolated,[committed.notificationId],env),0);assert.equal((await pub(committed.notificationId)).generation,1);
  });
  await t.test('direct jobs stay direct and invalid enabled configuration is durably failed',async()=>{
   await reset();const direct=await fixture();await queueNotificationEmails(isolated,[direct.notificationId],{...env,NOTIFICATION_EMAIL_TRANSPORT:'direct',RESEND_API_KEY:'re_offline_fixture_only'});assert.equal((await email(direct.notificationId)).transport,'direct');assert.equal((await email(direct.notificationId)).status,'pending');assert.equal(await pub(direct.notificationId),undefined);
   const keylessDirect=await fixture();await queueNotificationEmails(isolated,[keylessDirect.notificationId],{...env,NOTIFICATION_EMAIL_TRANSPORT:'direct'});assert.equal((await email(keylessDirect.notificationId)).status,'failed');assert.equal((await email(keylessDirect.notificationId)).last_error_code,'missing_resend_api_key');assert.equal(await pub(keylessDirect.notificationId),undefined);
   const keylessSqs=await fixture();await queueNotificationEmails(isolated,[keylessSqs.notificationId],env);assert.equal((await email(keylessSqs.notificationId)).status,'pending');assert.equal((await pub(keylessSqs.notificationId)).status,'pending');
   const invalid=await fixture();await queueNotificationEmails(isolated,[invalid.notificationId],{...env,RESEND_DONOR_ALERT_TEMPLATE_ID:''});assert.equal((await email(invalid.notificationId)).status,'failed');assert.equal((await email(invalid.notificationId)).last_error_code,'missing_resend_donor_alert_template_id');assert.equal(await pub(invalid.notificationId),undefined);
  });
  await t.test('bounded manual migration is idempotent and preserves existing transport and publication records',async()=>{
   await reset();const direct=await fixture(),sqs=await fixture();
   await queueNotificationEmails(isolated,[direct.notificationId],{...env,NOTIFICATION_EMAIL_TRANSPORT:'direct',RESEND_API_KEY:'re_offline_fixture_only'});
   await queueNotificationEmails(isolated,[sqs.notificationId],env);
   const beforeDirect=await email(direct.notificationId),beforeSqs=await email(sqs.notificationId),beforePub=await pub(sqs.notificationId);
   await isolated.query(NOTIFICATION_OUTBOX_MIGRATION_SQL);
   await isolated.query(NOTIFICATION_OUTBOX_MIGRATION_SQL);
   assert.deepEqual(await email(direct.notificationId),beforeDirect);assert.deepEqual(await email(sqs.notificationId),beforeSqs);assert.deepEqual(await pub(sqs.notificationId),beforePub);
  });
  await t.test('migration upgrades the v8 email table without changing old jobs or backfilling publications',async()=>{
   await reset();const row=await fixture();
   // This disposable namespace deliberately reconstructs the deployed table
   // shape, before the transport column or publication table existed.
   await isolated.query('DROP TABLE bloodlink.notification_email_publications');
   await isolated.query('ALTER TABLE bloodlink.notification_emails DROP COLUMN transport CASCADE');
   await isolated.query("INSERT INTO bloodlink.notification_emails(notification_id,delivery_mode,payload_snapshot,delivery_payload) VALUES($1,'test',$2,$3)",[row.notificationId,{donorEmail:'delivered@resend.dev'},{fixture:'old-persisted-payload'}]);
   const before=await email(row.notificationId);
   await isolated.query(NOTIFICATION_OUTBOX_MIGRATION_SQL);
   const after=await email(row.notificationId),{transport,...preserved}=after;
   assert.equal(transport,'direct');assert.deepEqual(preserved,before);
   assert.equal((await isolated.query('SELECT count(*)::integer AS count FROM bloodlink.notification_email_publications')).rows[0].count,0);
   await isolated.query(NOTIFICATION_OUTBOX_MIGRATION_SQL);
   assert.deepEqual(await email(row.notificationId),after);
  });
  await t.test('concurrent publishers lease each publication once and recover crashes with a new token',async()=>{
   await reset();const row=await fixture();await queueNotificationEmails(isolated,[row.notificationId],env);
   const claims=await Promise.all([claimEmailPublications(isolated,{mode:'test'}),claimEmailPublications(isolated,{mode:'test'})]);assert.equal(claims.flat().length,1);const first=claims.flat()[0];
   await due(row.notificationId);const [recovered]=await claimEmailPublications(isolated,{mode:'test'});assert.equal(recovered.generation,1);assert.notEqual(recovered.leaseToken,first.leaseToken);assert.equal(recovered.attempts,2);
   assert.equal((await finishEmailPublication(isolated,first,{messageId:'late-ack'})).updated,false);assert.equal((await finishEmailPublication(isolated,recovered,{messageId:'current-ack'})).updated,true);assert.equal((await pub(row.notificationId)).status,'published');assert.deepEqual(await claimEmailPublications(isolated,{mode:'test'}),[]);
  });
  await t.test('queue outages persist backoff and retry later without losing the email snapshot',async()=>{
   await reset();const row=await fixture();await queueNotificationEmails(isolated,[row.notificationId],env);const before=(await email(row.notificationId)).delivery_payload;
   const [first]=await claimEmailPublications(isolated,{mode:'test'});await finishEmailPublication(isolated,first,{error:{code:'sqs_network_error'},random:()=>0});assert.equal((await pub(row.notificationId)).status,'pending');assert.equal((await pub(row.notificationId)).last_error_code,'sqs_network_error');assert.deepEqual(await claimEmailPublications(isolated,{mode:'test'}),[]);
   await due(row.notificationId);const [retry]=await claimEmailPublications(isolated,{mode:'test'});assert.equal(retry.generation,1);assert.equal(retry.attempts,2);assert.deepEqual((await email(row.notificationId)).delivery_payload,before);
  });
  await t.test('direct and duplicate Lambda consumers cannot claim one SQS job twice',async()=>{
   await reset();const row=await fixture();await queueNotificationEmails(isolated,[row.notificationId],env);assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[row.notificationId]}),[]);
   const claims=await Promise.all([claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]}),claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]})]);assert.equal(claims.flat().length,1);
   const job=claims.flat()[0];await finishEmailJob(isolated,job,{providerEmailId:'offline-provider-id'});assert.equal((await getSqsEmailState(isolated,row)).status,'accepted');assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]}),[]);
  });
  await t.test('delivery retries atomically create a new generation and fence a racing publisher ACK',async()=>{
   await reset();const row=await fixture();await queueNotificationEmails(isolated,[row.notificationId],env);const [publishing]=await claimEmailPublications(isolated,{mode:'test'}),[job]=await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]});
   await finishEmailJob(isolated,job,{error:{retryable:true,code:'rate_limit_exceeded',retryAfter:75}});
   const state=await getSqsEmailState(isolated,row);assert.equal(state.status,'pending');assert.equal(state.generation,2);assert.equal(state.publicationStatus,'pending');assert.equal(state.nextAttemptAt.getTime(),state.publicationNextAttemptAt.getTime());assert.ok(state.nextAttemptAt>Date.now()+60_000);
   assert.equal((await finishEmailPublication(isolated,publishing,{messageId:'late-old-generation'})).updated,false);assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]}),[]);
   await isolated.query('UPDATE bloodlink.notification_emails SET next_attempt_at=now() WHERE notification_id=$1',[row.notificationId]);await due(row.notificationId);
   const [next]=await claimEmailPublications(isolated,{mode:'test'});assert.equal(next.generation,2);const [retry]=await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:2,notificationIds:[row.notificationId]});assert.equal(retry.attempts,2);assert.equal(retry.id,job.id);
  });
  await t.test('request-to-SQS-to-Resend flow survives ambiguous publication, provider retry and duplicate messages',async()=>{
   await reset();const row=await fixture(),sendingEnvironment={...env,RESEND_API_KEY:'re_offline_injected_client_only',BLOODLINK_SQS_QUEUE_URL:QUEUE_URL};
   await queueNotificationEmails(isolated,[row.notificationId],sendingEnvironment);
   const messages=[],providerRequests=[];let loseFirstQueueAcknowledgment=true;
   const client={send:async command=>{
    const message=JSON.parse(command.input.MessageBody);messages.push(message);
    assert.deepEqual(Object.keys(message).sort(),['generation','notificationId','schemaVersion','type']);assert.equal(command.input.QueueUrl,QUEUE_URL);
    if(loseFirstQueueAcknowledgment){loseFirstQueueAcknowledgment=false;throw Error('offline queue accepted but acknowledgement was lost');}
    return {MessageId:'offline-sqs-message-'+messages.length};
   }};
   const publish=()=>publishNotificationOutbox({pool:isolated,env:sendingEnvironment,client,limit:1,sleep:async()=>{}});
   assert.deepEqual(await publish(),{published:0,retrying:1,stale:0});assert.equal((await pub(row.notificationId)).status,'pending');assert.equal((await email(row.notificationId)).status,'pending');
   await due(row.notificationId);assert.deepEqual(await publish(),{published:1,retrying:0,stale:0});assert.deepEqual(messages[0],messages[1]);
   const provider={emails:{send:async(payload,options)=>{
    providerRequests.push({payload:structuredClone(payload),idempotencyKey:options.idempotencyKey});
    if(providerRequests.length===1)return {data:null,error:{name:'rate_limit_exceeded',statusCode:429},headers:{'retry-after':'75'}};
    return {data:{id:'offline-provider-accepted'},error:null};
   }}};
   const consume=message=>consumeSqsNotification(message,{pool:isolated,env:sendingEnvironment,send:(job,options)=>sendDonorAlert(job,{...options,client:provider})});
   assert.deepEqual(await consume(messages[0]),{ack:true,code:'durable_retry_scheduled'});assert.equal((await pub(row.notificationId)).generation,2);assert.equal((await pub(row.notificationId)).status,'pending');
   assert.deepEqual(await consume(messages[1]),{ack:true,code:'superseded_by_durable_publication'});assert.equal(providerRequests.length,1,'duplicate old messages cannot consume the new generation');
   await isolated.query('UPDATE bloodlink.notification_emails SET next_attempt_at=now() WHERE notification_id=$1',[row.notificationId]);await due(row.notificationId);
   assert.deepEqual(await publish(),{published:1,retrying:0,stale:0});assert.equal(messages[2].generation,2);
   assert.deepEqual(await consume(messages[2]),{ack:true,code:'accepted'});assert.equal((await email(row.notificationId)).resend_email_id,'offline-provider-accepted');
   const duplicates=await Promise.all([consume(messages[0]),consume(messages[1]),consume(messages[2])]);assert.ok(duplicates.every(result=>result.ack&&result.code==='already_terminal'));assert.equal(providerRequests.length,2);
   assert.equal(providerRequests[0].idempotencyKey,providerRequests[1].idempotencyKey);assert.deepEqual(providerRequests[0].payload,providerRequests[1].payload);assert.deepEqual(providerRequests[1].payload.to,['delivered@resend.dev']);
  });
  await t.test('expired consumer leases recover but attempts and retry window remain bounded',async()=>{
   await reset();const row=await fixture();await queueNotificationEmails(isolated,[row.notificationId],env);const [job]=await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]});
   await isolated.query("UPDATE bloodlink.notification_emails SET lease_until=now()-interval '1 second' WHERE notification_id=$1",[row.notificationId]);const [next]=await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]});assert.notEqual(next.leaseToken,job.leaseToken);assert.equal((await finishEmailJob(isolated,job,{providerEmailId:'stale-provider-id'})).updated,false);
   await isolated.query("UPDATE bloodlink.notification_emails SET lease_until=now()-interval '1 second',created_at=now()-interval '24 hours' WHERE notification_id=$1",[row.notificationId]);assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',transport:'sqs',publicationGeneration:1,notificationIds:[row.notificationId]}),[]);assert.equal((await email(row.notificationId)).last_error_code,'retry_window_expired');
  });
 }finally{try{if(created)await pool.query(`DROP SCHEMA "${schema}" CASCADE`);}finally{await disconnect();}}
});
