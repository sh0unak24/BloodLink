import * as database from './db.mjs';
import {sendDonorAlert} from './resend-email.mjs';
import {createWorkerEnvironmentLoader,createLambdaDatabasePool} from './notification-worker-config.mjs';

export const NOTIFICATION_QUEUE_ARN='arn:aws:sqs:ap-southeast-2:753974371855:bloodlink-jobs';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const terminal=new Set(['accepted','cancelled','failed']);
const publicationStatuses=new Set(['pending','publishing','published']);
const outcome=(ack,code)=>({ack,code});
export function parseNotificationMessage(record){
 if(record?.eventSource!=='aws:sqs'||record.eventSourceARN!==NOTIFICATION_QUEUE_ARN||typeof record.body!=='string'||record.body.length>1024)throw Error('invalid_notification_message');
 let value;try{value=JSON.parse(record.body);}catch{throw Error('invalid_notification_message');}
 if(!value||Array.isArray(value)||Object.keys(value).sort().join(',')!=='generation,notificationId,schemaVersion,type'||value.schemaVersion!==1||value.type!=='donor-alert'||!uuid.test(value.notificationId)||!Number.isSafeInteger(value.generation)||value.generation<1)throw Error('invalid_notification_message');
 return value;
}
function durableState(state,message,mode){
 if(!state||state.transport!=='sqs'||state.deliveryMode!==mode)return null;
 if(terminal.has(state.status))return outcome(true,'already_terminal');
 if(Number.isSafeInteger(state.generation)&&state.generation>message.generation&&publicationStatuses.has(state.publicationStatus))return outcome(true,'superseded_by_durable_publication');
 return null;
}
export async function consumeSqsNotification(message,{pool,env,send=sendDonorAlert,dbFunctions=database,remainingTime=()=>30000}={}){
 if(env?.NOTIFICATION_EMAIL_TRANSPORT!=='sqs'||!['test','live'].includes(env.RESEND_EMAIL_MODE))return outcome(false,'worker_not_enabled');
 const {getSqsEmailState,claimEmailJobs,isEmailJobCurrent,finishEmailJob}=dbFunctions;
 const read=()=>getSqsEmailState(pool,{notificationId:message.notificationId});
 let state=await read(),saved=durableState(state,message,env.RESEND_EMAIL_MODE);
 if(saved)return saved;
 if(!state||state.transport!=='sqs'||state.deliveryMode!==env.RESEND_EMAIL_MODE||state.generation!==message.generation)return outcome(false,'notification_not_ready');
 if(remainingTime()<22000)return outcome(false,'insufficient_time');
 const [job]=await claimEmailJobs(pool,{mode:env.RESEND_EMAIL_MODE,transport:'sqs',notificationIds:[message.notificationId],publicationGeneration:message.generation,limit:1});
 if(!job){
  // Claiming also persists cancellation/expiry. An active lease or a future
  // retry is not success unless a newer durable publication owns that retry.
  state=await read();return durableState(state,message,env.RESEND_EMAIL_MODE)||outcome(false,'notification_not_claimable');
 }
 if(!await isEmailJobCurrent(pool,job)){
  const result=await finishEmailJob(pool,job,{cancelled:true});
  return result.updated&&result.status==='cancelled'?outcome(true,'cancelled'):outcome(false,'lease_not_owned');
 }
 // A 15-second provider timeout needs a bounded database write afterward.
 // If claiming used too much of Lambda's budget, let the 60-second lease and
 // SQS visibility timeout recover this job without making an external call.
 if(remainingTime()<19000)return outcome(false,'insufficient_time');
 let response;
 try{response=await send(job,{env});}
 catch(error){
  const result=await finishEmailJob(pool,job,{error});
  if(!result.updated)return outcome(false,'lease_not_owned');
  if(terminal.has(result.status))return outcome(true,'terminal_failure');
  if(result.status==='pending'){
   state=await read();
   if(state?.status==='pending'&&state.transport==='sqs'&&state.generation>message.generation&&publicationStatuses.has(state.publicationStatus))return outcome(true,'durable_retry_scheduled');
  }
  return outcome(false,'retry_not_durable');
 }
 if(response?.skipped||typeof response?.providerEmailId!=='string'||!response.providerEmailId)return outcome(false,'provider_acceptance_unverified');
 const result=await finishEmailJob(pool,job,{providerEmailId:response.providerEmailId});
 return result.updated&&result.status==='accepted'?outcome(true,'accepted'):outcome(false,'lease_not_owned');
}
export function createSqsHandler({loadEnvironment=createWorkerEnvironmentLoader(),poolFactory=createLambdaDatabasePool,consume=consumeSqsNotification,logger=value=>console.log(JSON.stringify(value))}={}){
 let pool,connectionString;
 return async(event,context={})=>{
  context.callbackWaitsForEmptyEventLoop=false;
  if(!Array.isArray(event?.Records))throw Error('invalid_sqs_event');
  if(event.Records.some(record=>typeof record?.messageId!=='string'||!record.messageId||record.messageId.length>200))throw Error('invalid_sqs_record_identifier');
  const batchItemFailures=[],remainingTime=()=>typeof context.getRemainingTimeInMillis==='function'?context.getRemainingTimeInMillis():30000;
  let attempted=false;
  for(const record of event.Records){
   let result=outcome(false,'record_not_attempted');
   try{
    const message=parseNotificationMessage(record);
    // The recommended event mapping uses BatchSize=1. A mistaken larger
    // mapping cannot start several provider calls inside a 30-second Lambda.
    if(!attempted&&remainingTime()>=24000){
     attempted=true;
     const env=await loadEnvironment();
     if(env.NOTIFICATION_EMAIL_TRANSPORT!=='sqs'||!['test','live'].includes(env.RESEND_EMAIL_MODE))result=outcome(false,'worker_not_enabled');
     else{
      if(!pool||connectionString!==env.DATABASE_URL){if(pool)await pool.end();pool=await poolFactory(env);connectionString=env.DATABASE_URL;}
      result=await consume(message,{pool,env,remainingTime});
     }
    }
   }catch{result=outcome(false,'processing_unavailable');}
   if(!result.ack)batchItemFailures.push({itemIdentifier:record.messageId});
   // No bodies, recipient data, provider responses, exceptions or secrets.
   logger({event:'notification_sqs_record',messageId:record.messageId,outcome:result.code});
  }
  return {batchItemFailures};
 };
}
