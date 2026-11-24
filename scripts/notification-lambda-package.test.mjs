import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {LAMBDA_ENTRY,traceNotificationLambda,assembleLambda,auditLambdaTree,smokeLambdaImport,createLambdaZip,packageNotificationLambda,snapshotLambdaSource,installLambdaDependencies,verifyLambdaDependencyVersions} from './package-notification-lambda.mjs';

const execute=promisify(execFile),required=[LAMBDA_ENTRY,'package.json','node_modules/pg/package.json','node_modules/resend/package.json','node_modules/@aws-sdk/client-secrets-manager/package.json','node_modules/@smithy/node-http-handler/package.json'];
async function fixture(run){const root=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-lambda-test-'));try{return await run(root);}finally{await fs.rm(root,{recursive:true,force:true});}}
async function put(root,name,value='{}'){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),value);}
async function source(root){for(const name of required)await put(root,name,name===LAMBDA_ENTRY?'export async function handler(){throw Error("The packaging check must never invoke a handler");}\n':'{}');}
const traceFixture=async()=>({fileList:new Set(required),warnings:[]});
async function repository(input){
 await source(input);
 const dependencies={pg:'1.0.0',resend:'1.0.0','@aws-sdk/client-secrets-manager':'1.0.0','@smithy/node-http-handler':'1.0.0'};
 await put(input,'package.json',JSON.stringify({name:'lambda-fixture',version:'1.0.0',type:'module',dependencies}));
 const packages={'':{name:'lambda-fixture',version:'1.0.0',dependencies}};
 for(const name of Object.keys(dependencies))packages['node_modules/'+name]={version:'1.0.0',resolved:'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz',integrity:'sha512-Zml4dHVyZQ=='};
 await put(input,'package-lock.json',JSON.stringify({name:'lambda-fixture',version:'1.0.0',lockfileVersion:3,packages}));
 await put(input,'.gitignore','node_modules/\n');
 const git=async args=>execute('git',['--no-optional-locks','-c','core.hooksPath=/dev/null',...args],{cwd:input});
 await git(['init']);await git(['add','--',LAMBDA_ENTRY,'package.json','package-lock.json','.gitignore']);await git(['-c','user.name=Lambda Fixture','-c','user.email=lambda-fixture@example.invalid','-c','commit.gpgsign=false','commit','-m','Fixture runtime']);
 return {git,commit:(await git(['rev-parse','HEAD'])).stdout.trim()};
}
async function installFixture({directory}){
 await assert.rejects(()=>fs.access(path.join(directory,'node_modules')),'Host dependencies must not be copied into the build snapshot');
 const lock=JSON.parse(await fs.readFile(path.join(directory,'package-lock.json'),'utf8'));
 for(const [name,entry] of Object.entries(lock.packages))if(name)await put(directory,name+'/package.json',JSON.stringify({version:entry.version}));
 return lock;
}

test('Lambda staging copies traced runtime only, creates ESM manifest, and imports without invoking the handler',()=>fixture(async root=>{
 const input=path.join(root,'source'),stage=path.join(root,'stage');await source(input);await put(input,'.env.local','PRIVATE_DO_NOT_INCLUDE');await put(input,'node_modules/unrelated/private.txt','untraced');
 const audit=await assembleLambda({sourceDirectory:input,destination:stage,trace:traceFixture});
 assert.equal(audit.nativeBinaries,0);assert.equal(audit.files.length,required.length);await smokeLambdaImport(stage);
 for(const name of ['.env.local','node_modules/unrelated/private.txt'])await assert.rejects(()=>fs.access(path.join(stage,name)));
 const manifest=JSON.parse(await fs.readFile(path.join(stage,'package.json'),'utf8'));assert.equal(manifest.type,'module');assert.equal(manifest.scripts,undefined);
}));

