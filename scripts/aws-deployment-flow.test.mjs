import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {deploy,deployManually,PRODUCTION,AwsOperationError,checkProductionCapacity,ZeroDesiredCapacityError,ApprovalDeclinedError,asgTemplateConfiguration} from './deploy-aws.mjs';

const commit='a'.repeat(40),targetGroupArn='arn:aws:elasticloadbalancing:ap-southeast-2:753974371855:targetgroup/bloodlink/1234567890abcdef';
const value=(args,flag)=>args.includes(flag)?args[args.indexOf(flag)+1]:undefined;
async function fixture(run){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-deploy-flow-'));
 try{
  const filename='bloodlink-'+commit+'.tar.gz',bytes=Buffer.from('validated Linux release fixture'),sha256=createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(directory,filename),bytes);await fs.writeFile(path.join(directory,filename+'.sha256'),sha256+'  '+filename+'\n');
  await fs.writeFile(path.join(directory,'bloodlink-'+commit+'.metadata.json'),JSON.stringify({schemaVersion:1,service:'bloodlink',gitCommit:commit,artifact:filename,sha256,sourceDateEpoch:1700000000,platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:'22.23.0',builderGlibcVersion:'2.34',healthPath:'/health',workerIncluded:true,workerEnabledByDefault:false}));
  const stateFile=path.join(directory,'state.json'),env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/production-readiness',GITHUB_SHA:commit,AWS_TARGET_GROUP_ARN:targetGroupArn,AWS_DEPLOYMENT_STATE_FILE:stateFile};
  await run({directory,filename,bytes,sha256,env,stateFile,commit});
 }finally{await fs.rm(directory,{recursive:true,force:true});}
}
async function infrastructure(options={}){
 const bootstrap=await fs.readFile(new URL('../deploy/aws/user-data.sh',import.meta.url),'utf8');
 const text=bootstrap.replace("ARTIFACT_BUCKET=''","ARTIFACT_BUCKET='"+PRODUCTION.bucket+"'").replace("ARTIFACT_KEY=''","ARTIFACT_KEY='releases/old/release.tar.gz'").replace("ARTIFACT_VERSION_ID=''","ARTIFACT_VERSION_ID='old-version'").replace("ARTIFACT_SHA256=''","ARTIFACT_SHA256='"+'b'.repeat(64)+"'").replace("CONFIG_SECRET_ARN=''","CONFIG_SECRET_ARN='fixture-private-setting-preserved'");
 const sourceData={ImageId:'ami-123abc',InstanceType:'t3.small',SecurityGroupIds:['sg-123'],IamInstanceProfile:{Arn:'arn:aws:iam::753974371855:instance-profile/existing'},BlockDeviceMappings:[{DeviceName:'/dev/xvda',Ebs:{SnapshotId:'snap-123',VolumeSize:20,Encrypted:true}}],MetadataOptions:{HttpTokens:'required',State:'applied'},UserData:Buffer.from(text).toString('base64')};
 const reference=version=>({LaunchTemplateId:PRODUCTION.launchTemplateId,Version:String(version)}),calls=[],objects=new Map();
 let group={AutoScalingGroupName:PRODUCTION.asg,AutoScalingGroupARN:'arn:aws:autoscaling:ap-southeast-2:753974371855:autoScalingGroup:fixture:autoScalingGroupName/'+PRODUCTION.asg,LaunchTemplate:reference(3),TargetGroupARNs:[targetGroupArn],HealthCheckType:'ELB',DesiredCapacity:1,MinSize:1,MaxSize:3,Instances:[{InstanceId:'i-123',HealthStatus:'Healthy',LifecycleState:'InService',LaunchTemplate:reference(3)}]},template={LaunchTemplateId:PRODUCTION.launchTemplateId,VersionNumber:3,LaunchTemplateData:sourceData},active,refreshReads=0;
 if(options.mixed){
  group.LaunchTemplate=null;
  group.MixedInstancesPolicy={LaunchTemplate:{LaunchTemplateSpecification:{...reference(3),LaunchTemplateName:'existing-template'},Overrides:options.explicitTypes?[{InstanceType:'t3.large'}]:[{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480}}}]},InstancesDistribution:{OnDemandBaseCapacity:0,OnDemandPercentageAboveBaseCapacity:40,SpotAllocationStrategy:'price-capacity-optimized'}};
 }
 const api={calls,objects,sourceData,get group(){return group;},get template(){return template;},get active(){return active;},set active(value){active=value;}};
 api.aws=async(service,operation,args=[])=>{
  calls.push({service,operation,args:structuredClone(args)});
  if(service==='sts'&&operation==='get-caller-identity')return {Account:options.wrongAccount?'000000000000':PRODUCTION.account,Arn:'arn:aws:iam::'+PRODUCTION.account+':user/offline-manual-deployer'};
  if(service==='s3api'){
   if(operation==='get-bucket-versioning')return {Status:options.unversioned?'Suspended':'Enabled'};
   const key=value(args,'--key');
   if(operation==='put-object'){
    assert.equal(value(args,'--if-none-match'),'*');
    if(objects.has(key))throw new AwsOperationError(service,operation,'PreconditionFailed');
    const bytes=await fs.readFile(value(args,'--body'));assert.equal(value(args,'--checksum-sha256'),createHash('sha256').update(bytes).digest('base64'));
    const entry={bytes,VersionId:'version-'+objects.size};objects.set(key,entry);
    if(options.driftDuringPublish&&objects.size===3)group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity=80;
    return {VersionId:entry.VersionId};
   }
   if(operation==='head-object'){assert.ok(objects.has(key));return {VersionId:objects.get(key).VersionId};}
   if(operation==='get-object'){const entry=objects.get(key);assert.equal(value(args,'--version-id'),entry.VersionId);await fs.writeFile(args.at(-1),entry.bytes);return {};}
  }
  if(service==='ec2'){
   if(operation==='describe-launch-templates')return {LaunchTemplates:[{LaunchTemplateId:PRODUCTION.launchTemplateId}]};
   if(operation==='describe-launch-template-versions')return {LaunchTemplateVersions:[structuredClone(template)]};
   if(operation==='create-launch-template-version'){
    assert.equal(value(args,'--source-version'),'3');assert.match(value(args,'--client-token'),/^bloodlink-[a-f0-9]{64}$/);
    const override=JSON.parse(await fs.readFile(value(args,'--launch-template-data').slice('file://'.length),'utf8'));
    assert.deepEqual(Object.keys(override).sort(),['BlockDeviceMappings','UserData']);assert.deepEqual(override.BlockDeviceMappings,sourceData.BlockDeviceMappings);
    api.override=override;template={...template,VersionNumber:4,LaunchTemplateData:{...sourceData,...override}};
    if(options.changedTemplate)template.LaunchTemplateData.InstanceType='t3.large';
    return {LaunchTemplateVersion:structuredClone(template)};
   }
  }
  if(service==='autoscaling'){
   assert.equal(value(args,'--auto-scaling-group-name')||value(args,'--auto-scaling-group-names'),PRODUCTION.asg);
   if(operation==='describe-auto-scaling-groups')return {AutoScalingGroups:[structuredClone(group)]};
   if(operation==='describe-instance-refreshes'){
    if(!active)return {InstanceRefreshes:[]};
    if(args.includes('--instance-refresh-ids')&&!['Cancelled','Failed','Successful'].includes(active.Status)){
     refreshReads++;active.Status=options.refreshFailed?'Failed':options.refreshStuck||refreshReads===1?'InProgress':'Successful';
     if(options.driftDuringRefresh)group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity=80;
     if(active.Status==='Successful')group.Instances=group.Instances.map(instance=>({...instance,LaunchTemplate:reference(4)}));
    }
    return {InstanceRefreshes:[structuredClone(active)]};
   }
   if(operation==='update-auto-scaling-group'){
    const flag=options.mixed?'--mixed-instances-policy':'--launch-template';
    assert.deepEqual(args.filter(argument=>argument.startsWith('--')),['--auto-scaling-group-name',flag]);
    if(options.mixed){assert.equal(group.LaunchTemplate,null);group.MixedInstancesPolicy=JSON.parse(value(args,flag));}
    else group.LaunchTemplate=JSON.parse(value(args,flag));return {};
   }
   if(operation==='start-instance-refresh'){
    if(options.startDenied)throw new AwsOperationError(service,operation,'AccessDenied');
    const preferences=JSON.parse(value(args,'--preferences')),attributeBased=options.mixed&&!options.explicitTypes;
    let desired;
    if(attributeBased){assert.equal(args.includes('--desired-configuration'),false,'AWS rejects DesiredConfiguration for InstanceRequirements');assert.equal(Object.hasOwn(preferences,'SkipMatching'),false,'AWS rejects even an explicit false SkipMatching for InstanceRequirements');}
    else{
     desired=JSON.parse(value(args,'--desired-configuration'));
     if(options.mixed){assert.deepEqual(Object.keys(desired),['MixedInstancesPolicy']);assert.deepEqual(desired.MixedInstancesPolicy,group.MixedInstancesPolicy);assert.equal(desired.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'4');}
     else assert.deepEqual(desired.LaunchTemplate,reference(4));
     assert.equal(preferences.SkipMatching,true);
    }
    assert.equal(preferences.AutoRollback,false);assert.equal(preferences.MinHealthyPercentage,100);
    active={InstanceRefreshId:'owned-refresh',Status:'Pending',...(desired?{DesiredConfiguration:desired}:{})};
    if(options.missingStartId)return {};
    if(options.ambiguousStartEmpty){active=undefined;throw new AwsOperationError(service,operation,'RequestTimeout');}
    if(options.ambiguousStart)throw new AwsOperationError(service,operation,'RequestTimeout');
    return {InstanceRefreshId:active.InstanceRefreshId};
   }
   if(operation==='cancel-instance-refresh'){
    assert.equal(args.includes('--no-wait-for-transitioning-instances'),false);
    if(options.cancelDenied)throw new AwsOperationError(service,operation,'AccessDenied');
    active.Status=options.cancelPending?'Cancelling':'Cancelled';return {InstanceRefreshId:options.cancelWrongId?'unowned-refresh':active.InstanceRefreshId};
   }
  }
  if(service==='elbv2'){
   if(operation==='describe-target-groups')return {TargetGroups:[{TargetGroupArn:targetGroupArn,TargetType:'instance',HealthCheckPath:'/health',Matcher:{HttpCode:'200'}}]};
   if(operation==='describe-target-health')return {TargetHealthDescriptions:[{Target:{Id:'i-123'},TargetHealth:{State:'healthy'}}]};
  }
  throw Error('Unexpected mocked AWS operation '+service+':'+operation);
 };
 return api;
}
const noDelay=async()=>{},healthy=async()=>({status:200,json:async()=>({status:'ok',service:'bloodlink'})});
const mutations=api=>api.calls.filter(call=>['put-object','create-launch-template-version','update-auto-scaling-group','start-instance-refresh','cancel-instance-refresh'].includes(call.operation));

