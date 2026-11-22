import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {PassThrough,Writable} from 'node:stream';
import {PRODUCTION,AwsOperationError,ZeroDesiredCapacityError,ApprovalDeclinedError,asgTemplateConfiguration,deployManually} from './deploy-aws.mjs';
import {PROFILE,manualAwsEnvironment,profileAws,manualStatus,manualPlan,runManualDeployment,verifyManualReceipt,terminalApproval,approvalPhrase,withManualLock} from './deploy-aws-manual.mjs';

const execute=promisify(execFile),commit='a'.repeat(40);
const targetGroupArn=`arn:aws:elasticloadbalancing:${PRODUCTION.region}:${PRODUCTION.account}:targetgroup/manual-offline-fixture/1234567890abcdef`;
const principalArn=`arn:aws:iam::${PRODUCTION.account}:user/manual-deployment-fixture`;
const reference=version=>({LaunchTemplateId:PRODUCTION.launchTemplateId,Version:String(version)});
const parameter=(args,name)=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
const mutations=api=>api.calls.filter(call=>['put-object','create-launch-template-version','update-auto-scaling-group','start-instance-refresh','cancel-instance-refresh'].includes(call.operation));
const noDelay=async()=>{},cleanCheckout=async({commit})=>({commit,dirty:false});
const healthy=async()=>({status:200,json:async()=>({status:'ok',service:'bloodlink'})});

async function fixture(run){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-manual-rollout-'));
 try{
  const filename=`bloodlink-${commit}.tar.gz`,archive=path.join(root,filename),bytes=Buffer.from('offline validated AL2023 release fixture'),sha256=createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(archive,bytes);await fs.writeFile(archive+'.sha256',sha256+'  '+filename+'\n');
  await fs.writeFile(path.join(root,`bloodlink-${commit}.metadata.json`),JSON.stringify({schemaVersion:1,service:'bloodlink',gitCommit:commit,artifact:filename,sha256,sourceDateEpoch:1700000000,platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:'22.23.0',builderGlibcVersion:'2.34',healthPath:'/health',workerIncluded:true,workerEnabledByDefault:false}));
  await run({root,directory:root,archive,filename,bytes,sha256,commit,env:{AWS_TARGET_GROUP_ARN:targetGroupArn},sleep:noDelay,fetcher:healthy,checkCheckout:cleanCheckout});
 }finally{await fs.rm(root,{recursive:true,force:true});}
}

