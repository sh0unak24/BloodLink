import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseNotificationMessage,consumeSqsNotification,createSqsHandler,NOTIFICATION_QUEUE_ARN} from '../lib/sqs-notification-consumer.mjs';
import {createWorkerEnvironmentLoader,databaseConnectionString,WorkerConfigurationError} from '../lib/notification-worker-config.mjs';
import {EmailDeliveryError,prepareDonorAlert,sendDonorAlert} from '../lib/resend-email.mjs';

const notificationId='2b112123-4444-4333-8222-550099887766',jobId='7b222123-4444-4333-8222-550099887766';
const env={NODE_ENV:'production',NOTIFICATION_EMAIL_TRANSPORT:'sqs',RESEND_EMAIL_MODE:'test',RESEND_API_KEY:'re_fictional_consumer_fixture',RESEND_DONOR_ALERT_TEMPLATE_ID:'fixture-published-template',BLOODLINK_APP_URL:'https://bloodlink24.in',DATABASE_URL:'postgresql://fixture:fixture@database.neon.tech/bloodlink?sslmode=require'};
const message={schemaVersion:1,type:'donor-alert',notificationId,generation:1};
const record=(overrides={})=>({messageId:'sqs-message-fixture-1',eventSource:'aws:sqs',eventSourceARN:NOTIFICATION_QUEUE_ARN,body:JSON.stringify(message),...overrides});
function fixture(){
 const calls=[];let state={status:'pending',transport:'sqs',deliveryMode:'test',generation:1,publicationStatus:'published'},lease=false,failSave=false;
 const payload=prepareDonorAlert({id:jobId,donorEmail:'not-sent@example.test',donorName:'Private fixture donor',blood:'B+',city:'Fixture City',locality:'Central',hospital:'Fixture Hospital'},{env}).payload;
 const job={id:jobId,attempts:1,leaseToken:'owned-lease',deliveryPayload:payload};
 const api={calls,job,get state(){return state;},set state(value){state=value;},set failSave(value){failSave=value;},dbFunctions:{
  async getSqsEmailState(){calls.push('read');return state?{...state}:null;},
  async claimEmailJobs(pool,options){calls.push('claim');assert.equal(options.transport,'sqs');assert.deepEqual(options.notificationIds,[notificationId]);assert.equal(options.publicationGeneration,1);if(lease||state?.status!=='pending')return [];lease=true;state.status='processing';return [job];},
  async isEmailJobCurrent(){calls.push('current');return true;},
  async finishEmailJob(pool,claimed,options){calls.push('finish');assert.equal(claimed,job);if(failSave)throw Error('private database details');if(!lease)return {updated:false,status:'accepted'};lease=false;
   if(options.error){state.status=options.error.retryable?'pending':'failed';if(state.status==='pending'){state.generation++;state.publicationStatus='pending';state.nextAttemptAt=new Date(Date.now()+30000);}}
   else state.status=options.cancelled?'cancelled':'accepted';return {updated:true,status:state.status};
  }
 }};
 api.consume=options=>consumeSqsNotification(message,{pool:{},env,dbFunctions:api.dbFunctions,send:async()=>({providerEmailId:'provider-fixture'}),...options});return api;
}

