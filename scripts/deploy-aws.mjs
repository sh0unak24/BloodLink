import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify,isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import os from 'node:os';

const execute=promisify(execFile);
export const PRODUCTION=Object.freeze({region:'ap-southeast-2',account:'753974371855',bucket:'bloodlink-artifacts-753974371855',asg:'blood-link-asg',launchTemplateId:'lt-07e111ef481d12102',healthUrl:'https://bloodlink24.in/health'});
export const DEFAULT_EXPECTED_VERSION='7';
const artifactNames=['ARTIFACT_KEY','ARTIFACT_VERSION_ID','ARTIFACT_SHA256'];
const settings=['AWS_REGION','ARTIFACT_BUCKET',...artifactNames];
const activeStatuses=new Set(['Pending','InProgress','Baking','Cancelling','RollbackInProgress']);
const terminalStatuses=new Set(['Successful','Failed','Cancelled','RollbackFailed','RollbackSuccessful']);
const deploymentWrites=new Set(['s3api:put-object','ec2:create-launch-template-version','autoscaling:update-auto-scaling-group','autoscaling:start-instance-refresh','autoscaling:cancel-instance-refresh']);
const pause=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
function requireCommit(commit){if(!/^[a-f0-9]{40}$/.test(commit||''))throw Error('Provide the full lowercase 40-character commit SHA.');return commit;}
function numericVersion(value){if(!/^[1-9][0-9]*$/.test(String(value)))throw Error('Pin the existing ASG to a numeric Launch Template version before deployment; $Latest and $Default are refused.');return String(value);}
function printable(value,name){if(typeof value!=='string'||!value||value.length>1024||/[^\x21-\x7e]/.test(value))throw Error('Invalid '+name+'.');return value;}
const shellQuote=value=>"'"+value.replaceAll("'","'\\''")+"'";

export function deploymentConfiguration(env=process.env){
 const targetGroupArn=env.AWS_TARGET_GROUP_ARN;
 if(!/^arn:aws:elasticloadbalancing:ap-southeast-2:753974371855:targetgroup\/[A-Za-z0-9-]+\/[a-f0-9]+$/.test(targetGroupArn||''))throw Error('Set AWS_TARGET_GROUP_ARN to the existing production target group in account 753974371855, ap-southeast-2.');
 return {...PRODUCTION,targetGroupArn,stateFile:path.resolve(env.AWS_DEPLOYMENT_STATE_FILE||'.next/aws-deployment-state.json')};
}
export function assertDeploymentEvent(env,commit){
 requireCommit(commit);
 if(env.GITHUB_ACTIONS!=='true'||env.GITHUB_EVENT_NAME!=='push'||env.GITHUB_REF!=='refs/heads/production-readiness'||env.GITHUB_SHA!==commit)throw Error('Deployment is allowed only for this successful production-readiness push in GitHub Actions.');
}