async function infrastructure(options={}){
 const bootstrap=await fs.readFile(new URL('../deploy/aws/user-data.sh',import.meta.url),'utf8');
 const text=bootstrap.replace("ARTIFACT_BUCKET=''",`ARTIFACT_BUCKET='${PRODUCTION.bucket}'`).replace("ARTIFACT_KEY=''","ARTIFACT_KEY='releases/old/release.tar.gz'").replace("ARTIFACT_VERSION_ID=''","ARTIFACT_VERSION_ID='old-s3-version'").replace("ARTIFACT_SHA256=''",`ARTIFACT_SHA256='${'b'.repeat(64)}'`).replace("CONFIG_SECRET_ARN=''","CONFIG_SECRET_ARN='private-setting-must-never-appear-in-receipts'");
 const sourceData={ImageId:'ami-025e9e08247b74eeb',SecurityGroupIds:['sg-00836aafaa6f999fe'],KeyName:'key-pair-1',IamInstanceProfile:{Arn:`arn:aws:iam::${PRODUCTION.account}:instance-profile/BloodLink-EC2-SSM-Role`},MetadataOptions:{HttpTokens:'required',HttpEndpoint:'enabled'},BlockDeviceMappings:[{DeviceName:'/dev/xvda',Ebs:{SnapshotId:'snap-00000000000000001',VolumeSize:20,Encrypted:true}}],UserData:Buffer.from(text).toString('base64')};
 const mixed={LaunchTemplate:{LaunchTemplateSpecification:{...reference(6),LaunchTemplateName:'derived-name-preserved-in-read-only-source'},Overrides:[{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480},CpuManufacturers:['intel','amd']},LaunchTemplateSpecification:{...reference(6),LaunchTemplateName:'derived-name-preserved-in-read-only-source'}}]},InstancesDistribution:{OnDemandBaseCapacity:0,OnDemandPercentageAboveBaseCapacity:40,SpotAllocationStrategy:'price-capacity-optimized'}};
 const group={AutoScalingGroupName:PRODUCTION.asg,AutoScalingGroupARN:`arn:aws:autoscaling:${PRODUCTION.region}:${PRODUCTION.account}:autoScalingGroup:offline-fixture:autoScalingGroupName/${PRODUCTION.asg}`,LaunchTemplate:null,MixedInstancesPolicy:mixed,DesiredCapacity:options.zero?0:1,DesiredCapacityType:'units',MinSize:0,MaxSize:3,HealthCheckType:'ELB',TargetGroupARNs:[targetGroupArn],VPCZoneIdentifier:'subnet-0f2159876469690b8,subnet-0aca3deaa513e462f',DefaultInstanceWarmup:180,Instances:options.zero?[]:[{InstanceId:'i-00000000000000001',HealthStatus:'Healthy',LifecycleState:'InService',LaunchTemplate:reference(6)}]};
 const original=asgTemplateConfiguration(group),calls=[],objects=new Map(),versions=new Map([['6',{LaunchTemplateId:PRODUCTION.launchTemplateId,VersionNumber:6,LaunchTemplateData:sourceData}]]);
 let active,refreshReads=0;
 const api={calls,group,objects,versions,original,sourceData,get active(){return active;},set active(value){active=value;}};
 api.aws=async(service,operation,args=[])=>{
  calls.push({service,operation,args:structuredClone(args)});
  if(service==='sts'&&operation==='get-caller-identity')return {Account:options.wrongAccount?'000000000000':PRODUCTION.account,Arn:principalArn};
  if(service==='s3api'){
   if(operation==='get-bucket-versioning')return {Status:'Enabled'};
   const key=parameter(args,'--key');
   if(operation==='put-object'){
    assert.equal(parameter(args,'--bucket'),PRODUCTION.bucket);assert.equal(parameter(args,'--if-none-match'),'*');assert.equal(parameter(args,'--checksum-algorithm'),'SHA256');
    if(options.failS3)throw new AwsOperationError(service,operation,'AccessDenied');
    if(objects.has(key))throw new AwsOperationError(service,operation,'PreconditionFailed');
    const bytes=await fs.readFile(parameter(args,'--body'));assert.equal(parameter(args,'--checksum-sha256'),createHash('sha256').update(bytes).digest('base64'));
    const entry={bytes,VersionId:'immutable-fixture-version-'+objects.size};objects.set(key,entry);return {VersionId:entry.VersionId};
   }
   if(operation==='head-object'){assert.ok(objects.has(key));return {VersionId:objects.get(key).VersionId};}
   if(operation==='get-object'){const entry=objects.get(key);assert.ok(entry);assert.equal(parameter(args,'--version-id'),entry.VersionId);await fs.writeFile(args.at(-1),entry.bytes);return {};}
  }
  if(service==='ec2'){
   assert.equal(parameter(args,'--launch-template-id')||parameter(args,'--launch-template-ids'),PRODUCTION.launchTemplateId);
   if(operation==='describe-launch-templates')return {LaunchTemplates:[{LaunchTemplateId:PRODUCTION.launchTemplateId}]};
   if(operation==='describe-launch-template-versions'){const version=versions.get(parameter(args,'--versions'));return {LaunchTemplateVersions:version?[structuredClone(version)]:[]};}
   if(operation==='create-launch-template-version'){
    assert.equal(parameter(args,'--source-version'),'6');assert.match(parameter(args,'--client-token'),/^bloodlink-[a-f0-9]{64}$/);
    const overrides=JSON.parse(await fs.readFile(parameter(args,'--launch-template-data').slice('file://'.length),'utf8'));
    assert.deepEqual(Object.keys(overrides).sort(),['BlockDeviceMappings','UserData']);assert.deepEqual(overrides.BlockDeviceMappings,sourceData.BlockDeviceMappings);
    const next={LaunchTemplateId:PRODUCTION.launchTemplateId,VersionNumber:7,LaunchTemplateData:{...sourceData,...overrides}};versions.set('7',next);return {LaunchTemplateVersion:structuredClone(next)};
   }
  }
  if(service==='autoscaling'){
   assert.equal(parameter(args,'--auto-scaling-group-name')||parameter(args,'--auto-scaling-group-names'),PRODUCTION.asg);
   if(operation==='describe-auto-scaling-groups')return {AutoScalingGroups:[structuredClone(group)]};
   if(operation==='describe-instance-refreshes'){
    if(!active)return {InstanceRefreshes:[]};
    if(args.includes('--instance-refresh-ids')&&['Pending','InProgress'].includes(active.Status)){
     refreshReads++;active.Status=options.failRefresh?'Failed':refreshReads===1?'InProgress':'Successful';
     if(active.Status==='Successful'||options.partialFleet)group.Instances=group.Instances.map(instance=>({...instance,LaunchTemplate:reference(7)}));
    }
    return {InstanceRefreshes:[structuredClone(active)]};
   }
   if(operation==='update-auto-scaling-group'){
    assert.equal(group.LaunchTemplate,null);assert.deepEqual(args.filter(argument=>argument.startsWith('--')),['--auto-scaling-group-name','--mixed-instances-policy']);
    const policy=JSON.parse(parameter(args,'--mixed-instances-policy')),version=policy.LaunchTemplate.LaunchTemplateSpecification.Version;
    if(options.failForwardUpdate&&version==='7'||options.failRecoveryUpdate&&version==='6')throw new AwsOperationError(service,operation,'AccessDenied');
    group.MixedInstancesPolicy=policy;return {};
   }
   if(operation==='start-instance-refresh'){
    if(options.refreshConflict)throw new AwsOperationError(service,operation,'InstanceRefreshInProgress');
    if(options.failRefreshStart)throw new AwsOperationError(service,operation,'AccessDenied');
    const preferences=JSON.parse(parameter(args,'--preferences'));
    assert.equal(args.includes('--desired-configuration'),false);assert.equal(Object.hasOwn(preferences,'SkipMatching'),false);assert.equal(preferences.AutoRollback,false);assert.equal(preferences.MinHealthyPercentage,100);
    active={InstanceRefreshId:'owned-manual-fixture-refresh',Status:'Pending'};
    if(options.ambiguousStart)throw new AwsOperationError(service,operation,'RequestTimeout');
    return {InstanceRefreshId:active.InstanceRefreshId};
   }
   if(operation==='cancel-instance-refresh'){assert.ok(active);active.Status='Cancelled';return {InstanceRefreshId:active.InstanceRefreshId};}
  }
  if(service==='elbv2'){
   assert.equal(parameter(args,'--target-group-arn')||parameter(args,'--target-group-arns'),targetGroupArn);
   if(operation==='describe-target-groups')return {TargetGroups:[{TargetGroupArn:targetGroupArn,TargetType:'instance',HealthCheckPath:'/health',Matcher:{HttpCode:'200'}}]};
   if(operation==='describe-target-health')return {TargetHealthDescriptions:group.Instances.map(instance=>({Target:{Id:instance.InstanceId},TargetHealth:{State:'healthy'}}))};
  }
  throw Error('Unexpected mocked manual AWS operation '+service+':'+operation);
 };
 return api;
}