test('Lambda staging fails closed on unknown dependencies, private files, caches, links and native binaries',()=>fixture(async root=>{
 const input=path.join(root,'source');await source(input);
 await assert.rejects(()=>assembleLambda({sourceDirectory:input,destination:path.join(root,'warnings'),trace:async()=>({fileList:new Set(required),warnings:[Error('Failed to resolve dependency "unreviewed-runtime-package"')]})}),/unresolved/);
 for(const name of ['.env.local','.aws/config','.next/cache/file','node_modules/native/binding.node','node_modules/native/lib.so','../outside']){
  await assert.rejects(()=>assembleLambda({sourceDirectory:input,destination:path.join(root,'invalid'),trace:async()=>({fileList:new Set([...required,name]),warnings:[]})}));
 }
 await put(root,'outside.js','private');await fs.symlink(path.join(root,'outside.js'),path.join(input,'outside.js'));
 await assert.rejects(()=>assembleLambda({sourceDirectory:input,destination:path.join(root,'linked'),trace:async()=>({fileList:new Set([...required,'outside.js']),warnings:[]})}),/regular files inside/);
}));

test('Lambda runtime audit requires all handler/SDK manifests and rejects unexpected special files',()=>fixture(async root=>{
 const input=path.join(root,'source'),stage=path.join(root,'stage');await source(input);await assembleLambda({sourceDirectory:input,destination:stage,trace:traceFixture});
 await fs.unlink(path.join(stage,'node_modules/pg/package.json'));await assert.rejects(()=>auditLambdaTree(stage),/Required Lambda runtime file/);
 await put(stage,'node_modules/pg/package.json');await fs.symlink('package.json',path.join(stage,'link'));await assert.rejects(()=>auditLambdaTree(stage),/regular files/);
}));

test('Lambda ZIP is deterministic, self-contained, integrity checked and cannot overwrite existing output',()=>fixture(async root=>{
 const input=path.join(root,'source'),stage=path.join(root,'stage');await source(input);await assembleLambda({sourceDirectory:input,destination:stage,trace:traceFixture});
 const first=path.join(root,'first.zip'),second=path.join(root,'second.zip');
 await createLambdaZip({directory:stage,archive:first,epoch:1700000000});await createLambdaZip({directory:stage,archive:second,epoch:1700000000});
 assert.deepEqual(await fs.readFile(first),await fs.readFile(second));
 const {stdout}=await execute('python3',['-c','import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(z.namelist()))',first]);assert.deepEqual(JSON.parse(stdout).sort(),[...required].sort());
 await assert.rejects(()=>createLambdaZip({directory:stage,archive:first,epoch:1700000000}));
}));

test('Lambda release packaging requires a clean commit and emits only immutable ZIP/checksum/metadata',()=>fixture(async root=>{
 const input=path.join(root,'source'),output=path.join(root,'output');const {commit}=await repository(input);await fs.mkdir(output);
 const archive=path.join(output,'bloodlink-notification-worker-'+commit+'.zip');
 const built=await packageNotificationLambda({root:input,commit,output:archive,trace:traceFixture,install:installFixture});
 assert.equal(built.noAwsWrites,true);assert.equal(built.runtime,'nodejs22.x');assert.equal(built.handler,'scripts/lambda-notification-worker.handler');assert.equal(built.gitCommit,commit);
 const digest=createHash('sha256').update(await fs.readFile(archive)).digest('hex');assert.equal(built.sha256,digest);assert.equal(await fs.readFile(archive+'.sha256','utf8'),digest+'  '+path.basename(archive)+'\n');
 assert.equal(JSON.parse(await fs.readFile(built.files.metadata,'utf8')).sha256,digest);assert.equal((await fs.readdir(output)).length,3);
 await assert.rejects(()=>packageNotificationLambda({root:input,commit,output:archive,trace:traceFixture,install:installFixture}),/already exists/);
 await put(input,LAMBDA_ENTRY,'export const handler=()=>"modified";');
 await assert.rejects(()=>packageNotificationLambda({root:input,commit,output:archive,trace:traceFixture,install:installFixture}),/clean committed checkout/);
}));

