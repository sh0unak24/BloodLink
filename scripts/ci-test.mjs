import {spawn} from 'node:child_process';
import {access,readdir} from 'node:fs/promises';
import {createServer} from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const root=fileURLToPath(new URL('../',import.meta.url));
const startupTimeout=120_000;
const testTimeout=10*60_000;

// The integration fixtures write and delete data. This command deliberately
// accepts only the disposable, locally hosted database used by CI.
export function ciConfiguration(source=process.env){
 let database;
 try{database=new URL(source.DATABASE_URL);}catch{throw Error('Set DATABASE_URL to the disposable local bloodlink_ci database.');}
 if(!['postgres:','postgresql:'].includes(database.protocol)
  ||!['127.0.0.1','localhost','[::1]'].includes(database.hostname)
  ||database.pathname!=='/bloodlink_ci'||database.hash
  ||[...database.searchParams].some(([key,value])=>key!=='sslmode'||value!=='disable')){
  throw Error('CI tests require a loopback PostgreSQL URL for bloodlink_ci, without connection overrides.');
 }
 const rawPort=String(source.CI_PORT??'3000');
 if(!/^\d+$/.test(rawPort)||Number(rawPort)<1||Number(rawPort)>65535)throw Error('CI_PORT must be a port number from 1 to 65535.');
 const port=Number(rawPort),url=`http://127.0.0.1:${port}`;
 return {port,url,env:{...source,DATABASE_URL:database.href,TEST_URL:url,BLOODLINK_APP_URL:url,
  RESEND_EMAIL_MODE:'off',RESEND_API_KEY:'',RESEND_DONOR_ALERT_TEMPLATE_ID:'',RESEND_FROM:'',RESEND_TEST_TO:'',COOKIE_SECURE:'false',NEXT_TELEMETRY_DISABLED:'1'}};
}

function bounded(promise,milliseconds,message){
 let timer;
 return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),milliseconds);})]).finally(()=>clearTimeout(timer));
}
async function availablePort(port){
 const probe=createServer();
 try{
  await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(port,'127.0.0.1',resolve);});
 }catch{throw Error(`CI port ${port} is already in use. Set CI_PORT to an unused port.`);}
 finally{if(probe.listening)await new Promise(resolve=>probe.close(resolve));}
}
function childProcess(args,env){
 const child=spawn(process.execPath,args,{cwd:root,env,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});
 const state={child,ended:false};
 state.done=new Promise(resolve=>{
  child.once('error',()=>{state.ended=true;resolve({code:1,spawnError:true});});
  child.once('close',(code,signal)=>{state.ended=true;resolve({code,signal});});
 });
 child.stdout.pipe(process.stdout,{end:false});child.stderr.pipe(process.stderr,{end:false});
 return state;
}
async function terminate(state){
 if(!state||state.ended)return;
 function signal(value){try{if(process.platform==='win32')state.child.kill(value);else process.kill(-state.child.pid,value);}catch(error){if(error.code!=='ESRCH')throw error;}}
 signal('SIGTERM');
 try{await bounded(state.done,5000,'Child process did not stop.');}catch{signal('SIGKILL');await state.done;}
}
async function waitForApplication(server,url,signal){
 // Check that our process actually bound its port before polling HTTP, rather
 // than accidentally treating an unrelated local application as this server.
 const deadline=Date.now()+startupTimeout;
 let output='';
 const ready=new Promise(resolve=>{server.child.stdout.on('data',chunk=>{output=(output+chunk.toString()).slice(-2048);if(/Ready in\s/.test(output))resolve();});});
 const exited=server.done.then(()=>{throw Error('The CI application server stopped before tests finished.');});
 await bounded(Promise.race([ready,exited]),startupTimeout,'The CI application server did not start in time.');
 while(Date.now()<deadline){
  signal.throwIfAborted();
  if(server.ended)throw Error('The CI application server stopped before tests finished.');
  try{
   const response=await fetch(url+'/api/public',{signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
   if(response.ok){const body=await response.json();if(body.counts)return;}
  }catch{signal.throwIfAborted();}
  await new Promise(resolve=>setTimeout(resolve,250));
 }
 throw Error('The CI application or disposable database did not become ready in time.');
}

export async function runCi(){
 const config=ciConfiguration();
 await access(new URL('../.next/BUILD_ID',import.meta.url)).catch(()=>{throw Error('Build the application with npm run build before running test:ci.');});
 await availablePort(config.port);
 const controller=new AbortController();let interrupted=0,server,tests;
 const interrupt=signal=>{interrupted=signal==='SIGINT'?130:143;controller.abort(Error('CI checks interrupted.'));};
 const onInterrupt=()=>interrupt('SIGINT'),onTerminate=()=>interrupt('SIGTERM');
 process.once('SIGINT',onInterrupt);process.once('SIGTERM',onTerminate);
 const aborted=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true}));
 try{
  server=childProcess(['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(config.port)],{...config.env,NODE_ENV:'production'});
  await Promise.race([waitForApplication(server,config.url,controller.signal),aborted]);
  const files=(await readdir(new URL('./',import.meta.url))).filter(name=>name.endsWith('.test.mjs')).sort().map(name=>'scripts/'+name);
  console.log('Running BloodLink tests against the isolated CI database; email sending is disabled.');
  tests=childProcess(['--test','--test-concurrency=1',...files],{...config.env,NODE_ENV:'test'});
  const result=await bounded(Promise.race([tests.done,server.done.then(()=>{throw Error('The CI application server stopped during testing.');}),aborted]),testTimeout,'BloodLink tests exceeded the 10-minute CI time limit.');
  return result.code===0?0:1;
 }catch(error){if(interrupted)return interrupted;throw error;}
 finally{
  await terminate(tests);await terminate(server);
  controller.abort();
  process.removeListener('SIGINT',onInterrupt);process.removeListener('SIGTERM',onTerminate);
 }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 try{process.exitCode=await runCi();}catch(error){console.error(error.message);process.exitCode=1;}
}
