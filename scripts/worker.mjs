import {pathToFileURL} from 'node:url';
import {db,deliver,claimEmailJobs,isEmailJobCurrent,finishEmailJob} from '../lib/db.mjs';
import {getEmailConfig,sendDonorAlert} from '../lib/resend-email.mjs';

// Imported by integration checks without starting an additional worker loop.
export async function processEmailQueue({pool,env=process.env,send=sendDonorAlert,notificationIds}={}){
 const config=getEmailConfig(env);
 const result={accepted:0,cancelled:0,retrying:0,failed:0};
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
  if(saved.updated){result.accepted++;console.log('Resend accepted donor alert:',sent.providerEmailId);}
 }
 return result;
}

export function startWorker(){
 console.log('BloodLink notification worker started. In-app alerts enabled; email follows RESEND_EMAIL_MODE.');
 let stopped=false,inAppTimer,emailTimer;
 async function inAppTick(){
  try{const result=await deliver();if(result.rowCount)console.log(`Prepared ${result.rowCount} in-app donor notifications`);}
  catch{console.error('In-app notification worker could not connect. Retrying in 3 seconds.');}
  if(!stopped)inAppTimer=setTimeout(inAppTick,3000);
 }
 async function emailTick(){
  // Independent polling keeps provider timeouts from delaying in-app alerts.
  try{const result=await processEmailQueue();if(result.retrying||result.failed)console.log(`Email queue: ${result.retrying} retrying, ${result.failed} failed.`);}
  catch{console.error('Email delivery is unavailable or not configured correctly. In-app alerts remain enabled.');}
  if(!stopped)emailTimer=setTimeout(emailTick,3000);
 }
 inAppTick();emailTick();
 function stop(){stopped=true;clearTimeout(inAppTimer);clearTimeout(emailTimer);process.exit(0);}
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)startWorker();