test('SQS messages contain only the exact identifier contract and verified queue source',()=>{
 assert.deepEqual(parseNotificationMessage(record()),message);
 for(const value of [null,[],{}, {...message,donorEmail:'private@gmail.com'}, {...message,generation:0}, {...message,generation:1.5},{...message,notificationId:'not-uuid'},{...message,schemaVersion:2}])assert.throws(()=>parseNotificationMessage(record({body:JSON.stringify(value)})),/invalid_notification_message/);
 for(const change of [{eventSourceARN:NOTIFICATION_QUEUE_ARN+'-dlq'},{eventSource:'aws:sns'},{body:'{'},{body:' '.repeat(1025)}])assert.throws(()=>parseNotificationMessage(record(change)),/invalid_notification_message/);
});
test('accepted Resend delivery persists before acknowledgment and duplicates never send again',async()=>{
 const api=fixture(),calls=[],client={emails:{async send(payload,options){calls.push({payload,options});return {data:{id:'provider-fixture'}};}}};
 const send=(job,{env})=>sendDonorAlert(job,{env,client});
 assert.deepEqual(await api.consume({send}),{ack:true,code:'accepted'});assert.equal(api.state.status,'accepted');
 assert.deepEqual(await api.consume({send}),{ack:true,code:'already_terminal'});assert.equal(calls.length,1);
 assert.equal(calls[0].options.idempotencyKey,'bloodlink-donor-alert/'+jobId);assert.deepEqual(calls[0].payload,api.job.deliveryPayload);
});
test('concurrent Lambda consumers cannot both send a single leased notification',async()=>{
 const api=fixture();let sends=0,release,entered;const started=new Promise(resolve=>{entered=resolve;}),waiting=new Promise(resolve=>{release=resolve;});
 const first=api.consume({send:async()=>{sends++;entered();await waiting;return {providerEmailId:'provider-fixture'};}});await started;
 const concurrent=await api.consume({send:async()=>{sends++;throw Error('Duplicate must not send');}});assert.equal(concurrent.ack,false);
 release();assert.equal((await first).ack,true);assert.equal(sends,1);assert.equal(api.state.status,'accepted');
});
test('temporary provider errors acknowledge only after a newer durable publication schedules retry',async()=>{
 const api=fixture();const result=await api.consume({send:async()=>{throw new EmailDeliveryError('rate_limit_exceeded',{retryable:true,statusCode:429});}});
 assert.deepEqual(result,{ack:true,code:'durable_retry_scheduled'});assert.equal(api.state.status,'pending');assert.equal(api.state.generation,2);assert.equal(api.state.publicationStatus,'pending');
 assert.deepEqual(await api.consume({send:()=>assert.fail('old generation must not send')}),{ack:true,code:'superseded_by_durable_publication'});
 const unsafe=fixture();unsafe.dbFunctions.finishEmailJob=async()=>({updated:true,status:'pending'});
 assert.equal((await unsafe.consume({send:async()=>{throw new EmailDeliveryError('network_error',{retryable:true});}})).ack,false);
});
test('permanent provider failures are terminal and repeated messages do not retry',async()=>{
 const api=fixture();let sends=0;
 const send=async()=>{sends++;throw new EmailDeliveryError('invalid_recipient');};
 assert.deepEqual(await api.consume({send}),{ack:true,code:'terminal_failure'});assert.equal(api.state.status,'failed');
 assert.equal((await api.consume({send})).ack,true);assert.equal(sends,1);
});
test('database failures after provider acceptance retain SQS redelivery and the same idempotency identity',async()=>{
 const api=fixture();let sends=0;api.failSave=true;
 await assert.rejects(()=>api.consume({send:async()=>{sends++;return {providerEmailId:'provider-fixture'};}}),/private database details/);
 assert.equal(sends,1);assert.equal(api.state.status,'processing');assert.equal(api.job.id,jobId);
 // A crashed invocation leaves the processing lease to expire; never treat
 // an unclaimable processing row as an acknowledgment.
 assert.equal((await api.consume({send:()=>assert.fail('active lease must not send')})).ack,false);
});
test('not-due, missing, foreign-transport and future-generation records are not silently acknowledged',async()=>{
 for(const state of [null,{status:'pending',transport:'direct',deliveryMode:'test',generation:1,publicationStatus:'published'},{status:'pending',transport:'sqs',deliveryMode:'live',generation:1,publicationStatus:'published'},{status:'pending',transport:'sqs',deliveryMode:'test',generation:0,publicationStatus:'pending'}]){
  const api=fixture();api.state=state;assert.equal((await api.consume({send:()=>assert.fail('invalid state must not send')})).ack,false);
 }
 const api=fixture();api.dbFunctions.claimEmailJobs=async()=>[];assert.equal((await api.consume()).ack,false);
});
test('expired attempts, consent cancellation and retry-window expiry may acknowledge only their persisted terminal state',async()=>{
 for(const status of ['failed','cancelled']){
  const api=fixture();api.dbFunctions.claimEmailJobs=async()=>{api.state.status=status;return [];};
  assert.deepEqual(await api.consume({send:()=>assert.fail('terminal claim cleanup must not send')}),{ack:true,code:'already_terminal'});
 }
 const api=fixture();api.dbFunctions.isEmailJobCurrent=async()=>false;
 assert.deepEqual(await api.consume(),{ack:true,code:'cancelled'});assert.equal(api.state.status,'cancelled');
});
test('insufficient Lambda time and lost leases cannot start or acknowledge an email unsafely',async()=>{
 const api=fixture();assert.equal((await api.consume({remainingTime:()=>21000,send:()=>assert.fail('No send with insufficient time')})).ack,false);assert.equal(api.calls.includes('claim'),false);
 const late=fixture();let checks=0;assert.equal((await late.consume({remainingTime:()=>++checks===1?23000:18000,send:()=>assert.fail('No send after slow claim')})).ack,false);assert.equal(late.state.status,'processing');
 const lost=fixture();lost.dbFunctions.finishEmailJob=async()=>({updated:false,status:'accepted'});assert.equal((await lost.consume()).ack,false);
});
test('handler reports partial failures and limits an accidentally larger batch to one attempted provider job',async()=>{
 const logs=[],calls=[],handler=createSqsHandler({loadEnvironment:async()=>env,poolFactory:()=>({}),consume:async value=>{calls.push(value);return {ack:true,code:'accepted'};},logger:value=>logs.push(value)});
 const records=[record(),record({messageId:'sqs-message-fixture-2'}),record({messageId:'invalid',body:'{'})];
 assert.deepEqual(await handler({Records:records}),{batchItemFailures:[{itemIdentifier:'sqs-message-fixture-2'},{itemIdentifier:'invalid'}]});assert.equal(calls.length,1);
 assert.ok(!JSON.stringify(logs).includes(env.RESEND_API_KEY));assert.ok(!JSON.stringify(logs).includes('Private fixture donor'));assert.ok(!JSON.stringify(logs).includes('donorEmail'));
});
test('handler returns failures for DB/configuration outages and timeout budgets without leaking exceptions',async()=>{
 for(const errorStage of ['secret','pool','consumer']){
  const logs=[],handler=createSqsHandler({loadEnvironment:async()=>{if(errorStage==='secret')throw Error('SECRET=private@gmail.com');return env;},poolFactory:()=>{if(errorStage==='pool')throw Error('database password');return {};},consume:async()=>{throw Error('provider recipient');},logger:value=>logs.push(value)});
  assert.deepEqual(await handler({Records:[record()]}),{batchItemFailures:[{itemIdentifier:record().messageId}]});assert.doesNotMatch(JSON.stringify(logs),/SECRET|private@|password|recipient/);
 }
 let configured=false;const handler=createSqsHandler({loadEnvironment:async()=>{configured=true;return env;},logger:()=>{}});
 assert.deepEqual(await handler({Records:[record()]},{getRemainingTimeInMillis:()=>10000}),{batchItemFailures:[{itemIdentifier:record().messageId}]});assert.equal(configured,false);
});
test('five unsuccessful SQS deliveries stay failed for source-queue redrive rather than acknowledging poison records',async()=>{
 let reads=0;const handler=createSqsHandler({loadEnvironment:async()=>env,poolFactory:()=>({}),consume:async()=>{reads++;throw Error('database unavailable');},logger:()=>{}});
 for(let receive=1;receive<=5;receive++)assert.deepEqual(await handler({Records:[record({attributes:{ApproximateReceiveCount:String(receive)}})]}),{batchItemFailures:[{itemIdentifier:record().messageId}]});
 assert.equal(reads,5);
 // AWS redrive is external; this handler must not consume the DLQ directly.
 assert.deepEqual(await handler({Records:[record({eventSourceARN:NOTIFICATION_QUEUE_ARN+'-dlq'})]}),{batchItemFailures:[{itemIdentifier:record().messageId}]});assert.equal(reads,5);
});
test('secret loading caches narrowly selected values, rotates after TTL and never changes process environment',async()=>{
 let instant=0,reads=0;const source={...env,RESEND_API_KEY:'must-not-use-exported-key',RESEND_SECRET_ARN:'bloodlink/production/resend',DATABASE_SECRET_ARN:'bloodlink/production/runtime',UNRELATED_SECRET:'never-copy'};
 const client={async send(command){reads++;return {SecretString:JSON.stringify(command.input.SecretId.endsWith('/resend')?{RESEND_API_KEY:'re_secret_fixture_'+instant}:{DATABASE_URL:env.DATABASE_URL,UNRELATED_SECRET:'must-not-copy'})};}};
 const load=createWorkerEnvironmentLoader({env:source,client,now:()=>instant,cacheMs:1000});
 const [first,parallel]=await Promise.all([load(),load()]);assert.equal(reads,2);assert.deepEqual(first,parallel);assert.equal(first.RESEND_API_KEY,'re_secret_fixture_0');assert.equal(first.UNRELATED_SECRET,undefined);assert.match(first.DATABASE_URL,/sslmode=verify-full/);assert.equal(source.RESEND_API_KEY,'must-not-use-exported-key');
 first.RESEND_API_KEY='local-mutation';assert.equal((await load()).RESEND_API_KEY,'re_secret_fixture_0');
 instant=1001;assert.equal((await load()).RESEND_API_KEY,'re_secret_fixture_1001');assert.equal(reads,4);
});
test('runtime secret supplies only the database URL while Lambda keeps its independent SQS configuration',async()=>{
 const references=[],source={...env,DATABASE_SECRET_ARN:'bloodlink/production/runtime',RESEND_SECRET_ARN:'bloodlink/production/resend'};
 const runtime={DATABASE_URL:env.DATABASE_URL,NOTIFICATION_EMAIL_TRANSPORT:'direct',RESEND_EMAIL_MODE:'off',
  RESEND_API_KEY:'runtime-key-must-not-be-used',RESEND_DONOR_ALERT_TEMPLATE_ID:'runtime-template-must-not-be-used',
  BLOODLINK_APP_URL:'https://runtime-config.example',AWS_REGION:'us-east-1',UNRELATED_SECRET:'never-copy'};
 const load=createWorkerEnvironmentLoader({env:source,client:{async send(command){
  references.push(command.input.SecretId);
  return {SecretString:JSON.stringify(command.input.SecretId==='bloodlink/production/runtime'?runtime:{RESEND_API_KEY:'re_resend_secret_fixture'})};
 }}});
 const resolved=await load();
 assert.deepEqual(references.sort(),['bloodlink/production/resend','bloodlink/production/runtime']);
 assert.equal(resolved.DATABASE_URL,databaseConnectionString(runtime.DATABASE_URL));
 assert.equal(resolved.NOTIFICATION_EMAIL_TRANSPORT,'sqs');assert.equal(resolved.RESEND_EMAIL_MODE,env.RESEND_EMAIL_MODE);
 assert.equal(resolved.RESEND_DONOR_ALERT_TEMPLATE_ID,env.RESEND_DONOR_ALERT_TEMPLATE_ID);
 assert.equal(resolved.BLOODLINK_APP_URL,env.BLOODLINK_APP_URL);assert.equal(resolved.RESEND_API_KEY,'re_resend_secret_fixture');
 assert.equal(resolved.AWS_REGION,undefined);assert.equal(resolved.UNRELATED_SECRET,undefined);
 assert.equal(source.DATABASE_URL,env.DATABASE_URL);assert.equal(source.NOTIFICATION_EMAIL_TRANSPORT,'sqs');
});
test('secret loader validates identity/region/configuration and redacts AWS errors',async()=>{
 let calls=0;const client={async send(){calls++;throw Error('AccessDenied key=private-secret');}};
 for(const change of [{NOTIFICATION_EMAIL_TRANSPORT:'direct'},{RESEND_EMAIL_MODE:'off'},{AWS_REGION:'us-east-1'},{RESEND_SECRET_ARN:'arn:aws:secretsmanager:us-east-1:000000000000:secret:other-AbCdEf'}]){
  const load=createWorkerEnvironmentLoader({env:{...env,...change},client});await assert.rejects(load,WorkerConfigurationError);
 }
 assert.equal(calls,0);
 const load=createWorkerEnvironmentLoader({env,client});await assert.rejects(load,error=>error.code==='secret_read_unavailable'&&!/private-secret|AccessDenied/.test(error.message));assert.equal(calls,1);
});
test('SDK debug logging is refused before Lambda claims even when secrets were already cached',async()=>{
 const previousDebug=process.env.RESEND_DEBUG,logs=[];let reads=0,pools=0,claims=0;
 const loader=createWorkerEnvironmentLoader({env,client:{async send(){reads++;return {SecretString:'re_fixture_cached_debug_guard'};}}});
 try{
  process.env.RESEND_DEBUG='false';await loader();assert.equal(reads,1);
  process.env.RESEND_DEBUG='true';
  const handler=createSqsHandler({loadEnvironment:loader,poolFactory:()=>{pools++;return {};},consume:async()=>{claims++;return {ack:true,code:'accepted'};},logger:value=>logs.push(value)});
  assert.deepEqual(await handler({Records:[record()]}),{batchItemFailures:[{itemIdentifier:record().messageId}]});
  assert.equal(pools,0);assert.equal(claims,0);assert.equal(reads,1,'cache revalidation does not retrieve the secret again');
  assert.doesNotMatch(JSON.stringify(logs),/re_fixture|cached_debug_guard/);
  process.env.RESEND_DEBUG='false';assert.equal((await loader()).RESEND_API_KEY,'re_fixture_cached_debug_guard');assert.equal(reads,1);
 }finally{if(previousDebug===undefined)delete process.env.RESEND_DEBUG;else process.env.RESEND_DEBUG=previousDebug;}
});
test('Lambda database configuration always verifies TLS and refuses insecure connection modes',()=>{
 assert.match(databaseConnectionString(env.DATABASE_URL),/sslmode=verify-full/);
 for(const value of ['not-url','postgresql://fixture:fixture@localhost/db?sslmode=require','postgresql://fixture:fixture@database.neon.tech/db?sslmode=disable'])assert.throws(()=>databaseConnectionString(value),WorkerConfigurationError);
});
