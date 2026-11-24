import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {allowedSourcePath,sanitizedGitEnvironment,instanceProfileEnvironment,localProfileEnvironment,createSource,verifySource,checkDisk,publishRelease,uploadSource,ec2BootstrapCommands,saveUploadReceipt} from './manual-aws.mjs';

const execute=promisify(execFile);
async function command(root,args){return (await execute('git',['-c','user.name=Source fixture','-c','user.email=source-fixture@example.test','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd:root,env:sanitizedGitEnvironment(),encoding:'utf8'})).stdout.trim();}
async function put(root,name,contents='fixture\n',mode=0o644){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),contents);await fs.chmod(path.join(root,name),mode);}
async function fixture(run){const root=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-manual-test-'));try{return await run(root);}finally{await fs.rm(root,{recursive:true,force:true});}}
async function repository(directory){
 const root=path.join(directory,'repo');await fs.mkdir(root);await command(root,['init','--template=','--initial-branch=main']);
 for(const name of ['package.json','package-lock.json','next.config.mjs','app/page.js','components/Panel.jsx','lib/db.mjs','scripts/build-aws.sh','scripts/package-aws.mjs','scripts/worker.mjs','scripts/manual-aws.mjs','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template','deploy/aws/manual-build-ec2.sh'])await put(root,name);
 await put(root,'.gitignore','node_modules/\n.next/\n.env*\n!.env.example\n');await put(root,'.env.example','EXCLUDED_ENV_BLOB=unique_env_blob\n');await put(root,'README.md','EXCLUDED_README_BLOB=unique_docs_blob\n');
 await command(root,['add','.']);await command(root,['commit','-m','First source fixture']);const first=await command(root,['rev-parse','HEAD']);
 await put(root,'lib/db.mjs','export const revision = 2;\n');await command(root,['add','lib/db.mjs']);await command(root,['commit','-m','Second source fixture']);
 const commit=await command(root,['rev-parse','HEAD']);return {root,commit,first};
}
async function extract(archive,destination){await fs.mkdir(destination,{recursive:true});await execute('tar',['-xzf',archive,'-C',destination]);}
async function prepare(directory){const repo=await repository(directory),bundle=await createSource({sourceDirectory:repo.root,outputDirectory:path.join(directory,'bundles')}),source=path.join(directory,'extracted');await extract(bundle.archive,source);return {...repo,bundle,source};}
async function objectExists(source,id){try{await fs.access(path.join(source,'.git/objects',id.slice(0,2),id.slice(2)));return true;}catch{return false;}}

test('manual source policy permits only application/build files and rejects nested caches, secrets and tests',()=>{
 for(const name of ['package.json','.gitignore','app/api/route.js','components/Panel.jsx','lib/db.mjs','public/logo.svg','scripts/manual-aws.mjs','deploy/aws/manual-build-ec2.sh'])assert.equal(allowedSourcePath(name),true,name);
 for(const name of ['README.md','.env.example','app/.ENV.production','app/node_modules/private.js','public/.next/cache.js','lib/artifacts/config.json','app/private.test.mjs','.github/workflows/ci.yml','scripts/seed-donors.mjs'])assert.equal(allowedSourcePath(name),false,name);
 for(const name of ['../secret','.git/config','app/../secret','app\\secret'])assert.throws(()=>allowedSourcePath(name));
});

test('source bundles preserve the exact shallow commit and only required tree/selected blob objects',async()=>fixture(async directory=>{
 const {root,commit,first,bundle,source}=await prepare(directory);
 assert.equal(bundle.metadata.gitCommit,commit);assert.equal(await fs.readFile(path.join(source,'.git/HEAD'),'utf8'),commit+'\n');
 for(const name of ['.git/index','.git/hooks','.git/objects/info/alternates','.env.example','README.md','node_modules'])await assert.rejects(fs.access(path.join(source,name)));
 assert.equal(await objectExists(source,first),false,'parent/history commit must not be uploaded');
 for(const filename of ['.env.example','README.md']){const blob=await command(root,['rev-parse',commit+':'+filename]);assert.equal(await objectExists(source,blob),false,'excluded tracked blob must be absent');}
 const verified=await verifySource({sourceDirectory:source,commit});assert.equal(verified.verified,true);
 assert.equal(await command(source,['rev-parse','HEAD']),commit);assert.equal(await command(source,['status','--porcelain']), '');
 assert.equal(await command(source,['rev-list','--count','HEAD']),'1','shallow boundary must stop missing history traversal');
 await assert.rejects(()=>command(source,['config','--local','--get-regexp','remote\\.']),error=>error.code===1&&error.stdout==='');
 assert.equal(await fs.readFile(path.join(source,'lib/db.mjs'),'utf8'),'export const revision = 2;\n');
 assert.equal((await verifySource({sourceDirectory:source,commit})).verified,true,'verification can safely reconstruct an existing index again');
}));

test('create-source rejects tracked edits hidden by assume-unchanged or skip-worktree flags',async()=>fixture(async directory=>{
 const {root}=await repository(directory);
 await command(root,['update-index','--assume-unchanged','lib/db.mjs']);await put(root,'lib/db.mjs','hidden modified source\n');
 await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory:path.join(directory,'out')}),/bytes differ from HEAD/);
 await command(root,['update-index','--no-assume-unchanged','lib/db.mjs']);await command(root,['checkout','--','lib/db.mjs']);await command(root,['update-index','--skip-worktree','lib/db.mjs']);await put(root,'lib/db.mjs','another hidden edit\n');
 await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory:path.join(directory,'out')}),/bytes differ from HEAD/);
}));

