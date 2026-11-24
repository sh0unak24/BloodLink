import {SQSClient,SendMessageCommand} from '@aws-sdk/client-sqs';
import {NodeHttpHandler} from '@smithy/node-http-handler';
import {db,claimEmailPublications,finishEmailPublication} from './db.mjs';

export const QUEUE_REGION='ap-southeast-2';
export const QUEUE_URL='https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs';
const wait=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
let publisherClient;
export function notificationTransport(env=process.env){
 const value=env.NOTIFICATION_EMAIL_TRANSPORT||'direct';
 if(!['direct','sqs'].includes(value))throw Error('NOTIFICATION_EMAIL_TRANSPORT must be direct or sqs.');
 return value;
}
export function publisherConfiguration(env=process.env){
 if(notificationTransport(env)!=='sqs')return {enabled:false};
 const mode=env.RESEND_EMAIL_MODE||'off';
 if(!['off','test','live'].includes(mode))throw Error('RESEND_EMAIL_MODE must be off, test or live.');
 if(mode==='off')return {enabled:false};
 if(env.BLOODLINK_SQS_QUEUE_URL!==QUEUE_URL||(env.AWS_REGION||QUEUE_REGION)!==QUEUE_REGION)throw Error('Configure the existing BloodLink SQS queue URL and ap-southeast-2 region.');
 return {enabled:true,mode,queueUrl:QUEUE_URL,region:QUEUE_REGION};
}
export function createPublisherClient(){
 // The SDK resolves the EC2 role; no static credentials or custom endpoints.
 return new SQSClient({region:QUEUE_REGION,endpoint:'https://sqs.ap-southeast-2.amazonaws.com',maxAttempts:1,requestHandler:new NodeHttpHandler({connectionTimeout:2000,requestTimeout:8000})});
}

export async function publishNotificationOutbox({pool,env=process.env,client,sleep=wait,limit=5,claim=claimEmailPublications,finish=finishEmailPublication}={}){
 const config=publisherConfiguration(env),result={published:0,retrying:0,stale:0};
 if(!config.enabled)return result;
 pool=pool||await db();client=client||(publisherClient||=createPublisherClient());
 const count=Math.max(1,Math.min(5,Math.trunc(limit)||5));
 for(let index=0;index<count;index++){
  // Claim immediately before publication so leases do not expire in a local batch.
  const [job]=await claim(pool,{mode:config.mode,limit:1});
  if(!job)break;
  let messageId;
  try{
   const response=await client.send(new SendMessageCommand({QueueUrl:config.queueUrl,MessageBody:JSON.stringify({schemaVersion:1,type:'donor-alert',notificationId:job.notificationId,generation:job.generation})}),{abortSignal:AbortSignal.timeout(10000)});
   if(typeof response?.MessageId!=='string'||!response.MessageId)throw Error('SQS acknowledgement was missing.');
   messageId=response.MessageId;
  }catch{
   // A timeout may follow acceptance. Retrying the same identifiers is expected;
   // DB leases and the persisted provider key handle duplicate wake-up messages.
   const saved=await finish(pool,job,{error:{code:'sqs_publish_failed'}});
   result[saved.updated?'retrying':'stale']++;
   if(index+1<count)await sleep(1000);
   continue;
  }
  // If this write fails, leave the lease recoverable rather than claiming success.
  const saved=await finish(pool,job,{messageId});
  result[saved.updated?'published':'stale']++;
  if(index+1<count)await sleep(1000);
 }
 return result;
}
