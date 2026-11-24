import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {
 PRODUCTION,inspectUserData,patchUserData,launchTemplateOverrides,assertPreservedTemplate,
 deploymentConfiguration,assertDeploymentEvent,validateRelease,assertHealthyFleet,
 monitorRefresh,AwsOperationError,uploadImmutableRelease,asgTemplateConfiguration,instanceRefreshRequest,
} from './deploy-aws.mjs';

// All AWS, clock and HTTP operations in this file are injected fixtures.
// These tests do not contact AWS, the deployed website, Neon or Resend.
test('attribute-based refreshes omit both unsupported fields and leave complete configuration unchanged',()=>{
 const configuration={MixedInstancesPolicy:{LaunchTemplate:{LaunchTemplateSpecification:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'6'},Overrides:[{InstanceType:'m7i.large'},{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480}}}]},InstancesDistribution:{OnDemandBaseCapacity:0,OnDemandPercentageAboveBaseCapacity:100,SpotAllocationStrategy:'price-capacity-optimized'}}};
 const before=structuredClone(configuration),request=instanceRefreshRequest({},configuration);
 assert.equal(request.mode,'group-configuration');assert.deepEqual(request.configurationArguments,[]);assert.equal(Object.hasOwn(request.preferences,'SkipMatching'),false);assert.equal(request.preferences.InstanceWarmup,180);
 assert.equal(request.preferences.MinHealthyPercentage,100);assert.equal(request.preferences.MaxHealthyPercentage,110);assert.equal(request.preferences.AutoRollback,false);assert.deepEqual(configuration,before);
 assert.equal(instanceRefreshRequest({DefaultInstanceWarmup:0},configuration).preferences.InstanceWarmup,0);
 assert.equal(instanceRefreshRequest({DefaultInstanceWarmup:300},configuration).preferences.InstanceWarmup,300);
});

test('simple and explicit-instance mixed refreshes retain desired configuration and skip matching',()=>{
 for(const configuration of [{LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'6'}},{MixedInstancesPolicy:{LaunchTemplate:{LaunchTemplateSpecification:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'6'},Overrides:[{InstanceType:'m7i.large'}]}}}]){
  const request=instanceRefreshRequest({DefaultInstanceWarmup:240},configuration);
  assert.equal(request.mode,'desired-configuration');assert.equal(request.preferences.SkipMatching,true);assert.equal(request.preferences.InstanceWarmup,240);assert.equal(request.configurationArguments[0],'--desired-configuration');assert.deepEqual(JSON.parse(request.configurationArguments[1]),configuration);
 }
});