async function savedFailure(run){let failure;try{await run();}catch(error){failure=error;}assert.ok(failure,'The deployment must fail');assert.ok(failure.receipt,'Failed manual runs retain their receipt');return {failure,state:JSON.parse(await fs.readFile(failure.receipt,'utf8'))};}

test('status at desired capacity zero uses only account/ASG reads and preserves all mixed policy fields',async()=>{
 const api=await infrastructure({zero:true}),before=structuredClone(api.group),status=await manualStatus({aws:api.aws});
 assert.equal(status.readOnly,true);assert.equal(status.profile,'bloodlink-deploy');assert.equal(status.desiredCapacity,0);assert.equal(status.currentVersion,'6');assert.equal(status.rolloutAllowed,false);assert.deepEqual(status.blockedBy,['ZERO_DESIRED_CAPACITY']);assert.deepEqual(status.configuration,api.original);
 assert.deepEqual(api.calls.map(call=>call.operation),['get-caller-identity','describe-auto-scaling-groups']);assert.deepEqual(api.group,before);assert.equal(mutations(api).length,0);
});

test('plan and manual deployment at zero capacity never request approval or issue AWS writes',()=>fixture(async args=>{
 const api=await infrastructure({zero:true});let approvals=0,checkouts=0;
 const plan=await manualPlan({...args,aws:api.aws});assert.equal(plan.phase,'blocked');assert.equal(plan.noAwsWrites,true);
 await assert.rejects(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>{approvals++;return true;},checkCheckout:async()=>{checkouts++;}}),error=>error instanceof ZeroDesiredCapacityError);
 assert.equal(approvals,0);assert.equal(checkouts,0);assert.equal(mutations(api).length,0);assert.equal(api.group.DesiredCapacity,0);
 await assert.rejects(()=>fs.access(path.join(args.root,'.next/aws-deployment-manual.lock')));
}));

