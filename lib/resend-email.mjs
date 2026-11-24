import {Resend} from 'resend';
import {emailError,groups,requesterTypes,unitsRequiredError} from './validation.mjs';

const TEST_FROM='BloodLink <onboarding@resend.dev>';
const TEST_TO=/^delivered(?:\+[a-zA-Z0-9_-]+)?@resend\.dev$/i;
const SUBJECT='A matching blood request is waiting for you';
const LOCAL_TEST_SUBJECT='BloodLink test — '+SUBJECT;
const VARIABLES=['DONOR_NAME','BLOOD_GROUP','CITY','LOCALITY','HOSPITAL','DASHBOARD_URL'];
const controls=/[\p{Cc}\p{Cs}]/u;
const publicSenders=new Set(['gmail.com','googlemail.com','outlook.com','hotmail.com','live.com','yahoo.com','icloud.com','aol.com','proton.me','protonmail.com']);
const providerCodes=new Set(['invalid_idempotency_key','validation_error','missing_api_key','restricted_api_key','invalid_api_key','not_found','method_not_allowed','invalid_idempotent_request','concurrent_idempotent_requests','invalid_attachment','invalid_from_address','invalid_access','invalid_parameter','invalid_region','missing_required_field','monthly_quota_exceeded','daily_quota_exceeded','rate_limit_exceeded','security_error','application_error','internal_server_error','authentication_error','authorization_error','api_error','unprocessable_entity']);