const commit='a'.repeat(40),oldDigest='b'.repeat(64),nextDigest='c'.repeat(64);
const targetGroupArn='arn:aws:elasticloadbalancing:ap-southeast-2:753974371855:targetgroup/bloodlink-target-group/1234567890abcdef';
const config=deploymentConfiguration({AWS_TARGET_GROUP_ARN:targetGroupArn});
const nextArtifact={key:'releases/'+commit+'/bloodlink-'+commit+'.tar.gz',versionId:'new-Version_123+/=',sha256:nextDigest};
const encode=text=>Buffer.from(text).toString('base64');
const decode=encoded=>Buffer.from(encoded,'base64').toString('utf8');
async function filledUserData(){
 const template=await fs.readFile(new URL('../deploy/aws/user-data.sh',import.meta.url),'utf8');
 return template.replace("ARTIFACT_BUCKET=''","ARTIFACT_BUCKET='"+PRODUCTION.bucket+"'")
  .replace("ARTIFACT_KEY=''","ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'")
  .replace("ARTIFACT_VERSION_ID=''","ARTIFACT_VERSION_ID='previous-Version_123+/='")
  .replace("ARTIFACT_SHA256=''","ARTIFACT_SHA256='"+oldDigest+"'")
  .replace("CONFIG_SECRET_ARN=''","CONFIG_SECRET_ARN='arn:aws:secretsmanager:ap-southeast-2:753974371855:secret:unchanged-fixture-config'");
}
async function fixture(run){const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-deployment-test-')));try{return await run(root);}finally{await fs.rm(root,{recursive:true,force:true});}}
function group(version='8'){
 return {AutoScalingGroupName:PRODUCTION.asg,AutoScalingGroupARN:'arn:aws:autoscaling:ap-southeast-2:753974371855:autoScalingGroup:fixture-uuid:autoScalingGroupName/'+PRODUCTION.asg,
  LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:version},HealthCheckType:'ELB',TargetGroupARNs:[targetGroupArn],DesiredCapacity:2,
  Instances:['i-fixture1','i-fixture2'].map(InstanceId=>({InstanceId,HealthStatus:'Healthy',LifecycleState:'InService',LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:version}}))};
}
function targetHealth(){return {TargetHealthDescriptions:['i-fixture1','i-fixture2'].map(Id=>({Target:{Id,Port:3000},TargetHealth:{State:'healthy'}}))};}
function mixedGroup(version='8'){
 const source=group(version),reference=structuredClone(source.LaunchTemplate);reference.LaunchTemplateName='existing-template';source.LaunchTemplate=null;
 source.MixedInstancesPolicy={LaunchTemplate:{LaunchTemplateSpecification:reference,Overrides:[{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480}}}]},InstancesDistribution:{OnDemandBaseCapacity:0,OnDemandPercentageAboveBaseCapacity:40,SpotAllocationStrategy:'price-capacity-optimized'}};
 return source;
}
async function releaseFixture(root){
 const filename='bloodlink-'+commit+'.tar.gz',archive=path.join(root,filename),bytes=Buffer.from('validated release fixture, not a real production archive');
 const sha256=createHash('sha256').update(bytes).digest('hex');
 const metadata={schemaVersion:1,service:'bloodlink',gitCommit:commit,artifact:filename,sha256,sourceDateEpoch:1700000000,platform:'linux',architecture:'x64',operatingSystem:'Amazon Linux 2023',nodeMajor:22,builderNodeVersion:'22.12.0',builderGlibcVersion:'2.34',healthPath:'/health',workerIncluded:true,workerEnabledByDefault:false};
 await fs.writeFile(archive,bytes);await fs.writeFile(archive+'.sha256',sha256+'  '+filename+'\n');
 const metadataFile=path.join(root,'bloodlink-'+commit+'.metadata.json');await fs.writeFile(metadataFile,JSON.stringify(metadata));
 return {archive,filename,metadata,metadataFile,sha256};
}

test('the shipped shell User Data is patched only at the three artifact values',async()=>{
 const original=await filledUserData(),before=inspectUserData(encode(original));
 assert.equal(before.artifact.sha256,oldDigest);assert.equal(before.assignments.AWS_REGION.value,PRODUCTION.region);
 const patched=patchUserData(encode(original),nextArtifact),after=inspectUserData(patched);
 assert.deepEqual(after.artifact,nextArtifact);
 let expected=original;
 for(const name of ['ARTIFACT_KEY','ARTIFACT_VERSION_ID','ARTIFACT_SHA256'].sort((a,b)=>before.assignments[b].start-before.assignments[a].start)){
  const value={ARTIFACT_KEY:nextArtifact.key,ARTIFACT_VERSION_ID:nextArtifact.versionId,ARTIFACT_SHA256:nextArtifact.sha256}[name];
  const {start,end}=before.assignments[name];expected=expected.slice(0,start)+"'"+value+"'"+expected.slice(end);
 }
 assert.equal(decode(patched),expected,'all unrelated shell bytes, service settings and secret references must be preserved');
 assert.ok(decode(patched).includes('ARTIFACT_SHA256="${ARTIFACT_SHA256,,}"'),'existing runtime digest normalization is preserved');
 assert.equal(patchUserData(patched,nextArtifact),patched,'an identical reference is idempotent');
});

