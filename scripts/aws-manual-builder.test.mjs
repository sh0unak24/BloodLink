import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const builder=path.join(root,'deploy/aws/manual-build-ec2.sh');
const commit='a'.repeat(40);
function shell(code,env={}){
 return spawnSync('bash',['-c','source "$BUILDER_SCRIPT"\n'+code],{cwd:root,encoding:'utf8',timeout:15000,env:{...process.env,BUILDER_SCRIPT:builder,PYTHONDONTWRITEBYTECODE:'1',...env}});
}
async function archive(directory,extra=[]){
 const file=path.join(directory,'source.tar.gz');
 const entries=[{name:'.',type:'dir'},...['scripts/manual-aws.mjs','scripts/build-aws.sh','.git/HEAD','.git/bloodlink-source.json'].map(name=>({name:'./'+name,data:'fixture'})),...extra];
 const code=`import io,json,sys,tarfile\nwith tarfile.open(sys.argv[1],'w:gz') as output:\n for value in json.loads(sys.argv[2]):\n  entry=tarfile.TarInfo(value['name'])\n  if value.get('type')=='dir': entry.type=tarfile.DIRTYPE\n  elif value.get('type')=='symlink': entry.type=tarfile.SYMTYPE; entry.linkname='../outside'\n  elif value.get('type')=='hardlink': entry.type=tarfile.LNKTYPE; entry.linkname='../outside'\n  data=value.get('data','').encode()\n  entry.size=len(data) if entry.isfile() else 0\n  output.addfile(entry,io.BytesIO(data) if entry.isfile() else None)`;
 const result=spawnSync('python3',['-B','-c',code,file,JSON.stringify(entries)],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 return {file,sha256:createHash('sha256').update(await fs.readFile(file)).digest('hex')};
}

const mocks=`
require_platform(){ :; }
check_work_disk(){ printf 'persistent-disk-check\\n' >> "$MOCK_LOG"; }
flock(){ :; }
sha256sum(){
 [[ "$*" == '--check --status' ]] || return 93
 python3 -c 'import hashlib,sys; expected,file=sys.stdin.read().rstrip().split("  ",1); sys.exit(hashlib.sha256(open(file,"rb").read()).hexdigest()!=expected)'
}
aws(){
 [[ -z \${AWS_ACCESS_KEY_ID+x} && -z \${AWS_SECURITY_TOKEN+x} && -z \${AWS_PROFILE+x} && -z \${AWS_ENDPOINT_URL+x} && -z \${AWS_ENDPOINT_URL_S3+x} && "$AWS_SHARED_CREDENTIALS_FILE" == /dev/null && "$AWS_CONFIG_FILE" == /dev/null && "$AWS_EC2_METADATA_SERVICE_ENDPOINT" == http://169.254.169.254 && "$AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE" == IPv4 && "$AWS_IGNORE_CONFIGURED_ENDPOINT_URLS" == true && "$AWS_CLI_AUTO_PROMPT" == off ]] || return 91
 printf 's3-download %s\\n' "$*" >> "$MOCK_LOG"
 local destination=''
 for destination in "$@"; do :; done
 cp "$FIXTURE_ARCHIVE" "$destination"
}
node(){
 printf 'helper %s\\n' "$*" >> "$MOCK_LOG"
 [[ "$2" != verify-source || \${VERIFY_FAIL:-0} == 0 ]] || return 42
}
bash(){
 [[ "$1" == scripts/build-aws.sh && "$TMPDIR" == "$FIXTURE_WORK/tmp" && "$npm_config_cache" == "$FIXTURE_WORK/npm-cache" && "$GITHUB_SHA" == "$FIXTURE_COMMIT" && -z \${NODE_OPTIONS:-} && -z \${GIT_DIR+x} && -z \${GIT_WORK_TREE+x} && -z \${GIT_INDEX_FILE+x} && "$GIT_CONFIG_GLOBAL" == /dev/null && "$GIT_CONFIG_SYSTEM" == /dev/null && "$GIT_NO_REPLACE_OBJECTS" == 1 && "$GIT_NO_LAZY_FETCH" == 1 ]] || return 92
 printf 'build %s TMPDIR=%s CACHE=%s COMMIT=%s\\n' "$*" "$TMPDIR" "$npm_config_cache" "$GITHUB_SHA" >> "$MOCK_LOG"
 mkdir -p "$2"
 printf 'fixture archive' > "$2/bloodlink-$GITHUB_SHA.tar.gz"
}
`;

async function mockedBuild({publish=false,badChecksum=false,verifyFail=false}={}){
 const directory=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-builder-test-')));
 try{
  const source=await archive(directory),work=path.join(directory,'work'),log=path.join(directory,'commands.log');
  const env={FIXTURE_ARCHIVE:source.file,FIXTURE_SOURCE_SHA:badChecksum?'0'.repeat(64):source.sha256,FIXTURE_COMMIT:commit,FIXTURE_WORK:work,MOCK_LOG:log,AWS_ACCESS_KEY_ID:'fixture-static-key',AWS_PROFILE:'fixture-profile',AWS_SECURITY_TOKEN:'fixture-legacy-token',AWS_ENDPOINT_URL:'https://untrusted.invalid',AWS_ENDPOINT_URL_S3:'https://untrusted.invalid',AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'false',AWS_EC2_METADATA_SERVICE_ENDPOINT:'https://untrusted.invalid',AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE:'IPv6',AWS_CLI_AUTO_PROMPT:'on',GIT_DIR:'/untrusted/git',GIT_WORK_TREE:'/untrusted/tree',GIT_INDEX_FILE:'/untrusted/index',GIT_CONFIG_GLOBAL:'/untrusted/config',VERIFY_FAIL:verifyFail?'1':'0'};
  const result=shell(mocks+'\nmain --source-key sources/fixture.tar.gz --source-version-id fixture-version --source-sha256 "$FIXTURE_SOURCE_SHA" --commit "$FIXTURE_COMMIT" --work-dir "$FIXTURE_WORK"'+(publish?' --publish':''),env);
  const calls=await fs.readFile(log,'utf8');
  return {result,calls,work};
 }finally{await fs.rm(directory,{recursive:true,force:true});}
}

test('manual builder requires immutable source identity and leaves upload disabled by default',()=>{
 const result=shell('parse_args --source-key source.tar.gz --source-version-id version --source-sha256 "'+'b'.repeat(64)+'" --commit "'+commit+'"\nprintf "%s %s %s\\n" "$ARTIFACT_BUCKET" "$BUILD_REGION" "$PUBLISH"');
 assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/bloodlink-artifacts-753974371855 ap-southeast-2 0/);
 for(const options of ['--source-key source.tar.gz','--source-version-id null','--unknown-option','--source-sha256 short'])assert.notEqual(shell('parse_args '+options).status,0);
});

