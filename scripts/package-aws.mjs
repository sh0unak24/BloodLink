import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const blockedNames=new Set(['.git','.github','.aws','.ssh','.npmrc','.netrc','.DS_Store','.data','credentials','credentials.json','id_rsa','id_ed25519']);
const skippedBuildNames=new Set(['node_modules','.next','artifacts']);
const optionalWorkerModules=new Set(['@react-email/render','pg-native','cloudflare:sockets']);
export function excludedPath(relative){
 const pieces=relative.split('/');
 return pieces.some(name=>blockedNames.has(name)||name.startsWith('.env')||/\.(?:pem|key|p12|pfx)$/i.test(name));
}
export function safeRelative(relative){
 if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||/[\x00-\x1f\x7f]/.test(relative)||relative.split('/').some(part=>part==='..'||part==='.'||!part))throw Error('Unsafe artifact path: '+JSON.stringify(typeof relative==='string'?relative.slice(0,300):relative));
 if(excludedPath(relative))throw Error('Private configuration or credentials cannot enter the artifact.');
 return relative;
}
function inside(root,file){const relative=path.relative(root,file);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));}
async function exists(file){try{await fs.access(file);return true;}catch{return false;}}
// Only regular files/directories are emitted. Symlinks may refer to files inside
// their own trusted source tree and are dereferenced; escaping links are refused.
async function copySafe(source,destination,{root,relative='',filter=()=>true,parents=new Set(),rejectPrivate=false}={}){
 if(relative&&excludedPath(relative)){if(rejectPrivate)throw Error('Private configuration was unexpectedly traced into the standalone runtime.');return;}
 if(relative&&!filter(relative))return;
 if(relative)safeRelative(relative);
 const info=await fs.lstat(source),real=await fs.realpath(source);
 if(!inside(root,real))throw Error('A build input symlink escapes its source tree.');
 const actual=info.isSymbolicLink()?await fs.stat(source):info;
 if(actual.isDirectory()){
  if(parents.has(real))throw Error('A build input symlink creates a directory cycle.');
  const next=new Set(parents);next.add(real);await fs.mkdir(destination,{recursive:true,mode:0o755});
  for(const entry of (await fs.readdir(source)).sort())await copySafe(path.join(source,entry),path.join(destination,entry),{root,relative:relative?relative+'/'+entry:entry,filter,parents:next,rejectPrivate});
 }else if(actual.isFile()){
  await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o755});
  await fs.copyFile(source,destination);await fs.chmod(destination,actual.mode&0o111?0o755:0o644);
 }else throw Error('Special files are not permitted in the deployment artifact.');
}
export async function stageBuildSources(source,destination){
 source=await fs.realpath(source);await fs.mkdir(destination,{recursive:true,mode:0o700});
 for(const name of ['package.json','package-lock.json','next.config.mjs','app','components','lib','public']){
  if(!await exists(path.join(source,name))){if(name==='public')continue;throw Error('A required application build input is missing: '+name);}
  await copySafe(path.join(source,name),path.join(destination,name),{root:source,relative:name,filter:relative=>!relative.split('/').some(part=>skippedBuildNames.has(part))&&!/\.test\.[cm]?[jt]sx?$/.test(relative)});
 }
 for(const relative of ['scripts/worker.mjs','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template']){
  if(!await exists(path.join(source,relative)))throw Error('A required runtime deployment helper is missing: '+relative);
  await copySafe(path.join(source,relative),path.join(destination,relative),{root:source,relative});
 }
}
export function unexpectedTraceWarnings(warnings){
 return [...warnings].filter(error=>{const module=/Failed to resolve dependency "([^"]+)"/.exec(error.message)?.[1];return !optionalWorkerModules.has(module);});
}
export async function traceWorker(source){
 source=await fs.realpath(source);
 const require=createRequire(path.join(source,'package.json'));
 const {nodeFileTrace}=require('next/dist/compiled/@vercel/nft');
 // NFT resolves entrypoints against process.cwd(), not base/processCwd.
 // Assembly runs from the checkout while source is the sanitized build tree.
 return nodeFileTrace([path.join(source,'scripts/worker.mjs')],{base:source,processCwd:source,mixedModules:true});
}
export async function assembleRuntime(source,destination){
 source=await fs.realpath(source);const standalone=path.join(source,'.next/standalone');
 if(!await exists(path.join(standalone,'server.js')))throw Error('Next.js standalone output is missing. Enable output: standalone and build first.');
 await copySafe(standalone,destination,{root:source,rejectPrivate:true,filter:relative=>!relative.split('/').includes('.bin')&&relative!=='.next/cache'&&!relative.startsWith('.next/cache/')&&!relative.endsWith('.nft.json')&&relative!=='trace'&&relative!=='.next/trace'});
 await copySafe(path.join(source,'.next/static'),path.join(destination,'.next/static'),{root:source,relative:'.next/static'});
 if(await exists(path.join(source,'public')))await copySafe(path.join(source,'public'),path.join(destination,'public'),{root:source,relative:'public'});
 const trace=await traceWorker(source);
 if(unexpectedTraceWarnings(trace.warnings).length)throw Error('Worker dependency tracing found unresolved non-optional runtime dependencies.');
 for(const relative of [...trace.fileList].sort()){
  safeRelative(relative);
  await copySafe(path.join(source,relative),path.join(destination,relative),{root:source,relative});
 }
 for(const relative of ['deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template'])await copySafe(path.join(source,relative),path.join(destination,relative),{root:source,relative});
 const packageFile=path.join(destination,'package.json'),manifest=JSON.parse(await fs.readFile(packageFile,'utf8'));
 delete manifest.scripts;delete manifest.devDependencies;delete manifest.devEngines;
 await fs.writeFile(packageFile,JSON.stringify(manifest,null,2)+'\n');
 await auditRuntime(destination);
}
export async function auditRuntime(directory){
 const root=await fs.realpath(directory);let files=0;
 async function walk(current,relative=''){
  for(const entry of await fs.readdir(current,{withFileTypes:true})){
   const name=relative?relative+'/'+entry.name:entry.name;safeRelative(name);
   if(entry.isDirectory()){await walk(path.join(current,entry.name),name);continue;}
   if(!entry.isFile())throw Error('The archive must contain regular files and directories only.');
   if(name.endsWith('.nft.json')||name.startsWith('.next/cache/')||name==='.next/trace')throw Error('Build traces or caches cannot enter the artifact.');
   if(/\.(?:node|so)(?:\.\d+)*$/.test(name)){
    const handle=await fs.open(path.join(current,entry.name),'r');const header=Buffer.alloc(20);try{await handle.read(header,0,20,0);}finally{await handle.close();}
    if(header.toString('hex',0,4)!=='7f454c46'||header[4]!==2||header[5]!==1||header.readUInt16LE(18)!==62)throw Error('Native runtime dependencies must be Linux x86-64 ELF binaries.');
   }
   files++;
  }
 }
 await walk(root);
 for(const required of ['server.js','package.json','.next/BUILD_ID','.next/static','scripts/worker.mjs','lib/db.mjs','node_modules/pg/package.json','node_modules/resend/package.json','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template'])if(!await exists(path.join(root,required)))throw Error('Required runtime content is missing: '+required);
 return {files};
}
export async function smokeRuntime(directory){
 const root=await fs.realpath(directory),probe=createServer();
 await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(0,'127.0.0.1',resolve);});
 const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
 const server=spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'production',HOSTNAME:'127.0.0.1',PORT:String(port),DATABASE_URL:'postgresql://build:build@127.0.0.1:9/bloodlink_build',RESEND_EMAIL_MODE:'off',RESEND_API_KEY:'',RESEND_DONOR_ALERT_TEMPLATE_ID:'',RESEND_FROM:'',RESEND_TEST_TO:'',RESEND_LOCAL_TEST_RECIPIENTS:'',COOKIE_SECURE:'true',NEXT_TELEMETRY_DISABLED:'1'}});
 let exited=false,spawnError=false;
 const done=new Promise(resolve=>{server.once('error',()=>{spawnError=true;resolve();});server.once('close',()=>{exited=true;resolve();});});
 // Keep only a bounded diagnostic tail; build/runtime credentials are absent.
 let output='';for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{output=(output+chunk.toString()).slice(-3000);});
 try{
  const deadline=Date.now()+30_000;let healthy=false;
  while(Date.now()<deadline){
   if(exited||spawnError)throw Error('Packaged server exited before becoming healthy. '+output);
   try{const response=await fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(1000)});if(response.status===200){const body=await response.json();if(body.status==='ok'&&body.service==='bloodlink'){healthy=true;break;}}}catch{}
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  if(!healthy)throw Error('The packaged server did not return the expected /health response. '+output);
  async function firstStatic(current,relative=''){
   for(const entry of (await fs.readdir(current,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){const name=relative?relative+'/'+entry.name:entry.name;if(entry.isDirectory()){const found=await firstStatic(path.join(current,entry.name),name);if(found)return found;}else if(entry.isFile()&&entry.name.endsWith('.js'))return name;}
  }
  const asset=await firstStatic(path.join(root,'.next/static'));if(!asset)throw Error('The artifact has no JavaScript static asset.');
  const response=await fetch(`http://127.0.0.1:${port}/_next/static/${asset.split('/').map(encodeURIComponent).join('/')}`,{signal:AbortSignal.timeout(3000)});
  if(response.status!==200||(await response.arrayBuffer()).byteLength===0)throw Error('The packaged server could not serve its static assets.');
  return {health:200,staticAsset:200};
 }finally{
  if(!exited&&!spawnError){server.kill('SIGTERM');const timeout=setTimeout(()=>server.kill('SIGKILL'),5000);try{await done;}finally{clearTimeout(timeout);}}
 }
}
async function sha256(file){const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return hash.digest('hex');}
export async function writeMetadata(archive,sha,epoch){
 if(!/^[a-f0-9]{40}$/.test(sha)||!/^\d+$/.test(String(epoch)))throw Error('A full Git commit SHA and SOURCE_DATE_EPOCH are required.');
 const checksum=await sha256(archive),filename=path.basename(archive),report=process.report.getReport().header;
 const metadata={schemaVersion:1,service:'bloodlink',gitCommit:sha,artifact:filename,sha256:checksum,sourceDateEpoch:Number(epoch),platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:process.versions.node,builderGlibcVersion:report.glibcVersionRuntime||null,healthPath:'/health',workerIncluded:true,workerEnabledByDefault:true};
 await fs.writeFile(archive+'.sha256',checksum+'  '+filename+'\n');
 await fs.writeFile(path.join(path.dirname(archive),'bloodlink-'+sha+'.metadata.json'),JSON.stringify(metadata,null,2)+'\n');
 return metadata;
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 try{
  const [command,...args]=process.argv.slice(2);
  if(command==='stage')await stageBuildSources(...args);
  else if(command==='assemble')await assembleRuntime(...args);
  else if(command==='audit')console.log(JSON.stringify(await auditRuntime(...args)));
  else if(command==='smoke')console.log(JSON.stringify(await smokeRuntime(...args)));
  else if(command==='metadata')console.log(JSON.stringify(await writeMetadata(...args)));
  else throw Error('Use stage, assemble, audit, smoke or metadata.');
 }catch(error){console.error('AWS artifact: '+error.message);process.exitCode=1;}
}