test('a missing approval callback or declined manual approval cannot reach S3 publication',()=>fixture(async args=>{
 const api=await infrastructure();await assert.rejects(()=>deployManually({...args,aws:api.aws}),error=>error instanceof ApprovalDeclinedError);assert.equal(api.calls.length,0);
 let approvals=0;
 const {failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async review=>{approvals++;assert.equal(review.account,PRODUCTION.account);assert.equal(review.profile,PROFILE);assert.equal(review.principalArn,principalArn);assert.equal(review.archiveSha256,args.sha256);return false;}}));
 assert.ok(failure instanceof ApprovalDeclinedError);assert.equal(approvals,1);assert.equal(mutations(api).length,0);assert.equal(state.rollbackRequired,false);
}));

test('noninteractive approval is refused before output or a deployment action',async()=>{
 let output=false;await assert.rejects(()=>terminalApproval({commit,previousAsgConfiguration:{}},{input:{isTTY:false},output:{isTTY:true,write:()=>{output=true;}}}),/interactive terminal/);assert.equal(output,false);
 assert.equal(approvalPhrase(commit),'DEPLOY '+PRODUCTION.asg+' '+commit);assert.throws(()=>approvalPhrase('short'),/40-character/);
});

test('terminal approval accepts only the exact full deployment phrase and keeps the policy snapshot out of terminal output',{timeout:3000},async()=>{
 for(const answer of ['', 'yes', approvalPhrase(commit).replace(commit,'b'.repeat(40)), approvalPhrase(commit)]){
  const input=new PassThrough();input.isTTY=true;let transcript='',queued=false;
  const output=new Writable({write(chunk,encoding,done){transcript+=chunk.toString();if(!queued&&transcript.includes('to proceed, or press Enter')){queued=true;setImmediate(()=>input.write(answer+'\n'));}done();}});output.isTTY=true;output.columns=120;
  try{const accepted=await terminalApproval({commit,previousAsgConfiguration:{privateFixture:'DO_NOT_PRINT_POLICY_CONTENT'}},{input,output});assert.equal(accepted,answer===approvalPhrase(commit));assert.doesNotMatch(transcript,/DO_NOT_PRINT_POLICY_CONTENT/);assert.match(transcript,/mixedPolicySha256/);}
  finally{input.destroy();output.end();}
 }
});