test('the workflow capacity gate is read-only, blocks zero, and fails closed for malformed capacity or events',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true});api.group.DesiredCapacity=0;
 assert.deepEqual(await checkProductionCapacity({...args,aws:api.aws}),{allowed:false,desiredCapacity:0});
 assert.deepEqual(api.calls.map(call=>call.operation),['get-caller-identity','describe-auto-scaling-groups']);assert.equal(mutations(api).length,0);
 api.group.DesiredCapacity=2;assert.deepEqual(await checkProductionCapacity({...args,aws:api.aws}),{allowed:true,desiredCapacity:2});
 for(const capacity of [-1,null,'0',false]){api.group.DesiredCapacity=capacity;await assert.rejects(()=>checkProductionCapacity({...args,aws:api.aws}),/desired capacity/);}
 const before=api.calls.length;await assert.rejects(()=>checkProductionCapacity({...args,env:{...args.env,GITHUB_EVENT_NAME:'workflow_dispatch'},aws:api.aws}),/only/);assert.equal(api.calls.length,before);
}));

test('the workflow capacity-check CLI emits a blocked output at zero using only mocked identity and ASG reads',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true});api.group.DesiredCapacity=0;api.group.Instances=[];
 const bin=path.join(args.directory,'capacity-bin'),log=path.join(args.directory,'capacity-calls'),output=path.join(args.directory,'github-output'),summary=path.join(args.directory,'summary');await fs.mkdir(bin);
 const fixtureFile=path.join(args.directory,'group.json');await fs.writeFile(fixtureFile,JSON.stringify(api.group));
 await fs.writeFile(path.join(bin,'aws'),`#!${process.execPath}\nconst fs=require('node:fs'),op=process.argv.slice(2,4).join(':');fs.appendFileSync(process.env.FIXTURE_LOG,op+'\\n');if(op==='sts:get-caller-identity')console.log(JSON.stringify({Account:'753974371855'}));else if(op==='autoscaling:describe-auto-scaling-groups')console.log(JSON.stringify({AutoScalingGroups:[JSON.parse(fs.readFileSync(process.env.FIXTURE_GROUP,'utf8'))]}));else throw Error('Forbidden AWS write or unexpected read');\n`,{mode:0o700});
 const result=await promisify(execFile)(process.execPath,[new URL('./deploy-aws.mjs',import.meta.url).pathname,'check-capacity','--commit',commit],{env:{...process.env,...args.env,PATH:bin+path.delimiter+process.env.PATH,FIXTURE_LOG:log,FIXTURE_GROUP:fixtureFile,GITHUB_OUTPUT:output,GITHUB_STEP_SUMMARY:summary}});
 assert.match(result.stdout,/rollout blocked/);assert.equal(await fs.readFile(output,'utf8'),'allowed=false\ndesired_capacity=0\n');assert.match(await fs.readFile(summary,'utf8'),/updates and instance refresh are skipped/);
 assert.deepEqual((await fs.readFile(log,'utf8')).trim().split('\n'),['sts:get-caller-identity','autoscaling:describe-auto-scaling-groups']);
}));

