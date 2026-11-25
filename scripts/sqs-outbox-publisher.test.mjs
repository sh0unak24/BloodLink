import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {publishNotificationOutbox,publisherConfiguration,QUEUE_URL} from '../lib/sqs-outbox-publisher.mjs';
import {processEmailQueue,emailPollInterval} from './worker.mjs';

const env={NOTIFICATION_EMAIL_TRANSPORT:'sqs',RESEND_EMAIL_MODE:'test',BLOODLINK_SQS_QUEUE_URL:QUEUE_URL,AWS_REGION:'ap-southeast-2'};
const job=()=>({notificationId:randomUUID(),generation:1,leaseToken:randomUUID(),attempts:1});
function fixture(options={}){
 const publication=job(),sent=[],saved=[],delays=[];let claims=0;
 return {publication,sent,saved,delays,options:{pool:{},env,sleep:async delay=>delays.push(delay),claim:async()=>claims++?[ ]:[publication],finish:async(_pool,value,outcome)=>{saved.push({value,outcome});return {updated:true};},client:{send:async command=>{sent.push(command.input);return {MessageId:'sqs-accepted'};}},...options}};
}
test('publisher emits only versioned stable identifiers and records acknowledgement after SQS accepts',async()=>{
 const f=fixture();const result=await publishNotificationOutbox(f.options);
 assert.deepEqual(result,{published:1,retrying:0,stale:0});
 assert.deepEqual(f.sent,[{QueueUrl:QUEUE_URL,MessageBody:JSON.stringify({schemaVersion:1,type:'donor-alert',notificationId:f.publication.notificationId,generation:1})}]);
 assert.deepEqual(f.saved,[{value:f.publication,outcome:{messageId:'sqs-accepted'}}]);assert.deepEqual(f.delays,[1000]);
});
test('an ambiguous SQS network failure leaves a durable retry without logging provider details',async()=>{
 const f=fixture({client:{send:async()=>{throw Error('private recipient and provider credential');}}});
 assert.deepEqual(await publishNotificationOutbox(f.options),{published:0,retrying:1,stale:0});
 assert.deepEqual(f.saved[0].outcome,{error:{code:'sqs_publish_failed'}});
});
test('a missing SQS acknowledgement is retried rather than marked published',async()=>{
 const f=fixture({client:{send:async()=>({})}});await publishNotificationOutbox(f.options);
 assert.deepEqual(f.saved[0].outcome,{error:{code:'sqs_publish_failed'}});
});
test('publisher crash after SQS acceptance leaves its recoverable lease and can publish the same identifiers again',async()=>{
 const f=fixture({finish:async()=>{throw Error('database unavailable after SQS acknowledgement');}});
 await assert.rejects(()=>publishNotificationOutbox(f.options),/database unavailable/);assert.equal(f.sent.length,1);
 let delivered=false;
 await publishNotificationOutbox({...f.options,claim:async()=>delivered?[]:(delivered=true,[f.publication]),finish:async()=>({updated:true})});
 assert.equal(f.sent.length,2);assert.deepEqual(f.sent[0],f.sent[1]);
});
test('late publisher acknowledgement cannot report success after its DB lease or generation changed',async()=>{
 const f=fixture({finish:async()=>({updated:false})});assert.deepEqual(await publishNotificationOutbox(f.options),{published:0,retrying:0,stale:1});
});
test('publisher is disabled by default or off mode and never reads sending credentials',async()=>{
 for(const values of [{},{NOTIFICATION_EMAIL_TRANSPORT:'sqs',RESEND_EMAIL_MODE:'off'}]){
  const result=await publishNotificationOutbox({env:values,claim:()=>assert.fail('Must not query'),client:{send:()=>assert.fail('Must not send')}});
  assert.deepEqual(result,{published:0,retrying:0,stale:0});
 }
 const values={...env};Object.defineProperty(values,'RESEND_API_KEY',{get(){assert.fail('Publisher does not need a sending credential');}});
 assert.equal(publisherConfiguration(values).enabled,true);
 for(const values of [{...env,NOTIFICATION_EMAIL_TRANSPORT:'unknown'},{...env,AWS_REGION:'us-east-1'},{...env,BLOODLINK_SQS_QUEUE_URL:QUEUE_URL+'.attacker.invalid'}])assert.throws(()=>publisherConfiguration(values));
});
test('the direct worker refuses SQS mode before claiming or invoking the email provider',async()=>{
 assert.deepEqual(await processEmailQueue({env,pool:{query:()=>assert.fail('Must not query')},send:()=>assert.fail('Must not send')}),{accepted:0,cancelled:0,retrying:0,failed:0});
});

test('direct delivery retains its existing three-second poll and SQS publication alone uses fifteen seconds',()=>{
 assert.equal(emailPollInterval({}),3000);
 assert.equal(emailPollInterval({NOTIFICATION_EMAIL_TRANSPORT:'direct'}),3000);
 assert.equal(emailPollInterval({NOTIFICATION_EMAIL_TRANSPORT:'sqs'}),15000);
 assert.throws(()=>emailPollInterval({NOTIFICATION_EMAIL_TRANSPORT:'other'}));
});