// Never execute, source, pretty-print, or persist the downloaded User Data.
// Only the repository's simple, leading shell assignment contract is supported.
export function inspectUserData(encoded){
 if(typeof encoded!=='string'||!encoded||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))throw Error('Launch Template User Data must be canonical base64 shell text.');
 const bytes=Buffer.from(encoded,'base64'),text=bytes.toString('utf8');
 if(bytes.toString('base64')!==encoded||bytes.length>16384||!Buffer.from(text,'utf8').equals(bytes)||text.includes('\0')||!/^#!(?:\/bin\/(?:ba)?sh|\/usr\/bin\/env bash)(?:\r?\n)/.test(text))throw Error('Unsupported User Data: expected the existing UTF-8 shell bootstrap, not MIME, compressed or cloud-config data.');
 const found={},lines=text.match(/[^\n]*\n|[^\n]+$/g)||[];let offset=0,leading=true;
 for(const line of lines){
  const body=line.replace(/\r?\n$/,''),assignment=/^([ \t]*(?:export[ \t]+)?)([A-Z_][A-Z0-9_]*)(=)(.*)$/.exec(body);
  if(!body.trim()||body.trimStart().startsWith('#')){offset+=line.length;continue;}
  if(assignment&&settings.includes(assignment[2])){
   const name=assignment[2],rhs=assignment[4];
   // The existing bootstrap normalizes only the digest after validating it.
   if(!leading&&name==='ARTIFACT_SHA256'&&body==='ARTIFACT_SHA256="${ARTIFACT_SHA256,,}"'){offset+=line.length;continue;}
   if(!leading||found[name])throw Error('User Data contains duplicate or non-leading artifact settings; review its assignment contract.');
   const literal=/^(?:'([^']*)'|"([^"$`\\]*)"|([A-Za-z0-9_./:+~=-]*))((?:[ \t]+#.*)|[ \t]*)$/.exec(rhs);
   if(!literal)throw Error('User Data artifact settings must be simple literal assignments.');
   const value=literal[1]??literal[2]??literal[3],suffix=literal[4];
   found[name]={value,start:offset+assignment[1].length+name.length+assignment[3].length,end:offset+body.length-suffix.length};
  }else if(!assignment){leading=false;}
  offset+=line.length;
 }
 for(const name of settings)if(!found[name])throw Error('User Data is missing the literal '+name+' assignment used by the repository bootstrap.');
 if(found.AWS_REGION.value!==PRODUCTION.region||found.ARTIFACT_BUCKET.value!==PRODUCTION.bucket)throw Error('User Data Region or artifact bucket differs from the approved production destination.');
 if(!found.ARTIFACT_KEY.value||!found.ARTIFACT_VERSION_ID.value||found.ARTIFACT_VERSION_ID.value==='null'||!/^[a-fA-F0-9]{64}$/.test(found.ARTIFACT_SHA256.value))throw Error('The current User Data must already reference a complete, checksum-pinned release.');
 return {text,assignments:found,artifact:{key:found.ARTIFACT_KEY.value,versionId:found.ARTIFACT_VERSION_ID.value,sha256:found.ARTIFACT_SHA256.value.toLowerCase()}};
}
export function patchUserData(encoded,{key,versionId,sha256}){
 const source=inspectUserData(encoded);printable(key,'artifact key');printable(versionId,'S3 VersionId');
 if(!/^[A-Za-z0-9._/-]+$/.test(key)||versionId==='null'||!/^[A-Za-z0-9._~+/=-]+$/.test(versionId)||!/^[a-f0-9]{64}$/.test(sha256||''))throw Error('A safe artifact key, pinned S3 version and SHA-256 are required.');
 const replacements={ARTIFACT_KEY:key,ARTIFACT_VERSION_ID:versionId,ARTIFACT_SHA256:sha256};let text=source.text;
 for(const name of [...artifactNames].sort((a,b)=>source.assignments[b].start-source.assignments[a].start)){
  const {start,end}=source.assignments[name];text=text.slice(0,start)+shellQuote(replacements[name])+text.slice(end);
 }
 if(Buffer.byteLength(text)>16384)throw Error('Patched User Data exceeds the EC2 size limit.');
 return Buffer.from(text).toString('base64');
}
export function launchTemplateOverrides(sourceData,userData){
 const overrides={UserData:userData};
 // EC2 explicitly does not inherit snapshot mappings through SourceVersion.
 if(sourceData.BlockDeviceMappings)overrides.BlockDeviceMappings=structuredClone(sourceData.BlockDeviceMappings);
 return overrides;
}
export function assertPreservedTemplate(sourceData,newData,userData){
 if(!isDeepStrictEqual({...sourceData,UserData:userData},newData))throw Error('EC2 returned changed Launch Template settings beyond User Data. The new version must not be used.');
}
async function digest(file){const hash=createHash('sha256');for await(const bytes of createReadStream(file))hash.update(bytes);return hash.digest('hex');}
export async function validateRelease(directory,commit){
 requireCommit(commit);const root=await fs.realpath(directory),filename='bloodlink-'+commit+'.tar.gz';
 const files={archive:path.join(root,filename),checksum:path.join(root,filename+'.sha256'),metadata:path.join(root,'bloodlink-'+commit+'.metadata.json')};
 for(const file of Object.values(files)){const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('Artifact inputs must be regular files.');}
 const sha256=await digest(files.archive);
 const checksumBytes=await fs.readFile(files.checksum),metadataBytes=await fs.readFile(files.metadata);
 if(checksumBytes.toString('utf8').trim()!==sha256+'  '+filename)throw Error('The release checksum does not match the archive.');
 let metadata;try{metadata=JSON.parse(metadataBytes.toString('utf8'));}catch{throw Error('Invalid release metadata.');}
 const keys=['schemaVersion','service','gitCommit','artifact','sha256','sourceDateEpoch','platform','architecture','operatingSystem','nodeMajor','builderNodeVersion','builderGlibcVersion','healthPath','workerIncluded','workerEnabledByDefault'];
 if(!metadata||Array.isArray(metadata)||Object.keys(metadata).sort().join(',')!==keys.sort().join(',')||metadata.schemaVersion!==1||metadata.service!=='bloodlink'||metadata.gitCommit!==commit||metadata.artifact!==filename||metadata.sha256!==sha256||metadata.platform!=='linux'||metadata.architecture!=='x64'||metadata.nodeMajor!==22||!/^22\./.test(metadata.builderNodeVersion||'')||metadata.operatingSystem!=='Amazon Linux 2023'||metadata.healthPath!=='/health'||metadata.workerIncluded!==true||typeof metadata.workerEnabledByDefault!=='boolean'||!Number.isSafeInteger(metadata.sourceDateEpoch)||metadata.sourceDateEpoch<0)throw Error('Release metadata does not identify the validated AL2023 x64 Node 22 artifact for this commit.');
 const expectedDigests={archive:sha256,checksum:createHash('sha256').update(checksumBytes).digest('hex'),metadata:createHash('sha256').update(metadataBytes).digest('hex')};
 return {files,filename,sha256,expectedDigests};
}

