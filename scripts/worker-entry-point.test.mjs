import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile,symlink,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';

const execute=promisify(execFile);
const source=await readFile(new URL('./worker.mjs',import.meta.url),'utf8');
const dataUrl=code=>'data:text/javascript;base64,'+Buffer.from(code).toString('base64');

async function runEntryPoint(t,mode){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'bloodlink-worker-entry-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const release=path.join(root,'release'),current=path.join(root,'current');
 await mkdir(path.join(release,'scripts'),{recursive:true});
 const worker=path.join(release,'scripts','worker.mjs');
 await writeFile(worker,source);
 await symlink(release,current,'dir');
 const workerUrl=pathToFileURL(worker).href;
 const linkedWorker=path.join(current,'scripts','worker.mjs');
 const forbidden=name=>`function ${name}(){globalThis.workerEntry.forbidden.push('${name}');throw Error('Unexpected external operation');}`;
 const stubs={
  '../lib/db.mjs':dataUrl(`
   export async function deliver(){globalThis.workerEntry.inApp++;return {rowCount:0};}
   export async function db(){globalThis.workerEntry.database++;return {};}
   export async function claimEmailJobs(){globalThis.workerEntry.claims++;return [];}
   export ${forbidden('isEmailJobCurrent')}
   export ${forbidden('finishEmailJob')}
  `),
  '../lib/resend-email.mjs':dataUrl(`
   export function getEmailConfig(){globalThis.workerEntry.emailConfig++;return {mode:'test'};}
   export ${forbidden('sendDonorAlert')}
  `),
  '../lib/sqs-outbox-publisher.mjs':dataUrl(`
   export function notificationTransport(){return 'direct';}
   export ${forbidden('publishNotificationOutbox')}
  `),
 };
 // Run the actual source under Node's real symlink resolution. Application
 // imports are stubbed before loading; no database/provider module is imported.
 const loader=dataUrl(`
  const stubs=${JSON.stringify(stubs)};
  export async function resolve(specifier,context,next){
   if(context.parentURL===${JSON.stringify(workerUrl)}){
    if(Object.hasOwn(stubs,specifier))return {url:stubs[specifier],shortCircuit:true};
    if(!['node:fs','node:url'].includes(specifier))throw Error('Unexpected worker import');
   }
   return next(specifier,context);
  }
 `);
 const preload=dataUrl(`
  import {register} from 'node:module';
  globalThis.workerEntry={inApp:0,database:0,claims:0,emailConfig:0,timers:[],logs:[],errors:[],forbidden:[]};
  const state=globalThis.workerEntry;
  const signals=['SIGINT','SIGTERM'],before=signals.map(name=>process.listenerCount(name));
  globalThis.setTimeout=(_callback,delay)=>state.timers.push(delay);
  globalThis.clearTimeout=()=>{};
  console.log=(...args)=>state.logs.push(args.join(' '));
  console.error=(...args)=>state.errors.push(args.join(' '));
  process.once('beforeExit',()=>{
   state.signals=signals.map((name,index)=>process.listenerCount(name)-before[index]);
   process.stdout.write(JSON.stringify(state));
  });
  register(${JSON.stringify(loader)},'file:///');
 `);
 let entry=mode==='real-path'?worker:linkedWorker;
 if(!['real-path','directory-symlink'].includes(mode)){
  entry=path.join(root,'importer.mjs');
  const argv=mode==='missing-argv'?'delete process.argv[1];':
   mode==='unresolvable-argv'?`process.argv[1]=${JSON.stringify(path.join(root,'missing.mjs'))};`:'';
  await writeFile(entry,argv+`await import(${JSON.stringify(pathToFileURL(linkedWorker).href)});`);
 }
 const {stdout,stderr}=await execute(process.execPath,['--import',preload,entry],{
  env:{PATH:process.env.PATH||'/usr/bin:/bin'},timeout:10000,maxBuffer:256*1024,
 });
 assert.equal(stderr,'');
 return JSON.parse(stdout);
}

for(const [mode,starts] of [['real-path',1],['directory-symlink',1],['import',0],['missing-argv',0],['unresolvable-argv',0]]){
 test(`worker entry point: ${mode} starts ${starts} worker${starts===1?'':'s'}`,async t=>{
  const result=await runEntryPoint(t,mode);
  assert.equal(result.logs.length,starts,'Worker startup must happen exactly once, or never on import');
  assert.equal(result.inApp,starts);
  assert.equal(result.database,starts);
  assert.equal(result.claims,starts);
  assert.equal(result.emailConfig,starts);
  assert.deepEqual(result.timers,starts?[3000,3000]:[]);
  assert.deepEqual(result.signals,[starts,starts]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.forbidden,[]);
 });
}