test('verification rejects modified files, manifests, executable bits, extra ignored files and Git configuration',async()=>fixture(async directory=>{
 const {source,commit}=await prepare(directory);
 const original=await fs.readFile(path.join(source,'lib/db.mjs'));await put(source,'lib/db.mjs','tampered\n');await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/bytes differ from HEAD/);await fs.writeFile(path.join(source,'lib/db.mjs'),original);
 await fs.chmod(path.join(source,'lib/db.mjs'),0o755);await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/executable mode/);await fs.chmod(path.join(source,'lib/db.mjs'),0o644);
 await put(source,'.env.local','ignored private value');await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/Unexpected file/);await fs.unlink(path.join(source,'.env.local'));
 const manifestFile=path.join(source,'.git/bloodlink-source.json'),originalManifest=await fs.readFile(manifestFile);const manifest=JSON.parse(originalManifest);manifest.omittedTrackedPaths=[];await fs.writeFile(manifestFile,JSON.stringify(manifest));await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/manifest does not match/);await fs.writeFile(manifestFile,originalManifest);
 await fs.appendFile(path.join(source,'.git/config'),'[remote "origin"]\n\turl = https://private.invalid/repo\n');await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/metadata was modified/);
}));

test('verification rejects extra history, excluded blobs, hooks and symlinks before trusting Git metadata',async()=>fixture(async directory=>{
 const {root,source,commit,first}=await prepare(directory);
 const object=path.join(source,'.git/objects',first.slice(0,2),first.slice(2));await fs.mkdir(path.dirname(object),{recursive:true});await fs.copyFile(path.join(root,'.git/objects',first.slice(0,2),first.slice(2)),object);
 await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/Unexpected file|directory/);await fs.unlink(object);await fs.rmdir(path.dirname(object)).catch(()=>{});
 await fs.mkdir(path.join(source,'.git/hooks'));await put(source,'.git/hooks/pre-commit','malicious hook');await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/Unexpected file|directory/);await fs.rm(path.join(source,'.git/hooks'),{recursive:true});
 await fs.rename(path.join(source,'lib'),path.join(directory,'outside-lib'));await fs.symlink(path.join(directory,'outside-lib'),path.join(source,'lib'),'dir');await assert.rejects(()=>verifySource({sourceDirectory:source,commit}),/directory symlinks/);
}));

