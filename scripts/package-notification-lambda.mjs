import fs from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify,isDeepStrictEqual} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {safeRelative,unexpectedTraceWarnings} from './package-aws.mjs';
import {inspectManualCheckout} from './deploy-aws-manual.mjs';

const execute=promisify(execFile),project=fileURLToPath(new URL('../',import.meta.url));
export const LAMBDA_ENTRY='scripts/lambda-notification-worker.mjs';
const native=/\.(?:node|so(?:\.\d+)*|dylib|dll|exe)$/i;
const required=[LAMBDA_ENTRY,'package.json','node_modules/pg/package.json','node_modules/resend/package.json','node_modules/@aws-sdk/client-secrets-manager/package.json','node_modules/@smithy/node-http-handler/package.json'];
const cleanEnvironment=()=>({PATH:process.env.PATH||'/usr/bin:/bin',...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{}),AWS_EC2_METADATA_DISABLED:'true',RESEND_EMAIL_MODE:'off'});
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceInput=name=>name===LAMBDA_ENTRY||['package.json','package-lock.json'].includes(name)||(/^lib\/.+\.(?:mjs|js|json)$/.test(name)&&!name.endsWith('.test.mjs'));
const gitEnvironment=()=>({...cleanEnvironment(),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'});
async function gitBytes(root,args){return (await execute('git',['--no-optional-locks','--git-dir='+path.join(root,'.git'),'--work-tree='+root,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.allow=never',...args],{cwd:root,env:gitEnvironment(),encoding:'buffer',maxBuffer:32*1024**2,timeout:10_000})).stdout;}
export async function snapshotLambdaSource({root,commit,destination}){
 root=await fs.realpath(root);
 const flags=(await gitBytes(root,['ls-files','-v','-z'])).toString('utf8').split('\0').filter(Boolean);
 if(flags.some(line=>sourceInput(line.slice(2))&&/^[a-zS]/.test(line)))throw Error('Lambda source has assume-unchanged or skip-worktree flags; review and clear them first.');
 const entries=(await gitBytes(root,['ls-tree','-r','-z',commit])).toString('utf8').split('\0').filter(Boolean),selected=[];
 for(const entry of entries){
  const match=/^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry),name=entry.slice(entry.indexOf('\t')+1);
  if(!sourceInput(name))continue;
  if(!match)throw Error('Lambda source inputs must be regular committed files.');
  relativeFile(name);const file=path.join(root,name),info=await fs.lstat(file);
  if(!info.isFile()||info.isSymbolicLink()||!within(root,await fs.realpath(file)))throw Error('Lambda source inputs must be regular files inside the checkout.');
  const bytes=await gitBytes(root,['cat-file','blob',match[2]]);
  if(!bytes.equals(await fs.readFile(file))||(info.mode&0o111?'100755':'100644')!==match[1])throw Error('Lambda source bytes or executable mode differ from the reviewed commit.');
  // Write the verified Git object, never a second read of mutable worktree bytes.
  await fs.mkdir(path.dirname(path.join(destination,name)),{recursive:true,mode:0o700});
  await fs.writeFile(path.join(destination,name),bytes,{flag:'wx',mode:match[1]==='100755'?0o755:0o644});selected.push(name);
 }
 for(const name of [LAMBDA_ENTRY,'package.json','package-lock.json'])if(!selected.includes(name))throw Error('The reviewed commit is missing required Lambda build source: '+name);
 return selected;
}
export async function installLambdaDependencies({directory,cache,runner=execute}){
 const manifest=JSON.parse(await fs.readFile(path.join(directory,'package.json'),'utf8')),lock=JSON.parse(await fs.readFile(path.join(directory,'package-lock.json'),'utf8'));
 if(lock.lockfileVersion!==3||!lock.packages?.['']||!isDeepStrictEqual(lock.packages[''].dependencies||{},manifest.dependencies||{}))throw Error('Lambda dependency lock must match the committed production dependencies.');
 for(const [name,entry] of Object.entries(lock.packages)){
  if(!name)continue;
  let url;try{url=new URL(entry.resolved);}catch{throw Error('Review non-registry Lambda dependency sources before packaging.');}
  if(entry.link||url.protocol!=='https:'||url.hostname!=='registry.npmjs.org'||url.username||url.password||!/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity||''))throw Error('Lambda dependencies must use integrity-pinned HTTPS npm registry packages.');
 }
 const npm=await fs.realpath(path.join(path.dirname(process.execPath),'npm'));
 await fs.mkdir(cache,{recursive:true,mode:0o700});
 const cacheInfo=await fs.lstat(cache);if(!cacheInfo.isDirectory()||cacheInfo.isSymbolicLink())throw Error('Use a private regular Lambda installation cache.');
 const userConfig=path.join(cache,'.npm-user.config'),globalConfig=path.join(cache,'.npm-global.config');
 // npm rejects loading one path twice as both global and user configuration.
 // Distinct empty private files disable both host configurations without that conflict.
 for(const file of [userConfig,globalConfig])await fs.writeFile(file,'',{flag:'wx',mode:0o600});
 await runner(process.execPath,[npm,'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:directory,env:{...cleanEnvironment(),npm_config_userconfig:userConfig,npm_config_globalconfig:globalConfig,npm_config_cache:cache,npm_config_registry:'https://registry.npmjs.org/',npm_config_update_notifier:'false'},timeout:300_000,maxBuffer:2*1024**2});
 return lock;
}
export async function verifyLambdaDependencyVersions({directory,trace,lock}){
 const owners=new Set();
 for(const relative of trace.fileList){
  if(!relative.startsWith('node_modules/'))continue;
  relativeFile(relative);
  const parts=relative.split('/'),start=parts.lastIndexOf('node_modules'),name=parts[start+1];
  if(!name||name==='.'||name==='..'||(name.startsWith('@')&&!parts[start+2]))throw Error('A traced Lambda dependency has no valid package owner.');
  owners.add(parts.slice(0,start+(name.startsWith('@')?3:2)).join('/'));
 }
 for(const owner of owners){
  const entry=lock.packages?.[owner];
  const manifest=JSON.parse(await fs.readFile(path.join(directory,owner,'package.json'),'utf8'));
  if(!entry||entry.link||manifest.version!==entry.version)throw Error('A traced Lambda dependency differs from the committed lockfile.');
 }
}
function relativeFile(value){safeRelative(value);if(value==='.next'||value.startsWith('.next/')||value.endsWith('.test.mjs')||native.test(value))throw Error('Lambda packaging accepts only traced JavaScript runtime files, without native binaries or build output.');return value;}
function within(root,file){const relative=path.relative(root,file);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);}
export async function traceNotificationLambda(sourceDirectory=project){
 const root=await fs.realpath(sourceDirectory),require=createRequire(path.join(root,'package.json')),{nodeFileTrace}=require('next/dist/compiled/@vercel/nft');
 return nodeFileTrace([path.join(root,LAMBDA_ENTRY)],{base:root,processCwd:root,mixedModules:true});
}
export async function auditLambdaTree(directory){
 const root=await fs.realpath(directory),files=[];
 async function walk(current,prefix=''){
  for(const entry of await fs.readdir(current,{withFileTypes:true})){
   const relative=prefix?prefix+'/'+entry.name:entry.name;relativeFile(relative);
   if(entry.isDirectory())await walk(path.join(current,entry.name),relative);
   else if(entry.isFile())files.push(relative);
   else throw Error('Lambda ZIP entries must be regular files and directories.');
  }
 }
 await walk(root);
 for(const name of required)if(!files.includes(name))throw Error('Required Lambda runtime file is missing: '+name);
 const manifest=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
 if(manifest.type!=='module'||manifest.scripts||manifest.devDependencies)throw Error('The Lambda root package must be an ESM runtime manifest without build scripts.');
 return {files:files.sort(),nativeBinaries:0};
}
export async function assembleLambda({sourceDirectory=project,destination,trace=traceNotificationLambda}={}){
 const root=await fs.realpath(sourceDirectory),result=await trace(root);
 if(unexpectedTraceWarnings(result.warnings||[]).length)throw Error('Lambda dependency tracing found unresolved non-optional runtime dependencies.');
 await fs.mkdir(destination,{recursive:true,mode:0o700});
 for(const relative of [...result.fileList].sort()){
  relativeFile(relative);const source=path.join(root,relative),info=await fs.lstat(source),real=await fs.realpath(source);
  if(!within(root,real)||!info.isFile()||info.isSymbolicLink())throw Error('Lambda trace must contain regular files inside the source checkout.');
  await fs.mkdir(path.dirname(path.join(destination,relative)),{recursive:true,mode:0o755});
  await fs.copyFile(source,path.join(destination,relative),fsConstants.COPYFILE_EXCL);await fs.chmod(path.join(destination,relative),0o644);
 }
 await fs.writeFile(path.join(destination,'package.json'),JSON.stringify({name:'bloodlink-notification-worker',version:'1.0.0',private:true,type:'module'})+'\n');
 return auditLambdaTree(destination);
}
export async function smokeLambdaImport(directory){
 const entry=pathToFileURL(path.join(await fs.realpath(directory),LAMBDA_ENTRY)).href;
 // Import only: this must not initialize a DB connection, retrieve a secret,
 // invoke the handler, receive an SQS message or send an email.
 await execute(process.execPath,['--input-type=module','-e',`const module=await import(${JSON.stringify(entry)});if(typeof module.handler!=='function')throw Error('Lambda handler export is missing');`],{env:cleanEnvironment(),timeout:15_000,maxBuffer:64*1024});
}
export async function createLambdaZip({directory,archive,epoch,runner=execute}={}){
 const script=`import datetime,os,pathlib,stat,sys,zipfile
root=pathlib.Path(sys.argv[1]); output=sys.argv[2]; epoch=int(sys.argv[3])
stamp=datetime.datetime.fromtimestamp(max(315532800,min(epoch,4354819198)),datetime.timezone.utc).timetuple()[:6]
with zipfile.ZipFile(output,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as archive:
 for file in sorted(root.rglob('*')):
  if file.is_symlink(): raise SystemExit('Symlinks are not permitted in Lambda ZIP')
  if file.is_dir(): continue
  if not file.is_file(): raise SystemExit('Special files are not permitted in Lambda ZIP')
  info=zipfile.ZipInfo(file.relative_to(root).as_posix(),date_time=stamp)
  info.create_system=3; info.external_attr=(stat.S_IFREG|0o644)<<16; info.compress_type=zipfile.ZIP_DEFLATED
  archive.writestr(info,file.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
with zipfile.ZipFile(output) as archive:
 if archive.testzip() is not None: raise SystemExit('Lambda ZIP integrity verification failed')
`;
 await runner('python3',['-c',script,directory,archive,String(epoch)],{env:cleanEnvironment(),timeout:120_000,maxBuffer:64*1024});
}
export async function packageNotificationLambda({root=project,commit,output,checkCheckout=inspectManualCheckout,trace=traceNotificationLambda,smoke=smokeLambdaImport,install=installLambdaDependencies}={}){
 if(process.versions.node.split('.')[0]!=='22')throw Error('Use Node.js 22 to package the Lambda runtime.');
 if(!/^[a-f0-9]{40}$/.test(commit||''))throw Error('--commit must be the reviewed full lowercase Git SHA.');
 root=await fs.realpath(root);await checkCheckout({root,commit,requireClean:true});
 const filename='bloodlink-notification-worker-'+commit+'.zip';
 output=path.resolve(output||path.join(root,'.next',filename));
 if(path.basename(output)!==filename)throw Error('The ZIP filename must identify the reviewed commit exactly.');
 const parent=path.dirname(output),parentInfo=await fs.lstat(parent);
 if(!parentInfo.isDirectory()||parentInfo.isSymbolicLink())throw Error('Use an existing regular output directory, not a symlink.');
 output=path.join(await fs.realpath(parent),filename);
 const checksum=output+'.sha256',metadata=output.slice(0,-4)+'.metadata.json';
 for(const file of [output,checksum,metadata])try{await fs.lstat(file);throw Error('Immutable Lambda output already exists; nothing will be overwritten.');}catch(error){if(error.code!=='ENOENT')throw error;}
 const epoch=Number((await gitBytes(root,['show','-s','--format=%ct',commit])).toString('utf8').trim());
 if(!Number.isSafeInteger(epoch)||epoch<0)throw Error('The committed source timestamp could not be verified.');
 const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-lambda-package-')),written=[];
 try{
  const verified=path.join(temporary,'source'),stage=path.join(temporary,'runtime');
  await snapshotLambdaSource({root,commit,destination:verified});
  const lock=await install({directory:verified,cache:path.join(temporary,'npm-cache')}),traced=await trace(verified);
  await verifyLambdaDependencyVersions({directory:verified,trace:traced,lock});
  const audit=await assembleLambda({sourceDirectory:verified,destination:stage,trace:async()=>traced});
  await smoke(stage);await checkCheckout({root,commit,requireClean:true});
  const local=path.join(temporary,filename);await createLambdaZip({directory:stage,archive:local,epoch});
  const bytes=await fs.readFile(local),sha256=digest(bytes);
  const details={schemaVersion:1,service:'bloodlink-notification-worker',gitCommit:commit,artifact:filename,sha256,sourceDateEpoch:epoch,runtime:'nodejs22.x',handler:'scripts/lambda-notification-worker.handler',architecture:'x86_64',nativeBinaries:0,files:audit.files.length,dependencyLockSha256:digest(await fs.readFile(path.join(verified,'package-lock.json'))),dependencyInstall:'isolated-npm-ci-ignore-scripts'};
  await fs.writeFile(local+'.sha256',sha256+'  '+filename+'\n',{mode:0o600});await fs.writeFile(local+'.metadata.json',JSON.stringify(details,null,2)+'\n',{mode:0o600});
  await checkCheckout({root,commit,requireClean:true});
  for(const [source,destination] of [[local,output],[local+'.sha256',checksum],[local+'.metadata.json',metadata]]){await fs.copyFile(source,destination,fsConstants.COPYFILE_EXCL);written.push(destination);await fs.chmod(destination,0o600);}
  return {...details,files:{archive:output,checksum,metadata},localBuild:true,noAwsWrites:true};
 }catch(error){for(const file of written)await fs.unlink(file);throw error;}
 finally{await fs.rm(temporary,{recursive:true,force:true});}
}
async function main(){
 const args=process.argv.slice(2),options={};
 if(args.length===1&&args[0]==='--help'){console.log('Node.js 22 local Lambda packaging only. --commit FULL_SHA [--output .next/bloodlink-notification-worker-FULL_SHA.zip]. Requires clean committed source, npm registry access and Python 3. Installs verified locked dependencies in isolation; no AWS commands are executed.');return;}
 for(let index=0;index<args.length;index+=2){const name=args[index];if(!['--commit','--output'].includes(name)||options[name]!==undefined||!args[index+1]||args[index+1].startsWith('--'))throw Error('Use --commit FULL_SHA and optional --output FILE; upload/deploy flags are unsupported.');options[name]=args[index+1];}
 console.log(JSON.stringify(await packageNotificationLambda({commit:options['--commit'],output:options['--output']}),null,2));
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{await main();}catch{console.error('Lambda packaging failed. Check Node.js 22, clean reviewed commit, runtime dependencies, safe output path and Python 3. No AWS operations were performed.');process.exitCode=1;}