test('User Data patching preserves CRLF, whitespace, inline comments and unrelated multiline content',async()=>{
 const text=(await filledUserData()).replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'","  export ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'  # preserve this comment")
  .replace('set -Eeuo pipefail',"cat <<'UNCHANGED_TEXT'\nUnrelated text, quotes: \"hello\" and '$HOME'.\nUNCHANGED_TEXT\nset -Eeuo pipefail").replaceAll('\n','\r\n');
 const patched=decode(patchUserData(encode(text),nextArtifact));
 assert.ok(patched.includes("  export ARTIFACT_KEY='"+nextArtifact.key+"'  # preserve this comment\r\n"));
 assert.ok(patched.includes("cat <<'UNCHANGED_TEXT'\r\nUnrelated text, quotes: \"hello\" and '$HOME'.\r\nUNCHANGED_TEXT\r\n"));
 assert.equal(patched.replaceAll('\r\n','').includes('\n'),false,'line endings must not be normalized');
 assert.deepEqual(inspectUserData(encode(patched)).artifact,nextArtifact);
});

test('duplicate, late, dynamic and missing artifact assignments are refused without leaking User Data',async()=>{
 const text=await filledUserData(),privateMarker='private-fixture-content-must-not-appear-in-errors';
 const variants=[
  text.replace("ARTIFACT_VERSION_ID='previous-Version_123+/='","ARTIFACT_VERSION_ID='previous-Version_123+/='\nARTIFACT_KEY='duplicate'"),
  text+"\nARTIFACT_KEY='late-reassignment'\n",
  text.replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'",'ARTIFACT_KEY="${PRIVATE_REFERENCE}"'),
  text.replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'",'ARTIFACT_KEY=$(echo '+privateMarker+')'),
  text.replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'",'# no artifact key assignment'),
  text.replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'","ARTIFACT_KEY = 'not-a-shell-assignment'"),
  text.replace("ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'","ARTIFACT_KEY='releases/previous/bloodlink-previous.tar.gz'#this-is-part-of-the-value"),
 ];
 for(const variant of variants)assert.throws(()=>patchUserData(encode(variant+'\n# '+privateMarker),nextArtifact),error=>{
  assert.doesNotMatch(error.message,new RegExp(privateMarker));assert.doesNotMatch(error.message,/CONFIG_SECRET_ARN=|BEGIN|PRIVATE_REFERENCE/);return true;
 });
});

test('User Data rejects foreign destinations, incomplete references, noncanonical base64 and unsupported formats',async()=>{
 const text=await filledUserData();
 for(const value of ['%%%','YQ=','YQ===',encode(text)+'\n',encode('#cloud-config\nruncmd: []\n'),encode('MIME-Version: 1.0\nContent-Type: multipart/mixed\n'),Buffer.from([0xff,0xfe]).toString('base64'),encode(text+'\0'),encode(text+'#'.repeat(16384))])assert.throws(()=>inspectUserData(value));
 for(const changed of [text.replace(PRODUCTION.region,'us-east-1'),text.replace(PRODUCTION.bucket,'unapproved-bucket'),text.replace("ARTIFACT_VERSION_ID='previous-Version_123+/='","ARTIFACT_VERSION_ID='null'"),text.replace(oldDigest,'short')])assert.throws(()=>inspectUserData(encode(changed)));
 for(const artifact of [{...nextArtifact,key:'bad\nkey'},{...nextArtifact,versionId:'null'},{...nextArtifact,versionId:''},{...nextArtifact,versionId:"quoted'ID"},{...nextArtifact,sha256:'D'.repeat(64)},{...nextArtifact,sha256:'short'}])assert.throws(()=>patchUserData(encode(text),artifact));
});

test('Launch Template overrides explicitly preserve snapshot mappings without copying response-only settings',()=>{
 const source={ImageId:'ami-1234',InstanceType:'t3.small',MetadataOptions:{HttpTokens:'required',State:'applied'},BlockDeviceMappings:[{DeviceName:'/dev/xvda',Ebs:{SnapshotId:'snap-1234',VolumeSize:25,Encrypted:true}}],UserData:'previous'};
 const overrides=launchTemplateOverrides(source,'patched');
 assert.deepEqual(overrides,{UserData:'patched',BlockDeviceMappings:source.BlockDeviceMappings});
 assert.notEqual(overrides.BlockDeviceMappings,source.BlockDeviceMappings);
 overrides.BlockDeviceMappings[0].Ebs.VolumeSize=30;assert.equal(source.BlockDeviceMappings[0].Ebs.VolumeSize,25);
 assert.deepEqual(launchTemplateOverrides({ImageId:'ami-1234'},'patched'),{UserData:'patched'});
});