test('source symlinks and attributes fail closed',async()=>fixture(async directory=>{
 const {root}=await repository(directory);await fs.symlink('page.js',path.join(root,'app/link.js'));await command(root,['add','app/link.js']);await command(root,['commit','-m','Add unsupported source symlink']);await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory:path.join(directory,'out')}),/symlinks, submodules/);
 await command(root,['rm','app/link.js']);await command(root,['commit','-m','Remove source symlink']);await put(root,'.gitattributes','* text=auto\n');await command(root,['add','.gitattributes']);await command(root,['commit','-m','Unsupported attributes']);await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory:path.join(directory,'out')}),/gitattributes is unsupported/);
}));

test('source packaging rejects staged changes, untracked files and gitlinks',async()=>fixture(async directory=>{
 const {root,commit}=await repository(directory),outputDirectory=path.join(directory,'out');
 await put(root,'lib/db.mjs','staged source change\n');await command(root,['add','lib/db.mjs']);
 await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory}),/index differs from HEAD/);
 await command(root,['reset','--hard','HEAD']);await put(root,'untracked.txt','not committed\n');
 await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory}),/untracked files/);await fs.unlink(path.join(root,'untracked.txt'));
 await command(root,['update-index','--add','--cacheinfo','160000,'+commit+',external']);await command(root,['commit','-m','Unsupported gitlink']);
 await assert.rejects(()=>createSource({sourceDirectory:root,outputDirectory}),/symlinks, submodules/);
}));

test('source verification refuses a different trusted commit identity',async()=>fixture(async directory=>{
 const {source,first}=await prepare(directory);
 await assert.rejects(()=>verifySource({sourceDirectory:source,commit:first}),/metadata was modified/);
}));

test('Git and EC2 publishing environments cannot inherit credential or Git routing overrides',()=>{
 const git=sanitizedGitEnvironment({PATH:'/fixture/bin',GIT_DIR:'/private/repo',GIT_INDEX_FILE:'/private/index',GIT_CONFIG_GLOBAL:'/private/config',GIT_ALTERNATE_OBJECT_DIRECTORIES:'/private/objects'});
 assert.equal(git.PATH,'/fixture/bin');assert.equal(git.GIT_DIR,undefined);assert.equal(git.GIT_INDEX_FILE,undefined);assert.equal(git.GIT_ALTERNATE_OBJECT_DIRECTORIES,undefined);assert.equal(git.GIT_CONFIG_GLOBAL,'/dev/null');assert.equal(git.GIT_NO_REPLACE_OBJECTS,'1');
 const aws=instanceProfileEnvironment({PATH:'/fixture/bin',AWS_PROFILE:'private',AWS_ACCESS_KEY_ID:'fixture-key',AWS_SECRET_ACCESS_KEY:'fixture-secret',AWS_WEB_IDENTITY_TOKEN_FILE:'/private/token',AWS_CONTAINER_CREDENTIALS_FULL_URI:'http://attacker.invalid',AWS_ENDPOINT_URL_S3:'https://attacker.invalid',AWS_SHARED_CREDENTIALS_FILE:'/private/creds'});
 for(const name of ['AWS_PROFILE','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_CONTAINER_CREDENTIALS_FULL_URI','AWS_ENDPOINT_URL_S3'])assert.equal(aws[name],undefined,name);
 assert.equal(aws.AWS_SHARED_CREDENTIALS_FILE,'/dev/null');assert.equal(aws.AWS_CONFIG_FILE,'/dev/null');assert.equal(aws.AWS_EC2_METADATA_SERVICE_ENDPOINT,'http://169.254.169.254');assert.equal(aws.AWS_EC2_METADATA_V1_DISABLED,'true');
});

