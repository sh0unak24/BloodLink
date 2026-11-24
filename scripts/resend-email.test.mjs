import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EmailConfigurationError,EmailDeliveryError,getEmailConfig,prepareDonorAlert,sendDonorAlert,retryDelay} from '../lib/resend-email.mjs';

// Every client below is injected. This test suite never calls Resend or the DB.
const env={RESEND_EMAIL_MODE:'test',RESEND_API_KEY:'re_fictional_unit_test_key',RESEND_DONOR_ALERT_TEMPLATE_ID:'bloodlink-donor-alert',BLOODLINK_APP_URL:'http://127.0.0.1:3000'};
const live={...env,RESEND_EMAIL_MODE:'live',RESEND_FROM:'BloodLink <alerts@mail.bloodlink.example.org>',BLOODLINK_APP_URL:'https://bloodlink.example.org'};
const job={id:'a404e432-4d19-4d32-9e07-d5c43be6ed3d',donorEmail:'private-donor@gmail.com',donorName:'Fictional Donor',blood:'B+',city:'Pune',locality:'Kothrud',hospital:'Fictional Community Centre'};
function mockClient(response={data:{id:'email-fixture-123'},error:null,headers:{}}){const calls=[];return {calls,emails:{async send(payload,options){calls.push({payload:structuredClone(payload),idempotencyKey:options.idempotencyKey,signal:options.signal});return typeof response==='function'?response(payload,options):response;}}};}
function isError(error,code,retryable){return error instanceof EmailDeliveryError&&error.code===code&&error.retryable===retryable;}