export class AwsOperationError extends Error{
 constructor(service,operation,code='AWS_CLI_ERROR'){
  super('AWS '+service+' '+operation+' failed ('+code+'). '+(/AccessDenied|Unauthorized|AuthFailure/.test(code)?'Check the scoped IAM permissions, bucket/endpoint policy, permission boundary and SCP.':'Check AWS service availability and the deployment prerequisites.'));
  this.code=code;this.service=service;this.operation=operation;
 }
}
export async function awsJson(service,operation,args=[]){
 const env={...process.env,AWS_CONFIG_FILE:'/dev/null',AWS_SHARED_CREDENTIALS_FILE:'/dev/null',AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true',AWS_PAGER:'',AWS_CLI_AUTO_PROMPT:'off',AWS_RETRY_MODE:'standard',AWS_MAX_ATTEMPTS:operation==='start-instance-refresh'?'1':'3'};
 for(const name of Object.keys(env))if(name.startsWith('AWS_ENDPOINT_URL')||['AWS_PROFILE','AWS_DEFAULT_PROFILE','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_ROLE_ARN','AWS_CONTAINER_CREDENTIALS_RELATIVE_URI','AWS_CONTAINER_CREDENTIALS_FULL_URI'].includes(name))delete env[name];
 try{
  const result=await execute('aws',[service,operation,...args,'--region',PRODUCTION.region,'--output','json','--no-cli-pager','--cli-connect-timeout','10','--cli-read-timeout','60'],{env,maxBuffer:4*1024**2,timeout:90_000});
  return result.stdout.trim()?JSON.parse(result.stdout):{};
 }catch(error){
  const code=/An error occurred \(([A-Za-z0-9_.-]{1,80})\)/.exec(error.stderr||'')?.[1];
  throw new AwsOperationError(service,operation,code);
 }
}
function sameReference(reference,id,version){return reference?.LaunchTemplateId===id&&String(reference.Version)===String(version);}
const record=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
export function configurationReference(configuration){return configuration.LaunchTemplate??configuration.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification;}
// Describe responses may contain both ID and name; API requests use the verified
// ID. Every other policy field is copied, including future distribution fields.
export function asgTemplateConfiguration(group,{version,config=PRODUCTION}={}){
 const simple=group?.LaunchTemplate!=null,mixed=group?.MixedInstancesPolicy!=null;
 if(group?.LaunchConfigurationName||simple===mixed)throw Error('The ASG must select exactly one simple or mixed Launch Template configuration.');
 const policy=mixed?group.MixedInstancesPolicy:null;
 if(mixed&&(!record(policy)||!record(policy.LaunchTemplate)))throw Error('The mixed instances policy has no valid Launch Template configuration.');
 const base=simple?group.LaunchTemplate:policy.LaunchTemplate.LaunchTemplateSpecification;
 if(!record(base)||base.LaunchTemplateId!==config.launchTemplateId)throw Error('The ASG must use only the verified Launch Template '+config.launchTemplateId+'.');
 const previous=numericVersion(base.Version),next=version===undefined?previous:numericVersion(version);
 function specification(original){
  if(!record(original)||original.LaunchTemplateId!==config.launchTemplateId||numericVersion(original.Version)!==previous)throw Error('Mixed policy override templates must use the same verified template and numeric version as the base.');
  const copy=structuredClone(original);delete copy.LaunchTemplateName;copy.Version=next;return copy;
 }
 if(simple)return {LaunchTemplate:specification(base)};
 if(policy.LaunchTemplate.Overrides!==undefined&&!Array.isArray(policy.LaunchTemplate.Overrides))throw Error('Mixed policy overrides must be an array.');
 const distribution=policy.InstancesDistribution;
 if(distribution!==undefined&&!record(distribution))throw Error('Mixed policy distribution settings must be an object.');
 if(distribution?.DistributionSegments!==undefined&&['OnDemandBaseCapacity','OnDemandPercentageAboveBaseCapacity'].some(name=>Object.hasOwn(distribution,name)))throw Error('Mixed policy distribution segments conflict with legacy On-Demand fields; review without dropping settings.');
 const copy=structuredClone(policy);copy.LaunchTemplate.LaunchTemplateSpecification=specification(base);
 for(const override of copy.LaunchTemplate.Overrides||[]){
  if(!record(override))throw Error('Mixed policy overrides must be objects.');
  if(Object.hasOwn(override,'LaunchTemplateSpecification'))override.LaunchTemplateSpecification=specification(override.LaunchTemplateSpecification);
 }
 return {MixedInstancesPolicy:copy};
}
function sameConfiguration(value,expected,config){
 try{return isDeepStrictEqual(asgTemplateConfiguration(value,{config}),expected);}catch{return false;}
}
function configurationArguments(configuration){
 return configuration.MixedInstancesPolicy?['--mixed-instances-policy',JSON.stringify(configuration.MixedInstancesPolicy)]:['--launch-template',JSON.stringify(configuration.LaunchTemplate)];
}
export function instanceRefreshRequest(group,configuration){
 const attributeBased=configuration.MixedInstancesPolicy?.LaunchTemplate.Overrides?.some(override=>Object.hasOwn(override,'InstanceRequirements'));
 const warmup=Number.isInteger(group.DefaultInstanceWarmup)&&group.DefaultInstanceWarmup>=0?group.DefaultInstanceWarmup:180;
 const preferences={MinHealthyPercentage:100,MaxHealthyPercentage:110,InstanceWarmup:warmup,AutoRollback:false,ScaleInProtectedInstances:'Wait',StandbyInstances:'Wait'};
 // Attribute-based selection rejects either parameter, even SkipMatching:false.
 // Its refresh uses the complete policy already pinned on the ASG instead.
 if(!attributeBased)preferences.SkipMatching=true;
 return {mode:attributeBased?'group-configuration':'desired-configuration',preferences,configurationArguments:attributeBased?[]:['--desired-configuration',JSON.stringify(configuration)]};
}
export class ZeroDesiredCapacityError extends Error{
 constructor(){super('Production rollout blocked: desired capacity is 0; positive desired capacity requires separate approval.');this.code='ZERO_DESIRED_CAPACITY';}
}
function assertGroupIdentity(group,config){
 if(!group||group.AutoScalingGroupName!==config.asg||!new RegExp('^arn:aws:autoscaling:'+config.region+':'+config.account+':autoScalingGroup:[^:]+:autoScalingGroupName/'+config.asg+'$').test(group.AutoScalingGroupARN||''))throw Error('The production Auto Scaling Group could not be verified in the expected account.');
 if(!Number.isInteger(group.DesiredCapacity)||group.DesiredCapacity<0)throw Error('The ASG desired capacity could not be verified.');
}
function assertGroup(group,config){
 assertGroupIdentity(group,config);
 if(group.DesiredCapacity===0)throw new ZeroDesiredCapacityError();
 asgTemplateConfiguration(group,{config});
 if(group.HealthCheckType!=='ELB'||!group.TargetGroupARNs?.includes(config.targetGroupArn))throw Error('The ASG must use ELB health checks and the configured existing target group.');
 if(!Number.isInteger(group.DesiredCapacity)||group.DesiredCapacity<1||group.DesiredCapacityType&&group.DesiredCapacityType!=='units')throw Error('The ASG needs a positive desired capacity measured in units before a monitored deployment.');
 if(group.SuspendedProcesses?.length)throw Error('Resolve suspended ASG processes before deploying.');
 if(group.Instances?.some(instance=>instance.ProtectedFromScaleIn||instance.LifecycleState==='Standby'))throw Error('Resolve standby or scale-in-protected instances before deploying.');
}
async function groupFor(aws,config){const result=await aws('autoscaling','describe-auto-scaling-groups',['--auto-scaling-group-names',config.asg]);if(result.AutoScalingGroups?.length!==1)throw Error('Expected exactly the approved production ASG.');const group=result.AutoScalingGroups[0];assertGroup(group,config);return group;}
export async function checkProductionCapacity({commit,env=process.env,aws=awsJson}={}){
 assertDeploymentEvent(env,commit);const config=deploymentConfiguration(env);
 if((await aws('sts','get-caller-identity')).Account!==config.account)throw Error('AWS credentials belong to a different account; deployment refused.');
 const result=await aws('autoscaling','describe-auto-scaling-groups',['--auto-scaling-group-names',config.asg]);
 if(result.AutoScalingGroups?.length!==1)throw Error('Expected exactly the approved production ASG.');
 const group=result.AutoScalingGroups[0];assertGroupIdentity(group,config);
 return {allowed:group.DesiredCapacity>0,desiredCapacity:group.DesiredCapacity};
}
async function refreshesFor(aws,config){
 const result=await aws('autoscaling','describe-instance-refreshes',['--auto-scaling-group-name',config.asg,'--max-records','100']);
 if(!Array.isArray(result.InstanceRefreshes))throw Error('The ASG instance refresh history could not be verified.');
 result.InstanceRefreshes.forEach(assertKnownRefresh);return result.InstanceRefreshes;
}
function assertKnownRefresh(refresh){if(!activeStatuses.has(refresh.Status)&&!terminalStatuses.has(refresh.Status))throw Error('AWS returned an unknown instance refresh status; manual inspection is required.');}
async function ownedRefreshFor(aws,config,id){
 const response=await aws('autoscaling','describe-instance-refreshes',['--auto-scaling-group-name',config.asg,'--instance-refresh-ids',id]);
 const refresh=response.InstanceRefreshes?.[0];
 if(response.InstanceRefreshes?.length!==1||refresh?.InstanceRefreshId!==id||refresh.AutoScalingGroupName&&refresh.AutoScalingGroupName!==config.asg)throw Error('The owned instance refresh cannot be verified; manual inspection is required.');
 assertKnownRefresh(refresh);return refresh;
}
export function assertHealthyFleet(group,targetHealth,config,version){
 assertGroup(group,config);const instances=group.Instances||[];
 let capacity=0;
 for(const instance of instances){const raw=instance.WeightedCapacity===undefined?'1':String(instance.WeightedCapacity),weight=Number(raw);if(!/^[1-9][0-9]*$/.test(raw)||!Number.isSafeInteger(weight))throw Error('The ASG reported invalid instance capacity weights.');capacity+=weight;}
 if(capacity<group.DesiredCapacity||instances.some(instance=>instance.HealthStatus!=='Healthy'||instance.LifecycleState!=='InService'||version&&!sameReference(instance.LaunchTemplate,config.launchTemplateId,version)))throw Error('The ASG fleet has not converged to healthy InService instances on the intended Launch Template version.');
 for(const instance of instances)if(!targetHealth.TargetHealthDescriptions?.some(target=>target.Target?.Id===instance.InstanceId&&target.TargetHealth?.State==='healthy'))throw Error('A production ASG instance is not healthy in the configured target group.');
}
export async function productionPreflight({config,aws=awsJson}={}){
 const identity=await aws('sts','get-caller-identity');
 if(identity.Account!==config.account)throw Error('AWS credentials belong to a different account; deployment refused.');
 if((await aws('s3api','get-bucket-versioning',['--bucket',config.bucket])).Status!=='Enabled')throw Error('The existing artifact bucket must have Versioning enabled.');
 const group=await groupFor(aws,config),templates=await aws('ec2','describe-launch-templates',['--launch-template-ids',config.launchTemplateId]);
 if(templates.LaunchTemplates?.length!==1||templates.LaunchTemplates[0].LaunchTemplateId!==config.launchTemplateId)throw Error('The expected Launch Template ID could not be verified.');
 const configuration=asgTemplateConfiguration(group,{config}),version=numericVersion(configurationReference(configuration).Version),described=await aws('ec2','describe-launch-template-versions',['--launch-template-id',config.launchTemplateId,'--versions',version]);
 const template=described.LaunchTemplateVersions?.[0];
 if(described.LaunchTemplateVersions?.length!==1||template.LaunchTemplateId!==config.launchTemplateId||String(template.VersionNumber)!==version||!/^ami-[a-f0-9]+$/.test(template.LaunchTemplateData?.ImageId||''))throw Error('The source Launch Template version and literal AMI must be verified before deployment.');
 const userData=inspectUserData(template.LaunchTemplateData.UserData);
 const targets=await aws('elbv2','describe-target-groups',['--target-group-arns',config.targetGroupArn]),target=targets.TargetGroups?.[0];
 if(targets.TargetGroups?.length!==1||target.TargetGroupArn!==config.targetGroupArn||target.TargetType!=='instance'||target.HealthCheckPath!=='/health'||target.Matcher?.HttpCode!=='200')throw Error('Verify the existing instance target group uses /health and a 200 health matcher.');
 const refreshes=await refreshesFor(aws,config);refreshes.forEach(assertKnownRefresh);
 const active=refreshes.filter(refresh=>activeStatuses.has(refresh.Status));
 if(active.length)throw Error('An active instance refresh already exists; inspect its original receipt before retrying. Active refreshes are never adopted by a new deployment.');
 const targetHealth=await aws('elbv2','describe-target-health',['--target-group-arn',config.targetGroupArn]);
 if(!active.length)assertHealthyFleet(group,targetHealth,config);
 return {group,template,version,configuration,userData,identity,active:active[0]};
}

export async function uploadImmutableRelease({release,commit,config,aws=awsJson}){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-release-check-')),uploaded={};
 try{
  for(const [kind,file] of Object.entries(release.files)){
   const key='releases/'+commit+'/'+path.basename(file),sha256=release.expectedDigests?.[kind];
   if(!/^[a-f0-9]{64}$/.test(sha256||'')||await digest(file)!==sha256)throw Error('Release inputs changed after validation; nothing further will be published.');
   const checksum=Buffer.from(sha256,'hex').toString('base64');let response;
   try{response=await aws('s3api','put-object',['--bucket',config.bucket,'--key',key,'--body',file,'--if-none-match','*','--checksum-algorithm','SHA256','--checksum-sha256',checksum]);}
   catch(error){
    if(!['PreconditionFailed','ConditionalRequestConflict','RequestTimeout','AWS_CLI_ERROR'].includes(error.code))throw error;
    const head=await aws('s3api','head-object',['--bucket',config.bucket,'--key',key]);
    printable(head.VersionId,'existing S3 VersionId');if(head.VersionId==='null')throw Error('Existing release objects must have real S3 VersionIds.');
    const downloaded=path.join(directory,kind);
    await aws('s3api','get-object',['--bucket',config.bucket,'--key',key,'--version-id',head.VersionId,downloaded]);
    if(await digest(downloaded)!==sha256)throw Error('An immutable release key already contains different bytes; use a reviewed new commit, never overwrite it.');
    response=head;
   }
   printable(response.VersionId,'archive S3 VersionId');if(response.VersionId==='null')throw Error('S3 did not return an immutable VersionId.');
   uploaded[kind]={key,versionId:response.VersionId,sha256};
  }
  return uploaded;
 }finally{await fs.rm(directory,{recursive:true,force:true});}
}

async function writeState(config,state){
 await fs.mkdir(path.dirname(config.stateFile),{recursive:true,mode:0o700});
 const temporary=config.stateFile+'.'+randomBytes(12).toString('hex')+'.tmp';let handle;
 try{handle=await fs.open(temporary,'wx',0o600);await handle.writeFile(JSON.stringify(state,null,2)+'\n');await handle.sync();await handle.close();handle=undefined;await fs.rename(temporary,config.stateFile);}
 finally{if(handle)await handle.close();await fs.rm(temporary,{force:true});}
}
function sourceStillCurrent(group,source,config){if(!sameConfiguration(group,source.configuration,config)||!isDeepStrictEqual(group.TargetGroupARNs,source.group.TargetGroupARNs))throw Error('ASG configuration changed during deployment; refusing to overwrite another update.');}
export async function publicHealth(fetcher=fetch){
 const response=await fetcher(PRODUCTION.healthUrl,{redirect:'error',signal:AbortSignal.timeout(10_000),headers:{'Cache-Control':'no-cache'}});
 if(response.status!==200)throw Error('The public /health endpoint did not return HTTP 200.');
 const body=await response.json();if(body?.status!=='ok'||body?.service!=='bloodlink')throw Error('The public /health endpoint returned an unexpected response.');
}
export async function monitorRefresh({aws=awsJson,config,refreshId,version,configuration,sleep=pause,now=Date.now,timeoutMs=60*60_000,fetcher=fetch}){
 const deadline=now()+timeoutMs;let lastStatus='';
 while(now()<deadline){
  const refresh=await ownedRefreshFor(aws,config,refreshId);
  if(refresh.DesiredConfiguration&&configuration&&!sameConfiguration(refresh.DesiredConfiguration,configuration,config))throw Error('The owned refresh desired configuration differs from the saved deployment.');
  if(refresh.Status!==lastStatus){console.log('Instance refresh status:',refresh.Status);lastStatus=refresh.Status;}
  if(terminalStatuses.has(refresh.Status)&&refresh.Status!=='Successful')throw Error('Instance refresh ended with '+refresh.Status+'; inspect AWS scaling activity and saved recovery identifiers.');
  const group=await groupFor(aws,config);
  if(!sameReference(configurationReference(asgTemplateConfiguration(group,{config})),config.launchTemplateId,version)||configuration&&!sameConfiguration(group,configuration,config))throw Error('The ASG Launch Template or mixed policy changed outside this deployment.');
  const targetHealth=await aws('elbv2','describe-target-health',['--target-group-arn',config.targetGroupArn]);
  if(refresh.Status==='Successful'){
   try{assertHealthyFleet(group,targetHealth,config,version);await publicHealth(fetcher);return;}catch(error){if(error instanceof AwsOperationError)throw error;}
  }
  await sleep(15_000);
 }
 throw Error('Timed out waiting for instance refresh, the complete healthy target fleet and public /health.');
}

// Restore only the launch pointer. Already replaced instances need a reviewed
// rollback refresh; silently claiming that pointer restoration rolls back a fleet
// would conceal a partial deployment. Never cancel a refresh owned by someone else.
async function recoverPointer({aws,config,state,sleep,now}){
 if(state.refreshConflict){
  state.rollbackRequired=true;state.recovery='AWS reported another instance refresh in progress; no cancellation or pointer restoration was attempted. Reconcile the conflicting refresh using the original receipt, even if history is currently empty.';return;
 }
 if(['submitting','uncertain'].includes(state.refreshStartOutcome)){
  state.rollbackRequired=true;state.recovery='Instance refresh start outcome is uncertain; no retry, adoption, cancellation or pointer restoration was attempted. Use the original receipt and reconcile AWS state manually, even if refresh history is currently empty.';return;
 }
 if(!state.pointerUpdateAttempted&&!state.instanceRefreshId)return;
 state.rollbackRequired=true;
 let group=await groupFor(aws,config);
 if(!state.instanceRefreshId&&sameConfiguration(group,state.previousAsgConfiguration,config)&&!sameConfiguration(group,state.newAsgConfiguration,config)){
  if(['not-submitted','rejected'].includes(state.pointerUpdateOutcome)){
   state.previousConfigurationVerified=true;state.rollbackRequired=false;state.recovery='Previous ASG configuration verified unchanged; no restoration write was needed';return;
  }
  // An acknowledged or timed-out update can precede eventually consistent
  // reads. Never interpret a stale old pointer as proof nothing was applied.
  for(let attempt=0;attempt<4&&sameConfiguration(group,state.previousAsgConfiguration,config);attempt++){await sleep(2000);group=await groupFor(aws,config);}
  if(sameConfiguration(group,state.previousAsgConfiguration,config)){state.recovery='ASG update outcome is uncertain; the previous configuration is visible but manual convergence review is required';return;}
 }
 if(!sameConfiguration(group,state.newAsgConfiguration,config)){state.recovery='ASG changed externally; no rollback mutation performed';return;}
 let active=(await refreshesFor(aws,config)).filter(refresh=>activeStatuses.has(refresh.Status));
 if(active.some(refresh=>refresh.InstanceRefreshId!==state.instanceRefreshId)){state.recovery='Unowned active refresh; operator recovery required';return;}
 const owned=state.instanceRefreshId?await ownedRefreshFor(aws,config,state.instanceRefreshId):null;
 if(owned&&activeStatuses.has(owned.Status)){
  const cancelled=await aws('autoscaling','cancel-instance-refresh',['--auto-scaling-group-name',config.asg]);
  if(cancelled.InstanceRefreshId!==state.instanceRefreshId)throw Error('Cancellation of the owned refresh could not be verified.');
  const deadline=now()+5*60_000;
  while(true){
   active=(await refreshesFor(aws,config)).filter(refresh=>activeStatuses.has(refresh.Status));
   if(active.some(refresh=>refresh.InstanceRefreshId!==state.instanceRefreshId))throw Error('An unowned refresh appeared during recovery.');
   const current=await ownedRefreshFor(aws,config,state.instanceRefreshId);
   if(!activeStatuses.has(current.Status)&&!active.length)break;
   if(now()>=deadline)throw Error('Owned refresh cancellation is still pending; operator recovery is required.');
   await sleep(5000);
  }
 }
 else if(active.length)throw Error('The owned refresh is not terminal in all readbacks; operator recovery is required.');
 if(!state.pointerUpdateAttempted){state.recovery='Owned refresh stopped without a pointer change in this attempt; use the original deployment receipt to review the fleet and known-good configuration';return;}
 group=await groupFor(aws,config);
 if(!sameConfiguration(group,state.newAsgConfiguration,config))throw Error('ASG changed externally during recovery; pointer was not restored.');
 let updateError;
 try{await aws('autoscaling','update-auto-scaling-group',['--auto-scaling-group-name',config.asg,...configurationArguments(state.previousAsgConfiguration)]);}
 catch(error){if(error instanceof ZeroDesiredCapacityError)throw error;updateError=error;}
 for(let attempt=0;attempt<5;attempt++){
  const restored=await groupFor(aws,config);
  if(sameConfiguration(restored,state.previousAsgConfiguration,config)){state.pointerRestored=true;state.recovery='Previous numeric Launch Template pointer restored and verified; review the fleet and perform a rollback refresh if needed';return;}
  if(!sameConfiguration(restored,state.newAsgConfiguration,config))throw Error('ASG changed externally during restoration verification.');
  if(attempt<4)await sleep(2000);
 }
 throw updateError||Error('The previous full ASG configuration could not be verified after restoration.');
}
export async function deploy(options={}){
 assertDeploymentEvent(options.env||process.env,options.commit);
 return runDeployment(options);
}
export class ApprovalDeclinedError extends Error{
 constructor(){super('Manual deployment was not approved; no AWS mutation was performed.');this.code='APPROVAL_DECLINED';}
}
export function deploymentReview({config,source,release,commit}){
 return {account:config.account,region:config.region,bucket:config.bucket,asg:config.asg,launchTemplateId:config.launchTemplateId,previousLaunchTemplateVersion:source.version,configurationKind:source.configuration.MixedInstancesPolicy?'mixed':'simple',previousAsgConfiguration:structuredClone(source.configuration),desiredCapacity:source.group.DesiredCapacity,targetGroupArn:config.targetGroupArn,principalArn:source.identity?.Arn,commit,archiveSha256:release.sha256,releaseKeys:Object.values(release.files).map(file=>'releases/'+commit+'/'+path.basename(file)),refreshMode:instanceRefreshRequest(source.group,source.configuration).mode};
}
export async function deployManually(options={}){
 requireCommit(options.commit);
 if(typeof options.approve!=='function')throw new ApprovalDeclinedError();
 const expectedVersion=numericVersion(options.expectedVersion??DEFAULT_EXPECTED_VERSION);
 return runDeployment({...options,manual:true,expectedVersion});
}
async function runDeployment({directory,commit,env=process.env,aws=awsJson,sleep=pause,now=Date.now,fetcher=fetch,manual=false,expectedVersion,approve}={}){
 const config=deploymentConfiguration(env),release=await validateRelease(directory,commit);
 const state={schemaVersion:1,commit,asg:config.asg,launchTemplateId:config.launchTemplateId,bucket:config.bucket,phase:'preflight',rollbackRequired:false};
 const rawAws=aws;let pointerUpdateSubmitted=false,refreshStartSubmitted=false;
 // AWS has no atomic desired-capacity predicate for these writes. Re-read
 // immediately before every mutation, including recovery, and fail closed.
 aws=async(service,operation,args=[])=>{
  if(deploymentWrites.has(service+':'+operation)){
   if(service==='autoscaling'){
    const active=(await refreshesFor(rawAws,config)).filter(refresh=>activeStatuses.has(refresh.Status));
    if(operation==='cancel-instance-refresh'){
     if(active.length!==1||!state.instanceRefreshId||active[0].InstanceRefreshId!==state.instanceRefreshId)throw Error('Cancellation requires exactly the owned active refresh; manual review is required.');
    }else if(active.length)throw Error('An active instance refresh appeared before a deployment mutation; refusing to overwrite or adopt it.');
   }
   const current=await groupFor(rawAws,config);
   if(service==='autoscaling'){
    const expected=operation==='update-auto-scaling-group'&&state.phase==='updating-asg'?state.previousAsgConfiguration:state.newAsgConfiguration;
    if(!expected||!sameConfiguration(current,expected,config))throw Error('ASG configuration changed before a deployment mutation; refusing to overwrite another update.');
   }
  }
  if(service==='autoscaling'&&operation==='update-auto-scaling-group'&&state.phase==='updating-asg')pointerUpdateSubmitted=true;
  if(service==='autoscaling'&&operation==='start-instance-refresh')refreshStartSubmitted=true;
  return rawAws(service,operation,args);
 };
 await writeState(config,state);
 try{
  const source=await productionPreflight({config,aws});
  state.previousLaunchTemplateVersion=source.version;state.configurationKind=source.configuration.MixedInstancesPolicy?'mixed':'simple';state.previousAsgConfiguration=source.configuration;await writeState(config,state);
  if(manual){
   if(source.version!==expectedVersion)throw Error('The manual deployment requires the reviewed ASG configuration and expected numeric template version.');
   if(!new RegExp('^arn:aws:(?:iam|sts)::'+config.account+':').test(source.identity?.Arn||''))throw Error('The manual AWS principal ARN could not be verified.');
   if(await approve(deploymentReview({config,source,release,commit}))!==true)throw new ApprovalDeclinedError();
   const afterApproval=await groupFor(aws,config);sourceStillCurrent(afterApproval,source,config);
   if(afterApproval.DesiredCapacity!==source.group.DesiredCapacity)throw Error('Desired capacity changed during approval; review a fresh deployment plan.');
  }
  const uploaded=await uploadImmutableRelease({release,commit,config,aws}),artifact=uploaded.archive;
  Object.assign(state,{phase:'artifact-published',artifactKey:artifact.key,artifactVersionId:artifact.versionId,artifactSha256:artifact.sha256});await writeState(config,state);
  const userData=patchUserData(source.template.LaunchTemplateData.UserData,artifact);
  let version=source.version;
  if(userData!==source.template.LaunchTemplateData.UserData){
   sourceStillCurrent(await groupFor(aws,config),source,config);
   if((await refreshesFor(aws,config)).some(refresh=>activeStatuses.has(refresh.Status)))throw Error('A new instance refresh started during publication; refusing to change its configuration.');
   const overrides=launchTemplateOverrides(source.template.LaunchTemplateData,userData),requestDirectory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-template-request-'));
   try{
    const requestFile=path.join(requestDirectory,'override.json');await fs.writeFile(requestFile,JSON.stringify(overrides),{mode:0o600});
    const token=createHash('sha256').update(commit+'\0'+source.version+'\0'+userData).digest('hex');
    const created=await aws('ec2','create-launch-template-version',['--launch-template-id',config.launchTemplateId,'--source-version',source.version,'--client-token','bloodlink-'+token,'--version-description','BloodLink '+commit+' from '+source.version,'--launch-template-data','file://'+requestFile]);
    const template=created.LaunchTemplateVersion;
    if(template?.LaunchTemplateId!==config.launchTemplateId)throw Error('Created Launch Template identity mismatch.');
    version=numericVersion(template.VersionNumber);state.newLaunchTemplateVersion=version;state.phase='template-created';await writeState(config,state);
    assertPreservedTemplate(source.template.LaunchTemplateData,template.LaunchTemplateData,userData);
   }finally{await fs.rm(requestDirectory,{recursive:true,force:true});}
   sourceStillCurrent(await groupFor(aws,config),source,config);
   state.newAsgConfiguration=asgTemplateConfiguration(source.group,{version,config});
   state.pointerUpdateAttempted=true;state.pointerUpdateOutcome='not-submitted';state.phase='updating-asg';await writeState(config,state);
   try{
    await aws('autoscaling','update-auto-scaling-group',['--auto-scaling-group-name',config.asg,...configurationArguments(state.newAsgConfiguration)]);
    state.pointerUpdateOutcome='acknowledged';
   }catch(error){
    state.pointerUpdateOutcome=!pointerUpdateSubmitted?'not-submitted':error instanceof AwsOperationError&&['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(error.code)?'rejected':'uncertain';throw error;
   }
  }else{state.newLaunchTemplateVersion=version;state.newAsgConfiguration=source.configuration;}
  const current=await groupFor(aws,config);if(!sameConfiguration(current,state.newAsgConfiguration,config))throw Error('The ASG did not retain the explicit deployment version and policy.');
  let active=(await refreshesFor(aws,config)).filter(refresh=>activeStatuses.has(refresh.Status));
  if(active.length)throw Error('An active instance refresh appeared; deployment will not adopt or replace it.');
  if(!active.length&&userData===source.template.LaunchTemplateData.UserData){
   try{assertHealthyFleet(current,await aws('elbv2','describe-target-health',['--target-group-arn',config.targetGroupArn]),config,version);await publicHealth(fetcher);state.phase='already-deployed';await writeState(config,state);return state;}catch(error){if(error instanceof AwsOperationError)throw error;}
  }
  if(!active.length){
   const request=instanceRefreshRequest(current,state.newAsgConfiguration);
   state.refreshMode=request.mode;state.refreshStartOutcome='submitting';state.phase='starting-refresh';await writeState(config,state);
   try{
    const started=await aws('autoscaling','start-instance-refresh',['--auto-scaling-group-name',config.asg,...request.configurationArguments,'--preferences',JSON.stringify(request.preferences)]);
    if(!started.InstanceRefreshId)throw Error('AWS did not return an instance refresh ID.');
    state.instanceRefreshId=printable(started.InstanceRefreshId,'instance refresh ID');state.refreshStartOutcome='accepted';
   }catch(error){
    const rejected=error instanceof AwsOperationError&&['AccessDenied','AccessDeniedException','UnauthorizedOperation','ValidationError','InstanceRefreshInProgress'].includes(error.code);
    if(error instanceof AwsOperationError&&error.code==='InstanceRefreshInProgress')state.refreshConflict=true;
    state.refreshStartOutcome=!refreshStartSubmitted?'not-submitted':rejected?'rejected':'uncertain';
    // Start has no client token and attribute-based refreshes have no desired
    // configuration. A matching history entry cannot establish ownership.
    throw error;
   }
   await writeState(config,state);
  }
  state.phase='refreshing';await writeState(config,state);
  await monitorRefresh({aws,config,refreshId:state.instanceRefreshId,version,configuration:state.newAsgConfiguration,sleep,now,fetcher});
  state.phase='successful';await writeState(config,state);return state;
 }catch(error){
  state.phase=error instanceof ZeroDesiredCapacityError?'blocked-zero-capacity':'failed';state.failure=error instanceof AwsOperationError?error.service+':'+error.operation+':'+error.code:error instanceof ZeroDesiredCapacityError?error.code:'Deployment validation or rollout failed; inspect the sanitized job error';
  if(error instanceof ZeroDesiredCapacityError){state.blockedByZeroCapacity=true;state.rollbackRequired=Boolean(state.pointerUpdateAttempted||state.instanceRefreshId);state.recovery='No further AWS writes permitted after observing zero capacity; review any earlier partial deployment separately';}
  if(state.instanceRefreshId){state.rollbackRequired=true;state.recovery='Review the fleet and the original deployment receipt before a recovery refresh';}
  try{if(!(error instanceof ZeroDesiredCapacityError))await recoverPointer({aws,config,state,sleep,now});}catch(recoveryError){
   state.recovery=recoveryError instanceof ZeroDesiredCapacityError?'Recovery stopped at zero desired capacity; manual review is required before any further writes':'Automatic pointer recovery could not be verified; manual recovery is required';state.rollbackRequired=true;
   if(recoveryError instanceof ZeroDesiredCapacityError)state.blockedByZeroCapacity=true;
  }
  error.deploymentRecovery={phase:state.phase,rollbackRequired:state.rollbackRequired,pointerRestored:state.pointerRestored===true,refreshStartOutcome:state.refreshStartOutcome,refreshConflict:state.refreshConflict,instanceRefreshId:state.instanceRefreshId,previousLaunchTemplateVersion:state.previousLaunchTemplateVersion,newLaunchTemplateVersion:state.newLaunchTemplateVersion,recovery:state.recovery};
  try{await writeState(config,state);}catch{error.deploymentRecovery.receiptWriteFailed=true;error.deploymentRecovery.recovery='Final receipt could not be saved; use the original receipt and inspect AWS state before any further action.';}
  throw error;
 }
}

async function main(){
 const [command,...args]=process.argv.slice(2),options={};
 if(!['deploy','preflight','check-capacity'].includes(command))throw Error('Use deploy --directory PATH --commit SHA, read-only preflight --commit SHA, or check-capacity --commit SHA.');
 for(let i=0;i<args.length;i+=2){const name=args[i];if(!['--directory','--commit'].includes(name)||!args[i+1]||options[name])throw Error('Invalid deployment command options.');options[name]=args[i+1];}
 const commit=requireCommit(options['--commit']);let state;
 if(command==='check-capacity'){
  const capacity=await checkProductionCapacity({commit});
  if(process.env.GITHUB_OUTPUT)await fs.appendFile(process.env.GITHUB_OUTPUT,'allowed='+capacity.allowed+'\ndesired_capacity='+capacity.desiredCapacity+'\n');
  const result=capacity.allowed?'Positive desired capacity verified; rollout remains subject to all deployment checks.':'Production rollout blocked: desired capacity is 0. S3 publication, template/ASG updates and instance refresh are skipped.';
  console.log(result);
  if(process.env.GITHUB_STEP_SUMMARY)await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,'### Production capacity gate\n\n'+result+'\n');
  return;
 }
 if(command==='preflight'){
  const config=deploymentConfiguration();const result=await productionPreflight({config});
  console.log(JSON.stringify({readOnly:true,account:config.account,asg:config.asg,launchTemplateId:config.launchTemplateId,previousLaunchTemplateVersion:result.version,activeRefresh:Boolean(result.active),artifactVariables:artifactNames}));return;
 }
 if(!options['--directory'])throw Error('--directory is required.');
 state=await deploy({directory:options['--directory'],commit});
 console.log('BloodLink deployment:',state.phase,'Launch Template version:',state.newLaunchTemplateVersion);
 if(process.env.GITHUB_STEP_SUMMARY)await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,'### BloodLink deployment\n\n- Commit: `'+commit+'`\n- Launch Template version: `'+state.newLaunchTemplateVersion+'`\n- Archive VersionId: `'+state.artifactVersionId+'`\n- Archive SHA-256: `'+state.artifactSha256+'`\n- Result: '+state.phase+'\n');
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{await main();}catch(error){console.error('BloodLink deployment: '+error.message);if(error.deploymentRecovery)console.error('Deployment recovery: '+JSON.stringify(error.deploymentRecovery));process.exitCode=1;}