test('source Git, Mac profile and EC2 environments filter credential names before reading their values',()=>{
 const source={PATH:'/fixture/bin'};
 for(const key of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_PROFILE','AWS_ENDPOINT_URL_S3'])Object.defineProperty(source,key,{enumerable:true,get(){assert.fail('Credential/routing override must not be read: '+key);}});
 for(const prepare of [sanitizedGitEnvironment,instanceProfileEnvironment,localProfileEnvironment]){
  const env=prepare(source);assert.equal(env.AWS_ACCESS_KEY_ID,undefined);assert.equal(env.AWS_SECRET_ACCESS_KEY,undefined);assert.equal(env.AWS_SESSION_TOKEN,undefined);assert.equal(env.PATH,'/fixture/bin');
 }
 const env=localProfileEnvironment(source);assert.equal(env.AWS_PROFILE,'bloodlink-deploy');assert.equal(env.AWS_REGION,'ap-southeast-2');
});

test('disk checks validate the selected filesystem and invalid release metadata is rejected without AWS calls',async()=>fixture(async directory=>{
 assert.ok((await checkDisk({directory,minimumGiB:0.000001})).freeGiB>0);for(const minimumGiB of [0,-1,'not-a-number',2048])await assert.rejects(()=>checkDisk({directory,minimumGiB}));
 const commit='a'.repeat(40),archive=path.join(directory,'bloodlink-'+commit+'.tar.gz');await fs.writeFile(archive,'archive');await fs.writeFile(archive+'.sha256','bad checksum');await fs.writeFile(path.join(directory,'bloodlink-'+commit+'.metadata.json'),'{}');await assert.rejects(()=>publishRelease({directory,commit}),/checksum file/);
}));

test('generated EC2 bootstrap is private, instance-profile-only, and never executes a builder after checksum failure',async()=>fixture(async directory=>{
 const bin=path.join(directory,'bin'),marker=path.join(directory,'executed-builder'),awsMarker=path.join(directory,'aws-profile-checked');
 await put(bin,'aws',`#!/usr/bin/env bash\nset -eu\n[[ -z "\${AWS_ACCESS_KEY_ID+x}" && -z "\${AWS_PROFILE+x}" && -z "\${AWS_CONTAINER_CREDENTIALS_FULL_URI+x}" && -z "\${AWS_ENDPOINT_URL_S3+x}" ]]\n[[ "$AWS_CONFIG_FILE" == /dev/null && "$AWS_SHARED_CREDENTIALS_FILE" == /dev/null && "$BOTO_CONFIG" == /dev/null && "$AWS_CREDENTIAL_FILE" == /dev/null && "$AWS_EC2_METADATA_V1_DISABLED" == true ]]\nprintf checked > '${awsMarker}'\noutput="\${@: -1}"\nprintf '#!/usr/bin/env bash\\ntouch "${marker}"\\n' > "$output"\n`,0o755);
 await put(bin,'sha256sum','#!/usr/bin/env bash\nexit 1\n',0o755);
 const [block]=ec2BootstrapCommands({bucket:'fixture-bucket',region:'ap-southeast-2',gitCommit:'a'.repeat(40),uploaded:{builder:{key:'temporary-sources/fixture/builder.sh',versionId:'builder-version',sha256:'b'.repeat(64)},source:{key:'temporary-sources/fixture/source.tar.gz',versionId:'source-version',sha256:'c'.repeat(64)}}});
 assert.match(block,/mktemp -d/);assert.doesNotMatch(block,/\$HOME\/manual-build-ec2/);
 await assert.rejects(()=>execute('bash',['-c',block],{env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,AWS_ACCESS_KEY_ID:'fixture-key',AWS_PROFILE:'fixture-profile',AWS_CONTAINER_CREDENTIALS_FULL_URI:'http://bad.invalid',AWS_ENDPOINT_URL_S3:'https://bad.invalid'}}));
 assert.equal(await fs.readFile(awsMarker,'utf8'),'checked');await assert.rejects(fs.access(marker));
}));