test('approved deployment reuses immutable artifacts, preserves the full mixed policy, and writes unique private receipts',()=>fixture(async args=>{
 const api=await infrastructure();let approvals=0,checkouts=0;
 const options={...args,aws:api.aws,confirm:async review=>{approvals++;assert.deepEqual(review.previousAsgConfiguration,api.original);assert.equal(review.desiredCapacity,1);return true;},checkCheckout:async value=>{checkouts++;assert.equal(value.requireClean,true);assert.equal(value.commit,commit);return {commit,dirty:false};}};
 const state=await runManualDeployment(options),expected=asgTemplateConfiguration({MixedInstancesPolicy:api.original.MixedInstancesPolicy},{version:'7'});
 assert.equal(state.phase,'successful');assert.equal(state.newLaunchTemplateVersion,'7');assert.equal(state.artifactSha256,args.sha256);assert.equal(state.artifactVersionId,'immutable-fixture-version-0');assert.equal(api.objects.size,3);assert.deepEqual(asgTemplateConfiguration(api.group),expected);
 assert.equal(state.refreshMode,'group-configuration');assert.equal(state.refreshStartOutcome,'accepted');assert.equal(api.active.DesiredConfiguration,undefined);
 assert.deepEqual(api.group.MixedInstancesPolicy.LaunchTemplate.Overrides[0].InstanceRequirements,api.original.MixedInstancesPolicy.LaunchTemplate.Overrides[0].InstanceRequirements);assert.deepEqual(api.group.MixedInstancesPolicy.InstancesDistribution,api.original.MixedInstancesPolicy.InstancesDistribution);assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.Overrides[0].LaunchTemplateSpecification.Version,'7');assert.equal(api.group.LaunchTemplate,null);assert.equal(api.group.DesiredCapacity,1);
 const originalReceipt=await fs.readFile(state.receipt,'utf8');assert.doesNotMatch(originalReceipt,/UserData|private-setting-must-never-appear|IamInstanceProfile/);assert.equal((await fs.stat(state.receipt)).mode&0o777,0o600);
 const second=await runManualDeployment({...options,expectedVersion:'7',confirm:async()=>{approvals++;return true;}});assert.equal(second.phase,'already-deployed');assert.notEqual(second.receipt,state.receipt);assert.equal(await fs.readFile(state.receipt,'utf8'),originalReceipt);assert.equal(approvals,2);assert.equal(checkouts,4);
 assert.equal(api.calls.filter(call=>call.operation==='create-launch-template-version').length,1);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,1);assert.equal(api.calls.filter(call=>call.operation==='get-object').length,3);
 for(const call of api.calls.filter(call=>call.operation==='update-auto-scaling-group'))assert.ok(call.args.every(argument=>!/^--(?:desired-capacity|min-size|max-size|launch-template)$/.test(argument)));
}));

test('manual plans and new deployments refuse active refreshes without assuming ownership or asking approval',()=>fixture(async args=>{
 const api=await infrastructure();api.active={InstanceRefreshId:'external-attribute-refresh',Status:'InProgress'};let approvals=0;
 await assert.rejects(()=>manualPlan({...args,aws:api.aws}),/Active refreshes are never adopted/);
 await assert.rejects(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>{approvals++;return true;}}),/Active refreshes are never adopted/);
 assert.equal(approvals,0);assert.equal(mutations(api).length,0);assert.equal(api.active.Status,'InProgress');
}));

test('manual uncertain refresh starts retain the private receipt and surface recovery without retrying or restoring',()=>fixture(async args=>{
 const api=await infrastructure({ambiguousStart:true}),{failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.equal(state.refreshMode,'group-configuration');assert.equal(state.refreshStartOutcome,'uncertain');assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);assert.equal(state.instanceRefreshId,undefined);
 assert.match(state.recovery,/no retry, adoption, cancellation or pointer restoration/);assert.equal(failure.deploymentRecovery.refreshStartOutcome,'uncertain');assert.equal(failure.deploymentRecovery.rollbackRequired,true);
 assert.equal(api.calls.filter(c=>c.operation==='start-instance-refresh').length,1);assert.equal(api.calls.filter(c=>c.operation==='cancel-instance-refresh').length,0);assert.equal(api.calls.filter(c=>c.operation==='update-auto-scaling-group').length,1);
 assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'7');assert.equal(api.group.DesiredCapacity,1);assert.equal((await fs.stat(failure.receipt)).mode&0o777,0o600);
 assert.doesNotMatch(await fs.readFile(failure.receipt,'utf8'),/UserData|private-setting-must-never-appear/);
}));

test('a refresh-in-progress API rejection prevents restoration even when history does not yet expose the conflict',()=>fixture(async args=>{
 const api=await infrastructure({refreshConflict:true}),{failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.equal(state.refreshStartOutcome,'rejected');assert.equal(state.refreshConflict,true);assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);assert.equal(state.instanceRefreshId,undefined);assert.equal(failure.deploymentRecovery.refreshConflict,true);
 assert.match(state.recovery,/another instance refresh in progress/);assert.equal(api.calls.filter(c=>c.operation==='start-instance-refresh').length,1);assert.equal(api.calls.filter(c=>c.operation==='cancel-instance-refresh').length,0);assert.equal(api.calls.filter(c=>c.operation==='update-auto-scaling-group').length,1);
 assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'7');assert.equal(api.group.DesiredCapacity,1);
}));