test('deploy verifies existing infrastructure, preserves the template, pins S3 and ASG versions and waits for the complete rollout',()=>fixture(async args=>{
 const api=await infrastructure(),state=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});
 assert.equal(state.phase,'successful');assert.equal(state.previousLaunchTemplateVersion,'3');assert.equal(state.newLaunchTemplateVersion,'4');assert.equal(state.artifactVersionId,'version-0');assert.equal(state.artifactSha256,args.sha256);
 assert.equal(api.group.LaunchTemplate.Version,'4');assert.equal(api.group.Instances[0].LaunchTemplate.Version,'4');assert.equal(api.objects.size,3);
 const stored=await fs.readFile(args.stateFile,'utf8');assert.doesNotMatch(stored,/UserData|fixture-private-setting-preserved|SecurityGroupIds|IamInstanceProfile/);assert.equal((await fs.stat(args.stateFile)).mode&0o777,0o600);
 assert.ok(api.calls.findIndex(call=>call.operation==='get-caller-identity')<api.calls.findIndex(call=>call.operation==='put-object'));
 assert.equal(mutations(api).filter(call=>call.operation==='start-instance-refresh').length,1);
 for(const [index,call] of api.calls.entries())if(mutations({calls:[call]}).length)assert.equal(api.calls[index-1]?.operation,'describe-auto-scaling-groups','Every AWS mutation has an immediate capacity read barrier');
 for(const call of api.calls)assert.doesNotMatch(call.operation,/modify-launch-template|delete|create-auto-scaling|terminate/);
 // Rerun the same validated release: conditional failures verify exact object
 // versions; no second template, ASG update or refresh is needed.
 api.calls.length=0;const again=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});assert.equal(again.phase,'already-deployed');
 assert.equal(api.calls.filter(call=>call.operation==='get-object').length,3);
 assert.equal(mutations(api).filter(call=>call.operation!=='put-object').length,0);
 for(const call of api.calls.filter(call=>call.operation==='put-object')){
  assert.equal(value(call.args,'--checksum-algorithm'),'SHA256');
  assert.ok(!call.args.includes('--server-side-encryption')&&!call.args.includes('--ssekms-key-id'),'Encryption comes from existing bucket configuration, not a new KMS-key request');
 }
 for(const call of api.calls.filter(call=>call.operation==='head-object'))assert.equal(call.args.includes('--checksum-mode'),false,'HEAD must not silently add checksum-mode KMS dependencies');
 for(const call of api.calls.filter(call=>call.operation==='get-object'))assert.ok(call.args.includes('--version-id'),'Reuse reads remain version-pinned');
}));