test('actual worker loops use the selected transport and stop cleanly on SIGTERM or SIGINT',async()=>{
 // Evaluate the unchanged worker source in an isolated VM. Only its imported
 // I/O, timers and process boundary are mocked; no worker implementation is
 // copied, no real signal is sent, and no database/provider can be reached.
 const harness=String.raw`
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';
const location=process.argv[1],source=await readFile(new URL(location),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
let cases=0;
for(const transport of [undefined,'sqs'])for(const signal of ['SIGTERM','SIGINT']){
 for(const pending of [false,true]){
  const tasks=new Map(),handlers=new Map(),exits=[],calls={inApp:0,direct:0,sqs:0,send:0};
  let next=0,completeInApp,completeEmail;
  const processBoundary={argv:[],env:transport?{NOTIFICATION_EMAIL_TRANSPORT:transport}:{},
   once:(name,callback)=>{assert.equal(handlers.has(name),false);handlers.set(name,callback);},exit:code=>exits.push(code)};
  const context=vm.createContext({process:processBoundary,console:{log:()=>{},error:()=>{}},
   setTimeout:(callback,delay)=>{const id=++next;tasks.set(id,{callback,delay});return id;},
   clearTimeout:id=>tasks.delete(id)});
  const dependencies={
   'node:fs':{realpathSync:value=>value},
   'node:url':{pathToFileURL},
   '../lib/db.mjs':{
    db:async()=>({}),
    deliver:async()=>{calls.inApp++;return pending?new Promise(resolve=>{completeInApp=()=>resolve({rowCount:0});}):{rowCount:0};},
    claimEmailJobs:async()=>{calls.direct++;return pending?new Promise(resolve=>{completeEmail=()=>resolve([]);}):[];},
    isEmailJobCurrent:async()=>assert.fail('No email fixture is claimable'),
    finishEmailJob:async()=>assert.fail('No provider work is allowed')},
   '../lib/resend-email.mjs':{getEmailConfig:()=>({mode:'test'}),sendDonorAlert:async()=>{calls.send++;assert.fail('No provider call is allowed');}},
   '../lib/sqs-outbox-publisher.mjs':{
    notificationTransport:()=>transport||'direct',
    publishNotificationOutbox:async()=>{calls.sqs++;return pending?new Promise(resolve=>{completeEmail=()=>resolve({published:0,retrying:0,stale:0});}):{published:0,retrying:0,stale:0};}}
  };
  const module=new vm.SourceTextModule(source,{context,identifier:location,initializeImportMeta:meta=>{meta.url=location;}});
  await module.link(async name=>{
   assert.ok(Object.hasOwn(dependencies,name),'Unexpected worker dependency: '+name);
   const exports=dependencies[name];
   return new vm.SyntheticModule(Object.keys(exports),function(){for(const [key,value] of Object.entries(exports))this.setExport(key,value);},{context});
  });
  await module.evaluate();
  assert.deepEqual(calls,{inApp:0,direct:0,sqs:0,send:0},'Import alone must not start the worker');
  module.namespace.startWorker();await settle();
  assert.deepEqual([...handlers.keys()].sort(),['SIGINT','SIGTERM']);
  assert.equal(calls.inApp,1);assert.equal(calls.send,0);
  assert.equal(calls.direct,transport==='sqs'?0:1);assert.equal(calls.sqs,transport==='sqs'?1:0);
  if(!pending){
   const expected=[3000,transport==='sqs'?15000:3000].sort((a,b)=>a-b);
   assert.deepEqual([...tasks.values()].map(task=>task.delay).sort((a,b)=>a-b),expected);
   const scheduled=[...tasks.values()];tasks.clear();
   for(const task of scheduled)await task.callback();
   await settle();
   assert.equal(calls.inApp,2);assert.equal(calls[transport==='sqs'?'sqs':'direct'],2);
   assert.deepEqual([...tasks.values()].map(task=>task.delay).sort((a,b)=>a-b),expected);
  }
  handlers.get(signal)();assert.deepEqual(exits,[0]);assert.equal(tasks.size,0);
  if(pending){completeInApp();completeEmail();await settle();assert.equal(tasks.size,0,'A completion after shutdown must not schedule another poll');}
  cases++;
 }
}
process.stdout.write(JSON.stringify({cases}));
`;
 const {stdout}=await promisify(execFile)(process.execPath,
  ['--experimental-vm-modules','--input-type=module','-e',harness,new URL('./worker.mjs',import.meta.url).href],
  {env:{PATH:process.env.PATH||'/usr/bin:/bin'},timeout:10000,maxBuffer:256*1024});
 assert.deepEqual(JSON.parse(stdout),{cases:8});
});