test('created Launch Template data must preserve every setting except User Data',()=>{
 const source={ImageId:'ami-1234',InstanceType:'t3.small',SecurityGroupIds:['sg-1234'],IamInstanceProfile:{Arn:'arn:aws:iam::753974371855:instance-profile/unchanged'},BlockDeviceMappings:[{DeviceName:'/dev/xvda',Ebs:{SnapshotId:'snap-1234'}}],UserData:'previous'};
 assert.doesNotThrow(()=>assertPreservedTemplate(source,{...source,UserData:'patched'},'patched'));
 for(const changed of [{...source,UserData:'wrong'},{...source,UserData:'patched',ImageId:'ami-other'},{...source,UserData:'patched',SecurityGroupIds:[]},{...source,UserData:'patched',BlockDeviceMappings:[]},{...source,UserData:'patched',ExtraSetting:true}])assert.throws(()=>assertPreservedTemplate(source,changed,'patched'),/changed Launch Template settings/);
 assert.equal(source.UserData,'previous');
});

test('simple and mixed configuration snapshots change only approved versions and omit redundant names',()=>{
 const simple=group('6');simple.LaunchTemplate.LaunchTemplateName='existing-template';
 assert.deepEqual(asgTemplateConfiguration(simple,{version:'9'}),{LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'9'}});assert.equal(simple.LaunchTemplate.Version,'6');
 const source=mixedGroup('6'),original=structuredClone(source),expected=structuredClone(source.MixedInstancesPolicy);
 delete expected.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateName;expected.LaunchTemplate.LaunchTemplateSpecification.Version='9';
 const changed=asgTemplateConfiguration(source,{version:'9'});assert.deepEqual(changed,{MixedInstancesPolicy:expected});assert.deepEqual(source,original,'the read response remains unchanged');
 changed.MixedInstancesPolicy.LaunchTemplate.Overrides[0].InstanceRequirements.VCpuCount.Min=2;
 assert.equal(source.MixedInstancesPolicy.LaunchTemplate.Overrides[0].InstanceRequirements.VCpuCount.Min,1,'request policy is a deep copy');
});

test('explicit override templates update with their approved base while preserving weights and instance settings',()=>{
 const source=mixedGroup('6');source.MixedInstancesPolicy.LaunchTemplate.Overrides=[{InstanceType:'m6i.large',WeightedCapacity:'2',LaunchTemplateSpecification:{LaunchTemplateId:PRODUCTION.launchTemplateId,LaunchTemplateName:'existing-template',Version:'6'}}];
 const changed=asgTemplateConfiguration(source,{version:'9'}).MixedInstancesPolicy,override=changed.LaunchTemplate.Overrides[0];
 assert.deepEqual(override,{InstanceType:'m6i.large',WeightedCapacity:'2',LaunchTemplateSpecification:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'9'}});assert.equal(source.MixedInstancesPolicy.LaunchTemplate.Overrides[0].LaunchTemplateSpecification.Version,'6');
});

test('ambiguous mixed layouts, aliases, foreign override templates and conflicting distributions fail closed',()=>{
 const variants=[];
 for(const version of ['$Latest','$Default'])variants.push(mixedGroup(version));
 let changed=mixedGroup('6');changed.LaunchTemplate=group('6').LaunchTemplate;variants.push(changed);
 changed=mixedGroup('6');changed.MixedInstancesPolicy.LaunchTemplate.Overrides={};variants.push(changed);
 for(const specification of [{LaunchTemplateId:'lt-other',Version:'6'},{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'5'},{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'$Latest'},{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'$Default'},{LaunchTemplateName:'existing-template',Version:'6'},null]){
  changed=mixedGroup('6');changed.MixedInstancesPolicy.LaunchTemplate.Overrides[0].LaunchTemplateSpecification=specification;variants.push(changed);
 }
 changed=mixedGroup('6');changed.MixedInstancesPolicy.InstancesDistribution.DistributionSegments=[];variants.push(changed);
 for(const source of variants)assert.throws(()=>asgTemplateConfiguration(source,{version:'9'}));
 assert.throws(()=>asgTemplateConfiguration({LaunchTemplate:null,MixedInstancesPolicy:{}}));
});