for(const mixed of [false,true]){
 const kind=mixed?'mixed':'simple';
 test('manual core deployment preserves the '+kind+' configuration and requires approval before writes',()=>fixture(async args=>{
  const api=await infrastructure({mixed});let approvals=0;
  if(!mixed)api.group.LaunchTemplate.LaunchTemplateName='bloodlink-template-1';
  const original=asgTemplateConfiguration(api.group),env={AWS_TARGET_GROUP_ARN:targetGroupArn,AWS_DEPLOYMENT_STATE_FILE:args.stateFile};
  const state=await deployManually({...args,env,expectedVersion:'3',aws:api.aws,sleep:noDelay,fetcher:healthy,approve:async review=>{
   approvals++;assert.equal(mutations(api).length,0);assert.equal(review.configurationKind,kind);assert.equal(review.previousLaunchTemplateVersion,'3');assert.deepEqual(review.previousAsgConfiguration,original);return true;
  }});
  assert.equal(approvals,1);assert.equal(state.phase,'successful');assert.equal(state.configurationKind,kind);assert.deepEqual(state.previousAsgConfiguration,original);
  assert.deepEqual(asgTemplateConfiguration(api.group,{version:'3'}),original);assert.equal(api.group.DesiredCapacity,1);
  const updates=api.calls.filter(call=>call.operation==='update-auto-scaling-group');assert.equal(updates.length,1);
  assert.ok(updates[0].args.includes(mixed?'--mixed-instances-policy':'--launch-template'));assert.equal(updates[0].args.includes(mixed?'--launch-template':'--mixed-instances-policy'),false);
  assert.equal(state.refreshMode,mixed?'group-configuration':'desired-configuration');assert.equal(state.artifactSha256,args.sha256);
 }));

 test('manual core deployment rejects unapproved or unexpected-version '+kind+' rollouts without writes',()=>fixture(async args=>{
  const api=await infrastructure({mixed});let approvals=0;
  const options={...args,expectedVersion:'3',aws:api.aws,sleep:noDelay,fetcher:healthy};
  await assert.rejects(()=>deployManually(options),error=>error instanceof ApprovalDeclinedError);assert.equal(api.calls.length,0);
  await assert.rejects(()=>deployManually({...options,approve:async()=>false}),error=>error instanceof ApprovalDeclinedError);
  await assert.rejects(()=>deployManually({...options,expectedVersion:'4',approve:async()=>{approvals++;return true;}}),/expected numeric template version/);
  assert.equal(approvals,0);assert.equal(mutations(api).length,0);
 }));

 test('manual core failure restores the previous numeric version and '+kind+' configuration',()=>fixture(async args=>{
  const api=await infrastructure({mixed,startDenied:true}),original=asgTemplateConfiguration(api.group);
  await assert.rejects(()=>deployManually({...args,expectedVersion:'3',aws:api.aws,sleep:noDelay,fetcher:healthy,approve:async()=>true}),error=>error instanceof AwsOperationError&&error.operation==='start-instance-refresh');
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
  assert.equal(state.pointerRestored,true);assert.equal(state.previousLaunchTemplateVersion,'3');assert.equal(state.newLaunchTemplateVersion,'4');assert.equal(state.configurationKind,kind);
  assert.deepEqual(asgTemplateConfiguration(api.group),original);assert.deepEqual(state.previousAsgConfiguration,original);assert.equal(api.group.DesiredCapacity,1);
  const updates=api.calls.filter(call=>call.operation==='update-auto-scaling-group');assert.equal(updates.length,2);
  assert.ok(updates.every(call=>call.args.includes(mixed?'--mixed-instances-policy':'--launch-template')&&!call.args.includes(mixed?'--launch-template':'--mixed-instances-policy')));
 }));
}

test('version creation inherits launch tags and the instance profile without requesting resource tagging or a different service role',()=>fixture(async args=>{
 const api=await infrastructure();
 // These are inherited launch tags, not tags on the Launch Template itself.
 // The AWS stub verifies request shape only; it does not simulate the caller's
 // CreateTags authorization that ASG may require for a real tagged launch.
 api.sourceData.TagSpecifications=[{ResourceType:'instance',Tags:[{Key:'purpose',Value:'fixture'}]},{ResourceType:'volume',Tags:[{Key:'purpose',Value:'fixture'}]}];
 const profile=structuredClone(api.sourceData.IamInstanceProfile);
 const state=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});assert.equal(state.phase,'successful');
 const creation=api.calls.find(call=>call.operation==='create-launch-template-version');
 assert.deepEqual(creation.args.filter(value=>value.startsWith('--')),['--launch-template-id','--source-version','--client-token','--version-description','--launch-template-data']);
 assert.deepEqual(Object.keys(api.override).sort(),['BlockDeviceMappings','UserData']);
 assert.deepEqual(api.template.LaunchTemplateData.TagSpecifications,api.sourceData.TagSpecifications);
 assert.deepEqual(api.template.LaunchTemplateData.IamInstanceProfile,profile);
 assert.ok(api.calls.every(call=>call.service!=='iam'&&call.service!=='kms'&&call.operation!=='create-tags'&&call.operation!=='create-launch-template'));
 for(const call of api.calls.filter(call=>call.operation==='update-auto-scaling-group'))assert.deepEqual(call.args.filter(value=>value.startsWith('--')),['--auto-scaling-group-name','--launch-template']);
 const refresh=api.calls.find(call=>call.operation==='start-instance-refresh');
 assert.deepEqual(Object.keys(JSON.parse(value(refresh.args,'--desired-configuration'))),['LaunchTemplate']);
}));

test('mixed deployments preserve instance requirements and distribution across update, refresh, receipt and rerun',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),original=structuredClone(api.group.MixedInstancesPolicy);
 const expected=structuredClone(original);delete expected.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;expected.LaunchTemplate.LaunchTemplateSpecification.Version='4';
 const previous=structuredClone(original);delete previous.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;
 const state=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});
 assert.equal(state.phase,'successful');assert.equal(state.configurationKind,'mixed');assert.equal(api.group.LaunchTemplate,null);
 assert.deepEqual(api.group.MixedInstancesPolicy,expected);assert.deepEqual(state.previousAsgConfiguration,{MixedInstancesPolicy:previous});assert.deepEqual(state.newAsgConfiguration,{MixedInstancesPolicy:expected});
 assert.equal(Object.hasOwn(api.active,'DesiredConfiguration'),false);assert.equal(api.group.DesiredCapacity,1);
 assert.equal(state.refreshMode,'group-configuration');assert.equal(state.refreshStartOutcome,'accepted');
 const refresh=api.calls.find(call=>call.operation==='start-instance-refresh');assert.equal(refresh.args.includes('--desired-configuration'),false);assert.equal(Object.hasOwn(JSON.parse(value(refresh.args,'--preferences')),'SkipMatching'),false);
 const changes=api.calls.filter(call=>call.operation==='update-auto-scaling-group');assert.equal(changes.length,1);assert.ok(changes.every(call=>call.args.includes('--mixed-instances-policy')&&!call.args.includes('--launch-template')));
 const receipt=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.deepEqual(receipt.previousAsgConfiguration.MixedInstancesPolicy.LaunchTemplate.Overrides,original.LaunchTemplate.Overrides);assert.deepEqual(receipt.newAsgConfiguration.MixedInstancesPolicy.InstancesDistribution,original.InstancesDistribution);
 api.calls.length=0;const again=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});assert.equal(again.phase,'already-deployed');assert.equal(mutations(api).filter(call=>call.operation!=='put-object').length,0);
}));

