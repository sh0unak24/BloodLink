import fs from 'node:fs/promises';
import {createReadStream,createWriteStream} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {deflateSync,inflateSync,createGzip} from 'node:zlib';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {excludedPath} from './package-aws.mjs';

const execute=promisify(execFile);
const project=fileURLToPath(new URL('../',import.meta.url));
export const DEFAULT_BUCKET='bloodlink-artifacts-753974371855';
export const DEFAULT_REGION='ap-southeast-2';
export const DEFAULT_PROFILE='bloodlink-deploy';
const FIXED_CONFIG='[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n\tattributesFile = /dev/null\n\texcludesFile = /dev/null\n\tautocrlf = false\n[protocol]\n\tallow = never\n';
const exactFiles=new Set(['package.json','package-lock.json','next.config.mjs','.gitignore','scripts/build-aws.sh','scripts/package-aws.mjs','scripts/worker.mjs','scripts/manual-aws.mjs','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template','deploy/aws/manual-build-ec2.sh']);
const credentialOverrides=['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_SECURITY_TOKEN','AWS_PROFILE','AWS_DEFAULT_PROFILE','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_ROLE_ARN','AWS_ROLE_SESSION_NAME','AWS_CONTAINER_CREDENTIALS_RELATIVE_URI','AWS_CONTAINER_CREDENTIALS_FULL_URI','AWS_CONTAINER_AUTHORIZATION_TOKEN','AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE','AWS_EC2_METADATA_SERVICE_ENDPOINT','AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE'];
const requiredFiles=[...exactFiles];
function sha(value){if(typeof value!=='string'||!/^[a-f0-9]{40}$/.test(value))throw Error('A full 40-character Git commit SHA is required.');return value;}
function canonical(relative){
 if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||/[\x00-\x1f\x7f]/.test(relative)||relative.split('/').some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.git'))throw Error('Unsafe source path.');
 return relative;
}
export function allowedSourcePath(relative){
 canonical(relative);
 if(excludedPath(relative)||relative.split('/').some(part=>part.toLowerCase().startsWith('.env')||['.aws','.ssh','.npmrc','.netrc','credentials','credentials.json','id_rsa','id_ed25519','node_modules','.next','artifacts'].includes(part.toLowerCase())))return false;
 if(/\.test\.[cm]?[jt]sx?$/.test(relative))return false;
 return exactFiles.has(relative)||/^(?:app|components|lib|public)\//.test(relative);
}
export function sanitizedGitEnvironment(source=process.env){
 const blocked=new Set(credentialOverrides),env={};
 for(const key of Object.keys(source))if(!key.startsWith('GIT_')&&!blocked.has(key)&&!key.startsWith('AWS_ENDPOINT_URL'))env[key]=source[key];
 return {...env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_COUNT:'0',GIT_PAGER:'cat'};
}
async function git(root,args,input){
 const command=['--no-optional-locks','--git-dir='+path.join(root,'.git'),'--work-tree='+root,'-c','safe.directory='+root,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.attributesFile=/dev/null','-c','core.excludesFile=/dev/null','-c','core.autocrlf=false','-c','core.filemode=true','-c','protocol.allow=never',...args];
 if(input===undefined){try{return (await execute('git',command,{cwd:root,env:sanitizedGitEnvironment(),encoding:'buffer',maxBuffer:64*1024*1024})).stdout;}catch{throw Error('A local Git verification command failed. Use a complete, clean checkout; no network Git operations are supported.');}}
 const {spawn}=await import('node:child_process');
 return new Promise((resolve,reject)=>{const child=spawn('git',command,{cwd:root,env:sanitizedGitEnvironment(),stdio:['pipe','pipe','pipe']}),chunks=[];child.stdout.on('data',chunk=>chunks.push(chunk));child.stderr.resume();child.once('error',()=>reject(Error('Git could not be started.')));child.once('close',code=>code===0?resolve(Buffer.concat(chunks)):reject(Error('A local Git index verification command failed.')));child.stdin.end(input);});
}
function objectHash(type,data){return createHash('sha1').update(type+' '+data.length+'\0').update(data).digest('hex');}
function ensureObject(type,data,id){if(objectHash(type,data)!==id)throw Error('A Git object does not match its content hash.');return {type,data};}
async function sourceObject(root,id,type){const data=await git(root,['cat-file',type,sha(id)]);return ensureObject(type,data,id);}
function parseTree(data,prefix=''){
 const entries=[];let offset=0;
 while(offset<data.length){const space=data.indexOf(32,offset),zero=data.indexOf(0,space+1);if(space<offset||zero<space||zero+21>data.length)throw Error('Malformed Git tree object.');
  const mode=data.toString('ascii',offset,space),nameBytes=data.subarray(space+1,zero),name=nameBytes.toString('utf8');
  if(!Buffer.from(name,'utf8').equals(nameBytes)||name.includes('/'))throw Error('Git tree filenames must be valid UTF-8 path components.');
  const relative=canonical(prefix+name),id=data.toString('hex',zero+1,zero+21);offset=zero+21;
  if(!['40000','100644','100755'].includes(mode))throw Error('Source symlinks, submodules and special Git modes are not supported.');
  if(name==='.gitattributes')throw Error('Tracked .gitattributes is unsupported by the filtered source bundle; attributes and external clean filters must not be needed.');
  entries.push({path:relative,mode,id});
 }
 return entries;
}
async function describeCommit(commit,read){
 const objects=new Map(),files=[];
 const current=await read(commit,'commit');objects.set(commit,current);
 const text=current.data.toString('utf8'),rootTree=/^tree ([a-f0-9]{40})\n/.exec(text)?.[1],timestamp=/^committer .* (\d+) [+-]\d{4}$/m.exec(text)?.[1];
 if(!rootTree||!timestamp)throw Error('The source commit has malformed tree or committer metadata.');
 async function walk(id,prefix=''){
  const object=await read(id,'tree');objects.set(id,object);
  for(const entry of parseTree(object.data,prefix)){if(entry.mode==='40000')await walk(entry.id,entry.path+'/');else files.push(entry);}
 }
 await walk(rootTree);files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 for(const name of requiredFiles)if(!files.some(entry=>entry.path===name&&allowedSourcePath(name)))throw Error('Commit the required manual build input before packaging: '+name);
 return {commit,rootTree,sourceDateEpoch:Number(timestamp),files,objects};
}
function manifestFor(description){return {schemaVersion:1,kind:'bloodlink-manual-build-source',gitCommit:description.commit,rootTree:description.rootTree,sourceDateEpoch:description.sourceDateEpoch,files:description.files.filter(entry=>allowedSourcePath(entry.path)).map(({path,mode,id})=>({path,mode,gitBlob:id})),omittedTrackedPaths:description.files.filter(entry=>!allowedSourcePath(entry.path)).map(entry=>entry.path)};}
async function rawWorktreeFile(root,entry){
 let directory=root;for(const component of entry.path.split('/').slice(0,-1)){directory=path.join(directory,component);const info=await fs.lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())throw Error('Source directory symlinks and special files are not supported.');}
 const file=path.join(root,entry.path),info=await fs.lstat(file);
 if(!info.isFile()||info.isSymbolicLink()||(info.mode&0o111? '100755':'100644')!==entry.mode)throw Error('Tracked source file type or executable mode differs from HEAD: '+entry.path);
 const bytes=await fs.readFile(file);if(objectHash('blob',bytes)!==entry.id)throw Error('Tracked source bytes differ from HEAD: '+entry.path);return bytes;
}
async function cleanOriginal(root,description){
 const info=await fs.lstat(path.join(root,'.git'));if(!info.isDirectory()||info.isSymbolicLink())throw Error('Use a regular standalone Git checkout, not a worktree pointer or symlink.');
 const index=(await git(root,['ls-files','--stage','-z'])).toString('utf8').split('\0').filter(Boolean),expected=new Map(description.files.map(file=>[file.path,file]));
 if(index.length!==expected.size)throw Error('The Git index differs from HEAD. Commit or restore staged changes first.');
 for(const line of index){const match=/^(100644|100755) ([a-f0-9]{40}) 0\t(.+)$/.exec(line);const entry=match&&expected.get(match[3]);if(!entry||entry.mode!==match[1]||entry.id!==match[2])throw Error('The Git index differs from HEAD. Commit or restore staged changes first.');}
 const untracked=await git(root,['ls-files','--others','--exclude-per-directory=.gitignore','-z']);if(untracked.length)throw Error('The checkout contains untracked files. Commit or remove them before packaging.');
 // Raw bytes and executable bits are checked independently of index flags,
 // fsmonitor, assume-unchanged, skip-worktree and clean/smudge filters.
 for(const entry of description.files)await rawWorktreeFile(root,entry);
}
async function writeFile(root,relative,bytes,mode=0o644){const destination=path.join(root,relative);await fs.mkdir(path.dirname(destination),{recursive:true,mode:relative.startsWith('.git/')?0o700:0o755});await fs.writeFile(destination,bytes,{mode});await fs.chmod(destination,mode);}
async function writeObject(root,id,object){const header=Buffer.from(object.type+' '+object.data.length+'\0');await writeFile(root,'.git/objects/'+id.slice(0,2)+'/'+id.slice(2),deflateSync(Buffer.concat([header,object.data])),0o400);}
async function snapshotFiles(root){const result=[];async function walk(current,prefix=''){for(const entry of (await fs.readdir(current,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:1)){const relative=prefix?prefix+'/'+entry.name:entry.name;if(entry.isSymbolicLink()||(!entry.isFile()&&!entry.isDirectory()))throw Error('Only regular source files and directories may be archived.');result.push({path:relative,directory:entry.isDirectory()});if(entry.isDirectory())await walk(path.join(current,entry.name),relative);}}await walk(root);return result;}
function tarHeader(name,size,mode,epoch,directory){
 const header=Buffer.alloc(512),nameBytes=Buffer.from(name);let prefix='',base=name;
 if(nameBytes.length>100){const parts=name.split('/');let found=false;for(let i=parts.length-1;i>0;i--){const left=parts.slice(0,i).join('/'),right=parts.slice(i).join('/');if(Buffer.byteLength(left)<=155&&Buffer.byteLength(right)<=100){prefix=left;base=right;found=true;break;}}if(!found)throw Error('A source archive path exceeds the portable USTAR path limit.');}
 function text(value,start,length){const bytes=Buffer.from(value);if(bytes.length>length)throw Error('Source archive header value is too long.');bytes.copy(header,start);}
 function octal(value,start,length){const encoded=Math.trunc(value).toString(8);if(encoded.length>length-1)throw Error('Source archive numeric field is too large.');text(encoded.padStart(length-1,'0')+'\0',start,length);}
 text(base,0,100);octal(mode,100,8);octal(0,108,8);octal(0,116,8);octal(size,124,12);octal(epoch,136,12);header.fill(32,148,156);text(directory?'5':'0',156,1);text('ustar\0',257,6);text('00',263,2);text(prefix,345,155);
 const sum=header.reduce((total,byte)=>total+byte,0);text(sum.toString(8).padStart(6,'0')+'\0 ',148,8);return header;
}
async function createTarGz(root,archive,epoch){
 const entries=await snapshotFiles(root);
 async function* blocks(){for(const entry of entries){const full=path.join(root,entry.path),info=await fs.stat(full),data=entry.directory?Buffer.alloc(0):await fs.readFile(full);yield tarHeader(entry.path,data.length,info.mode&0o777,epoch,entry.directory);if(data.length)yield data;const padding=(512-data.length%512)%512;if(padding)yield Buffer.alloc(padding);}yield Buffer.alloc(1024);}
 await pipeline(Readable.from(blocks()),createGzip({level:9}),createWriteStream(archive,{flags:'wx',mode:0o600}));
}
async function digest(file){const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return hash.digest('hex');}
export async function createSource({sourceDirectory=project,outputDirectory=path.join(project,'.next/manual-source')}={}){
 const root=await fs.realpath(sourceDirectory),gitDirectory=await fs.lstat(path.join(root,'.git'));
 if(!gitDirectory.isDirectory()||gitDirectory.isSymbolicLink())throw Error('Use a regular standalone Git checkout, not a worktree pointer or symlink.');
 const commit=sha((await git(root,['rev-parse','HEAD'])).toString('ascii').trim());
 const description=await describeCommit(commit,(id,type)=>sourceObject(root,id,type));await cleanOriginal(root,description);
 const selected=description.files.filter(entry=>allowedSourcePath(entry.path));let selectedBytes=0;for(const entry of selected)selectedBytes+=(await fs.stat(path.join(root,entry.path))).size;
 const objectBytes=[...description.objects.values()].reduce((total,object)=>total+object.data.length,0);
 // Budget both the working snapshot and compressed loose objects/archive, plus
 // a fixed margin. Checking the full budget on both filesystems also covers
 // the common case where the output and temporary directory share a volume.
 const minimumGiB=(selectedBytes*6+objectBytes*3+256*1024**2)/1024**3;
 await checkDisk({directory:outputDirectory,minimumGiB});await checkDisk({directory:os.tmpdir(),minimumGiB});
 const manifest=manifestFor(description),nonce=randomBytes(12).toString('hex');await fs.mkdir(outputDirectory,{recursive:true,mode:0o700});
 const stage=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-manual-source-'));
 try{
  await fs.mkdir(path.join(stage,'.git/refs'),{recursive:true,mode:0o700});
  await writeFile(stage,'.git/HEAD',commit+'\n',0o600);await writeFile(stage,'.git/shallow',commit+'\n',0o600);await writeFile(stage,'.git/config',FIXED_CONFIG,0o600);
  for(const entry of description.files.filter(entry=>allowedSourcePath(entry.path))){const object=await sourceObject(root,entry.id,'blob');description.objects.set(entry.id,object);await writeFile(stage,entry.path,object.data,entry.mode==='100755'?0o755:0o644);}
  for(const [id,object] of description.objects)await writeObject(stage,id,object);
  await writeFile(stage,'.git/bloodlink-source.json',JSON.stringify(manifest,null,2)+'\n',0o600);
  const basename='bloodlink-source-'+commit+'-'+nonce,archive=path.resolve(outputDirectory,basename+'.tar.gz');
  await createTarGz(stage,archive,description.sourceDateEpoch);
  const checksum=await digest(archive),builderEntry=description.files.find(entry=>entry.path==='deploy/aws/manual-build-ec2.sh'),builder=path.resolve(outputDirectory,basename+'.builder.sh');
  const builderBytes=(await sourceObject(root,builderEntry.id,'blob')).data;await fs.writeFile(builder,builderBytes,{flag:'wx',mode:0o700});
  const metadata={schemaVersion:1,kind:manifest.kind,gitCommit:commit,rootTree:description.rootTree,sourceDateEpoch:description.sourceDateEpoch,nonce,archive:path.basename(archive),sha256:checksum,builder:path.basename(builder),builderSha256:createHash('sha256').update(builderBytes).digest('hex'),selectedFiles:manifest.files.length,omittedTrackedFiles:manifest.omittedTrackedPaths.length,gitObjects:description.objects.size,containsHistory:false,containsIndex:false};
  const checksumFile=archive+'.sha256',metadataFile=path.resolve(outputDirectory,basename+'.metadata.json');
  await fs.writeFile(checksumFile,checksum+'  '+path.basename(archive)+'\n',{flag:'wx',mode:0o600});await fs.writeFile(metadataFile,JSON.stringify(metadata,null,2)+'\n',{flag:'wx',mode:0o600});
  return {metadata,archive,checksumFile,metadataFile,builder};
 }finally{await fs.rm(stage,{recursive:true,force:true});}
}
async function readLoose(root,id,expected){
 const file=path.join(root,'.git/objects',id.slice(0,2),id.slice(2));const info=await fs.lstat(file);if(!info.isFile()||info.isSymbolicLink())throw Error('Git objects must be regular loose files.');
 let inflated;try{inflated=inflateSync(await fs.readFile(file),{maxOutputLength:64*1024*1024});}catch{throw Error('A source Git object cannot be safely decoded.');}
 const zero=inflated.indexOf(0),header=inflated.toString('ascii',0,zero),match=/^(commit|tree|blob) (\d+)$/.exec(header),data=inflated.subarray(zero+1);
 if(zero<0||!match||Number(match[2])!==data.length||match[1]!==expected)throw Error('Malformed source Git object.');return ensureObject(expected,data,id);
}
export async function verifySource({sourceDirectory,commit}){
 sha(commit);const root=await fs.realpath(sourceDirectory);
 const gitDirectory=await fs.lstat(path.join(root,'.git'));if(!gitDirectory.isDirectory()||gitDirectory.isSymbolicLink())throw Error('The minimal Git directory must be a regular directory.');
 for(const [name,expected] of [['HEAD',commit+'\n'],['shallow',commit+'\n'],['config',FIXED_CONFIG]]){const file=path.join(root,'.git',name),info=await fs.lstat(file);if(!info.isFile()||info.isSymbolicLink()||await fs.readFile(file,'utf8')!==expected)throw Error('The minimal Git verification metadata was modified.');}
 const description=await describeCommit(commit,(id,type)=>readLoose(root,id,type)),manifest=manifestFor(description),storedFile=path.join(root,'.git/bloodlink-source.json'),storedInfo=await fs.lstat(storedFile);
 if(!storedInfo.isFile()||storedInfo.isSymbolicLink())throw Error('The source manifest must be a regular file.');
 let stored;try{stored=JSON.parse(await fs.readFile(storedFile,'utf8'));}catch{throw Error('The source manifest is invalid.');}
 if(JSON.stringify(stored)!==JSON.stringify(manifest))throw Error('The source manifest does not match the trusted commit and fixed file policy.');
 for(const entry of description.files.filter(entry=>allowedSourcePath(entry.path))){const object=await readLoose(root,entry.id,'blob');description.objects.set(entry.id,object);await rawWorktreeFile(root,entry);}
 const expectedFiles=new Set(manifest.files.map(entry=>entry.path));for(const name of ['HEAD','shallow','config','bloodlink-source.json'])expectedFiles.add('.git/'+name);
 for(const id of description.objects.keys())expectedFiles.add('.git/objects/'+id.slice(0,2)+'/'+id.slice(2));
 const expectedDirectories=new Set(['.git','.git/objects','.git/refs']);for(const name of expectedFiles){let parent=path.posix.dirname(name);while(parent!=='.'){expectedDirectories.add(parent);parent=path.posix.dirname(parent);}}
 for(const entry of await snapshotFiles(root)){if(entry.directory?!expectedDirectories.has(entry.path):(!expectedFiles.has(entry.path)&&entry.path!=='.git/index'))throw Error('Unexpected file or directory in the filtered source bundle: '+entry.path);}
 // Never trust an uploaded index, its flags, stat cache, or extension data.
 await fs.unlink(path.join(root,'.git/index')).catch(error=>{if(error.code!=='ENOENT')throw error;});
 await git(root,['read-tree',commit]);
 if(manifest.omittedTrackedPaths.length)await git(root,['update-index','--skip-worktree','-z','--stdin'],Buffer.from(manifest.omittedTrackedPaths.join('\0')+'\0'));
 const status=(await git(root,['status','--porcelain','--untracked-files=normal'])).toString('utf8');if(status)throw Error('The reconstructed verification checkout is not clean.');
 return {verified:true,gitCommit:commit,selectedFiles:manifest.files.length,omittedTrackedFiles:manifest.omittedTrackedPaths.length,gitObjects:description.objects.size};
}
export async function checkDisk({directory,minimumGiB=6}){
 const minimum=Number(minimumGiB);if(!Number.isFinite(minimum)||minimum<=0||minimum>1024)throw Error('Minimum free space must be a positive GiB value no greater than 1024.');
 let current=path.resolve(directory);while(true){try{await fs.access(current);break;}catch(error){const parent=path.dirname(current);if(parent===current)throw error;current=parent;}}
 const stats=await fs.statfs(current,{bigint:true}),available=stats.bavail*stats.bsize,required=BigInt(Math.ceil(minimum*1024**3));
 if(available<required)throw Error('Not enough free disk space on the selected build filesystem; at least '+minimum+' GiB is required.');
 return {directory:path.resolve(directory),freeGiB:Math.floor(Number(available)/1024**3*100)/100,minimumGiB:minimum};
}
function awsDestination(bucket,region){if(!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)||!/^ap-southeast-2$/.test(region))throw Error('Use a valid private S3 bucket in ap-southeast-2.');}
export function instanceProfileEnvironment(source=process.env){
 const blocked=new Set(credentialOverrides),env={};
 for(const key of Object.keys(source))if(!blocked.has(key)&&!key.startsWith('AWS_ENDPOINT_URL'))env[key]=source[key];
 return {...env,AWS_SHARED_CREDENTIALS_FILE:'/dev/null',AWS_CONFIG_FILE:'/dev/null',AWS_CREDENTIAL_FILE:'/dev/null',BOTO_CONFIG:'/dev/null',AWS_EC2_METADATA_DISABLED:'false',AWS_EC2_METADATA_V1_DISABLED:'true',AWS_EC2_METADATA_SERVICE_ENDPOINT:'http://169.254.169.254',AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE:'IPv4',AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true',NO_PROXY:source.NO_PROXY?source.NO_PROXY+',169.254.169.254':'169.254.169.254'};
}
export function localProfileEnvironment(source=process.env){
 const blocked=new Set(credentialOverrides),env={};
 for(const key of Object.keys(source))if(!blocked.has(key)&&!key.startsWith('AWS_ENDPOINT_URL'))env[key]=source[key];
 return {...env,AWS_PROFILE:DEFAULT_PROFILE,AWS_DEFAULT_PROFILE:DEFAULT_PROFILE,AWS_REGION:DEFAULT_REGION,AWS_DEFAULT_REGION:DEFAULT_REGION,AWS_EC2_METADATA_DISABLED:'true',AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true',AWS_PAGER:'',AWS_CLI_AUTO_PROMPT:'off',AWS_RETRY_MODE:'standard'};
}
async function aws(args,{instanceProfile=false}={}){
 const env=instanceProfile?instanceProfileEnvironment():localProfileEnvironment();
 try{const result=await execute('aws',[...args,...(instanceProfile?[]:['--profile',DEFAULT_PROFILE]),'--output','json','--no-cli-pager'],{env,encoding:'utf8',maxBuffer:2*1024*1024});return result.stdout.trim()?JSON.parse(result.stdout):{};}catch{throw Error('AWS CLI operation failed ('+args.slice(0,2).join(' ')+'). Check the current profile/session, Sydney Region, bucket versioning and scoped IAM permissions.');}
}
async function versionedBucket(bucket,region,instanceProfile){awsDestination(bucket,region);if((await aws(['s3api','get-bucket-versioning','--bucket',bucket,'--region',region],{instanceProfile})).Status!=='Enabled')throw Error('Enable S3 bucket versioning before uploading immutable artifacts.');}
async function uploadFile(file,key,bucket,region,instanceProfile){const result=await aws(['s3api','put-object','--bucket',bucket,'--region',region,'--key',key,'--body',file,'--if-none-match','*','--checksum-algorithm','SHA256'],{instanceProfile});if(typeof result.VersionId!=='string'||!result.VersionId||result.VersionId==='null')throw Error('S3 did not return a version ID. Existing keys are never overwritten.');return {key,versionId:result.VersionId,sha256:await digest(file)};}
function quote(value){return "'"+String(value).replaceAll("'","'\\''")+"'";}
export function ec2BootstrapCommands({bucket,region,gitCommit,uploaded}){
 const exports=instanceProfileEnvironment({}),lines=['(','  set -Eeuo pipefail','  if (( $# > 1 )) || [[ ${1:-} != "" && ${1:-} != --publish ]]; then echo "Only an optional --publish argument is accepted." >&2; exit 1; fi','  umask 077','  unset '+credentialOverrides.join(' '),'  for variable in ${!AWS_ENDPOINT_URL@}; do unset "$variable"; done'];
 for(const [key,value] of Object.entries(exports))if(key!=='NO_PROXY')lines.push('  export '+key+'='+quote(value));
 lines.push('  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}169.254.169.254"');
 lines.push('  export AWS_PAGER= AWS_CLI_AUTO_PROMPT=off',
  '  BOOTSTRAP_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/bloodlink-bootstrap.XXXXXXXX")"',
  '  trap \'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$BOOTSTRAP_DIRECTORY"\' EXIT',
  `  if ! aws s3api get-object --bucket ${quote(bucket)} --region ${quote(region)} --key ${quote(uploaded.builder.key)} --version-id ${quote(uploaded.builder.versionId)} --no-cli-pager "$BOOTSTRAP_DIRECTORY/manual-build-ec2.sh"; then echo 'Builder download failed; nothing was executed.' >&2; exit 1; fi`,
  `  if ! printf '%s  %s\\n' ${quote(uploaded.builder.sha256)} "$BOOTSTRAP_DIRECTORY/manual-build-ec2.sh" | sha256sum --check -; then echo 'Builder checksum failed; nothing was executed.' >&2; exit 1; fi`,
  `  bash "$BOOTSTRAP_DIRECTORY/manual-build-ec2.sh" --bucket ${quote(bucket)} --region ${quote(region)} --source-key ${quote(uploaded.source.key)} --source-version-id ${quote(uploaded.source.versionId)} --source-sha256 ${quote(uploaded.source.sha256)} --commit ${quote(gitCommit)} "$@"`,')');
 return [lines.join('\n')];
}
export async function saveUploadReceipt(bundle,result){
 const receiptFile=bundle.metadataFile.replace(/\.metadata\.json$/,'.upload.json'),commandsFile=bundle.metadataFile.replace(/\.metadata\.json$/,'.ec2.sh');
 const commands=ec2BootstrapCommands(result),receipt={...result,ec2Commands:commands,receiptFile,commandsFile};
 await fs.writeFile(commandsFile,'#!/usr/bin/env bash\n'+commands.join('\n')+'\n',{flag:'wx',mode:0o700});
 await fs.writeFile(receiptFile,JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600});return receipt;
}
export async function uploadSource(bundle,{bucket=DEFAULT_BUCKET,region=DEFAULT_REGION}={}){
 await versionedBucket(bucket,region,false);const prefix='temporary-sources/'+bundle.metadata.gitCommit+'/'+bundle.metadata.nonce,uploaded={};
 for(const [name,file] of [['source',bundle.archive],['checksum',bundle.checksumFile],['metadata',bundle.metadataFile],['builder',bundle.builder]])uploaded[name]=await uploadFile(file,prefix+'/'+path.basename(file),bucket,region,false);
 return saveUploadReceipt(bundle,{bucket,region,gitCommit:bundle.metadata.gitCommit,uploaded});
}
async function requireInstanceProfile(){
 if(process.platform!=='linux'||process.arch!=='x64'||process.versions.node.split('.')[0]!=='22')throw Error('Release publishing must run on the Linux x64 Node.js 22 EC2 builder.');
 const release=await fs.readFile('/etc/os-release','utf8');if(!/^ID="?amzn"?$/m.test(release)||!/^VERSION_ID="?2023"?$/m.test(release))throw Error('Release publishing requires Amazon Linux 2023.');
 try{const response=await fetch('http://169.254.169.254/latest/api/token',{method:'PUT',headers:{'X-aws-ec2-metadata-token-ttl-seconds':'60'},signal:AbortSignal.timeout(2000)});if(!response.ok)throw Error();const token=await response.text();const role=await fetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/',{headers:{'X-aws-ec2-metadata-token':token},signal:AbortSignal.timeout(2000)});if(!role.ok||!/^[A-Za-z0-9+=,.@_-]+\s*$/.test(await role.text()))throw Error();}catch{throw Error('An EC2 instance profile through IMDSv2 is required; static keys and local profiles are not used.');}
}
export async function publishRelease({directory,commit,bucket=DEFAULT_BUCKET,region=DEFAULT_REGION}){
 sha(commit);const root=await fs.realpath(directory),filename='bloodlink-'+commit+'.tar.gz',archive=path.join(root,filename),checksumFile=archive+'.sha256',metadataFile=path.join(root,'bloodlink-'+commit+'.metadata.json');
 for(const file of [archive,checksumFile,metadataFile]){const info=await fs.lstat(file);if(!info.isFile()||info.isSymbolicLink())throw Error('Release inputs must be regular local files.');}
 const checksum=await digest(archive),recorded=(await fs.readFile(checksumFile,'utf8')).trim();if(recorded!==checksum+'  '+filename)throw Error('The release checksum file does not match the archive.');
 let metadata;try{metadata=JSON.parse(await fs.readFile(metadataFile,'utf8'));}catch{throw Error('Release metadata is invalid.');}
 if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw Error('Release metadata must be one JSON object.');
 const metadataKeys=['schemaVersion','service','gitCommit','artifact','sha256','sourceDateEpoch','platform','architecture','operatingSystem','nodeMajor','builderNodeVersion','builderGlibcVersion','healthPath','workerIncluded','workerEnabledByDefault'].sort();
 if(Object.keys(metadata).sort().join(',')!==metadataKeys.join(',')||metadata.schemaVersion!==1||metadata.service!=='bloodlink'||metadata.healthPath!=='/health'||metadata.workerIncluded!==true||typeof metadata.workerEnabledByDefault!=='boolean'||!Number.isSafeInteger(metadata.sourceDateEpoch)||metadata.sourceDateEpoch<0||metadata.gitCommit!==commit||metadata.artifact!==filename||metadata.sha256!==checksum||metadata.platform!=='linux'||metadata.architecture!=='x64'||metadata.nodeMajor!==22||metadata.operatingSystem!=='Amazon Linux 2023'||!/^22\./.test(metadata.builderNodeVersion||''))throw Error('The release metadata does not match the expected AL2023 Linux x64 Node 22 commit.');
 await requireInstanceProfile();await versionedBucket(bucket,region,true);const uploaded={};
 for(const [name,file] of [['archive',archive],['checksum',checksumFile],['metadata',metadataFile]])uploaded[name]=await uploadFile(file,'releases/'+commit+'/'+path.basename(file),bucket,region,true);
 return {bucket,region,gitCommit:commit,sha256:checksum,uploaded,noInstancesChanged:true};
}
function options(args,allowed){const result={};for(let i=0;i<args.length;i++){const flag=args[i];if(!allowed.has(flag))throw Error('Unknown command option: '+flag);if(flag==='--upload'){if(result[flag])throw Error('Repeated command option.');result[flag]=true;}else{if(result[flag]!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw Error('A command option is missing a value or repeated.');result[flag]=args[++i];}}return result;}
async function main(){const [command,...args]=process.argv.slice(2),commands={
 'create-source':['--output-dir','--upload','--bucket','--region'],
 'verify-source':['--source-dir','--commit'],
 'publish-release':['--directory','--commit','--bucket','--region'],
 'check-disk':['--directory','--min-free-gib'],
};if(!commands[command])throw Error('Use create-source, verify-source, publish-release or check-disk.');const value=options(args,new Set(commands[command]));let result;
 if(command==='create-source'){const bundle=await createSource({outputDirectory:value['--output-dir']?path.resolve(value['--output-dir']):undefined});result=value['--upload']?{local:bundle,...await uploadSource(bundle,{bucket:value['--bucket'],region:value['--region']})}:bundle;}
 else if(command==='verify-source'){if(!value['--source-dir'])throw Error('--source-dir is required.');result=await verifySource({sourceDirectory:value['--source-dir'],commit:value['--commit']});}
 else if(command==='publish-release'){if(!value['--directory'])throw Error('--directory is required.');result=await publishRelease({directory:value['--directory'],commit:value['--commit'],bucket:value['--bucket'],region:value['--region']});}
 else if(command==='check-disk'){if(!value['--directory'])throw Error('--directory is required.');result=await checkDisk({directory:value['--directory'],minimumGiB:value['--min-free-gib']??6});}
 else throw Error('Use create-source, verify-source, publish-release or check-disk.');
 console.log(JSON.stringify(result,null,2));}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{await main();}catch(error){console.error('Manual AWS deployment: '+error.message);process.exitCode=1;}