test('mixed fleet health counts capacity weights without changing the desired capacity or instance requirements',()=>{
 const source=mixedGroup('8');source.DesiredCapacity=6;source.Instances.forEach(instance=>{instance.WeightedCapacity='3';});const original=structuredClone(source);
 assert.doesNotThrow(()=>assertHealthyFleet(source,targetHealth(),config,'8'));assert.deepEqual(source,original);
 source.Instances[0].WeightedCapacity='2';assert.throws(()=>assertHealthyFleet(source,targetHealth(),config,'8'),/fleet/);
 for(const weight of ['0','-1','1.5','invalid',true]){source.Instances[0].WeightedCapacity=weight;assert.throws(()=>assertHealthyFleet(source,targetHealth(),config,'8'),/capacity weights/);}
});

test('deployment configuration pins the approved account, Region, bucket, ASG and Launch Template',()=>{
 const value=deploymentConfiguration({AWS_TARGET_GROUP_ARN:targetGroupArn,AWS_REGION:'us-east-1',AWS_ACCOUNT_ID:'999999999999',AWS_ARTIFACT_BUCKET:'other',AWS_ASG_NAME:'other',AWS_LAUNCH_TEMPLATE_ID:'lt-other'});
 for(const [name,expected] of Object.entries(PRODUCTION))assert.equal(value[name],expected,name);
 assert.equal(value.targetGroupArn,targetGroupArn);assert.equal(value.stateFile,path.resolve('.next/aws-deployment-state.json'));
 for(const arn of [undefined,'',targetGroupArn.replace('753974371855','999999999999'),targetGroupArn.replace('ap-southeast-2','us-east-1'),'arn:aws:elasticloadbalancing:ap-southeast-2:753974371855:listener/other'])assert.throws(()=>deploymentConfiguration({AWS_TARGET_GROUP_ARN:arn}),/AWS_TARGET_GROUP_ARN/);
});

test('deployment event guard accepts only the exact GitHub Actions production-readiness push commit',()=>{
 const env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/production-readiness',GITHUB_SHA:commit};
 assert.doesNotThrow(()=>assertDeploymentEvent(env,commit));
 for(const changed of [{GITHUB_ACTIONS:'false'},{GITHUB_EVENT_NAME:'pull_request'},{GITHUB_EVENT_NAME:'workflow_dispatch'},{GITHUB_REF:'refs/heads/main'},{GITHUB_REF:'refs/pull/2/merge'},{GITHUB_SHA:'b'.repeat(40)}])assert.throws(()=>assertDeploymentEvent({...env,...changed},commit),/only/);
 for(const sha of ['short','A'.repeat(40),'a'.repeat(39),undefined])assert.throws(()=>assertDeploymentEvent(env,sha),/commit SHA/);
});

test('release validation binds archive, exact checksum line and target metadata to the pushed commit',async()=>fixture(async root=>{
 const expected=await releaseFixture(root),actual=await validateRelease(root,commit);
 assert.equal(actual.filename,expected.filename);assert.equal(actual.sha256,expected.sha256);assert.equal(actual.files.archive,expected.archive);
 await fs.appendFile(expected.archive,'tamper');await assert.rejects(()=>validateRelease(root,commit),/checksum/);
}));

test('release validation accepts legacy and automatic-worker metadata without changing archive identity',async()=>fixture(async root=>{
 const {metadata,metadataFile,sha256}=await releaseFixture(root);
 for(const workerEnabledByDefault of [false,true]){
  await fs.writeFile(metadataFile,JSON.stringify({...metadata,workerEnabledByDefault}));
  assert.equal((await validateRelease(root,commit)).sha256,sha256);
 }
}));

test('publication refuses files changed after validation before making an S3 write',async()=>fixture(async root=>{
 await releaseFixture(root);const release=await validateRelease(root,commit);await fs.appendFile(release.files.archive,'changed-after-verification');let calls=0;
 await assert.rejects(()=>uploadImmutableRelease({release,commit,config,aws:async()=>{calls++;throw Error('No AWS call expected');}}),/changed after validation/);
 assert.equal(calls,0);
}));