test('manual builder rejects memory-backed work storage and enforces the exact 6 GiB free-space boundary',async()=>{
 for(const filesystem of ['tmpfs','ramfs','overlay']){
  const result=shell('findmnt(){ printf "%s" "$FIXTURE_FILESYSTEM"; }\nBUILD_WORK_DIR=/fixture\ncheck_work_disk',{FIXTURE_FILESYSTEM:filesystem});
  assert.notEqual(result.status,0);assert.match(result.stderr,/persistent Linux work volume/);
 }
 const text=await fs.readFile(builder,'utf8'),code=text.split("<<'PY_DISK'\n")[1].split('\nPY_DISK')[0];
 for(const [available,status] of [[6*1024**3,0],[6*1024**3-1,1]]){
  const prefix='import os,sys,types\nos.statvfs=lambda _:types.SimpleNamespace(f_bavail=int(sys.argv[2]),f_frsize=1)\n';
  const result=spawnSync('python3',['-B','-c',prefix+code,'/fixture',String(available)],{encoding:'utf8'});
  assert.equal(result.status,status,result.stderr);
 }
});

test('builder workspaces are private and reject directory or lock symlinks',async()=>{
 const directory=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-workspace-test-')));
 try{
  const work=path.join(directory,'work'),outside=path.join(directory,'outside'),linked=path.join(directory,'linked');
  await fs.mkdir(work,{mode:0o755});await fs.mkdir(outside);await fs.symlink(outside,linked,'dir');
  let result=shell('BUILD_WORK_DIR="$FIXTURE_WORK"\nprepare_work_directory',{FIXTURE_WORK:work});
  assert.equal(result.status,0,result.stderr);assert.equal((await fs.stat(work)).mode&0o777,0o700);
  result=shell('BUILD_WORK_DIR="$FIXTURE_WORK"\nprepare_work_directory',{FIXTURE_WORK:linked});assert.notEqual(result.status,0);assert.match(result.stderr,/must not be a symlink/);
  await fs.writeFile(path.join(outside,'target'),'unchanged');await fs.symlink(path.join(outside,'target'),path.join(work,'.manual-build.lock'));
  result=shell('BUILD_WORK_DIR="$FIXTURE_WORK"\nprepare_work_directory',{FIXTURE_WORK:work});assert.notEqual(result.status,0);assert.match(result.stderr,/lock must be a regular file/);
  assert.equal(await fs.readFile(path.join(outside,'target'),'utf8'),'unchanged');
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('manual builder verifies source before building, confines temp/cache to persistent work, and makes no default uploads',async()=>{
 const {result,calls,work}=await mockedBuild();assert.equal(result.status,0,result.stderr);
 assert.ok(calls.indexOf('verify-source')<calls.indexOf('build scripts/build-aws.sh'));
 assert.match(calls,/s3api get-object.*--version-id fixture-version/);
 assert.ok(calls.includes('TMPDIR='+path.join(work,'tmp')));assert.ok(calls.includes('CACHE='+path.join(work,'npm-cache')));
 assert.doesNotMatch(calls,/publish-release|autoscaling|launch-template|secretsmanager/);
 assert.match(result.stdout,/S3 upload was not requested/);
});

test('manual builder publishes only through the verified helper after explicit opt-in',async()=>{
 const {result,calls}=await mockedBuild({publish:true});assert.equal(result.status,0,result.stderr);
 assert.ok(calls.indexOf('publish-release')>calls.indexOf('build scripts/build-aws.sh'));
 assert.match(calls,/publish-release.*--commit a{40}.*--bucket bloodlink-artifacts-753974371855 --region ap-southeast-2/);
});

test('a source checksum mismatch stops before extraction or execution',async()=>{
 const {result,calls}=await mockedBuild({badChecksum:true});assert.notEqual(result.status,0);assert.match(result.stderr,/SHA-256 verification failed/);
 assert.doesNotMatch(calls,/helper |build scripts|publish-release/);
});

test('a source verification failure stops before npm/build or publishing',async()=>{
 const {result,calls}=await mockedBuild({verifyFail:true});assert.notEqual(result.status,0);assert.match(calls,/verify-source/);
 assert.doesNotMatch(calls,/build scripts|publish-release/);
});

test('safe source extraction permits minimal Git metadata but refuses traversal, links, duplicates and environment files',async()=>{
 for(const extra of [[],[{name:'../outside',data:'x'}],[{name:'./link',type:'symlink'}],[{name:'./hard',type:'hardlink'}],[{name:'./scripts/build-aws.sh',data:'duplicate'}],[{name:'./.env.example',data:'fixture'}],[{name:'./.aws/credentials',data:'fixture'}]]){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-source-test-'));
  try{
   const source=await archive(directory,extra),destination=path.join(directory,'extracted');await fs.mkdir(destination);
   const result=shell('extract_source "$FIXTURE_ARCHIVE" "$FIXTURE_DESTINATION"',{FIXTURE_ARCHIVE:source.file,FIXTURE_DESTINATION:destination});
   assert.equal(result.status,extra.length?1:0,result.stderr);
   await assert.rejects(fs.access(path.join(directory,'outside')));
  }finally{await fs.rm(directory,{recursive:true,force:true});}
 }
});
