import {readFile,writeFile} from 'node:fs/promises';

// Use the application API: no direct database writes and no existing records overwritten.
const datasetPath=process.argv[2];
if(!datasetPath)throw new Error('Usage: node scripts/seed-donors.mjs /absolute/path/to/donors.json [report.json]');
const base=process.env.SEED_URL||'http://127.0.0.1:3000';
const donors=JSON.parse(await readFile(datasetPath,'utf8'));
if(!Array.isArray(donors)||donors.length>100)throw new Error('Expected a donor array with at most 100 records.');
const report={endpoint:base+'/api/auth/signup',created:0,reused:0,failed:0,records:[]};
for(const donor of donors){
 const jar=new Map();
 async function call(path,body){
  const response=await fetch(base+'/api/'+path,{
   method:body===undefined?'GET':'POST',
   headers:{...(jar.size?{cookie:[...jar].map(([k,v])=>`${k}=${v}`).join('; ')}:{}),...(body===undefined?{}:{'Content-Type':'application/json',origin:new URL(base).origin})},
   ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(25000)
  });
  for(const raw of response.headers.getSetCookie()){
   const pair=raw.split(';')[0],i=pair.indexOf('=');jar.set(pair.slice(0,i),pair.slice(i+1));
  }
  const data=await response.json();return {status:response.status,data};
 }
 let accountId,status='failed',error;
 try{
  const result=await call('auth/signup',donor);
  if(result.status===200){accountId=result.data.account.id;status='created';}
  else if(result.status===409){
   // A repeated run may reuse only an account whose credentials and profile match.
   const existing=await call('auth/signin',{email:donor.email,password:donor.password});
   if(existing.status!==200)throw Error('Existing account could not be verified; no data overwritten.');
   accountId=existing.data.account.id;status='reused';
  }else throw Error(`Registration returned ${result.status}: ${result.data.error||'Unknown error'}`);
  const checked=await call('donor/me');
  const profile=checked.data.profile;
  if(checked.status!==200||!profile||['name','phone','blood','city','locality'].some(key=>profile[key]!==donor[key]))throw Error('Registered donor profile did not match the dataset.');
  report[status]++;
 }catch(e){status='failed';error=e.message;report.failed++;}
 finally{try{await call('auth/signout',{});}catch{/* No session tokens are persisted by the script. */}}
 const item={email:donor.email,city:donor.city,locality:donor.locality,blood:donor.blood,status,...(accountId?{accountId}:{}),...(error?{error}:{})};
 report.records.push(item);console.log(`${status}: ${donor.city} / ${donor.blood}`);
}
if(process.argv[3])await writeFile(process.argv[3],JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(`Verified ${report.created+report.reused}/${donors.length}: ${report.created} created, ${report.reused} reused, ${report.failed} failed.`);
if(report.failed)process.exitCode=1;