test('Lambda committed-source verification refuses hidden index flags and raw byte edits',()=>fixture(async root=>{
 for(const flag of ['--assume-unchanged','--skip-worktree']){
  const input=path.join(root,flag.slice(2)),{git,commit}=await repository(input);
  await git(['update-index',flag,LAMBDA_ENTRY]);await put(input,LAMBDA_ENTRY,'export const handler=()=>"hidden modified source";');
  assert.equal((await git(['status','--porcelain'])).stdout.trim(),'');
  await assert.rejects(()=>snapshotLambdaSource({root:input,commit,destination:path.join(root,'snapshot-'+flag.slice(2))}),/assume-unchanged or skip-worktree/);
 }
 const input=path.join(root,'raw'),{commit}=await repository(input);await put(input,LAMBDA_ENTRY,'export const handler=()=>"modified";');
 await assert.rejects(()=>snapshotLambdaSource({root:input,commit,destination:path.join(root,'raw-snapshot')}),/bytes or executable mode differ/);
}));

test('Lambda dependency installation uses isolated locked inputs with scripts and host credential configuration disabled',()=>fixture(async root=>{
 const input=path.join(root,'source');await repository(input);
 const calls=[],lock=await installLambdaDependencies({directory:input,cache:path.join(root,'cache'),runner:async(command,args,options)=>{calls.push({command,args,options});return {stdout:''};}});
 assert.equal(calls.length,1);assert.equal(calls[0].command,process.execPath);assert.ok(calls[0].args.includes('ci'));assert.ok(calls[0].args.includes('--ignore-scripts'));assert.ok(calls[0].args.includes('--omit=dev'));
 const env=calls[0].options.env;assert.notEqual(env.npm_config_userconfig,env.npm_config_globalconfig);assert.equal(env.npm_config_cache,path.join(root,'cache'));
 for(const file of [env.npm_config_userconfig,env.npm_config_globalconfig]){assert.equal(await fs.readFile(file,'utf8'),'');assert.equal((await fs.stat(file)).mode&0o777,0o600);}
 const actual=await execute(process.execPath,[calls[0].args[0],'config','list','--json'],{cwd:input,env,maxBuffer:256*1024});assert.equal(JSON.parse(actual.stdout).registry,'https://registry.npmjs.org/');
 for(const name of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_PROFILE','RESEND_API_KEY','DATABASE_URL','NPM_TOKEN','NODE_OPTIONS'])assert.equal(env[name],undefined);
 assert.equal(lock.lockfileVersion,3);
 lock.packages['node_modules/pg'].resolved='https://user:private@registry.npmjs.org/pg.tgz';await put(input,'package-lock.json',JSON.stringify(lock));
 await assert.rejects(()=>installLambdaDependencies({directory:input,cache:path.join(root,'cache'),runner:()=>assert.fail('Invalid dependency input must not run npm')}),/integrity-pinned/);
}));

test('Lambda packaging ignores stale host dependencies and checks installed versions against the committed lock',()=>fixture(async root=>{
 const input=path.join(root,'source'),{commit}=await repository(input),output=path.join(root,'bloodlink-notification-worker-'+commit+'.zip');
 await put(input,'node_modules/pg/package.json','{"version":"untrusted-host-version"}');
 const built=await packageNotificationLambda({root:input,commit,output,trace:traceFixture,install:installFixture});assert.equal(built.localBuild,true);assert.equal(built.dependencyInstall,'isolated-npm-ci-ignore-scripts');
 const bad=path.join(root,'bad');await source(bad);await put(bad,'node_modules/pg/package.json','{"version":"wrong-version"}');
 await assert.rejects(()=>verifyLambdaDependencyVersions({directory:bad,trace:{fileList:new Set(['node_modules/pg/package.json'])},lock:{packages:{'node_modules/pg':{version:'1.0.0'}}}}),/differs from the committed lockfile/);
}));

test('the actual Lambda trace includes locked delivery/Secrets Manager dependencies and imports offline',()=>fixture(async root=>{
 const sourceDirectory=path.resolve(new URL('../',import.meta.url).pathname),trace=await traceNotificationLambda(sourceDirectory);
 for(const file of required.filter(file=>file!=='package.json'))assert.ok(trace.fileList.has(file),'Missing traced runtime: '+file);
 await verifyLambdaDependencyVersions({directory:sourceDirectory,trace,lock:JSON.parse(await fs.readFile(path.join(sourceDirectory,'package-lock.json'),'utf8'))});
 const stage=path.join(root,'runtime');await assembleLambda({sourceDirectory,destination:stage,trace:async()=>trace});await smokeLambdaImport(stage);
}));

test('nested package metadata is verified through its locked owning package',()=>fixture(async root=>{
 await put(root,'node_modules/postal-mime/package.json','{"version":"4.0.0"}');
 await put(root,'node_modules/postal-mime/src/package.json','{"type":"module"}');
 await put(root,'node_modules/pg/node_modules/pg-pool/package.json','{"version":"3.0.0"}');
 const trace={fileList:new Set(['node_modules/postal-mime/src/package.json','node_modules/pg/node_modules/pg-pool/package.json'])};
 const lock={packages:{'node_modules/postal-mime':{version:'4.0.0'},'node_modules/pg/node_modules/pg-pool':{version:'3.0.0'}}};
 await verifyLambdaDependencyVersions({directory:root,trace,lock});
 await assert.rejects(()=>verifyLambdaDependencyVersions({directory:root,trace,lock:{packages:{'node_modules/postal-mime':{version:'wrong'}}}}),/differs from the committed lockfile/);
 await assert.rejects(()=>verifyLambdaDependencyVersions({directory:root,trace,lock:{packages:{}}}),/differs from the committed lockfile/);
}));

test('notification IAM and event mapping examples are scoped, manual and disabled',async()=>{
 const read=async name=>JSON.parse(await fs.readFile(new URL('../deploy/aws/'+name,import.meta.url),'utf8'));
 const publisher=await read('notification-publisher-policy.json.example'),consumer=await read('notification-lambda-policy.json.example'),mapping=await read('notification-event-source.json.example');
 assert.equal(publisher.Statement.length,1);assert.equal(publisher.Statement[0].Action,'sqs:SendMessage');assert.equal(publisher.Statement[0].Resource,'arn:aws:sqs:ap-southeast-2:753974371855:bloodlink-jobs');assert.equal(publisher.Statement[0].Condition.Bool['aws:SecureTransport'],'true');
 assert.deepEqual(consumer.Statement[0].Action,['sqs:ReceiveMessage','sqs:DeleteMessage','sqs:GetQueueAttributes']);assert.equal(consumer.Statement[0].Resource,publisher.Statement[0].Resource);
 assert.equal(consumer.Statement[1].Action,'secretsmanager:GetSecretValue');assert.deepEqual(consumer.Statement[1].Resource,['REPLACE_WITH_VERIFIED_RESEND_SECRET_ARN','REPLACE_WITH_VERIFIED_RUNTIME_SECRET_ARN']);
 assert.equal(consumer.Statement[1].Sid,'ReadRuntimeDatabaseAndResendSecrets');
 assert.doesNotMatch(JSON.stringify(consumer),/VERIFIED_DATABASE_SECRET|production\/database|s3:|ssm:|iam:|secretsmanager:Put|sqs:Send/);
 assert.equal(consumer.Statement[2].Resource,'arn:aws:logs:ap-southeast-2:753974371855:log-group:/aws/lambda/bloodlink-notification-worker:log-stream:*');
 for(const statement of consumer.Statement)assert.notEqual(statement.Resource,'*');
 assert.equal(mapping.Enabled,false);assert.equal(mapping.FunctionName,'bloodlink-notification-worker');assert.equal(mapping.EventSourceArn,publisher.Statement[0].Resource);assert.equal(mapping.BatchSize,1);assert.equal(mapping.MaximumBatchingWindowInSeconds,0);assert.deepEqual(mapping.FunctionResponseTypes,['ReportBatchItemFailures']);assert.equal(mapping.ScalingConfig.MaximumConcurrency,2);
});