test('successful source receipts retain all trusted versions and a plain executable commands file locally',async()=>fixture(async directory=>{
 const metadataFile=path.join(directory,'fixture.metadata.json'),uploaded={};for(const name of ['source','checksum','metadata','builder'])uploaded[name]={key:'temporary-sources/fixture/'+name,versionId:name+'-version',sha256:'b'.repeat(64)};
 const receipt=await saveUploadReceipt({metadataFile},{bucket:'fixture-bucket',region:'ap-southeast-2',gitCommit:'a'.repeat(40),uploaded});
 const saved=JSON.parse(await fs.readFile(receipt.receiptFile,'utf8'));assert.deepEqual(saved.uploaded,uploaded);assert.equal(saved.gitCommit,'a'.repeat(40));
 const commands=await fs.readFile(receipt.commandsFile,'utf8');assert.ok(commands.startsWith('#!/usr/bin/env bash\n('));assert.match(commands,/builder-version/);assert.match(commands,/source-version/);
 assert.equal((await fs.stat(receipt.receiptFile)).mode&0o777,0o600);assert.equal((await fs.stat(receipt.commandsFile)).mode&0o777,0o700);
 await execute('bash',['-n',receipt.commandsFile]);
}));

test('the generated command block executes only a checksum-verified builder and forwards only the explicit publish flag',async()=>fixture(async directory=>{
 const bin=path.join(directory,'bin'),builder=path.join(directory,'builder.sh'),marker=path.join(directory,'executed-arguments'),download=path.join(directory,'downloaded');
 await put(directory,'builder.sh','#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$EXECUTION_MARKER"\n');
 await put(bin,'aws','#!/usr/bin/env bash\nset -eu\nprintf downloaded > "$DOWNLOAD_MARKER"\ncp "$BUILDER_FIXTURE" "${@: -1}"\n',0o755);
 await put(bin,'sha256sum','#!/usr/bin/env python3\nimport hashlib,pathlib,sys\nexpected,filename=sys.stdin.read().rstrip().split("  ",1)\nsys.exit(hashlib.sha256(pathlib.Path(filename).read_bytes()).hexdigest()!=expected)\n',0o755);
 const checksum=createHash('sha256').update(await fs.readFile(builder)).digest('hex');
 const [block]=ec2BootstrapCommands({bucket:'fixture-bucket',region:'ap-southeast-2',gitCommit:'a'.repeat(40),uploaded:{builder:{key:'temporary-sources/fixture/builder.sh',versionId:'builder-version',sha256:checksum},source:{key:'temporary-sources/fixture/source.tar.gz',versionId:'source-version',sha256:'c'.repeat(64)}}});
 const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,BUILDER_FIXTURE:builder,EXECUTION_MARKER:marker,DOWNLOAD_MARKER:download};
 await execute('bash',['-c',block,'verified-bootstrap','--publish'],{env});
 const args=(await fs.readFile(marker,'utf8')).trim().split('\n');assert.equal(args.at(-1),'--publish');assert.equal(args[args.indexOf('--commit')+1],'a'.repeat(40));
 await fs.unlink(marker);await fs.unlink(download);
 await assert.rejects(()=>execute('bash',['-c',block,'verified-bootstrap','--source-key','other'],{env}),error=>/Only an optional --publish/.test(error.stderr));
 await assert.rejects(fs.access(download));await assert.rejects(fs.access(marker));
}));