export class EmailConfigurationError extends Error{
 constructor(code,message){super(message);this.name='EmailConfigurationError';this.code=code;this.retryable=false;}
}
export class EmailDeliveryError extends Error{
 constructor(code,{retryable=false,statusCode=null,retryAfter=null}={}){
  // Provider/network messages can contain addresses or secrets; never propagate them.
  super('The email provider could not accept this donor alert.');
  this.name='EmailDeliveryError';this.code=code;this.retryable=retryable;this.statusCode=statusCode;this.retryAfter=retryAfter;
 }
}
function required(env,name){const value=env[name];if(typeof value!=='string'||!value.trim()||controls.test(value))throw new EmailConfigurationError('missing_'+name.toLowerCase(),name+' must be configured when email is enabled.');return value.trim();}
function providerDebugEnabled(env){return typeof env.RESEND_DEBUG==='string'&&env.RESEND_DEBUG.trim().toLowerCase()==='true';}
function isReservedDomain(domain){return domain==='localhost'||domain.endsWith('.localhost')||domain.endsWith('.test')||domain.endsWith('.invalid')||domain.endsWith('.example')||['example.com','example.org','example.net'].includes(domain);}
function senderAddress(from){
 if(typeof from!=='string'||controls.test(from)||from.length>350)throw new EmailConfigurationError('invalid_sender','Configure a valid sender address.');
 const match=/^[^<>]+<([^<>]+)>$/.exec(from);
 const address=(match?match[1]:from).trim();
 if(emailError(address)||(!match&&/[<>]/.test(from)))throw new EmailConfigurationError('invalid_sender','Configure a valid sender address.');
 return address;
}
function liveSender(from){const address=senderAddress(from);const domain=address.split('@')[1].toLowerCase();if(publicSenders.has(domain)||domain==='resend.dev'||domain.endsWith('.resend.dev')||isReservedDomain(domain))throw new EmailConfigurationError('unverified_sender_domain','Live sending needs a sender on a domain you control and have verified in Resend.');return from;}
function liveRecipient(value){if(typeof value!=='string'||emailError(value)||value!==value.trim()||isReservedDomain(value.split('@')[1].toLowerCase()))throw new EmailDeliveryError('invalid_recipient');return value;}
function localTestRecipients(env,mode,appUrl){
 let url;try{url=new URL(appUrl);}catch{return null;}
 if(mode!=='live'||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)||env.NODE_ENV==='production')return null;
 const raw=env.RESEND_LOCAL_TEST_RECIPIENTS;
 if(raw===undefined||raw==='')return null;
 if(typeof raw!=='string'||controls.test(raw))throw new EmailConfigurationError('invalid_local_test_recipients','Configure an explicit comma-separated list of valid local test recipients.');
 const recipients=raw.split(',').map(address=>address.trim());
 try{recipients.forEach(liveRecipient);}catch{throw new EmailConfigurationError('invalid_local_test_recipients','Configure an explicit comma-separated list of valid local test recipients.');}
 return [...new Set(recipients.map(address=>address.toLowerCase()))];
}
function permittedRecipient(value,config){
 const address=liveRecipient(value);
 if(config.localTestRecipients&&!config.localTestRecipients.includes(address.toLowerCase()))throw new EmailDeliveryError('local_test_recipient_not_allowed');
 return address;
}
function dashboardUrl(value,mode,{allowLocalLive=false,requireLocal=false}={}){
 let url;try{url=new URL(value);}catch{throw new EmailConfigurationError('invalid_app_url','BLOODLINK_APP_URL must be an absolute website URL.');}
 if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol))throw new EmailConfigurationError('invalid_app_url','BLOODLINK_APP_URL must be a website URL without credentials or query parameters.');
 const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
 if((mode==='live'&&(local?!allowLocalLive:url.protocol!=='https:'))||(url.protocol==='http:'&&!local)||(requireLocal&&!local))throw new EmailConfigurationError('insecure_app_url','Live email links need public HTTPS, or an explicitly restricted non-production local test.');
 return new URL('/dashboard/requests',url).href;
}
export function getEmailConfig(env=process.env,{requireApiKey=true}={}){
 const mode=typeof env.RESEND_EMAIL_MODE==='string'?env.RESEND_EMAIL_MODE.trim().toLowerCase()||'off':'off';
 if(!['off','test','live'].includes(mode))throw new EmailConfigurationError('invalid_email_mode','RESEND_EMAIL_MODE must be off, test or live.');
 if(mode==='off')return {mode};
 // The installed SDK reads its debug flag from process.env rather than the
 // supplied configuration and can log raw provider responses before sanitizing.
 // Delivery configuration is checked before a worker claims jobs, and again
 // immediately before sending. Snapshot-only preparation needs no SDK settings.
 if(requireApiKey&&(providerDebugEnabled(env)||providerDebugEnabled(process.env)))throw new EmailConfigurationError('unsafe_resend_debug','Disable RESEND_DEBUG before enabling email delivery.');
 // The web transaction freezes the payload without access to sending credentials.
 // Only the delivery worker needs an API key.
 const apiKey=requireApiKey?required(env,'RESEND_API_KEY'):undefined;
 const templateId=required(env,'RESEND_DONOR_ALERT_TEMPLATE_ID');
 const appUrl=required(env,'BLOODLINK_APP_URL');
 const recipients=localTestRecipients(env,mode,appUrl);
 const link=dashboardUrl(appUrl,mode,{allowLocalLive:Boolean(recipients)});
 if(templateId.length>128||/\s/.test(templateId))throw new EmailConfigurationError('invalid_template','Configure a published donor-alert template ID or alias.');
 if(mode==='test'){
  const testTo=env.RESEND_TEST_TO===undefined?'delivered@resend.dev':String(env.RESEND_TEST_TO).trim();
  if(!TEST_TO.test(testTo))throw new EmailConfigurationError('unsafe_test_recipient','Test mode can send only to Resend delivered test addresses.');
  return {mode,apiKey,from:TEST_FROM,templateId,appUrl,dashboardUrl:link,testTo};
 }
 const from=liveSender(required(env,'RESEND_FROM'));
 return {mode,apiKey,from,templateId,appUrl,dashboardUrl:link,...(recipients?{localTest:true,localTestRecipients:recipients}:{})};
}
function escapeHtml(value){return value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));}
function variable(value,max=150){if(typeof value!=='string'||!value.trim()||value.length>max||controls.test(value))throw new EmailDeliveryError('invalid_alert_content');return escapeHtml(value.trim());}
function alertId(job){if(typeof job?.id!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(job.id))throw new EmailDeliveryError('invalid_alert_identifier');return job.id;}
function requestLabel(job){
 const facility=variable(job.hospital,150),details=[];
 if(job.requester_type!=null){
  if(!Object.hasOwn(requesterTypes,job.requester_type))throw new EmailDeliveryError('invalid_alert_content');
  details.push(requesterTypes[job.requester_type]);
 }
 if(job.units_required!=null){
  if(unitsRequiredError(job.units_required))throw new EmailDeliveryError('invalid_alert_content');
  const units=Number(job.units_required);details.push(`${units} ${units===1?'unit':'units'} needed`);
 }
 // The existing hosted template can show these details without new variables.
 return details.length?`${facility} — ${details.join(' · ')}`:facility;
}