test('receipt verification rechecks the complete policy, pinned artifact and healthy fleet using reads only',()=>fixture(async args=>{
 const api=await infrastructure(),state=await runManualDeployment({...args,aws:api.aws,confirm:async()=>true}),before=mutations(api).length;let fetches=0;
 const verified=await verifyManualReceipt({receipt:state.receipt,env:args.env,aws:api.aws,fetcher:async(...parameters)=>{fetches++;assert.equal(parameters[0],PRODUCTION.healthUrl);return healthy();}});
 assert.equal(verified.healthy,true);assert.equal(verified.readOnly,true);assert.equal(verified.noAwsWrites,true);assert.equal(verified.version,'7');assert.equal(mutations(api).length,before);assert.equal(fetches,1);
 api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity=80;await assert.rejects(()=>verifyManualReceipt({receipt:state.receipt,env:args.env,aws:api.aws,fetcher:healthy}),/complete mixed policy/);assert.equal(mutations(api).length,before);
}));

test('failed S3 publication leaves the original ASG untouched and retains a failure receipt',()=>fixture(async args=>{
 const api=await infrastructure({failS3:true}),{failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.ok(failure instanceof AwsOperationError);assert.match(state.failure,/s3api:put-object:AccessDenied/);assert.equal(state.rollbackRequired,false);assert.deepEqual(asgTemplateConfiguration(api.group),api.original);assert.deepEqual(mutations(api).map(call=>call.operation),['put-object']);
 await assert.rejects(()=>fs.access(path.join(args.root,'.next/aws-deployment-manual.lock')));
}));

test('a denied forward ASG write verifies the unchanged full policy without starting a refresh or issuing rollback writes',()=>fixture(async args=>{
 const api=await infrastructure({failForwardUpdate:true}),{state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.equal(state.pointerUpdateOutcome,'rejected');assert.equal(state.previousConfigurationVerified,true);assert.equal(state.rollbackRequired,false);assert.deepEqual(asgTemplateConfiguration(api.group),api.original);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
}));

test('a denied refresh start restores and verifies the entire previous mixed policy without changing capacity',()=>fixture(async args=>{
 const api=await infrastructure({failRefreshStart:true}),{state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.equal(state.phase,'failed');assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.deepEqual(state.previousAsgConfiguration,api.original);assert.deepEqual(asgTemplateConfiguration(api.group),api.original);assert.equal(api.group.DesiredCapacity,1);assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,2);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,1);
}));

test('failed refreshes restore launch configuration but explicitly retain partial-fleet recovery work',()=>fixture(async args=>{
 const api=await infrastructure({failRefresh:true,partialFleet:true}),{state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.equal(state.instanceRefreshId,'owned-manual-fixture-refresh');assert.equal(state.pointerRestored,true);assert.equal(state.rollbackRequired,true);assert.deepEqual(asgTemplateConfiguration(api.group),api.original);assert.equal(api.group.Instances[0].LaunchTemplate.Version,'7');assert.match(state.recovery,/review the fleet/);
}));

test('a failed rollback write never claims restoration or hides the original failure',()=>fixture(async args=>{
 const api=await infrastructure({failRefreshStart:true,failRecoveryUpdate:true}),{failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true}));
 assert.match(failure.message,/start-instance-refresh/);assert.equal(state.pointerRestored,undefined);assert.equal(state.rollbackRequired,true);assert.match(state.recovery,/manual recovery/);assert.equal(api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version,'7');assert.equal(api.group.DesiredCapacity,1);
}));

test('capacity dropping to zero during approval blocks every deployment mutation',()=>fixture(async args=>{
 const api=await infrastructure(),{failure,state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>{api.group.DesiredCapacity=0;return true;}}));
 assert.ok(failure instanceof ZeroDesiredCapacityError);assert.equal(state.blockedByZeroCapacity,true);assert.equal(mutations(api).length,0);assert.equal(api.group.DesiredCapacity,0);
}));