test('release publication refuses malformed metadata before requesting instance credentials or AWS access',async()=>fixture(async directory=>{
 const commit='a'.repeat(40),filename='bloodlink-'+commit+'.tar.gz',bytes=Buffer.from('release fixture'),checksum=createHash('sha256').update(bytes).digest('hex');
 await put(directory,filename,bytes);await put(directory,filename+'.sha256',checksum+'  '+filename+'\n');
 const valid={schemaVersion:1,service:'bloodlink',gitCommit:commit,artifact:filename,sha256:checksum,sourceDateEpoch:1700000000,platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:'22.23.4',builderGlibcVersion:'2.34',healthPath:'/health',workerIncluded:true,workerEnabledByDefault:false};
 for(const metadata of [null,[],{...valid,service:'other'},{...valid,gitCommit:'b'.repeat(40)},{...valid,unexpectedSecret:'fixture-value'},{...valid,architecture:'arm64'},{...valid,workerEnabledByDefault:'false'},{...valid,workerEnabledByDefault:1}]){
  await put(directory,'bloodlink-'+commit+'.metadata.json',JSON.stringify(metadata));
  await assert.rejects(()=>publishRelease({directory,commit}),/metadata/);
 }
}));

test('manual CLI rejects options belonging to a different command before taking action',async()=>{
 const helper=new URL('./manual-aws.mjs',import.meta.url).pathname;
 for(const args of [['verify-source','--upload'],['check-disk','--commit','a'.repeat(40)],['publish-release','--output-dir','/tmp/fixture'],['create-source','--min-free-gib','6']])await assert.rejects(()=>execute(process.execPath,[helper,...args]),error=>/Unknown command option/.test(error.stderr));
});

async function fakeS3(directory){
 const bin=path.join(directory,'aws-bin'),log=path.join(directory,'s3-calls.jsonl');
 await put(bin,'aws',`#!/usr/bin/env node
const fs=require('node:fs');const args=process.argv.slice(2);
fs.appendFileSync(process.env.S3_CALL_LOG,JSON.stringify({args,staticKeyPresent:!!process.env.AWS_ACCESS_KEY_ID,profile:process.env.AWS_PROFILE||null,credentialsFile:process.env.AWS_SHARED_CREDENTIALS_FILE||null,metadataEndpoint:process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT||null})+'\\n');
if(args[0]!=='s3api')process.exit(3);
if(args[1]==='get-bucket-versioning')console.log(JSON.stringify({Status:process.env.S3_VERSIONING||'Enabled'}));
else if(args[1]==='put-object'){if(args[args.indexOf('--if-none-match')+1]!=='*')process.exit(4);console.log(JSON.stringify({VersionId:'version-'+args[args.indexOf('--key')+1]}));}
else process.exit(5);
`,0o755);
 return {bin,log};
}