test('mixed groups with explicit instance types retain the supported desired-configuration refresh strategy',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true,explicitTypes:true}),previous=structuredClone(api.group.MixedInstancesPolicy);
 const state=await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});
 assert.equal(state.phase,'successful');assert.equal(state.refreshMode,'desired-configuration');assert.equal(state.refreshStartOutcome,'accepted');
 assert.deepEqual(api.group.MixedInstancesPolicy.LaunchTemplate.Overrides,previous.LaunchTemplate.Overrides);assert.deepEqual(api.group.MixedInstancesPolicy.InstancesDistribution,previous.InstancesDistribution);
 assert.deepEqual(api.active.DesiredConfiguration,{MixedInstancesPolicy:api.group.MixedInstancesPolicy});
}));

test('mixed deployment failure restores the entire previous mixed policy without selecting a top-level template',()=>fixture(async args=>{
 for(const failure of [{refreshFailed:true},{startDenied:true}]){
  const api=await infrastructure({mixed:true,...failure}),previous=structuredClone(api.group.MixedInstancesPolicy);delete previous.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;
  await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}));
  assert.equal(api.group.LaunchTemplate,null);assert.deepEqual(api.group.MixedInstancesPolicy,previous);assert.equal(api.group.DesiredCapacity,1);
  const updates=api.calls.filter(call=>call.operation==='update-auto-scaling-group');assert.equal(updates.length,2);assert.ok(updates.every(call=>call.args.includes('--mixed-instances-policy')&&!call.args.includes('--launch-template')));
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.deepEqual(state.previousAsgConfiguration,{MixedInstancesPolicy:previous});
 }
}));

test('mixed policy changes during publication stop before any template or ASG update',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true,driftDuringPublish:true});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/configuration changed/);
 assert.equal(api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity,80);assert.equal(api.group.LaunchTemplate,null);
 assert.equal(mutations(api).filter(call=>call.operation!=='put-object').length,0);
}));

test('external mixed-policy changes during refresh are detected and never overwritten by cleanup',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true,driftDuringRefresh:true});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/mixed policy changed outside/);
 assert.equal(api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity,80);assert.equal(api.group.LaunchTemplate,null);
 assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,0);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerRestored,undefined);assert.match(state.recovery,/ASG changed externally/);
}));

test('a mixed ASG at desired capacity zero is inspected but never started or deployed',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true});api.group.DesiredCapacity=0;api.group.Instances=[];
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),error=>error instanceof ZeroDesiredCapacityError);
 assert.equal(mutations(api).length,0);assert.equal(api.group.DesiredCapacity,0);assert.equal(api.group.LaunchTemplate,null);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.phase,'blocked-zero-capacity');assert.equal(state.blockedByZeroCapacity,true);
}));

test('zero capacity observed at later deployment phases stops every subsequent write and recovery action',()=>fixture(async args=>{
 for(const stage of ['after-preflight','after-first-put','after-template','before-refresh','before-recovery']){
  const api=await infrastructure({mixed:true,startDenied:stage==='before-recovery'}),raw=api.aws;let zero=false,seen=false;
  const aws=async(service,operation,parameters=[])=>{
   if(mutations({calls:[{operation}]}).length)assert.equal(zero,false,'No writes after zero at '+stage);
   let result;
   try{result=await raw(service,operation,parameters);}
   catch(error){if(stage==='before-recovery'&&operation==='start-instance-refresh'){api.group.DesiredCapacity=0;zero=true;seen=true;}throw error;}
   const selected=stage==='after-preflight'&&operation==='describe-target-health'
    ||stage==='after-first-put'&&operation==='put-object'
    ||stage==='after-template'&&operation==='create-launch-template-version'
    ||stage==='before-refresh'&&operation==='describe-instance-refreshes'&&api.calls.some(call=>call.operation==='update-auto-scaling-group');
   if(selected&&!seen){api.group.DesiredCapacity=0;zero=true;seen=true;}
   return result;
  };
  await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}));assert.equal(seen,true,stage);assert.equal(api.group.DesiredCapacity,0);assert.equal(api.group.LaunchTemplate,null);
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.blockedByZeroCapacity,true,stage);assert.equal(state.pointerRestored,undefined,stage);
  if(stage==='after-preflight')assert.equal(mutations(api).length,0);
  if(stage==='after-first-put')assert.equal(api.calls.filter(call=>call.operation==='put-object').length,1);
  assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,stage==='before-recovery'?1:0);
 }
}));

test('the final write barrier preserves external mixed-policy changes during forward update and restoration',()=>fixture(async args=>{
 for(const recovery of [false,true]){
  const api=await infrastructure({mixed:true,startDenied:recovery}),raw=api.aws;let drifted=false,eligibleChecks=0;
  const aws=async(service,operation,parameters=[])=>{
   // The explicit source/recovery comparison has passed; inject drift into
   // the immediately following read barrier, before its prospective update.
   const recent=api.calls.slice(-1)[0];
   if(!drifted&&operation==='describe-auto-scaling-groups'&&recent?.operation==='describe-instance-refreshes'
      &&api.calls.some(call=>call.operation==='create-launch-template-version')
      &&(!recovery||api.calls.some(call=>call.operation==='start-instance-refresh'))){
    eligibleChecks++;
    if(!recovery||eligibleChecks===2){api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity=75;drifted=true;}
   }
   return raw(service,operation,parameters);
  };
  await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}));assert.equal(drifted,true);
  assert.equal(api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity,75);
  assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,recovery?1:0);
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerRestored,undefined);
 }
}));