test('zero capacity observed after publication, version creation or ASG update prevents subsequent writes and recovery',()=>fixture(async args=>{
 for(const stage of ['put-object','create-launch-template-version','update-auto-scaling-group']){
  const api=await infrastructure(),raw=api.aws;let zero=false;
  const aws=async(service,operation,parameters=[])=>{if(zero&&mutations({calls:[{operation}]}).length)assert.fail('No writes after zero at '+stage);const result=await raw(service,operation,parameters);if(operation===stage&&!zero){api.group.DesiredCapacity=0;zero=true;}return result;};
  const {failure,state}=await savedFailure(()=>runManualDeployment({...args,aws,confirm:async()=>true}));assert.ok(failure instanceof ZeroDesiredCapacityError);assert.equal(state.blockedByZeroCapacity,true);assert.equal(api.group.DesiredCapacity,0);assert.equal(api.calls.filter(call=>call.operation==='start-instance-refresh').length,0);
  if(stage==='put-object')assert.equal(api.calls.filter(call=>call.operation==='put-object').length,1);
  if(stage==='create-launch-template-version')assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,0);
  if(stage==='update-auto-scaling-group'){assert.equal(api.calls.filter(call=>call.operation==='update-auto-scaling-group').length,1);assert.equal(state.rollbackRequired,true);assert.equal(state.pointerRestored,undefined);}
 }
}));

test('artifact bytes or mixed-policy drift during approval invalidate the reviewed operation before any AWS write',()=>fixture(async args=>{
 for(const drift of ['artifact','mixed-policy']){
  await fs.writeFile(args.archive,args.bytes);const api=await infrastructure();
  const {state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>{if(drift==='artifact')await fs.writeFile(args.archive,'changed after approval review');else api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity=75;return true;}}));
  assert.equal(state.phase,'failed');assert.equal(mutations(api).length,0);if(drift==='mixed-policy')assert.equal(api.group.MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity,75);
 }
}));

test('a checkout that changes during approval blocks writes even after the user confirms',()=>fixture(async args=>{
 const api=await infrastructure();let checks=0;
 const {state}=await savedFailure(()=>runManualDeployment({...args,aws:api.aws,confirm:async()=>true,checkCheckout:async()=>{if(++checks===2)throw Error('Checkout changed during approval');return {commit,dirty:false};}}));
 assert.equal(checks,2);assert.equal(state.rollbackRequired,false);assert.equal(mutations(api).length,0);
}));