test('source upload uses only versioned conditional temporary-source writes and persists the trusted receipt',async()=>fixture(async directory=>{
 const {root}=await repository(directory),bundle=await createSource({sourceDirectory:root,outputDirectory:path.join(directory,'bundles')}),mock=await fakeS3(directory);
 const saved={PATH:process.env.PATH,S3_CALL_LOG:process.env.S3_CALL_LOG,S3_VERSIONING:process.env.S3_VERSIONING};
 try{
  process.env.PATH=mock.bin+path.delimiter+saved.PATH;process.env.S3_CALL_LOG=mock.log;process.env.S3_VERSIONING='Suspended';
  await assert.rejects(()=>uploadSource(bundle),/versioning/);
  let calls=(await fs.readFile(mock.log,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(calls.length,1);assert.equal(calls[0].args[1],'get-bucket-versioning');
  await fs.writeFile(mock.log,'');process.env.S3_VERSIONING='Enabled';const receipt=await uploadSource(bundle);
  calls=(await fs.readFile(mock.log,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(calls.length,5);
  for(const {args} of calls){assert.equal(args[args.indexOf('--bucket')+1],'bloodlink-artifacts-753974371855');assert.equal(args[args.indexOf('--region')+1],'ap-southeast-2');}
  for(const {args} of calls.slice(1)){assert.equal(args[1],'put-object');assert.ok(args[args.indexOf('--key')+1].startsWith('temporary-sources/'+bundle.metadata.gitCommit+'/'));assert.equal(args[args.indexOf('--if-none-match')+1],'*');assert.equal(args[args.indexOf('--checksum-algorithm')+1],'SHA256');}
  assert.ok(receipt.uploaded.source.versionId.startsWith('version-temporary-sources/'));assert.equal(receipt.uploaded.source.sha256,bundle.metadata.sha256);await fs.access(receipt.commandsFile);await fs.access(receipt.receiptFile);
 }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
}));

test('release publishing accepts legacy and automatic-worker metadata with only mocked EC2 conditional writes',async()=>fixture(async directory=>{
 const commit='a'.repeat(40),filename='bloodlink-'+commit+'.tar.gz',content=Buffer.from('release fixture'),checksum=createHash('sha256').update(content).digest('hex'),mock=await fakeS3(directory);
 await put(directory,filename,content);await put(directory,filename+'.sha256',checksum+'  '+filename+'\n');
 const metadata={schemaVersion:1,service:'bloodlink',gitCommit:commit,artifact:filename,sha256:checksum,sourceDateEpoch:1700000000,platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:'22.23.4',builderGlibcVersion:'2.34',healthPath:'/health',workerIncluded:true};
 // Isolated process: simulate only the platform/metadata service and AWS CLI.
 // Neither real instance metadata nor AWS is contacted by this test.
 const code=`import fs from 'node:fs/promises';const read=fs.readFile.bind(fs);fs.readFile=async(file,...args)=>file==='/etc/os-release'?'ID="amzn"\\nVERSION_ID="2023"\\n':read(file,...args);Object.defineProperty(process,'platform',{value:'linux'});Object.defineProperty(process,'arch',{value:'x64'});Object.defineProperty(process.versions,'node',{value:'22.23.4'});globalThis.fetch=async url=>{if(url==='http://169.254.169.254/latest/api/token')return new Response('fixture-token');if(url==='http://169.254.169.254/latest/meta-data/iam/security-credentials/')return new Response('fixture-build-role');throw Error('Unexpected network call');};const {publishRelease}=await import(process.argv[1]);console.log(JSON.stringify(await publishRelease({directory:process.argv[2],commit:process.argv[3]})));`;
 for(const workerEnabledByDefault of [false,true]){
 await fs.writeFile(mock.log,'');
 await put(directory,'bloodlink-'+commit+'.metadata.json',JSON.stringify({...metadata,workerEnabledByDefault}));
 const result=await execute(process.execPath,['--input-type=module','-e',code,new URL('./manual-aws.mjs',import.meta.url).href,directory,commit],{env:{...process.env,PATH:mock.bin+path.delimiter+process.env.PATH,S3_CALL_LOG:mock.log,S3_VERSIONING:'Enabled',AWS_ACCESS_KEY_ID:'fixture-static-key',AWS_SECRET_ACCESS_KEY:'fixture-static-secret',AWS_PROFILE:'fixture-profile'}});
 const receipt=JSON.parse(result.stdout),calls=(await fs.readFile(mock.log,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(calls.length,4);assert.equal(receipt.sha256,checksum);assert.equal(receipt.noInstancesChanged,true);
 for(const call of calls){assert.equal(call.staticKeyPresent,false);assert.equal(call.profile,null);assert.equal(call.credentialsFile,'/dev/null');assert.equal(call.metadataEndpoint,'http://169.254.169.254');}
 for(const {args} of calls.slice(1)){assert.equal(args[1],'put-object');assert.ok(args[args.indexOf('--key')+1].startsWith('releases/'+commit+'/'));assert.equal(args[args.indexOf('--if-none-match')+1],'*');}
 assert.equal(receipt.uploaded.archive.key,'releases/'+commit+'/'+filename);assert.ok(receipt.uploaded.archive.versionId);assert.equal(receipt.uploaded.archive.sha256,checksum);
 }
}));