test('a transient zero-capacity observation blocks cleanup even if external capacity becomes positive again',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),raw=api.aws;let updated=false,observedZero=false;
 const aws=async(service,operation,parameters=[])=>{
  if(observedZero&&mutations({calls:[{operation}]}).length)assert.fail('Zero capacity must remain a write barrier for this run');
  const result=await raw(service,operation,parameters);
  if(operation==='update-auto-scaling-group')updated=true;
  if(updated&&!observedZero&&operation==='describe-auto-scaling-groups'){
   result.AutoScalingGroups[0].DesiredCapacity=0;observedZero=true;
   // The real group remains positive, simulating an external change just after
   // this read. This run must still stop instead of attempting recovery writes.
  }
  return result;
 };
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),error=>error instanceof ZeroDesiredCapacityError);
 assert.equal(observedZero,true);assert.equal(api.group.DesiredCapacity,1);
 assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.blockedByZeroCapacity,true);assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);
}));

test('a zero at the refresh-start barrier cannot be swallowed by discovering a matching external refresh',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),raw=api.aws;let observedZero=false;
 const aws=async(service,operation,parameters=[])=>{
  if(observedZero&&mutations({calls:[{operation}]}).length)assert.fail('No mutations after a blocked refresh start');
  const previous=api.calls.at(-1),result=await raw(service,operation,parameters);
  if(!observedZero&&operation==='describe-auto-scaling-groups'&&previous?.operation==='describe-instance-refreshes'&&api.calls.some(call=>call.operation==='update-auto-scaling-group')){
   result.AutoScalingGroups[0].DesiredCapacity=0;observedZero=true;
   api.active={InstanceRefreshId:'external-matching-refresh',Status:'Pending',DesiredConfiguration:{MixedInstancesPolicy:structuredClone(api.group.MixedInstancesPolicy)}};
  }
  return result;
 };
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),error=>error instanceof ZeroDesiredCapacityError);
 assert.equal(observedZero,true);assert.equal(api.active.Status,'Pending');assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.phase,'blocked-zero-capacity');assert.equal(state.instanceRefreshId,undefined);assert.equal(state.rollbackRequired,true);
}));

test('a rejected refresh start never adopts or cancels a matching external refresh',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true,startDenied:true}),raw=api.aws;
 const aws=async(service,operation,parameters=[])=>{
  try{return await raw(service,operation,parameters);}
  catch(error){if(operation==='start-instance-refresh')api.active={InstanceRefreshId:'external-matching-refresh',Status:'Pending',DesiredConfiguration:{MixedInstancesPolicy:structuredClone(api.group.MixedInstancesPolicy)}};throw error;}
 };
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),/AccessDenied/);
 assert.equal(api.active.Status,'Pending');assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,0);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.instanceRefreshId,undefined);assert.equal(state.rollbackRequired,true);assert.match(state.recovery,/Unowned active refresh/);
}));

test('stale old-pointer reads after acknowledged or ambiguous updates never claim that no update occurred',()=>fixture(async args=>{
 for(const ambiguous of [false,true]){
  const api=await infrastructure({mixed:true}),previous=structuredClone(api.group),raw=api.aws;let submitted=false;
  const aws=async(service,operation,parameters=[])=>{
   const result=await raw(service,operation,parameters);
   if(operation==='update-auto-scaling-group'){
    submitted=true;if(ambiguous)throw new AwsOperationError(service,operation,'RequestTimeout');
   }
   if(submitted&&operation==='describe-auto-scaling-groups')return {AutoScalingGroups:[structuredClone(previous)]};
   return result;
  };
  await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}));
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerUpdateOutcome,ambiguous?'uncertain':'acknowledged');assert.equal(state.previousConfigurationVerified,undefined);assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);assert.match(state.recovery,/uncertain/);
  assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'4');assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
 }
}));

test('restoration is reported only after readback and an ambiguous accepted restoration is verified without retrying the write',()=>fixture(async args=>{
 for(const ambiguous of [false,true]){
  const api=await infrastructure({mixed:true,startDenied:true}),raw=api.aws;let restorations=0;
  const aws=async(service,operation,parameters=[])=>{
   const policy=parameters.includes('--mixed-instances-policy')?JSON.parse(value(parameters,'--mixed-instances-policy')):null;
   const restoring=operation==='update-auto-scaling-group'&&policy?.LaunchTemplate.LaunchTemplateSpecification.Version==='3';
   const before=structuredClone(api.group.MixedInstancesPolicy),result=await raw(service,operation,parameters);
   if(restoring){restorations++;if(ambiguous)throw new AwsOperationError(service,operation,'RequestTimeout');api.group.MixedInstancesPolicy=before;}
   return result;
  };
  await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}));assert.equal(restorations,1);
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerRestored,ambiguous?true:undefined);assert.equal(state.rollbackRequired,true);
  if(!ambiguous)assert.match(state.recovery,/could not be verified/);
 }
}));

test('a failed ASG update that leaves the original policy intact is verified without a recovery write',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),raw=api.aws;
 const aws=async(service,operation,parameters=[])=>{if(operation==='update-auto-scaling-group')throw new AwsOperationError(service,operation,'AccessDenied');return raw(service,operation,parameters);};
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),/AccessDenied/);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.previousConfigurationVerified,true);assert.equal(state.rollbackRequired,false);assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'3');
 assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
}));

