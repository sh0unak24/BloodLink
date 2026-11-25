import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {db,deliver,claimEmailJobs,isEmailJobCurrent,finishEmailJob} from '../lib/db.mjs';
import {getEmailConfig,sendDonorAlert} from '../lib/resend-email.mjs';
import {notificationTransport,publishNotificationOutbox} from '../lib/sqs-outbox-publisher.mjs';

export function emailPollInterval(env=process.env){return notificationTransport(env)==='sqs'?15000:3000;}

// Imported by integration checks without starting an additional worker loop.
export async function processEmailQueue({pool,env=process.env,send=sendDonorAlert,notificationIds}={}){
 const result={accepted:0,cancelled:0,retrying:0,failed:0};
 if(notificationTransport(env)!=='direct')return result;
 const config=getEmailConfig(env);
 if(config.mode==='off')return result;
 pool=pool||await db();
 // Claim just before each send; later jobs must not spend their lease waiting
 // for earlier provider requests to finish.
 for(let processed=0;processed<5;processed++){
  const [job]=await claimEmailJobs(pool,{mode:config.mode,limit:1,notificationIds});
  if(!job)break;
  if(!await isEmailJobCurrent(pool,job)){
   const saved=await finishEmailJob(pool,job,{cancelled:true});
   if(saved.updated)result.cancelled++;
   continue;
  }
  let sent;
  try{sent=await send(job,{env});}
  catch(error){
   const saved=await finishEmailJob(pool,job,{error});
   if(saved.updated)result[saved.status==='pending'?'retrying':'failed']++;
   continue;
  }
  // A database outage after provider acceptance leaves the lease recoverable;
  // retrying uses the same provider idempotency key rather than sending twice.
  const saved=await finishEmailJob(pool,job,{providerEmailId:sent.providerEmailId});
  if(saved.updated)result.accepted++;
 }
 return result;
}

export function startWorker(){
 console.log('BloodLink notification worker started. In-app alerts enabled; email transport follows configuration.');
 let stopped=false,inAppTimer,emailTimer;
 async function inAppTick(){
  try{const result=await deliver();if(result.rowCount)console.log(`Prepared ${result.rowCount} in-app donor notifications`);}
  catch{console.error('In-app notification worker could not connect. Retrying in 3 seconds.');}
  if(!stopped)inAppTimer=setTimeout(inAppTick,3000);
 }
 async function emailTick(){
  // Independent polling keeps provider timeouts from delaying in-app alerts.
  let interval=3000;
  try{
   interval=emailPollInterval();
   if(notificationTransport()==='sqs'){
    const result=await publishNotificationOutbox();
    if(result.published||result.retrying||result.stale)console.log(JSON.stringify({event:'notification_publication',...result}));
   }else{const result=await processEmailQueue();if(result.retrying||result.failed)console.log(`Email queue: ${result.retrying} retrying, ${result.failed} failed.`);}
  }
  catch{console.error('Email delivery is unavailable or not configured correctly. In-app alerts remain enabled.');}
  if(!stopped)emailTimer=setTimeout(emailTick,interval);
 }
 inAppTick();emailTick();
 function stop(){stopped=true;clearTimeout(inAppTimer);clearTimeout(emailTimer);process.exit(0);}
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
}

function isEntryPoint(){
 if(!process.argv[1])return false;
 try{
  return import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href;
 }catch{
  return false;
 }
}

if(isEntryPoint())startWorker();