test('release validation rejects foreign metadata, unexpected fields and malformed JSON',async()=>fixture(async root=>{
 const {metadata,metadataFile}=await releaseFixture(root);
 for(const value of [null,[],{...metadata,gitCommit:'b'.repeat(40)},{...metadata,architecture:'arm64'},{...metadata,nodeMajor:24},{...metadata,platform:'darwin'},{...metadata,operatingSystem:'Ubuntu'},{...metadata,sha256:oldDigest},{...metadata,artifact:'other.tar.gz'},{...metadata,healthPath:'/other'},{...metadata,workerEnabledByDefault:'false'},{...metadata,workerEnabledByDefault:null},{...metadata,workerEnabledByDefault:1},{...metadata,unapproved:'fixture'},'{malformed']){
  await fs.writeFile(metadataFile,typeof value==='string'?value:JSON.stringify(value));await assert.rejects(()=>validateRelease(root,commit),/metadata/);
 }
}));

test('release validation refuses a symlink instead of reading a foreign artifact input',async()=>fixture(async root=>{
 const {archive}=await releaseFixture(root),outside=path.join(root,'outside');await fs.rename(archive,outside);await fs.symlink(outside,archive);
 await assert.rejects(()=>validateRelease(root,commit),/regular files/);
}));

test('healthy fleet verification requires all ASG instances, intended versions and healthy targets',()=>{
 const healthy=group(),targets=targetHealth();assert.doesNotThrow(()=>assertHealthyFleet(healthy,targets,config,'8'));
 for(const change of [instance=>{instance.HealthStatus='Unhealthy';},instance=>{instance.LifecycleState='Pending';},instance=>{instance.LaunchTemplate.Version='7';},instance=>{instance.LaunchTemplate.LaunchTemplateId='lt-other';},instance=>{delete instance.LaunchTemplate;}]){
  const changed=structuredClone(healthy);change(changed.Instances[1]);assert.throws(()=>assertHealthyFleet(changed,targets,config,'8'),/fleet/);
 }
 assert.throws(()=>assertHealthyFleet({...healthy,Instances:healthy.Instances.slice(0,1)},targets,config,'8'),/fleet/);
 for(const changed of [{TargetHealthDescriptions:targets.TargetHealthDescriptions.slice(0,1)},{TargetHealthDescriptions:targets.TargetHealthDescriptions.map(value=>({...value,TargetHealth:{State:'unhealthy'}}))},{}])assert.throws(()=>assertHealthyFleet(healthy,changed,config,'8'),/not healthy/);
});

test('healthy fleet verification rejects changed infrastructure and unresolved ASG settings',()=>{
 const healthy=group(),targets=targetHealth();
 for(const changed of [{AutoScalingGroupName:'other'},{AutoScalingGroupARN:healthy.AutoScalingGroupARN.replace('753974371855','999999999999')},{MixedInstancesPolicy:{}},{LaunchConfigurationName:'legacy'},{LaunchTemplate:{LaunchTemplateId:'lt-other',Version:'8'}},{LaunchTemplate:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'$Latest'}},{HealthCheckType:'EC2'},{TargetGroupARNs:[]},{DesiredCapacity:0},{DesiredCapacityType:'vcpu'},{SuspendedProcesses:[{ProcessName:'Launch'}]}])assert.throws(()=>assertHealthyFleet({...healthy,...changed},targets,config,'8'));
 for(const change of [{ProtectedFromScaleIn:true},{LifecycleState:'Standby'}]){const changed=structuredClone(healthy);Object.assign(changed.Instances[0],change);assert.throws(()=>assertHealthyFleet(changed,targets,config,'8'),/standby or scale-in-protected/);}
});