test('the profile environment excludes credential values without evaluating secret getters',()=>{
 const source={PATH:'/offline-fixture/bin',AWS_REGION:'wrong-region',AWS_DEFAULT_REGION:'wrong-region'};
 for(const key of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_SECURITY_TOKEN','AWS_PROFILE','AWS_DEFAULT_PROFILE','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_ROLE_ARN','AWS_CONTAINER_CREDENTIALS_FULL_URI','AWS_ENDPOINT_URL','AWS_ENDPOINT_URL_STS'])Object.defineProperty(source,key,{enumerable:true,get(){assert.fail('Credential/endpoint getter was read: '+key);}});
 const result=manualAwsEnvironment(source);assert.equal(result.PATH,source.PATH);assert.equal(result.AWS_PROFILE,'bloodlink-deploy');assert.equal(result.AWS_DEFAULT_PROFILE,'bloodlink-deploy');assert.equal(result.AWS_REGION,PRODUCTION.region);assert.equal(result.AWS_DEFAULT_REGION,PRODUCTION.region);assert.equal(result.AWS_ACCESS_KEY_ID,undefined);assert.equal(result.AWS_SECRET_ACCESS_KEY,undefined);assert.equal(result.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS,'true');assert.equal(result.AWS_EC2_METADATA_DISABLED,'true');
});

test('the profile adapter pins the profile/Region, requires approval before writes and redacts provider diagnostics',async()=>{
 const calls=[];let approved=false;
 const source={PATH:'/offline-fixture/bin'};Object.defineProperty(source,'AWS_SECRET_ACCESS_KEY',{enumerable:true,get(){assert.fail('Secret values must not be read');}});
 const aws=profileAws({sourceEnvironment:source,isApproved:()=>approved,runner:async(command,args,options)=>{calls.push({command,args,options});return {stdout:'{}'};}});
 await aws('sts','get-caller-identity');await assert.rejects(()=>aws('s3api','put-object',[]),error=>error instanceof ApprovalDeclinedError);assert.equal(calls.length,1);
 approved=true;await aws('s3api','put-object',[]);await aws('autoscaling','start-instance-refresh',[]);
 for(const call of calls){assert.equal(call.command,'aws');assert.equal(parameter(call.args,'--profile'),'bloodlink-deploy');assert.equal(parameter(call.args,'--region'),PRODUCTION.region);assert.equal(call.options.env.AWS_PROFILE,'bloodlink-deploy');assert.equal(call.options.env.AWS_SECRET_ACCESS_KEY,undefined);}
 assert.equal(calls.at(-1).options.env.AWS_MAX_ATTEMPTS,'1');
 const denied=profileAws({sourceEnvironment:{},isApproved:()=>true,runner:async()=>{throw {stderr:'An error occurred (AccessDenied) PRIVATE_PROVIDER_DETAILS AWS_SECRET_ACCESS_KEY=secret',message:'private error'};}});
 await assert.rejects(()=>denied('s3api','put-object',[]),error=>error instanceof AwsOperationError&&error.code==='AccessDenied'&&!/PRIVATE|secret/.test(error.message));
});

test('the manual adapter refuses instance lifecycle, capacity and IAM operations even after approval',async()=>{
 let called=false;const aws=profileAws({isApproved:()=>true,sourceEnvironment:{},runner:async()=>{called=true;return {stdout:'{}'};}});
 for(const [service,operation] of [['ec2','run-instances'],['ec2','terminate-instances'],['autoscaling','set-desired-capacity'],['autoscaling','create-auto-scaling-group'],['iam','put-user-policy'],['ec2','modify-launch-template']])await assert.rejects(()=>aws(service,operation,[]),/outside the reviewed/);
 assert.equal(called,false);
});

test('the local lock serializes manual deployments, releases on failure and never silently removes stale locks',()=>fixture(async args=>{
 let started,release;const entered=new Promise(resolve=>{started=resolve;}),held=new Promise(resolve=>{release=resolve;});
 const first=withManualLock(args,async()=>{started();await held;return 'first-complete';});await entered;
 await assert.rejects(()=>withManualLock(args,async()=>assert.fail('Concurrent deployment must not enter')),/local lock/);release();assert.equal(await first,'first-complete');
 const file=path.join(args.root,'.next/aws-deployment-manual.lock');await assert.rejects(()=>fs.access(file));
 await assert.rejects(()=>withManualLock(args,async()=>{throw Error('Callback failed');}),/Callback failed/);await assert.rejects(()=>fs.access(file));
 await fs.writeFile(file,'stale fixture receipt reference',{mode:0o600});await assert.rejects(()=>withManualLock(args,async()=>assert.fail('Stale lock must block')),/interrupted manual deployment/);assert.equal(await fs.readFile(file,'utf8'),'stale fixture receipt reference');
}));

test('the manual CLI rejects noninteractive execution and unsupported approval shortcuts without invoking AWS',()=>fixture(async args=>{
 const bin=path.join(args.root,'offline-bin'),marker=path.join(args.root,'unexpected-aws');await fs.mkdir(bin);
 await fs.writeFile(path.join(bin,'aws'),`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'Unexpected mocked AWS call');process.exit(1);\n`,{mode:0o700});
 const script=new URL('./deploy-aws-manual.mjs',import.meta.url).pathname,env={...process.env,PATH:bin};
 await assert.rejects(()=>execute(process.execPath,[script,'deploy','--directory',args.directory,'--commit',commit],{env}),error=>error.code===1&&/interactive terminal/.test(error.stderr));
 for(const option of ['--yes','--approve','--profile','--region'])await assert.rejects(()=>execute(process.execPath,[script,'status',option,'anything'],{env}),error=>error.code===1&&/unsupported manual deployment option/.test(error.stderr));
 const validated=await execute(process.execPath,[script,'validate','--directory',args.directory,'--commit',commit],{env});assert.equal(JSON.parse(validated.stdout).offline,true);await assert.rejects(()=>fs.access(marker));
}));
