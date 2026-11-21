import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {PRODUCTION,asgTemplateConfiguration} from './deploy-aws.mjs';

const execute=promisify(execFile),root=new URL('../',import.meta.url);
export const USER_ARN=`arn:aws:iam::${PRODUCTION.account}:user/bloodlink-github-deployer`;
const templateArn=`arn:aws:ec2:${PRODUCTION.region}:${PRODUCTION.account}:launch-template/${PRODUCTION.launchTemplateId}`;
const bucketArn=`arn:aws:s3:::${PRODUCTION.bucket}`;
const roleArn=`arn:aws:iam::${PRODUCTION.account}:role/BloodLink-EC2-SSM-Role`;
export const DEPLOYMENT_APIS=Object.freeze({
 'sts:get-caller-identity':null,
 's3api:get-bucket-versioning':'s3:GetBucketVersioning',
 's3api:put-object':'s3:PutObject',
 's3api:head-object':'s3:GetObject',
 's3api:get-object':'s3:GetObjectVersion',
 'ec2:describe-launch-templates':'ec2:DescribeLaunchTemplates',
 'ec2:describe-launch-template-versions':'ec2:DescribeLaunchTemplateVersions',
 'ec2:create-launch-template-version':'ec2:CreateLaunchTemplateVersion',
 'autoscaling:describe-auto-scaling-groups':'autoscaling:DescribeAutoScalingGroups',
 'autoscaling:describe-instance-refreshes':'autoscaling:DescribeInstanceRefreshes',
 'autoscaling:update-auto-scaling-group':'autoscaling:UpdateAutoScalingGroup',
 'autoscaling:start-instance-refresh':'autoscaling:StartInstanceRefresh',
 'autoscaling:cancel-instance-refresh':'autoscaling:CancelInstanceRefresh',
 'elbv2:describe-target-groups':'elasticloadbalancing:DescribeTargetGroups',
 'elbv2:describe-target-health':'elasticloadbalancing:DescribeTargetHealth',
});
// Simulation action names are data inside IAM requests, never AWS commands.
export const READ_ONLY_OPERATIONS=new Set([
 'sts:get-caller-identity','s3api:get-bucket-versioning',
 'ec2:describe-launch-templates','ec2:describe-launch-template-versions',
 'autoscaling:describe-auto-scaling-groups','autoscaling:describe-instance-refreshes',
 'elbv2:describe-target-groups','elbv2:describe-target-health',
 'iam:get-instance-profile','iam:get-context-keys-for-principal-policy',
 'iam:simulate-principal-policy','iam:simulate-custom-policy',
]);
const list=value=>Array.isArray(value)?value:[value];
const record=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const commitPattern=/^[a-f0-9]{40}$/;
const baseContext={'aws:RequestedRegion':PRODUCTION.region,'aws:SecureTransport':'true','aws:PrincipalArn':USER_ARN};
const contextEntries=values=>Object.entries(values).map(([ContextKeyName,value])=>({ContextKeyName,ContextKeyValues:[String(value)],ContextKeyType:['aws:SecureTransport','autoscaling:LaunchTemplateVersionSpecified'].includes(ContextKeyName)?'boolean':'string'}));
const glob=(pattern,value,insensitive=false)=>new RegExp('^'+pattern.split(/([*?])/).map(part=>part==='*'?'.*':part==='?'?'.':part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('')+'$',insensitive?'i':'').test(value);

export class ReadOnlyAwsError extends Error{
 constructor(service,operation,code='AWS_CLI_ERROR'){super(`Read-only AWS ${service}:${operation} failed (${code}). No deployment operation was attempted.`);this.code=code;}
}
export async function readOnlyAws({service,operation,args=[],input,profile},runner=execute){
 if(!READ_ONLY_OPERATIONS.has(service+':'+operation))throw Error('AWS operation refused by the read-only allowlist.');
 if(profile!==undefined&&!/^[A-Za-z0-9_+=,.@-]{1,128}$/.test(profile))throw Error('Use a simple configured AWS CLI profile name.');
 const env={...process.env,AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true',AWS_PAGER:'',AWS_CLI_AUTO_PROMPT:'off',AWS_MAX_ATTEMPTS:'2'};
 for(const name of Object.keys(env))if(name.startsWith('AWS_ENDPOINT_URL'))delete env[name];
 // Explicit profiles must not accidentally use exported credentials instead.
 if(profile)for(const name of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_SECURITY_TOKEN'])delete env[name];
 let directory;
 try{
  const parameters=[service,operation,...args];
  if(input){directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-iam-verification-'));await fs.chmod(directory,0o700);const file=path.join(directory,'request.json');await fs.writeFile(file,JSON.stringify(input),{mode:0o600});parameters.push('--cli-input-json','file://'+file);}
  if(profile)parameters.push('--profile',profile);
  parameters.push('--region',PRODUCTION.region,'--output','json','--no-cli-pager','--no-paginate','--cli-connect-timeout','10','--cli-read-timeout','30');
  const response=await runner('aws',parameters,{env,maxBuffer:8*1024**2,timeout:60_000});
  return JSON.parse(response.stdout);
 }catch(error){
  const code=/An error occurred \(([A-Za-z0-9_.-]{1,80})\)/.exec(error.stderr||'')?.[1];
  throw new ReadOnlyAwsError(service,operation,code||'AWS_CLI_ERROR');
 }finally{if(directory)await fs.rm(directory,{recursive:true,force:true});}
}

export function inspectContract(helper,workflow,policy){
 const actual=[...new Set([...helper.matchAll(/\baws\('([a-z0-9]+)','([a-z0-9-]+)'/g)].map(match=>match[1]+':'+match[2]))].sort();
 if(JSON.stringify(actual)!==JSON.stringify(Object.keys(DEPLOYMENT_APIS).sort()))throw Error('Deployment AWS API inventory changed; review the verifier before trusting its coverage.');
 const statements=list(policy.Statement||[]),actions=[...new Set(statements.flatMap(statement=>list(statement.Action||[])))].sort();
 const expected=[...new Set([...Object.values(DEPLOYMENT_APIS).filter(Boolean),'ec2:RunInstances','iam:PassRole'])].sort();
 if(JSON.stringify(actions)!==JSON.stringify(expected))throw Error('Example IAM action inventory changed; review additional or missing actions.');
 if(!workflow.includes('secrets.AWS_ACCESS_KEY_ID')||!workflow.includes('secrets.AWS_SECRET_ACCESS_KEY')||/role-to-assume:|id-token:/.test(workflow))throw Error('Workflow AWS authentication changed; this verifier expects the reviewed IAM user credentials.');
 if(/\baws\s+[a-z0-9-]+\s+[a-z0-9-]+/.test(workflow))throw Error('Direct AWS workflow commands require an inventory review.');
 return Object.entries(DEPLOYMENT_APIS).map(([operation,iamAction])=>({operation,iamAction,note:iamAction?undefined:'GetCallerIdentity needs no explicit IAM Allow; it is tested as an actual read only.'}));
}

// Deliberately restricted to the operators present in the reviewed example.
// This is local inference, never a replacement for the AWS policy evaluator.
export function localDecision(policy,action,resource,context={}){
 let allowed=false,denied=false;
 try{
  for(const statement of list(policy.Statement)){
   if(!record(statement)||Object.keys(statement).some(key=>!['Sid','Effect','Action','Resource','Condition'].includes(key))||!['Allow','Deny'].includes(statement.Effect))throw Error();
   for(const [operator,entries] of Object.entries(statement.Condition||{})){
    if(!['StringEquals','ArnEquals','Bool','Null'].includes(operator)||!record(entries))throw Error();
   }
   if(!list(statement.Action).every(value=>typeof value==='string')||!list(statement.Resource).every(value=>typeof value==='string'))throw Error();
   if(!list(statement.Action).some(value=>glob(value,action,true))||!list(statement.Resource).some(value=>glob(value,resource)))continue;
   const matches=Object.entries(statement.Condition||{}).every(([operator,entries])=>Object.entries(entries).every(([key,values])=>{
    const actual=context[key];
    if(operator==='Null')return list(values).some(value=>String(actual===undefined)===String(value));
    return actual!==undefined&&list(values).some(value=>String(actual)===String(value));
   }));
   if(matches){if(statement.Effect==='Deny')denied=true;else allowed=true;}
  }
 }catch{return 'unverified';}
 return denied?'explicitDeny':allowed?'allowed':'implicitDeny';
}

export function expectedResources(policy){
 const launch=list(policy.Statement).find(statement=>list(statement.Action).includes('ec2:RunInstances'));
 const resources=list(launch?.Resource||[]);
 const find=type=>resources.filter(arn=>typeof arn==='string'&&arn.includes(':'+type+'/'));
 const subnets=resources.filter(arn=>arn.includes(':subnet/')).map(arn=>arn.split('/').at(-1));
 const update=list(policy.Statement).find(statement=>list(statement.Action).includes('autoscaling:UpdateAutoScalingGroup'));
 if(find('image').length!==1||find('security-group').length!==1||find('key-pair').length!==1||subnets.length!==2||!String(update?.Resource).endsWith(':autoScalingGroupName/'+PRODUCTION.asg))throw Error('Reviewed resource boundaries changed; inspect the policy before verification.');
 return {asgArn:update.Resource,asgArnEvidence:'policy-pattern-only',image:find('image')[0],securityGroups:find('security-group'),keyPair:find('key-pair')[0],subnets,roleArn,roleEvidence:'previously-supplied-role-not-live-resolved'};
}

export function permissionScenarios({commit,resources}){
 if(!commitPattern.test(commit||''))throw Error('Provide --commit with a full lowercase 40-character Git SHA.');
 const scenarios=[],add=(id,action,arns,context={},expected='allowed',extra={})=>scenarios.push({id,action,resources:list(arns),context:{...baseContext,...context},expected,...extra});
 add('bucket-versioning','s3:GetBucketVersioning',bucketArn);
 for(const suffix of ['.tar.gz','.tar.gz.sha256','.metadata.json']){
  const arn=`${bucketArn}/releases/${commit}/bloodlink-${commit}${suffix}`;
  for(const action of ['s3:PutObject','s3:GetObject','s3:GetObjectVersion'])add('release-'+action+'-'+suffix,action,arn,action==='s3:PutObject'?{'s3:if-none-match':'*'}:{});
 }
 const archive=`${bucketArn}/releases/${commit}/bloodlink-${commit}.tar.gz`;
 add('upload-without-conditional-header','s3:PutObject',archive,{},'denied',{intentionallyMissingContext:['s3:if-none-match']});
 add('upload-with-wrong-conditional-header','s3:PutObject',archive,{'s3:if-none-match':'wrong-header'},'denied');
 add('upload-outside-release-prefix','s3:PutObject',`${bucketArn}/verification-denied/bloodlink-${commit}.tar.gz`,{'s3:if-none-match':'*'},'denied');
 add('upload-secret-file','s3:PutObject',`${bucketArn}/releases/${commit}/.env`,{'s3:if-none-match':'*'},'denied');
 add('foreign-bucket','s3:GetObjectVersion',`arn:aws:s3:::simulation-only-denied-bucket/releases/${commit}/bloodlink-${commit}.tar.gz`,{},'denied',{simulationFixture:true});
 for(const action of Object.values(DEPLOYMENT_APIS).filter(value=>value?.includes(':Describe')))add('read-'+action,action,'*');
 add('wrong-read-region','ec2:DescribeLaunchTemplates','*',{'aws:RequestedRegion':'us-east-1'},'denied');
 add('create-template-version','ec2:CreateLaunchTemplateVersion',templateArn);
 add('wrong-template-version-target','ec2:CreateLaunchTemplateVersion',templateArn.replace(PRODUCTION.launchTemplateId,'lt-00000000000000000'),{},'denied',{simulationFixture:true});
 add('update-numeric-template','autoscaling:UpdateAutoScalingGroup',resources.asgArn,{'autoscaling:LaunchTemplateVersionSpecified':'true'});
 add('update-template-alias','autoscaling:UpdateAutoScalingGroup',resources.asgArn,{'autoscaling:LaunchTemplateVersionSpecified':'false'},'denied');
 add('update-unspecified-template-version','autoscaling:UpdateAutoScalingGroup',resources.asgArn,{},'denied',{intentionallyMissingContext:['autoscaling:LaunchTemplateVersionSpecified']});
 for(const action of ['autoscaling:UpdateAutoScalingGroup','autoscaling:StartInstanceRefresh','autoscaling:CancelInstanceRefresh']){
  if(action!=='autoscaling:UpdateAutoScalingGroup')add('refresh-'+action,action,resources.asgArn);
  add('other-asg-'+action,action,resources.asgArn.replace(/blood-link-asg$/,'simulation-only-denied-asg'),action.endsWith('UpdateAutoScalingGroup')?{'autoscaling:LaunchTemplateVersionSpecified':'true'}:{},'denied',{simulationFixture:true});
 }
 add('pass-actual-ec2-role','iam:PassRole',resources.roleArn,{'iam:PassedToService':'ec2.amazonaws.com'});
 add('pass-role-to-wrong-service','iam:PassRole',resources.roleArn,{'iam:PassedToService':'lambda.amazonaws.com'},'denied');
 add('pass-role-missing-service','iam:PassRole',resources.roleArn,{},'denied',{intentionallyMissingContext:['iam:PassedToService']});
 add('pass-instance-profile-is-not-role','iam:PassRole',resources.roleArn.replace(':role/',':instance-profile/'),{'iam:PassedToService':'ec2.amazonaws.com'},'denied');
 add('pass-other-role','iam:PassRole',resources.roleArn.replace(/BloodLink-EC2-SSM-Role$/,'simulation-only-denied-role'),{'iam:PassedToService':'ec2.amazonaws.com'},'denied',{simulationFixture:true});
 const ec2=`arn:aws:ec2:${PRODUCTION.region}:${PRODUCTION.account}:`;
 const future=[ec2+'instance/i-00000000000000000',ec2+'network-interface/eni-00000000000000000',ec2+'volume/vol-00000000000000000'];
 for(const subnet of resources.subnets){
  const arns=[templateArn,resources.image,...resources.securityGroups,resources.keyPair,ec2+'subnet/'+subnet,...future];
  const extra={resourceHandlingOption:'EC2-VPC-EBS-Subnet',simulationOnlyResources:future};
  add('launch-in-'+subnet,'ec2:RunInstances',arns,{'ec2:LaunchTemplate':templateArn},'allowed',extra);
  add('launch-wrong-template-'+subnet,'ec2:RunInstances',arns,{'ec2:LaunchTemplate':templateArn.replace(PRODUCTION.launchTemplateId,'lt-00000000000000000')},'denied',extra);
  add('launch-missing-template-'+subnet,'ec2:RunInstances',arns,{},'denied',{...extra,intentionallyMissingContext:['ec2:LaunchTemplate']});
 }
 // These are simulation fixtures, not discovered infrastructure values.
 const launch=scenarios.find(scenario=>scenario.id.startsWith('launch-in-'));
 for(const [kind,old,other] of [
  ['ami',resources.image,resources.image.replace(/image\/.*$/,'image/ami-00000000000000000')],
  ['subnet',ec2+'subnet/'+resources.subnets[0],ec2+'subnet/subnet-00000000000000000'],
  ['security-group',resources.securityGroups[0],ec2+'security-group/sg-00000000000000000'],
  ['key-pair',resources.keyPair,ec2+'key-pair/simulation-only-denied-key'],
 ])add('launch-unapproved-'+kind,'ec2:RunInstances',launch.resources.map(arn=>arn===old?other:arn),{'ec2:LaunchTemplate':templateArn},'denied',{resourceHandlingOption:launch.resourceHandlingOption,simulationOnlyResources:[...future,other]});
 return scenarios;
}

const matchesExpectation=(expected,decision)=>expected==='allowed'?decision==='allowed':['implicitDeny','explicitDeny'].includes(decision);
export function inferLocally(policy,scenario){
 const results=scenario.resources.map(resource=>({resource,decision:localDecision(policy,scenario.action,resource,scenario.context)}));
 const decision=results.some(result=>result.decision==='unverified')?'unverified':results.some(result=>result.decision==='explicitDeny')?'explicitDeny':results.some(result=>result.decision==='implicitDeny')?'implicitDeny':'allowed';
 return {evidence:'local-policy-inferred',decision,status:decision==='unverified'?'incomplete':matchesExpectation(scenario.expected,decision)?'pass':'mismatch',resources:results};
}

export function simulationInput(scenario,mode,policy){
 const request={ActionNames:[scenario.action],ResourceArns:scenario.resources,ContextEntries:contextEntries(scenario.context),ResourceOwner:PRODUCTION.account,MaxItems:100};
 if(scenario.resourceHandlingOption)request.ResourceHandlingOption=scenario.resourceHandlingOption;
 if(mode==='principal')request.PolicySourceArn=USER_ARN;
 else if(mode==='custom'){request.PolicyInputList=[JSON.stringify(policy)];request.CallerArn=USER_ARN;}
 else throw Error('Unknown simulation mode.');
 return request;
}

export function evaluateSimulation(scenario,results,evidence){
 const decisionValues=new Set(['allowed','implicitDeny','explicitDeny']);
 const entries=results.filter(result=>result?.EvalActionName?.toLowerCase()===scenario.action.toLowerCase());
 const missing=new Set(),byResource=new Map();let malformed=!entries.length;
 for(const entry of entries){
  if(!decisionValues.has(entry.EvalDecision))malformed=true;
  for(const key of entry.MissingContextValues||[])missing.add(key);
  if(entry.OrganizationsDecisionDetail?.AllowedByOrganizations===false&&entry.EvalDecision==='allowed')malformed=true;
  if(entry.PermissionsBoundaryDecisionDetail?.AllowedByPermissionsBoundary===false&&entry.EvalDecision==='allowed')malformed=true;
  const specific=entry.ResourceSpecificResults?.length?entry.ResourceSpecificResults:[{...entry,EvalResourceDecision:entry.EvalDecision}];
  for(const item of specific){
   if(!scenario.resources.includes(item.EvalResourceName)||!decisionValues.has(item.EvalResourceDecision)){malformed=true;continue;}
   for(const key of item.MissingContextValues||[])missing.add(key);
   if(item.PermissionsBoundaryDecisionDetail?.AllowedByPermissionsBoundary===false&&item.EvalResourceDecision==='allowed')malformed=true;
   if(byResource.has(item.EvalResourceName)&&byResource.get(item.EvalResourceName)!==item.EvalResourceDecision)malformed=true;
   byResource.set(item.EvalResourceName,item.EvalResourceDecision);
  }
 }
 const unexplained=[...missing].filter(key=>!(scenario.intentionallyMissingContext||[]).includes(key));
 const complete=scenario.resources.every(resource=>byResource.has(resource));
 const decision=[...byResource.values()].includes('explicitDeny')?'explicitDeny':[...byResource.values()].includes('implicitDeny')?'implicitDeny':'allowed';
 const aggregateMismatch=entries.some(entry=>entry.ResourceSpecificResults?.length&&entry.EvalDecision!==decision);
 const status=malformed||!complete||unexplained.length||aggregateMismatch?'incomplete':matchesExpectation(scenario.expected,decision)?'pass':'mismatch';
 return {evidence,status,decision:status==='incomplete'?'unverified':decision,missingContext:[...missing],resources:[...byResource].map(([resource,decision])=>({resource,decision}))};
}

export async function simulateScenario({scenario,mode,policy,aws,profile}){
 const input=simulationInput(scenario,mode,policy),results=[],markers=new Set();
 try{
  for(let page=0;page<20;page++){
   const response=await aws({service:'iam',operation:mode==='principal'?'simulate-principal-policy':'simulate-custom-policy',input,profile});
   if(!Array.isArray(response.EvaluationResults))throw new ReadOnlyAwsError('iam','simulation','INVALID_RESPONSE');
   results.push(...response.EvaluationResults);
   if(response.IsTruncated===undefined||response.IsTruncated===false)return evaluateSimulation(scenario,results,mode==='principal'?'aws-principal-simulated':'aws-custom-policy-simulated');
   if(response.IsTruncated!==true||typeof response.Marker!=='string'||!response.Marker||markers.has(response.Marker))throw new ReadOnlyAwsError('iam','simulation','INCOMPLETE_PAGINATION');
   markers.add(response.Marker);input.Marker=response.Marker;
  }
  throw new ReadOnlyAwsError('iam','simulation','PAGINATION_LIMIT');
 }catch(error){return {evidence:'unverified',status:'incomplete',errorCode:error instanceof ReadOnlyAwsError?error.code:'INVALID_RESPONSE'};}
}

export const LIMITATIONS=Object.freeze([
 'Simulation confirms only an AWS authorization model for supplied resources/context; it does not execute uploads, EC2 launches, ASG updates or refreshes.',
 'The API does not automatically retrieve S3 bucket/resource policies. No bucket-policy, endpoint-policy or RCP authorization is proved here.',
 'Current AWS documentation includes SCP evaluation, but context discovery does not enumerate SCP-only keys. Missing or service-generated context and unsupported conditions remain unverified.',
 'IAM simulation cannot prove actual Auto Scaling launch validation, role trust, ASG service-linked-role grants, KMS key policies/grants, AMI accessibility, launch tags, capacity, quotas or refresh health.',
 'The future instance, ENI and volume IDs are labeled simulation fixtures, not discovered or created resources. Negative scenarios also contain explicit simulation fixtures.',
 'The local example is not evidence of an attached policy; custom-policy simulation never proves deployment-user effective permissions.',
 'Desired capacity is checked at initial and final read snapshots, not locked against external changes. This tool never changes capacity and never authorizes production activation.',
]);

async function discover({aws,profile,simulatorProfile,report,expected}){
 const read=async(service,operation,args=[])=>{
  try{const value=await aws({service,operation,args,profile});report.reads.push({operation:service+':'+operation,evidence:'aws-read-confirmed',callerArn:USER_ARN});return value;}
  catch(error){report.reads.push({operation:service+':'+operation,evidence:'unverified',errorCode:error instanceof ReadOnlyAwsError?error.code:'INVALID_RESPONSE'});return null;}
 };
 const groups=await read('autoscaling','describe-auto-scaling-groups',['--auto-scaling-group-names',PRODUCTION.asg]);
 const group=groups?.AutoScalingGroups?.[0];
 if(groups?.AutoScalingGroups?.length!==1||group?.AutoScalingGroupName!==PRODUCTION.asg||!new RegExp(`^arn:aws:autoscaling:${PRODUCTION.region}:${PRODUCTION.account}:autoScalingGroup:[^:*]+:autoScalingGroupName/${PRODUCTION.asg}$`).test(group?.AutoScalingGroupARN||''))throw Error('Could not verify the exact production ASG ARN; no simulated ASG resource will be invented.');
 const configuration=asgTemplateConfiguration(group),reference=configuration.MixedInstancesPolicy?.LaunchTemplate.LaunchTemplateSpecification;
 if(!reference||reference.Version!=='6'||group.DesiredCapacity!==0)throw Error('Expected the confirmed MixedInstancesPolicy at numeric version 6 and desired capacity 0. Verification stopped.');
 const subnets=String(group.VPCZoneIdentifier||'').split(',').filter(Boolean);
 if(JSON.stringify([...subnets].sort())!==JSON.stringify([...expected.subnets].sort()))throw Error('ASG subnets differ from the two reviewed policy resources.');
 report.configuration={evidence:'aws-read-confirmed',asgArn:group.AutoScalingGroupARN,kind:'mixed',launchTemplateId:reference.LaunchTemplateId,version:'6',desiredCapacity:0,subnets};
 const templates=await read('ec2','describe-launch-templates',['--launch-template-ids',PRODUCTION.launchTemplateId,'--query','LaunchTemplates[].{LaunchTemplateId:LaunchTemplateId}']);
 if(templates?.length!==1||templates[0].LaunchTemplateId!==PRODUCTION.launchTemplateId)throw Error('Could not verify the approved Launch Template identity.');
 // The projection keeps User Data entirely outside this process and reports.
 const versions=await read('ec2','describe-launch-template-versions',['--launch-template-id',PRODUCTION.launchTemplateId,'--versions','6','--query','LaunchTemplateVersions[].{LaunchTemplateId:LaunchTemplateId,VersionNumber:VersionNumber,ImageId:LaunchTemplateData.ImageId,SecurityGroupIds:LaunchTemplateData.SecurityGroupIds,NetworkInterfaces:LaunchTemplateData.NetworkInterfaces,KeyName:LaunchTemplateData.KeyName,IamInstanceProfile:LaunchTemplateData.IamInstanceProfile,TagSpecifications:LaunchTemplateData.TagSpecifications,BlockDeviceMappings:LaunchTemplateData.BlockDeviceMappings}']);
 const version=versions?.[0];
 if(versions?.length!==1||version?.LaunchTemplateId!==PRODUCTION.launchTemplateId||version.VersionNumber!==6)throw Error('Could not read the exact reviewed Launch Template version 6.');
 const image=`arn:aws:ec2:${PRODUCTION.region}::image/${version.ImageId}`;
 const securityGroupIds=[...new Set([...(version.SecurityGroupIds||[]),...(version.NetworkInterfaces||[]).flatMap(item=>item.Groups||[])])];
 const securityGroups=securityGroupIds.map(id=>`arn:aws:ec2:${PRODUCTION.region}:${PRODUCTION.account}:security-group/${id}`);
 const keyPair=`arn:aws:ec2:${PRODUCTION.region}:${PRODUCTION.account}:key-pair/${version.KeyName}`;
 if(image!==expected.image||keyPair!==expected.keyPair||JSON.stringify(securityGroups.sort())!==JSON.stringify([...expected.securityGroups].sort()))throw Error('Launch Template AMI, security groups or key pair differ from the reviewed IAM resource boundaries.');
 if(version.NetworkInterfaces?.some(item=>item.NetworkInterfaceId||item.SubnetId))report.caveats.push('Template contains an explicit ENI/subnet; synthetic new-ENI launch simulation does not verify that layout.');
 if(version.TagSpecifications?.length)report.caveats.push('Template has launch tags. Caller ec2:CreateTags may be required; no tag permission is asserted or added.');
 if(group.Tags?.some(tag=>tag.PropagateAtLaunch))report.caveats.push('ASG propagates launch tags; exact tag-on-create authorization needs separate review.');
 if(version.BlockDeviceMappings?.some(item=>item.Ebs?.KmsKeyId))report.caveats.push('Template references an EBS KMS key; the ASG service-linked role key policy/grants are not verified.');
 const versioning=await read('s3api','get-bucket-versioning',['--bucket',PRODUCTION.bucket]);
 if(versioning&&versioning.Status!=='Enabled')throw Error('The artifact bucket does not report enabled versioning.');
 await read('autoscaling','describe-instance-refreshes',['--auto-scaling-group-name',PRODUCTION.asg,'--max-records','100']);
 const targets=group.TargetGroupARNs;
 if(!Array.isArray(targets)||!targets.length)report.caveats.push('No attached target group was returned; target-group reads and deployment readiness are unverified.');
 for(const arn of targets||[]){
  if(!new RegExp(`^arn:aws:elasticloadbalancing:${PRODUCTION.region}:${PRODUCTION.account}:targetgroup/[A-Za-z0-9-]+/[a-f0-9]+$`).test(arn))throw Error('An attached target group is outside the reviewed account/Region.');
  await read('elbv2','describe-target-groups',['--target-group-arns',arn]);
  await read('elbv2','describe-target-health',['--target-group-arn',arn]);
 }
 const resources={...expected,asgArn:group.AutoScalingGroupARN,asgArnEvidence:'aws-read-confirmed',image,securityGroups,keyPair,subnets};
 const profileReference=version.IamInstanceProfile;
 const profileName=profileReference?.Name||(/^arn:aws:iam::753974371855:instance-profile\/[A-Za-z0-9+=,.@_/-]+$/.test(profileReference?.Arn||'')?profileReference.Arn.split('/').at(-1):null);
 if(profileName){
  try{
   const response=await aws({service:'iam',operation:'get-instance-profile',args:['--instance-profile-name',profileName],profile:simulatorProfile||profile});
   const roles=response.InstanceProfile?.Roles;
   if(response.InstanceProfile?.InstanceProfileName!==profileName||roles?.length!==1||roles[0].Arn!==roleArn){report.profileRole={evidence:'aws-read-confirmed',status:'mismatch'};report.caveats.push('The current instance profile does not map to the reviewed IAM role.');return resources;}
   resources.roleEvidence='aws-read-confirmed';report.profileRole={evidence:'aws-read-confirmed',roleArn,readWith:simulatorProfile?'simulator-profile':'deployer-profile'};
  }catch(error){report.profileRole={evidence:'unverified',errorCode:error instanceof ReadOnlyAwsError?error.code:'PROFILE_ROLE_MISMATCH'};report.caveats.push('Actual profile role could not be resolved; PassRole simulation uses the previously supplied role ARN, not a verified current mapping.');}
 }else report.caveats.push('Current instance-profile reference is missing/unsupported; role mapping is unverified.');
 return resources;
}

export async function verifyPermissions({mode,commit,profile,simulatorProfile,aws=readOnlyAws,helper,workflow,policy}={}){
 if(!['offline','aws'].includes(mode)||!commitPattern.test(commit||''))throw Error('Use offline or aws with --commit FULL_40_CHARACTER_SHA.');
 const inventory=inspectContract(helper,workflow,policy),resources=expectedResources(policy);
 const report={schemaVersion:1,mode,account:PRODUCTION.account,region:PRODUCTION.region,targetPrincipal:USER_ARN,commit,productionReady:false,inventory,authorizationDependencies:['ec2:RunInstances','iam:PassRole'],reads:[],caveats:[],limitations:[...LIMITATIONS]};
 let actual=resources;
 if(mode==='aws'){
  const identity=await aws({service:'sts',operation:'get-caller-identity',profile});
  if(identity.Account!==PRODUCTION.account||identity.Arn!==USER_ARN)throw Error('The main AWS profile must authenticate as bloodlink-github-deployer in account 753974371855. Use --simulator-profile separately for an existing auditor.');
  report.reads.push({operation:'sts:get-caller-identity',evidence:'aws-read-confirmed',callerArn:identity.Arn});
  if(simulatorProfile){const auditor=await aws({service:'sts',operation:'get-caller-identity',profile:simulatorProfile});if(auditor.Account!==PRODUCTION.account)throw Error('The simulator profile belongs to a different account.');report.simulatorIdentity={evidence:'aws-read-confirmed',arn:auditor.Arn};}
  try{actual=await discover({aws,profile,simulatorProfile,report,expected:resources});}
  catch(error){
   // Keep successful read evidence and named read failures in the report,
   // even when discovery cannot safely supply exact simulation resources.
   report.resourceEvidence={asg:resources.asgArnEvidence,role:resources.roleEvidence};
   report.scenarios=permissionScenarios({commit,resources}).map(scenario=>({...scenario,local:inferLocally(policy,scenario)}));
   report.status=report.reads.some(read=>read.evidence==='unverified')?'incomplete':'mismatch';
   report.exitCode=report.status==='incomplete'?2:1;report.discoveryFailure=error.message;return report;
  }
  try{const contexts=await aws({service:'iam',operation:'get-context-keys-for-principal-policy',input:{PolicySourceArn:USER_ARN},profile:simulatorProfile||profile});if(!Array.isArray(contexts.ContextKeyNames)||!contexts.ContextKeyNames.every(key=>typeof key==='string'))throw Error('Invalid context discovery response.');report.contextDiscovery={evidence:'aws-principal-context-discovery',keys:contexts.ContextKeyNames};}
  catch(error){report.contextDiscovery={evidence:'unverified',errorCode:error instanceof ReadOnlyAwsError?error.code:'INVALID_RESPONSE'};}
 }
 report.resourceEvidence={asg:actual.asgArnEvidence,role:actual.roleEvidence};
 report.scenarios=permissionScenarios({commit,resources:actual}).map(scenario=>({...scenario,local:inferLocally(policy,scenario)}));
 let principalUnavailable,customUnavailable;
 if(mode==='aws')for(const scenario of report.scenarios){
  const options={scenario,policy,aws,profile:simulatorProfile||profile};
  scenario.principal=principalUnavailable?{...principalUnavailable}:await simulateScenario({...options,mode:'principal'});
  if(['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(scenario.principal.errorCode))principalUnavailable=scenario.principal;
  // Custom is a separate AWS evaluation of the local example, never a
  // supplement to the installed principal policies or a silent substitute.
  scenario.custom=customUnavailable?{...customUnavailable}:await simulateScenario({...options,mode:'custom'});
  if(['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(scenario.custom.errorCode))customUnavailable=scenario.custom;
 }
 if(mode==='aws'){
  try{
   const response=await aws({service:'autoscaling',operation:'describe-auto-scaling-groups',args:['--auto-scaling-group-names',PRODUCTION.asg],profile});
   const group=response.AutoScalingGroups?.[0],configuration=asgTemplateConfiguration(group),reference=configuration.MixedInstancesPolicy?.LaunchTemplate.LaunchTemplateSpecification;
   const matches=response.AutoScalingGroups?.length===1&&group.AutoScalingGroupName===PRODUCTION.asg&&group.AutoScalingGroupARN===actual.asgArn&&group.DesiredCapacity===0&&reference?.Version==='6';
   report.finalConfiguration={evidence:'aws-read-confirmed',status:matches?'pass':'mismatch',desiredCapacity:group.DesiredCapacity,version:reference?.Version};
  }catch(error){report.finalConfiguration={evidence:'unverified',status:'incomplete',errorCode:error instanceof ReadOnlyAwsError?error.code:'INVALID_RESPONSE'};}
 }
 const localFailure=report.scenarios.some(scenario=>scenario.local.status==='mismatch');
 const awsFailure=report.profileRole?.status==='mismatch'||report.finalConfiguration?.status==='mismatch'||report.scenarios.some(scenario=>scenario.principal?.status==='mismatch'||scenario.custom?.status==='mismatch');
 const incomplete=report.scenarios.some(scenario=>scenario.local.status==='incomplete'||mode==='aws'&&(scenario.principal.status==='incomplete'||scenario.custom.status==='incomplete'))||mode==='aws'&&(report.reads.some(read=>read.evidence==='unverified')||report.finalConfiguration.status==='incomplete'||actual.roleEvidence!=='aws-read-confirmed'||report.caveats.length>0);
 report.status=localFailure||awsFailure?'mismatch':incomplete?'incomplete':mode==='offline'?'local-checks-passed':'modeled-checks-passed';
 report.exitCode=report.status==='mismatch'?1:report.status==='incomplete'?2:0;
 return report;
}

async function main(){
 const [mode,...args]=process.argv.slice(2);
 if(!mode||mode==='--help'){console.log('Read-only BloodLink permission verifier (Node.js 22 + AWS CLI v2 for aws mode)\n\nnode scripts/verify-aws-permissions.mjs offline --commit SHA [--report NEW_FILE]\nnode scripts/verify-aws-permissions.mjs aws --commit SHA [--profile DEPLOYER] [--simulator-profile AUDITOR] [--report NEW_FILE]\n\nNo deployment or AWS write commands are implemented. Reports never assert production readiness.');return;}
 const options={};
 for(let index=0;index<args.length;index+=2){const name=args[index];if(!['--commit','--profile','--simulator-profile','--report'].includes(name)||!args[index+1]||args[index+1].startsWith('--')||options[name])throw Error('Invalid or duplicate verifier option.');options[name]=args[index+1];}
 if(mode==='offline'&&(options['--profile']||options['--simulator-profile']))throw Error('AWS profiles are only accepted in explicit aws mode.');
 const [helper,workflow,policyText]=await Promise.all([fs.readFile(new URL('scripts/deploy-aws.mjs',root),'utf8'),fs.readFile(new URL('.github/workflows/aws-artifact.yml',root),'utf8'),fs.readFile(new URL('deploy/aws/github-deployment-policy.json.example',root),'utf8')]);
 const report=await verifyPermissions({mode,commit:options['--commit'],profile:options['--profile'],simulatorProfile:options['--simulator-profile'],helper,workflow,policy:JSON.parse(policyText)});
 const json=JSON.stringify(report,null,2)+'\n';
 if(options['--report']){await fs.writeFile(path.resolve(options['--report']),json,{flag:'wx',mode:0o600});console.log(`Permission report: ${report.status}; ${report.scenarios.length} scenarios. Saved a new private report. Production readiness is not asserted.`);}else process.stdout.write(json);
 process.exitCode=report.exitCode;
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{await main();}catch(error){console.error('BloodLink read-only verification: '+error.message);process.exitCode=1;}