test('email defaults off and never invokes the provider without explicit enablement',async()=>{
 assert.deepEqual(getEmailConfig({}),{mode:'off'});
 assert.deepEqual(getEmailConfig({RESEND_EMAIL_MODE:''}),{mode:'off'});
 assert.deepEqual(prepareDonorAlert(null,{env:{}}),{mode:'off',payload:null});
 const client=mockClient();assert.deepEqual(await sendDonorAlert(null,{env:{},client}),{skipped:true,reason:'email_disabled'});assert.equal(client.calls.length,0);
});
test('enabled delivery requires configuration and a safe application URL',()=>{
 for(const key of ['RESEND_API_KEY','RESEND_DONOR_ALERT_TEMPLATE_ID','BLOODLINK_APP_URL'])assert.throws(()=>getEmailConfig({...env,[key]:''}),EmailConfigurationError);
 for(const url of ['javascript:alert(1)','https://user:password@bloodlink.example.org','http://public.example.org','https://bloodlink.example.org?key=private','not a URL'])assert.throws(()=>getEmailConfig({...env,BLOODLINK_APP_URL:url}),EmailConfigurationError);
 assert.throws(()=>getEmailConfig({...env,RESEND_EMAIL_MODE:'enabled'}),EmailConfigurationError);
 assert.throws(()=>getEmailConfig({...live,RESEND_FROM:''}),EmailConfigurationError);
 assert.throws(()=>getEmailConfig({...live,BLOODLINK_APP_URL:'http://127.0.0.1:3000'}),EmailConfigurationError);
});
test('snapshot preparation does not require or read the sending key, while actual delivery still requires it',async()=>{
 const values={...env};Object.defineProperty(values,'RESEND_API_KEY',{get(){assert.fail('Web snapshot preparation must not read the sending key');}});
 assert.equal(prepareDonorAlert(job,{env:values}).mode,'test');
 await assert.rejects(()=>sendDonorAlert(job,{env:{...env,RESEND_API_KEY:''},client:mockClient()}),EmailConfigurationError);
});
test('unsafe Resend SDK debug configuration is rejected before delivery but does not affect credential-free snapshots',async()=>{
 const previous=process.env.RESEND_DEBUG;
 try{
  process.env.RESEND_DEBUG='true';
  assert.throws(()=>getEmailConfig(env),error=>error instanceof EmailConfigurationError&&error.code==='unsafe_resend_debug');
  const snapshotEnv={...env};Object.defineProperty(snapshotEnv,'RESEND_DEBUG',{get(){assert.fail('Snapshot preparation must not inspect SDK debug settings');}});
  assert.equal(prepareDonorAlert(job,{env:snapshotEnv}).mode,'test');
  await assert.rejects(()=>sendDonorAlert(job,{env,client:mockClient()}),error=>error instanceof EmailConfigurationError&&error.code==='unsafe_resend_debug');
 }finally{if(previous===undefined)delete process.env.RESEND_DEBUG;else process.env.RESEND_DEBUG=previous;}
 for(const value of ['true','TRUE',' true '])assert.throws(()=>getEmailConfig({...env,RESEND_DEBUG:value}),error=>error instanceof EmailConfigurationError&&error.code==='unsafe_resend_debug');
});
test('actual Resend SDK responses cannot leak provider diagnostics through debug logging',async()=>{
 const previousDebug=process.env.RESEND_DEBUG,previousFetch=globalThis.fetch,previousError=console.error,logs=[];
 let requests=0;
 const privateMessage='Rejected fixture-private-address@example.test token=fixture-secret';
 try{
  console.error=(...values)=>logs.push(values);
  globalThis.fetch=async()=>{requests++;return new Response(JSON.stringify({name:'validation_error',statusCode:422,message:privateMessage}),{status:422});};
  process.env.RESEND_DEBUG='true';
  await assert.rejects(()=>sendDonorAlert(job,{env}),error=>error instanceof EmailConfigurationError&&error.code==='unsafe_resend_debug');
  assert.equal(requests,0,'unsafe SDK logging is refused before making a provider request');
  process.env.RESEND_DEBUG='false';
  await assert.rejects(()=>sendDonorAlert(job,{env}),error=>isError(error,'validation_error',false)&&!error.message.includes(privateMessage));
  assert.equal(requests,1,'exercise the installed SDK with an injected fetch response');
  assert.deepEqual(logs,[]);
 }finally{
  globalThis.fetch=previousFetch;console.error=previousError;
  if(previousDebug===undefined)delete process.env.RESEND_DEBUG;else process.env.RESEND_DEBUG=previousDebug;
 }
});
test('test mode overrides donor addresses and permits only delivered Resend test destinations',async()=>{
 for(const to of ['delivered@resend.dev','delivered+donor_12-check@resend.dev']){
  const client=mockClient();await sendDonorAlert(job,{env:{...env,RESEND_TEST_TO:to,RESEND_FROM:'Ignored <not-owned@gmail.com>'},client});
  assert.deepEqual(client.calls[0].payload.to,[to]);assert.equal(client.calls[0].payload.from,'BloodLink <onboarding@resend.dev>');
  assert.ok(!JSON.stringify(client.calls[0].payload).includes(job.donorEmail),'the donor address must never reach the provider in test mode');
 }
 for(const to of ['person@gmail.com','fake@example.test','bounced@resend.dev','delivered@resend.dev.attacker.test','delivered+label with spaces@resend.dev','delivered@resend.dev,person@gmail.com'])assert.throws(()=>getEmailConfig({...env,RESEND_TEST_TO:to}),EmailConfigurationError);
});
test('provider sends use a hosted template, exactly named variables and stable idempotency keys',async()=>{
 const client=mockClient();const result=await sendDonorAlert(job,{env,client});await sendDonorAlert(job,{env,client});
 assert.deepEqual(result,{providerEmailId:'email-fixture-123'});
 assert.equal(client.calls[0].idempotencyKey,'bloodlink-donor-alert/'+job.id);
 assert.equal(client.calls[0].idempotencyKey,client.calls[1].idempotencyKey);
 assert.deepEqual(client.calls[0].payload,client.calls[1].payload);
 assert.equal(client.calls[0].signal instanceof AbortSignal,true);
 const payload=client.calls[0].payload;assert.equal(payload.template.id,env.RESEND_DONOR_ALERT_TEMPLATE_ID);
 assert.deepEqual(payload.template.variables,{DONOR_NAME:job.donorName,BLOOD_GROUP:job.blood,CITY:job.city,LOCALITY:job.locality,HOSPITAL:job.hospital,DASHBOARD_URL:'http://127.0.0.1:3000/dashboard/requests'});
 for(const key of ['html','text','react','cc','bcc','attachments'])assert.ok(!(key in payload));
 assert.ok(!JSON.stringify(payload).includes(env.RESEND_API_KEY));
});
test('raw template variables are escaped and invalid alert content is not sent',async()=>{
 const client=mockClient();await sendDonorAlert({...job,donorName:'A <script> & "B"',hospital:"Fictional O'Connor Centre"},{env,client});
 assert.equal(client.calls[0].payload.template.variables.DONOR_NAME,'A &lt;script&gt; &amp; &quot;B&quot;');
 assert.equal(client.calls[0].payload.template.variables.HOSPITAL,'Fictional O&#39;Connor Centre');
 for(const change of [{blood:'X+'},{donorName:'Name\u0000Injected'},{hospital:''},{id:'bad/id'}])await assert.rejects(()=>sendDonorAlert({...job,...change},{env,client}),EmailDeliveryError);
 assert.equal(client.calls.length,1);
});
test('requester type and quantity are included safely in the existing email template',async()=>{
 for(const [requester_type,label] of [['individual','Individual'],['hospital','Hospital'],['blood_bank','Blood bank']]){
  const client=mockClient();
  await sendDonorAlert({...job,hospital:'Fictional <Centre>',requester_type,units_required:3},{env,client});
  assert.equal(client.calls[0].payload.template.variables.HOSPITAL,`Fictional &lt;Centre&gt; — ${label} · 3 units needed`);
 }
 const {payload}=prepareDonorAlert({...job,requester_type:'individual',units_required:1},{env});
 assert.match(payload.template.variables.HOSPITAL,/1 unit needed$/);
 for(const change of [{units_required:0},{units_required:1.5},{requester_type:'clinic'}])await assert.rejects(()=>sendDonorAlert({...job,...change},{env,client:mockClient()}),EmailDeliveryError);
});
test('live sending rejects default/public senders and reserved sample recipients',async()=>{
 for(const from of ['onboarding@resend.dev','BloodLink <alerts@gmail.com>','alerts@outlook.com','alerts@example.test','BloodLink <alerts@localhost>','BloodLink <alerts@resend.dev>'])assert.throws(()=>getEmailConfig({...live,RESEND_FROM:from}),EmailConfigurationError);
 for(const donorEmail of ['donor@example.test','donor@example.invalid','donor@example.com','invalid','one@example.org,two@example.org'])await assert.rejects(()=>sendDonorAlert({...job,donorEmail},{env:live,client:mockClient()}),error=>isError(error,'invalid_recipient',false));
 const client=mockClient();await sendDonorAlert(job,{env:live,client});assert.deepEqual(client.calls[0].payload.to,[job.donorEmail]);
});
test('local real-inbox tests require an explicit valid allowlist and never run in production',()=>{
 const local={...live,BLOODLINK_APP_URL:'http://127.0.0.1:3000',RESEND_LOCAL_TEST_RECIPIENTS:job.donorEmail};
 for(const url of ['http://127.0.0.1:3000','https://localhost:3000','http://[::1]:3000']){
  const config=getEmailConfig({...local,BLOODLINK_APP_URL:url,NODE_ENV:'development'});
  assert.equal(config.localTest,true);assert.deepEqual(config.localTestRecipients,[job.donorEmail]);
  assert.throws(()=>getEmailConfig({...local,BLOODLINK_APP_URL:url,NODE_ENV:'production'}),EmailConfigurationError);
  assert.throws(()=>getEmailConfig({...local,BLOODLINK_APP_URL:url,RESEND_LOCAL_TEST_RECIPIENTS:undefined}),EmailConfigurationError);
 }
 for(const value of ['', ' ', ',', 'missing-at', 'one@example.test', job.donorEmail+',', job.donorEmail+'\n'])assert.throws(()=>getEmailConfig({...local,RESEND_LOCAL_TEST_RECIPIENTS:value}),EmailConfigurationError);
 for(const url of ['http://public.example.org','http://localhost.attacker.example.org','https://user:password@localhost:3000','http://127.0.0.1:3000?key=private','file://localhost/test'])assert.throws(()=>getEmailConfig({...local,BLOODLINK_APP_URL:url}),EmailConfigurationError);
});
test('local real-inbox tests send only to allowlisted recipients and clearly mark the subject',async()=>{
 const local={...live,BLOODLINK_APP_URL:'http://127.0.0.1:3000',RESEND_LOCAL_TEST_RECIPIENTS:' '+job.donorEmail.toUpperCase()+', other-owner@outlook.com '};
 const client=mockClient();await sendDonorAlert(job,{env:local,client});
 assert.deepEqual(client.calls[0].payload.to,[job.donorEmail]);assert.match(client.calls[0].payload.subject,/^BloodLink test — /);
 assert.equal(client.calls[0].payload.template.variables.DASHBOARD_URL,'http://127.0.0.1:3000/dashboard/requests');
 assert.throws(()=>prepareDonorAlert({...job,donorEmail:'unlisted@gmail.com'},{env:local}),error=>isError(error,'local_test_recipient_not_allowed',false));
 await assert.rejects(()=>sendDonorAlert({...job,donorEmail:'unlisted@gmail.com'},{env:local,client}),error=>isError(error,'local_test_recipient_not_allowed',false));
 assert.equal(client.calls.length,1);
});
test('stored local test snapshots cannot bypass the current allowlist, test subject or loopback URL',async()=>{
 const local={...live,BLOODLINK_APP_URL:'http://127.0.0.1:3000',RESEND_LOCAL_TEST_RECIPIENTS:job.donorEmail};
 const {payload}=prepareDonorAlert(job,{env:local}),client=mockClient();
 await sendDonorAlert({...job,deliveryPayload:structuredClone(payload)},{env:local,client});
 assert.deepEqual(client.calls[0].payload,payload);
 for(const poisoned of [
  {...payload,to:['unlisted@gmail.com']},
  {...payload,subject:'A matching blood request is waiting for you'},
  {...payload,template:{...payload.template,variables:{...payload.template.variables,DASHBOARD_URL:'https://public.example.org/dashboard/requests'}}},
  {...payload,template:{...payload.template,variables:{...payload.template.variables,DASHBOARD_URL:'http://public.example.org/dashboard/requests'}}},
 ])await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:poisoned},{env:local,client}),error=>error instanceof EmailDeliveryError||error instanceof EmailConfigurationError);
 await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:payload},{env:{...local,RESEND_LOCAL_TEST_RECIPIENTS:'other-owner@outlook.com'},client}),error=>isError(error,'local_test_recipient_not_allowed',false));
 await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:payload},{env:{...local,NODE_ENV:'production'},client}),EmailConfigurationError);
 await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:payload},{env:live,client}),EmailDeliveryError);
 assert.equal(client.calls.length,1);
});
test('public HTTPS live delivery keeps its existing behavior even with a local test allowlist',async()=>{
 const client=mockClient();await sendDonorAlert(job,{env:{...live,NODE_ENV:'production',RESEND_LOCAL_TEST_RECIPIENTS:'different-owner@gmail.com'},client});
 assert.deepEqual(client.calls[0].payload.to,[job.donorEmail]);assert.equal(client.calls[0].payload.subject,'A matching blood request is waiting for you');
 assert.equal(client.calls[0].payload.template.variables.DASHBOARD_URL,'https://bloodlink.example.org/dashboard/requests');
});
test('simulated test mode still shields real addresses when a local allowlist is configured',async()=>{
 const client=mockClient();await sendDonorAlert(job,{env:{...env,RESEND_LOCAL_TEST_RECIPIENTS:job.donorEmail},client});
 assert.deepEqual(client.calls[0].payload.to,['delivered@resend.dev']);assert.equal(client.calls[0].payload.subject,'A matching blood request is waiting for you');
 assert.equal(client.calls[0].payload.from,'BloodLink <onboarding@resend.dev>');
});
test('queued payload snapshots preserve the original message across profile/config changes',async()=>{
 const {mode,payload}=prepareDonorAlert(job,{env});assert.equal(mode,'test');
 const client=mockClient();const queued={...job,donorName:'A later profile name',hospital:'A later hospital',deliveryPayload:structuredClone(payload)};
 await sendDonorAlert(queued,{env:{...env,RESEND_DONOR_ALERT_TEMPLATE_ID:'new-template',RESEND_TEST_TO:'delivered+changed@resend.dev',BLOODLINK_APP_URL:'https://new.bloodlink.example.org'},client});
 assert.deepEqual(client.calls[0].payload,payload);assert.equal(client.calls[0].idempotencyKey,'bloodlink-donor-alert/'+job.id);
});
test('snapshots cannot bypass test-recipient shielding or add extra recipients',async()=>{
 const {payload}=prepareDonorAlert(job,{env});
 for(const poisoned of [{...payload,to:['private@gmail.com']},{...payload,bcc:['private@gmail.com']},{...payload,from:'Private <user@gmail.com>'},{...payload,to:['delivered@resend.dev','private@gmail.com']},{...payload,template:{...payload.template,variables:{...payload.template.variables,EMAIL:'private@gmail.com'}}}]){
  const client=mockClient();await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:poisoned},{env,client}),EmailDeliveryError);assert.equal(client.calls.length,0);
 }
});
test('API errors distinguish permanent and retryable failures without exposing provider messages',async()=>{
 const cases=[{status:400,code:'validation_error',retry:false},{status:401,code:'invalid_api_key',retry:false},{status:403,code:'invalid_access',retry:false},{status:409,code:'invalid_idempotent_request',retry:false},{status:422,code:'validation_error',retry:false},{status:429,code:'rate_limit_exceeded',retry:true},{status:503,code:'application_error',retry:true},{status:null,code:'application_error',retry:true}];
 for(const expected of cases){const client=mockClient({data:null,error:{statusCode:expected.status,name:expected.code,message:'Sensitive '+job.donorEmail+' '+env.RESEND_API_KEY},headers:{'retry-after':'91'}});await assert.rejects(()=>sendDonorAlert(job,{env,client}),error=>{assert.ok(isError(error,expected.code,expected.retry));assert.equal(error.retryAfter,91);assert.ok(!String(error).includes(job.donorEmail));assert.ok(!String(error).includes(env.RESEND_API_KEY));return true;});}
 await assert.rejects(()=>sendDonorAlert(job,{env,client:mockClient(()=>{throw Error('Sensitive network data '+env.RESEND_API_KEY);})}),error=>isError(error,'network_error',true));
 await assert.rejects(()=>sendDonorAlert(job,{env,client:mockClient({data:null,error:null})}),error=>isError(error,'invalid_provider_response',true));
});
test('an in-progress idempotent send can retry with its unchanged queued payload and key',async()=>{
 const {payload}=prepareDonorAlert(job,{env});let attempt=0;
 const client=mockClient(()=>++attempt===1?{data:null,error:{name:'concurrent_idempotent_requests',statusCode:409},headers:{'retry-after':'2'}}:{data:{id:'email-original-idempotent-send'},error:null});
 await assert.rejects(()=>sendDonorAlert({...job,deliveryPayload:structuredClone(payload)},{env,client}),error=>{
  assert.ok(isError(error,'concurrent_idempotent_requests',true));assert.equal(error.retryAfter,2);assert.equal(retryDelay(1,error.retryAfter),30);return true;
 });
 const result=await sendDonorAlert({...job,donorName:'Later profile name',deliveryPayload:structuredClone(payload)},{env:{...env,RESEND_DONOR_ALERT_TEMPLATE_ID:'later-template'},client});
 assert.deepEqual(result,{providerEmailId:'email-original-idempotent-send'});
 assert.equal(client.calls.length,2);assert.deepEqual(client.calls[0].payload,client.calls[1].payload);
 assert.equal(client.calls[0].idempotencyKey,client.calls[1].idempotencyKey);assert.equal(client.calls[0].idempotencyKey,'bloodlink-donor-alert/'+job.id);
});
test('retry backoff is bounded while provider Retry-After is respected',async()=>{
 assert.equal(retryDelay(1),30);assert.equal(retryDelay(2),60);assert.equal(retryDelay(3),120);assert.equal(retryDelay(20),3600);assert.equal(retryDelay(2,300),300);assert.equal(retryDelay(20,7200),7200);assert.equal(retryDelay(1,-1),30);
 const later=new Date(Date.now()+120000).toUTCString();
 await assert.rejects(()=>sendDonorAlert(job,{env,client:mockClient({data:null,error:{name:'rate_limit_exceeded',statusCode:429},headers:{'Retry-After':later}})}),error=>{assert.ok(error.retryAfter>=118&&error.retryAfter<=120);return true;});
});
