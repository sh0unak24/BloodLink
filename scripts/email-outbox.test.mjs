import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect,queueNotificationEmails,claimEmailJobs,finishEmailJob,isEmailJobCurrent} from '../lib/db.mjs';
import {processEmailQueue} from './worker.mjs';

test('email outbox keeps payloads stable and recovers safely without touching application jobs',async t=>{
 const schema='bloodlink_email_test_'+randomUUID().replaceAll('-','');
 assert.match(schema,/^bloodlink_email_test_[a-f0-9]{32}$/);
 const env={RESEND_EMAIL_MODE:'test',RESEND_API_KEY:'re_test_only_not_a_real_key',RESEND_FROM:'BloodLink <onboarding@resend.dev>',RESEND_DONOR_ALERT_TEMPLATE_ID:randomUUID(),BLOODLINK_APP_URL:'http://127.0.0.1:3000',RESEND_TEST_TO:'delivered@resend.dev'};
 const pool=await db();let created=false,fixtureNumber=0;
 // Execute the real SQL in a disposable namespace. A running application worker
 // cannot see these jobs, and this test cannot claim or modify application jobs.
 const rewrite=sql=>sql.replaceAll('bloodlink.',`"${schema}".`);
 const isolated={
  query:(sql,args)=>pool.query(rewrite(sql),args),
  async connect(){const connection=await pool.connect();return {query:(sql,args)=>connection.query(rewrite(sql),args),release:()=>connection.release()};}
 };
 async function fixture(target=isolated){
  fixtureNumber++;
  const accountId=randomUUID(),donorId=randomUUID(),requestId=randomUUID(),notificationId=randomUUID();
  await target.query('INSERT INTO bloodlink.accounts(id,name,email,password_hash) VALUES($1,$2,$3,$4)',[accountId,'Fictional outbox donor',`outbox-${accountId}@example.test`,'test-only-no-login']);
  await target.query('INSERT INTO bloodlink.donors(id,owner_key,account_id,name,phone,blood,city,locality,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8,-60,-140)',[donorId,'test-owner',accountId,'Fictional outbox donor',String(1000000000+fixtureNumber),'B+','Fixture City','Central']);
  await target.query('INSERT INTO bloodlink.requests(id,owner_key,hospital,phone,blood,city,locality,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,-60,-140)',[requestId,'test-requester','Fictional outbox hospital','0000000000','B+','Fixture City','Central']);
  await target.query('INSERT INTO bloodlink.notifications(id,request_id,donor_id,status) VALUES($1,$2,$3,$4)',[notificationId,requestId,donorId,'delivered']);
  return {accountId,donorId,requestId,notificationId};
 }
 async function row(notificationId){return (await isolated.query('SELECT * FROM bloodlink.notification_emails WHERE notification_id=$1',[notificationId])).rows[0];}
 try{
  await pool.query(`CREATE SCHEMA "${schema}"`);created=true;
  for(const table of ['accounts','donors','requests','notifications','notification_emails','notification_email_publications'])await pool.query(`CREATE TABLE "${schema}".${table} (LIKE bloodlink.${table} INCLUDING ALL)`);

  const first=await fixture(),second=await fixture();let claimed,snapshot;
  await t.test('off mode does not queue or send; enabled mode queues once',async()=>{
   assert.equal(await queueNotificationEmails(isolated,[first.notificationId],{}),0);
   assert.equal(await row(first.notificationId),undefined);
   assert.deepEqual(await processEmailQueue({env:{},pool:isolated,send:()=>{throw Error('off mode must not send')}}),{accepted:0,cancelled:0,retrying:0,failed:0});
   assert.equal(await queueNotificationEmails(isolated,[first.notificationId,second.notificationId],env),2);
   assert.equal(await queueNotificationEmails(isolated,[first.notificationId],env),0);
   snapshot=(await row(first.notificationId)).delivery_payload;
   assert.deepEqual(snapshot.to,['delivered@resend.dev']);
   assert.ok(!JSON.stringify(snapshot).includes('re_test_only_not_a_real_key'));
  });
  await t.test('invalid email configuration persists an observable failed job without rejecting a blood request',async()=>{
   const connection=await isolated.connect();let preserved;
   try{
    await connection.query('BEGIN');preserved=await fixture(connection);
    assert.equal(await queueNotificationEmails(connection,[preserved.notificationId],{...env,RESEND_DONOR_ALERT_TEMPLATE_ID:''}),1);
    await connection.query('COMMIT');
   }catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}
   assert.equal((await isolated.query('SELECT id FROM bloodlink.requests WHERE id=$1',[preserved.requestId])).rowCount,1);
   assert.equal((await isolated.query('SELECT status FROM bloodlink.notifications WHERE id=$1',[preserved.notificationId])).rows[0].status,'delivered');
   assert.equal((await row(preserved.notificationId)).status,'failed');
   assert.equal((await row(preserved.notificationId)).last_error_code,'missing_resend_donor_alert_template_id');
  });
  await t.test('rolling back request creation also rolls back its outbox job',async()=>{
   const connection=await isolated.connect();let rolledBack;
   try{
    await connection.query('BEGIN');rolledBack=await fixture(connection);
    assert.equal(await queueNotificationEmails(connection,[rolledBack.notificationId],env),1);
    await connection.query('ROLLBACK');
   }catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}
   assert.equal((await isolated.query('SELECT id FROM bloodlink.requests WHERE id=$1',[rolledBack.requestId])).rowCount,0);
   assert.equal((await isolated.query('SELECT id FROM bloodlink.notifications WHERE id=$1',[rolledBack.notificationId])).rowCount,0);
   assert.equal(await row(rolledBack.notificationId),undefined);
  });
  await t.test('concurrent claims cannot own the same job and scoped claims leave other jobs pending',async()=>{
   const claims=await Promise.all([claimEmailJobs(isolated,{mode:'test',notificationIds:[first.notificationId]}),claimEmailJobs(isolated,{mode:'test',notificationIds:[first.notificationId]})]);
   assert.equal(claims.flat().length,1);claimed=claims.flat()[0];
   assert.equal(claimed.attempts,1);assert.ok(await isEmailJobCurrent(isolated,claimed));
   assert.equal((await row(second.notificationId)).status,'pending');
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'live',notificationIds:[second.notificationId]}),[],'test jobs cannot become live sends');
  });
  await t.test('retries keep the original payload, honor retry-after and fence stale leases',async()=>{
   await isolated.query('UPDATE bloodlink.donors SET name=$1 WHERE id=$2',['Changed donor name',first.donorId]);
   await finishEmailJob(isolated,claimed,{error:{code:'rate_limit_exceeded',retryable:true,retryAfter:75}});
   const waiting=await row(first.notificationId);assert.equal(waiting.status,'pending');
   assert.equal((await isolated.query("SELECT next_attempt_at>now()+interval '1 minute' AS delayed FROM bloodlink.notification_emails WHERE id=$1",[claimed.id])).rows[0].delayed,true);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[first.notificationId]}),[]);
   await isolated.query('UPDATE bloodlink.notification_emails SET next_attempt_at=now() WHERE id=$1',[claimed.id]);
   const [retry]=await claimEmailJobs(isolated,{mode:'test',notificationIds:[first.notificationId]});
   assert.equal(retry.id,claimed.id);assert.equal(retry.attempts,2);assert.notEqual(retry.leaseToken,claimed.leaseToken);
   assert.equal(retry.donorName,'Fictional outbox donor');assert.deepEqual(retry.deliveryPayload,snapshot);
   assert.equal((await finishEmailJob(isolated,claimed,{providerEmailId:randomUUID()})).updated,false,'old worker cannot overwrite the new lease');
   const providerEmailId=randomUUID();await finishEmailJob(isolated,retry,{providerEmailId});
   const accepted=await row(first.notificationId);assert.equal(accepted.status,'accepted');assert.equal(accepted.resend_email_id,providerEmailId);assert.ok(accepted.accepted_at);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[first.notificationId]}),[]);
  });
  await t.test('an email change or a changed match cancels a pending alert',async()=>{
   await isolated.query('UPDATE bloodlink.accounts SET email=$1 WHERE id=$2',['changed@example.test',second.accountId]);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[second.notificationId]}),[]);
   assert.equal((await row(second.notificationId)).status,'cancelled');
   const changedMatch=await fixture();await queueNotificationEmails(isolated,[changedMatch.notificationId],env);
   await isolated.query('UPDATE bloodlink.donors SET latitude=$1,longitude=$2 WHERE id=$3',[-50,-130,changedMatch.donorId]);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[changedMatch.notificationId]}),[]);
   assert.equal((await row(changedMatch.notificationId)).status,'cancelled');
  });
  await t.test('closed requests, unavailable donors and recorded responses cancel pending emails',async()=>{
   for(const reason of ['closed','unavailable','responded']){
    const pending=await fixture();await queueNotificationEmails(isolated,[pending.notificationId],env);
    if(reason==='closed')await isolated.query("UPDATE bloodlink.requests SET status='closed' WHERE id=$1",[pending.requestId]);
    else if(reason==='unavailable')await isolated.query('UPDATE bloodlink.donors SET available=false WHERE id=$1',[pending.donorId]);
    else await isolated.query("UPDATE bloodlink.notifications SET response='no' WHERE id=$1",[pending.notificationId]);
    assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[pending.notificationId]}),[],reason);
    assert.equal((await row(pending.notificationId)).status,'cancelled',reason);
   }
   const changedAfterClaim=await fixture();await queueNotificationEmails(isolated,[changedAfterClaim.notificationId],env);
   const [claimedBeforeClosure]=await claimEmailJobs(isolated,{mode:'test',notificationIds:[changedAfterClaim.notificationId]});
   await isolated.query("UPDATE bloodlink.requests SET status='closed' WHERE id=$1",[changedAfterClaim.requestId]);
   assert.equal(await isEmailJobCurrent(isolated,claimedBeforeClosure),false);
   assert.equal((await finishEmailJob(isolated,claimedBeforeClosure,{cancelled:true})).updated,true);
   assert.equal((await row(changedAfterClaim.notificationId)).status,'cancelled');
  });
  await t.test('fulfilled requests cancel queued emails and invalidate a claimed send',async()=>{
   async function fulfill(requestId){
    const completed=await fixture();
    await isolated.query('UPDATE bloodlink.requests SET units_required=1 WHERE id=$1',[requestId]);
    await isolated.query("UPDATE bloodlink.notifications SET request_id=$1,response='yes',donated_at=now() WHERE id=$2",[requestId,completed.notificationId]);
   }
   const queued=await fixture();await queueNotificationEmails(isolated,[queued.notificationId],env);
   await fulfill(queued.requestId);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[queued.notificationId]}),[]);
   assert.equal((await row(queued.notificationId)).status,'cancelled');
   const inFlight=await fixture();await queueNotificationEmails(isolated,[inFlight.notificationId],env);
   const [leased]=await claimEmailJobs(isolated,{mode:'test',notificationIds:[inFlight.notificationId]});assert.ok(leased);
   await fulfill(inFlight.requestId);
   assert.equal(await isEmailJobCurrent(isolated,leased),false,'a full target must prevent an unsent claimed alert');
   assert.equal((await finishEmailJob(isolated,leased,{cancelled:true})).updated,true);
   assert.equal((await row(inFlight.notificationId)).status,'cancelled');
  });
  await t.test('expired leases can recover, with bounded attempts and an idempotency-safe retry window',async()=>{
   const recovery=await fixture();await queueNotificationEmails(isolated,[recovery.notificationId],env);
   const [lost]=await claimEmailJobs(isolated,{mode:'test',notificationIds:[recovery.notificationId]});
   await isolated.query("UPDATE bloodlink.notification_emails SET lease_until=now()-interval '1 second',attempts=4 WHERE id=$1",[lost.id]);
   assert.equal(await isEmailJobCurrent(isolated,lost),false,'an expired lease cannot start a send');
   assert.equal((await finishEmailJob(isolated,lost,{cancelled:true})).updated,false,'an expired worker must leave the job recoverable');
   assert.equal((await row(recovery.notificationId)).status,'processing');
   const [lastAttempt]=await claimEmailJobs(isolated,{mode:'test',notificationIds:[recovery.notificationId]});
   assert.equal(lastAttempt.id,lost.id);assert.equal(lastAttempt.attempts,5);assert.notEqual(lastAttempt.leaseToken,lost.leaseToken);
   await finishEmailJob(isolated,lastAttempt,{error:{retryable:true,code:'network_error'}});
   assert.equal((await row(recovery.notificationId)).status,'failed');
   const expired=await fixture();await queueNotificationEmails(isolated,[expired.notificationId],env);
   await isolated.query("UPDATE bloodlink.notification_emails SET created_at=now()-interval '24 hours' WHERE notification_id=$1",[expired.notificationId]);
   assert.deepEqual(await claimEmailJobs(isolated,{mode:'test',notificationIds:[expired.notificationId]}),[]);
   assert.equal((await row(expired.notificationId)).last_error_code,'retry_window_expired');
  });
  await t.test('the worker accepts only its scoped fixture and never calls a real provider',async()=>{
   const accepted=await fixture();await queueNotificationEmails(isolated,[accepted.notificationId],env);let sends=0;
   const result=await processEmailQueue({pool:isolated,env,notificationIds:[accepted.notificationId],send:async job=>{sends++;assert.equal(job.deliveryMode,'test');assert.deepEqual(job.deliveryPayload.to,['delivered@resend.dev']);return {providerEmailId:randomUUID()};}});
   assert.equal(sends,1);assert.equal(result.accepted,1);assert.equal((await row(accepted.notificationId)).status,'accepted');
  });
  await t.test('sequential sends lease only the next job and process at most five per poll',async()=>{
   const pending=[];for(let i=0;i<6;i++)pending.push(await fixture());
   const ids=pending.map(record=>record.notificationId);await queueNotificationEmails(isolated,ids,env);let sends=0;
   const result=await processEmailQueue({pool:isolated,env,notificationIds:ids,send:async()=>{
    sends++;
    const leased=await isolated.query("SELECT count(*)::int AS count FROM bloodlink.notification_emails WHERE notification_id=ANY($1::uuid[]) AND status='processing'",[ids]);
    assert.equal(leased.rows[0].count,1,'waiting jobs must not consume their leases');
    return {providerEmailId:randomUUID()};
   }});
   assert.equal(sends,5);assert.equal(result.accepted,5);
   const remaining=await isolated.query("SELECT count(*)::int AS count FROM bloodlink.notification_emails WHERE notification_id=ANY($1::uuid[]) AND status='pending'",[ids]);
   assert.equal(remaining.rows[0].count,1);
  });
 }finally{
  try{if(created)await pool.query(`DROP SCHEMA "${schema}" CASCADE`);}finally{await disconnect();}
 }
});