test('a pre-existing refresh cannot be adopted or cancelled even when its release and complete configuration match',()=>fixture(async args=>{
 for(const mixed of [false,true])for(const desiredConfiguration of [false,true]){
  const api=await infrastructure({mixed});await deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy});api.calls.length=0;
  const configuration=mixed?{MixedInstancesPolicy:structuredClone(api.group.MixedInstancesPolicy)}:{LaunchTemplate:structuredClone(api.group.LaunchTemplate)};
  api.active={InstanceRefreshId:'external-matching-refresh',Status:'Pending',...(desiredConfiguration?{DesiredConfiguration:configuration}:{})};
  await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/active|refresh/i);
  assert.equal(api.active.Status,'Pending');assert.equal(mutations(api).length,0);
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.instanceRefreshId,undefined);assert.equal(state.pointerRestored,undefined);
 }
}));

test('wrong accounts, disabled versioning and unrelated active refreshes stop before publishing or changing anything',()=>fixture(async args=>{
 for(const options of [{wrongAccount:true},{unversioned:true},{unrelated:true}]){
  const api=await infrastructure(options);
  if(options.unrelated)api.active={InstanceRefreshId:'other-refresh',Status:'InProgress',DesiredConfiguration:{LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'99'}}};
  await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}));assert.equal(mutations(api).length,0);
 }
}));

test('an existing commit object with different bytes is never overwritten or deployed',()=>fixture(async args=>{
 const api=await infrastructure();api.objects.set('releases/'+commit+'/'+args.filename,{bytes:Buffer.from('different release'),VersionId:'old-version'});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/different bytes/);
 assert.equal(api.group.LaunchTemplate.Version,'3');assert.equal(mutations(api).filter(call=>call.operation!=='put-object').length,0);
}));

test('a new template with changed non-artifact settings is retained unused and never selected by the ASG',()=>fixture(async args=>{
 const api=await infrastructure({changedTemplate:true});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/changed Launch Template settings/);
 assert.equal(api.group.LaunchTemplate.Version,'3');assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,0);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.newLaunchTemplateVersion,'4');assert.equal(state.rollbackRequired,false);
}));

test('missing refresh permission restores the previous pointer and saves explicit partial-fleet recovery instructions',()=>fixture(async args=>{
 const api=await infrastructure({startDenied:true});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/Check the scoped IAM permissions/);
 assert.equal(api.group.LaunchTemplate.Version,'3');const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
 assert.equal(state.phase,'failed');assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.match(state.failure,/AccessDenied/);assert.match(state.recovery,/review the fleet/);
}));

test('failed refreshes are detected and restore only the old launch pointer, without pretending to replace partial instances',()=>fixture(async args=>{
 const api=await infrastructure({refreshFailed:true});
 await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),/ended with Failed/);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.equal(state.instanceRefreshId,'owned-refresh');assert.equal(api.group.LaunchTemplate.Version,'3');
 assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,1);
}));

test('uncertain refresh starts never retry, adopt, cancel or restore pointers, even when refresh history appears empty',()=>fixture(async args=>{
 for(const mixed of [false,true])for(const uncertainty of [{ambiguousStart:true},{ambiguousStartEmpty:true},{missingStartId:true}]){
  const api=await infrastructure({mixed,...uncertainty});
  await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}));
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
  assert.equal(state.phase,'failed');assert.equal(state.refreshStartOutcome,'uncertain');assert.equal(state.instanceRefreshId,undefined);assert.equal(state.pointerRestored,undefined);assert.equal(state.rollbackRequired,true);
  assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,1);assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,0);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);
  const reference=api.group.LaunchTemplate||api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification;assert.equal(reference.Version,'4');assert.match(state.recovery,/uncertain|manual|operator/i);
 }
}));

test('the private receipt records refresh submission before the non-idempotent start call and acknowledgement afterward',()=>fixture(async args=>{
 for(const mixed of [false,true]){
  const api=await infrastructure({mixed}),raw=api.aws;let submitting=false;
  const aws=async(service,operation,parameters=[])=>{
   if(operation==='start-instance-refresh'){
    const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));submitting=true;
    assert.equal(state.refreshStartOutcome,'submitting');assert.equal(state.instanceRefreshId,undefined);
    assert.equal(state.refreshMode,mixed?'group-configuration':'desired-configuration');assert.equal(state.newLaunchTemplateVersion,'4');
   }
   return raw(service,operation,parameters);
  };
  const state=await deploy({...args,aws,sleep:noDelay,fetcher:healthy});assert.equal(submitting,true);assert.equal(state.refreshStartOutcome,'accepted');assert.equal(state.instanceRefreshId,'owned-refresh');
 }
}));

test('an unowned attribute-based refresh appearing after the ASG update prevents start and pointer restoration',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),raw=api.aws;
 const aws=async(service,operation,parameters=[])=>{
  const response=await raw(service,operation,parameters);
  if(operation==='update-auto-scaling-group')api.active={InstanceRefreshId:'external-refresh-without-desired-configuration',Status:'Pending'};
  return response;
 };
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),/active|refresh/i);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.phase,'failed');assert.equal(state.rollbackRequired,true);assert.equal(state.instanceRefreshId,undefined);assert.equal(state.pointerRestored,undefined);
 assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,0);assert.equal(api.active.Status,'Pending');
}));

test('an acknowledged attribute-based refresh timeout cancels only its own ID and restores the full policy with a partial-fleet warning',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true,refreshStuck:true}),previous=structuredClone(api.group.MixedInstancesPolicy);delete previous.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;
 let clock=0;await assert.rejects(()=>deploy({...args,aws:api.aws,now:()=>clock,sleep:async()=>{clock+=60*60_000;},fetcher:healthy}),/Timed out/);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
 assert.equal(state.refreshStartOutcome,'accepted');assert.equal(state.instanceRefreshId,'owned-refresh');assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.match(state.recovery,/review the fleet|rollback refresh/i);
 assert.equal(api.active.Status,'Cancelled');assert.deepEqual(api.group.MixedInstancesPolicy,previous);assert.equal(api.group.LaunchTemplate,null);assert.equal(api.group.DesiredCapacity,1);
 assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,1);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,2);
}));