// Persist this payload with the outbox job so retries cannot change the message.
// Template HTML stays in Resend; triple-mustache text values are escaped here.
export function prepareDonorAlert(job,{env=process.env}={}){
 const config=getEmailConfig(env,{requireApiKey:false});
 if(config.mode==='off')return {mode:'off',payload:null};
 alertId(job);
 if(!groups.includes(job.blood))throw new EmailDeliveryError('invalid_alert_content');
 return {mode:config.mode,payload:{
  from:config.from,to:[config.mode==='test'?config.testTo:permittedRecipient(job.donorEmail,config)],subject:config.localTest?LOCAL_TEST_SUBJECT:SUBJECT,
  template:{id:config.templateId,variables:{DONOR_NAME:variable(job.donorName,100),BLOOD_GROUP:job.blood,CITY:variable(job.city,100),LOCALITY:variable(job.locality,100),HOSPITAL:requestLabel(job),DASHBOARD_URL:config.dashboardUrl}}
 }};
}
function validateSnapshot(payload,config){
 if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).sort().join(',')!=='from,subject,template,to')throw new EmailDeliveryError('invalid_email_snapshot');
 if(!Array.isArray(payload.to)||payload.to.length!==1||payload.subject!==(config.localTest?LOCAL_TEST_SUBJECT:SUBJECT))throw new EmailDeliveryError('invalid_email_snapshot');
 if(config.mode==='test'){
  if(payload.from!==TEST_FROM||!TEST_TO.test(payload.to[0]))throw new EmailDeliveryError('unsafe_test_recipient');
 }else{liveSender(payload.from);permittedRecipient(payload.to[0],config);}
 const template=payload.template,vars=template?.variables;
 if(!template||typeof template!=='object'||Object.keys(template).sort().join(',')!=='id,variables'||typeof template.id!=='string'||!template.id||template.id.length>128||/\s/.test(template.id)||!vars||Object.keys(vars).sort().join(',')!==[...VARIABLES].sort().join(','))throw new EmailDeliveryError('invalid_email_snapshot');
 if(Object.values(vars).some(value=>typeof value!=='string'||value.length>2000||controls.test(value)))throw new EmailDeliveryError('invalid_email_snapshot');
 dashboardUrl(vars.DASHBOARD_URL,config.mode,{allowLocalLive:Boolean(config.localTest),requireLocal:Boolean(config.localTest)});
 return payload;
}
function retryAfterSeconds(headers){
 const value=typeof headers?.get==='function'?headers.get('retry-after'):Object.entries(headers||{}).find(([key])=>key.toLowerCase()==='retry-after')?.[1];
 if(value===undefined||value===null)return null;
 if(/^\d+(?:\.\d+)?$/.test(String(value).trim()))return Math.ceil(Number(value));
 const date=Date.parse(value);return Number.isFinite(date)?Math.max(0,Math.ceil((date-Date.now())/1000)):null;
}
export function retryDelay(attempt,retryAfter=null){
 const count=Number.isFinite(Number(attempt))?Math.min(20,Math.max(1,Math.floor(Number(attempt)))):1;
 const backoff=Math.min(3600,30*2**(count-1));
 return Number.isFinite(Number(retryAfter))&&Number(retryAfter)>=0?Math.max(backoff,Math.ceil(Number(retryAfter))):backoff;
}
export async function sendDonorAlert(job,{env=process.env,client}={}){
 const config=getEmailConfig(env);
 if(config.mode==='off')return {skipped:true,reason:'email_disabled'};
 const id=alertId(job);
 const payload=job.deliveryPayload===undefined?prepareDonorAlert(job,{env}).payload:validateSnapshot(job.deliveryPayload,config);
 const resend=client||new Resend(config.apiKey,{baseUrl:'https://api.resend.com'});
 let response;
 try{response=await resend.emails.send(payload,{idempotencyKey:`bloodlink-donor-alert/${id}`,signal:AbortSignal.timeout(15000)});}
 catch{throw new EmailDeliveryError('network_error',{retryable:true});}
 const {data,error,headers}=response||{};
 if(error){
  const numeric=Number(error.statusCode);const statusCode=error.statusCode!==null&&error.statusCode!==undefined&&Number.isFinite(numeric)?numeric:null;
  const code=providerCodes.has(error.name)?error.name:'provider_error';
  // A concurrent 409 has the same key still in flight; changed-payload conflicts stay terminal.
  const retryable=statusCode===429||(statusCode===409&&code==='concurrent_idempotent_requests')||(statusCode>=500&&statusCode<=599)||(statusCode===null&&['application_error','internal_server_error','api_error','rate_limit_exceeded'].includes(code));
  throw new EmailDeliveryError(code,{retryable,statusCode,retryAfter:retryAfterSeconds(headers)});
 }
 if(!data||typeof data.id!=='string'||!data.id)throw new EmailDeliveryError('invalid_provider_response',{retryable:true});
 return {providerEmailId:data.id};
}