async function monitor({statuses=['Successful'],groupValue=group(),targets=targetHealth(),body={status:'ok',service:'bloodlink'},httpStatus=200,timeoutMs=45_000,refreshId='fixture-refresh',responseId=refreshId,fetchFailure=false,awsFailure}={}){
 let time=0,index=0,httpCalls=0;const calls=[],sleeps=[];
 const aws=async(service,operation,args=[])=>{
  calls.push({service,operation,args});if(awsFailure)throw awsFailure;
  if(service==='autoscaling'&&operation==='describe-instance-refreshes')return {InstanceRefreshes:[{InstanceRefreshId:responseId,Status:statuses[Math.min(index++,statuses.length-1)]}]};
  if(service==='autoscaling'&&operation==='describe-auto-scaling-groups')return {AutoScalingGroups:[groupValue]};
  if(service==='elbv2'&&operation==='describe-target-health')return targets;
  throw Error('Unexpected AWS test call: '+service+' '+operation);
 };
 const promise=monitorRefresh({aws,config,refreshId,version:'8',now:()=>time,timeoutMs,sleep:async milliseconds=>{sleeps.push(milliseconds);time+=milliseconds;},fetcher:async(url,options)=>{
  httpCalls++;assert.equal(url,PRODUCTION.healthUrl);assert.equal(options.redirect,'error');assert.ok(options.signal);assert.equal(options.headers['Cache-Control'],'no-cache');if(fetchFailure)throw Error('Fixture network failure');return {status:httpStatus,json:async()=>body};
 }});
 return {promise,calls,sleeps,httpCalls:()=>httpCalls};
}

test('refresh monitoring waits for pending/in-progress/baking states and validates fleet plus public health',async()=>{
 const run=await monitor({statuses:['Pending','InProgress','Baking','Successful'],timeoutMs:60_000});await run.promise;
 assert.deepEqual(run.sleeps,[15000,15000,15000]);assert.equal(run.httpCalls(),1);
 assert.ok(run.calls.every(({service,operation})=>service==='autoscaling'&&operation.startsWith('describe-')||service==='elbv2'&&operation==='describe-target-health'));
 for(const {operation,args} of run.calls.filter(value=>value.operation==='describe-instance-refreshes'))assert.deepEqual(args,['--auto-scaling-group-name',PRODUCTION.asg,'--instance-refresh-ids','fixture-refresh']);
});

test('refresh failures, rollbacks, unknown states and mismatched IDs cannot report deployment success',async()=>{
 for(const status of ['Failed','Cancelled','RollbackFailed','RollbackSuccessful','UnknownStatus']){const run=await monitor({statuses:[status]});await assert.rejects(run.promise,/ended with|unknown instance refresh/);assert.equal(run.httpCalls(),0);}
 const wrong=await monitor({responseId:'someone-elses-refresh'});await assert.rejects(wrong.promise,/owned instance refresh/);
});

test('refresh monitoring has a bounded timeout and does not confuse pointer drift with successful rollout',async()=>{
 const pending=await monitor({statuses:['InProgress'],timeoutMs:30_000});await assert.rejects(pending.promise,/Timed out/);assert.equal(pending.httpCalls(),0);assert.equal(pending.sleeps.length,2);
 const drift=await monitor({groupValue:group('7')});await assert.rejects(drift.promise,/changed outside this deployment/);assert.equal(drift.httpCalls(),0);
});

test('a successful refresh cannot pass while targets are unhealthy or public health is invalid',async()=>{
 const unhealthy=await monitor({targets:{TargetHealthDescriptions:[]},timeoutMs:15_000});await assert.rejects(unhealthy.promise,/Timed out/);assert.equal(unhealthy.httpCalls(),0);
 for(const options of [{httpStatus:503},{body:{status:'ok',service:'other'}},{fetchFailure:true}]){
  const run=await monitor({...options,timeoutMs:15_000});await assert.rejects(run.promise,/Timed out/);assert.equal(run.httpCalls(),1);
 }
});

test('AWS permission failures retain operation context without provider stderr or secret values',async()=>{
 const error=new AwsOperationError('autoscaling','describe-instance-refreshes','AccessDenied');
 const run=await monitor({awsFailure:error});await assert.rejects(run.promise,value=>value===error);
 assert.match(error.message,/autoscaling describe-instance-refreshes/);assert.match(error.message,/scoped IAM permissions/);assert.doesNotMatch(error.message,/UserData|AWS_SECRET_ACCESS_KEY|CONFIG_SECRET_ARN/);
});