test('denied, mismatched or incomplete cancellation never claims pointer restoration after an owned refresh timeout',()=>fixture(async args=>{
 for(const cancellation of [{cancelDenied:true},{cancelWrongId:true},{cancelPending:true}]){
  const api=await infrastructure({mixed:true,refreshStuck:true,...cancellation});let clock=0;
  await assert.rejects(()=>deploy({...args,aws:api.aws,now:()=>clock,sleep:async()=>{clock+=60*60_000;},fetcher:healthy}),/Timed out/);
  const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
  assert.equal(state.phase,'failed');assert.equal(state.instanceRefreshId,'owned-refresh');assert.equal(state.pointerRestored,undefined);assert.equal(state.rollbackRequired,true);assert.match(state.recovery,/manual recovery|operator|pending/i);
  assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,1);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'4');
 }
}));

test('an external refresh replacing the acknowledged operation is never cancelled by failure cleanup',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),raw=api.aws;let replaced=false;
 const aws=async(service,operation,parameters=[])=>{
  const response=await raw(service,operation,parameters);
  if(!replaced&&operation==='describe-instance-refreshes'&&parameters.includes('--instance-refresh-ids')){
   replaced=true;api.active={InstanceRefreshId:'external-operation',Status:'InProgress'};throw new AwsOperationError(service,operation,'AccessDenied');
  }
  return response;
 };
 await assert.rejects(()=>deploy({...args,aws,sleep:noDelay,fetcher:healthy}),/AccessDenied/);
 const state=JSON.parse(await fs.readFile(args.stateFile,'utf8'));assert.equal(state.instanceRefreshId,'owned-refresh');assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);
 assert.equal(api.active.InstanceRefreshId,'external-operation');assert.equal(api.active.Status,'InProgress');assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,0);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);
}));

test('failed atomic receipt replacement after an acknowledged start preserves the last valid receipt and exposes recovery evidence',()=>fixture(async args=>{
 const api=await infrastructure({mixed:true}),previous=structuredClone(api.group.MixedInstancesPolicy);delete previous.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;
 const rename=fs.rename;let rejectedRenames=0,failure;
 fs.rename=async(source,destination)=>{
  if(destination===args.stateFile){
   const candidate=JSON.parse(await fs.readFile(source,'utf8'));
   if(candidate.refreshStartOutcome==='accepted'){
    rejectedRenames++;throw Object.assign(Error('Offline fixture receipt rename failure'),{code:'EIO'});
   }
  }
  return rename(source,destination);
 };
 try{await assert.rejects(()=>deploy({...args,aws:api.aws,sleep:noDelay,fetcher:healthy}),error=>{failure=error;return error.code==='EIO';});}
 finally{fs.rename=rename;}
 assert.equal(rejectedRenames,2,'Both acknowledgement persistence and final failure receipt persistence are exercised');
 const stored=JSON.parse(await fs.readFile(args.stateFile,'utf8'));
 assert.equal(stored.refreshStartOutcome,'submitting');assert.equal(stored.instanceRefreshId,undefined);assert.equal(stored.phase,'starting-refresh');assert.equal(stored.newLaunchTemplateVersion,'4');
 assert.equal(failure.deploymentRecovery.receiptWriteFailed,true);assert.equal(failure.deploymentRecovery.instanceRefreshId,'owned-refresh');assert.equal(failure.deploymentRecovery.refreshStartOutcome,'accepted');assert.equal(failure.deploymentRecovery.rollbackRequired,true);assert.equal(failure.deploymentRecovery.pointerRestored,true);assert.match(failure.deploymentRecovery.recovery,/receipt|inspect AWS state/i);
 assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,1);assert.equal(api.calls.filter(call=>call.operation==='cancel-instance-refresh').length,1);assert.equal(api.active.Status,'Cancelled');assert.deepEqual(api.group.MixedInstancesPolicy,previous);assert.equal(api.group.DesiredCapacity,1);
 assert.equal((await fs.readdir(args.directory)).some(name=>name.startsWith('state.json.')&&name.endsWith('.tmp')),false,'Failed atomic-write temporary files are removed');
}));

test('the AWS CLI adapter suppresses private error output and disables automatic retries for refresh starts',()=>fixture(async args=>{
 const bin=path.join(args.directory,'bin'),log=path.join(args.directory,'aws-environment.json');await fs.mkdir(bin);
 const fake=path.join(bin,'aws');await fs.writeFile(fake,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(process.env.FIXTURE_LOG,JSON.stringify({attempts:process.env.AWS_MAX_ATTEMPTS,config:process.env.AWS_CONFIG_FILE,endpoint:process.env.AWS_ENDPOINT_URL,profile:process.env.AWS_PROFILE,args:process.argv.slice(2)}));process.stderr.write('An error occurred (AccessDenied) when calling StartInstanceRefresh: fixture-private-user-data-must-not-be-printed');process.exit(1);\n`,{mode:0o700});
 const code=`const {awsJson}=await import(process.argv[1]);try{await awsJson('autoscaling','start-instance-refresh',[]);}catch(error){console.log(error.message);}`;
 const result=await promisify(execFile)(process.execPath,['--input-type=module','-e',code,new URL('./deploy-aws.mjs',import.meta.url).href],{env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,FIXTURE_LOG:log,AWS_ENDPOINT_URL:'https://unapproved.invalid',AWS_PROFILE:'unapproved-profile'}});
 assert.match(result.stdout,/AccessDenied/);assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-user-data/);
 const recorded=JSON.parse(await fs.readFile(log,'utf8'));assert.equal(recorded.attempts,'1');assert.equal(recorded.config,'/dev/null');assert.equal(recorded.endpoint,undefined);assert.equal(recorded.profile,undefined);assert.equal(value(recorded.args,'--region'),'ap-southeast-2');
}));
