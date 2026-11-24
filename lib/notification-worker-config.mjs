import pg from 'pg';
import {SecretsManagerClient,GetSecretValueCommand} from '@aws-sdk/client-secrets-manager';
import {NodeHttpHandler} from '@smithy/node-http-handler';
import {getEmailConfig} from './resend-email.mjs';

const region='ap-southeast-2',account='753974371855';
const allowedEnvironment=['RESEND_EMAIL_MODE','RESEND_DONOR_ALERT_TEMPLATE_ID','RESEND_FROM','RESEND_TEST_TO','BLOODLINK_APP_URL','NOTIFICATION_EMAIL_TRANSPORT'];
export class WorkerConfigurationError extends Error{
 constructor(code){super('Notification worker configuration is unavailable.');this.name='WorkerConfigurationError';this.code=code;}
}
function secretReference(value,kind){
 const names=kind==='resend'?'resend':'(?:runtime|database)';
 if(typeof value!=='string'||!(new RegExp('^bloodlink/production/'+names+'$').test(value)||new RegExp('^arn:aws:secretsmanager:'+region+':'+account+':secret:bloodlink/production/'+names+'-[A-Za-z0-9]{6}$').test(value)))throw new WorkerConfigurationError('invalid_'+kind+'_secret_reference');
 return value;
}
function secretText(response){
 const value=typeof response?.SecretString==='string'?response.SecretString:response?.SecretBinary?Buffer.from(response.SecretBinary).toString('utf8'):null;
 if(!value||value.length>65536)throw new WorkerConfigurationError('invalid_secret_value');
 return value;
}
function secretField(text,name,{raw=false}={}){
 if(text.trimStart().startsWith('{')){
  let parsed;try{parsed=JSON.parse(text);}catch{throw new WorkerConfigurationError('invalid_secret_json');}
  if(!parsed||Array.isArray(parsed)||typeof parsed[name]!=='string'||!parsed[name].trim())throw new WorkerConfigurationError('missing_secret_field');
  return parsed[name];
 }
 if(raw)return text.trim();
 throw new WorkerConfigurationError('invalid_secret_json');
}
export function databaseConnectionString(value){
 let url;try{url=new URL(value);}catch{throw new WorkerConfigurationError('invalid_database_configuration');}
 if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||['localhost','127.0.0.1','[::1]'].includes(url.hostname)||url.hash)throw new WorkerConfigurationError('invalid_database_configuration');
 const mode=url.searchParams.get('sslmode');
 if(mode&&!['require','verify-ca','verify-full'].includes(mode))throw new WorkerConfigurationError('insecure_database_configuration');
 // node-postgres parses sslmode itself. Always request hostname/certificate
 // verification, including when an existing Neon URL uses sslmode=require.
 url.searchParams.set('sslmode','verify-full');
 return url.href;
}
export function createWorkerEnvironmentLoader({env=process.env,now=Date.now,cacheMs=300000,client}={}){
 if(!Number.isFinite(cacheMs)||cacheMs<0||cacheMs>300000)throw new WorkerConfigurationError('invalid_secret_cache');
 let cached,expiresAt=0,pending,manager=client;
 const validate=values=>{try{getEmailConfig(values);}catch{throw new WorkerConfigurationError('invalid_email_configuration');}};
 return async()=>{
  if(env.NOTIFICATION_EMAIL_TRANSPORT!=='sqs'||!['test','live'].includes(env.RESEND_EMAIL_MODE))throw new WorkerConfigurationError('worker_not_enabled');
  if(cached&&now()<expiresAt){validate(cached);return {...cached};}
  if(!pending)pending=(async()=>{
   if(env.AWS_REGION&&env.AWS_REGION!==region)throw new WorkerConfigurationError('invalid_worker_region');
   const resendReference=secretReference(env.RESEND_SECRET_ARN||'bloodlink/production/resend','resend');
   const databaseReference=env.DATABASE_SECRET_ARN?secretReference(env.DATABASE_SECRET_ARN,'database'):null;
   manager||=new SecretsManagerClient({region,endpoint:'https://secretsmanager.ap-southeast-2.amazonaws.com',maxAttempts:1,requestHandler:new NodeHttpHandler({connectionTimeout:1000,requestTimeout:2000})});
   const read=async SecretId=>{
    try{return secretText(await manager.send(new GetSecretValueCommand({SecretId}),{abortSignal:AbortSignal.timeout(2500)}));}
    catch(error){if(error instanceof WorkerConfigurationError)throw error;throw new WorkerConfigurationError('secret_read_unavailable');}
   };
   const values=await Promise.all([read(resendReference),databaseReference?read(databaseReference):Promise.resolve(null)]);
   const resolved={NODE_ENV:'production'};for(const name of allowedEnvironment)if(env[name]!==undefined)resolved[name]=env[name];
   resolved.RESEND_API_KEY=secretField(values[0],'RESEND_API_KEY',{raw:true});
   resolved.DATABASE_URL=databaseConnectionString(databaseReference?secretField(values[1],'DATABASE_URL'):env.DATABASE_URL);
   validate(resolved);
   cached=resolved;expiresAt=now()+cacheMs;return resolved;
  })().finally(()=>{pending=null;});
  return {...await pending};
 };
}
export function createLambdaDatabasePool(env){
 const pool=new pg.Pool({connectionString:databaseConnectionString(env.DATABASE_URL),max:1,connectionTimeoutMillis:1500,query_timeout:1500,statement_timeout:1500,idleTimeoutMillis:30000,allowExitOnIdle:true});
 // Never print a PostgreSQL error object: it may include connection details.
 pool.on('error',()=>console.error(JSON.stringify({event:'notification_worker_database_idle_error'})));
 return pool;
}
