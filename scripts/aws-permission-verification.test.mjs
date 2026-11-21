import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {PRODUCTION} from './deploy-aws.mjs';
import {USER_ARN,DEPLOYMENT_APIS,READ_ONLY_OPERATIONS,ReadOnlyAwsError,readOnlyAws,inspectContract,localDecision,expectedResources,permissionScenarios,inferLocally,simulationInput,evaluateSimulation,simulateScenario,verifyPermissions} from './verify-aws-permissions.mjs';

const execute=promisify(execFile),commit='a'.repeat(40);
const [helper,workflow,policyText]=await Promise.all([
 fs.readFile(new URL('./deploy-aws.mjs',import.meta.url),'utf8'),
 fs.readFile(new URL('../.github/workflows/aws-artifact.yml',import.meta.url),'utf8'),
 fs.readFile(new URL('../deploy/aws/github-deployment-policy.json.example',import.meta.url),'utf8'),
]);
const policy=JSON.parse(policyText),contract={helper,workflow,policy,commit};
const expected=expectedResources(policy);
const liveAsgArn=`arn:aws:autoscaling:${PRODUCTION.region}:${PRODUCTION.account}:autoScalingGroup:offline-fixture:autoScalingGroupName/${PRODUCTION.asg}`;
const resources={...expected,asgArn:liveAsgArn},scenarios=permissionScenarios({commit,resources});
const byId=id=>scenarios.find(scenario=>scenario.id===id);
const aggregate=decisions=>decisions.includes('explicitDeny')?'explicitDeny':decisions.includes('implicitDeny')?'implicitDeny':'allowed';
function evaluated(input,source=policy){
 const context=Object.fromEntries(input.ContextEntries.map(entry=>[entry.ContextKeyName,entry.ContextKeyValues[0]]));
 const specific=input.ResourceArns.map(resource=>({EvalResourceName:resource,EvalResourceDecision:localDecision(source,input.ActionNames[0],resource,context)}));
 return {IsTruncated:false,EvaluationResults:[{EvalActionName:input.ActionNames[0],EvalResourceName:'arn:${Partition}:fixture:::${Resource}',EvalDecision:aggregate(specific.map(item=>item.EvalResourceDecision)),ResourceSpecificResults:specific}]};
}
function infrastructure(options={}){
 const calls=[];
 const group={AutoScalingGroupName:PRODUCTION.asg,AutoScalingGroupARN:liveAsgArn,DesiredCapacity:0,LaunchTemplate:null,VPCZoneIdentifier:expected.subnets.join(','),TargetGroupARNs:[`arn:aws:elasticloadbalancing:${PRODUCTION.region}:${PRODUCTION.account}:targetgroup/offline-fixture/1234567890abcdef`],MixedInstancesPolicy:{LaunchTemplate:{LaunchTemplateSpecification:{LaunchTemplateId:PRODUCTION.launchTemplateId,Version:'6'},Overrides:[{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480}}}]}}};
 const version={LaunchTemplateId:PRODUCTION.launchTemplateId,VersionNumber:6,ImageId:expected.image.split('/').at(-1),SecurityGroupIds:expected.securityGroups.map(arn=>arn.split('/').at(-1)),KeyName:expected.keyPair.split('/').at(-1),IamInstanceProfile:{Arn:`arn:aws:iam::${PRODUCTION.account}:instance-profile/BloodLink-EC2-SSM-Role`}};
 const api={calls,group,version,aws:async request=>{
  const {service,operation,args=[],input,profile}=request;calls.push(structuredClone(request));
  assert.ok(READ_ONLY_OPERATIONS.has(service+':'+operation),'Every emitted operation is strictly read-only');
  if(operation==='get-caller-identity')return {Account:options.wrongAccount?'000000000000':PRODUCTION.account,Arn:profile==='auditor'?`arn:aws:iam::${PRODUCTION.account}:role/existing-audit-fixture`:options.wrongUser?`arn:aws:iam::${PRODUCTION.account}:user/someone-else`:USER_ARN};
  if(operation==='describe-auto-scaling-groups')return {AutoScalingGroups:[structuredClone(group)]};
  if(operation==='describe-launch-templates')return [{LaunchTemplateId:PRODUCTION.launchTemplateId}];
  if(operation==='describe-launch-template-versions'){assert.ok(args[args.indexOf('--query')+1]&&!args[args.indexOf('--query')+1].includes('UserData'));return [structuredClone(version)];}
  if(operation==='get-bucket-versioning')return {Status:options.unversioned?'Suspended':'Enabled'};
  if(operation==='describe-instance-refreshes')return {InstanceRefreshes:[]};
  if(operation==='describe-target-groups')return {TargetGroups:[{TargetGroupArn:args[1]}]};
  if(operation==='describe-target-health')return {TargetHealthDescriptions:[]};
  if(operation==='get-instance-profile'){
   if(options.roleDenied)throw new ReadOnlyAwsError(service,operation,'AccessDenied');
   return {InstanceProfile:{InstanceProfileName:'BloodLink-EC2-SSM-Role',Roles:[{Arn:options.wrongRole?expected.roleArn+'-wrong':expected.roleArn}]}};
  }
  if(operation==='get-context-keys-for-principal-policy'){
   if(options.contextDenied)throw new ReadOnlyAwsError(service,operation,'AccessDenied');
   return {ContextKeyNames:['aws:RequestedRegion','ec2:LaunchTemplate','s3:if-none-match','iam:PassedToService','autoscaling:LaunchTemplateVersionSpecified']};
  }
  if(operation==='simulate-principal-policy'){
   assert.equal(input.PolicySourceArn,USER_ARN);assert.equal(input.PolicyInputList,undefined);assert.equal(input.PermissionsBoundaryPolicyInputList,undefined);
   if(options.principalDenied)throw new ReadOnlyAwsError(service,operation,'AccessDenied');
   return evaluated(input,options.attachedPolicy||policy);
  }
  if(operation==='simulate-custom-policy'){
   assert.equal(input.PolicySourceArn,undefined);assert.deepEqual(JSON.parse(input.PolicyInputList[0]),policy);
   if(options.customDenied)throw new ReadOnlyAwsError(service,operation,'AccessDenied');
   return evaluated(input);
  }
  throw Error('Unexpected offline mock operation');
 }};
 return api;
}

test('offline verification inventories all 15 APIs and 16 permissions without any AWS calls',async()=>{
 const report=await verifyPermissions({...contract,mode:'offline',aws:async()=>assert.fail('Offline mode must not access AWS')});
 assert.equal(report.status,'local-checks-passed');assert.equal(report.exitCode,0);assert.equal(report.productionReady,false);assert.equal(report.inventory.length,15);assert.equal(report.scenarios.length,47);assert.equal(report.reads.length,0);
 assert.equal(new Set([...Object.values(DEPLOYMENT_APIS).filter(Boolean),...report.authorizationDependencies]).size,16);
 assert.equal(report.resourceEvidence.asg,'policy-pattern-only');assert.ok(report.scenarios.every(scenario=>scenario.local.evidence==='local-policy-inferred'&&scenario.local.status==='pass'&&!scenario.principal));
});

test('inventory drift, new authentication and direct workflow AWS commands require manual review',()=>{
 assert.throws(()=>inspectContract(helper+"\naws('ec2','terminate-instances',[])",workflow,policy),/inventory changed/);
 assert.throws(()=>inspectContract(helper,workflow+'\nrun: aws ec2 describe-images',policy),/Direct AWS/);
 assert.throws(()=>inspectContract(helper,workflow+'\nrole-to-assume: other',policy),/authentication changed/);
 const changed=structuredClone(policy);changed.Statement.push({Effect:'Allow',Action:'iam:SimulatePrincipalPolicy',Resource:'*'});assert.throws(()=>inspectContract(helper,workflow,changed),/action inventory changed/);
});

test('local inference supports deny precedence and refuses unsupported condition or statement semantics',()=>{
 const scenario=byId('upload-with-wrong-conditional-header');assert.equal(inferLocally(policy,scenario).decision,'implicitDeny');
 const denied=structuredClone(policy);denied.Statement.push({Effect:'Deny',Action:'s3:PutObject',Resource:'*'});assert.equal(localDecision(denied,'s3:PutObject',byId('release-s3:PutObject-.tar.gz').resources[0],{'s3:if-none-match':'*'}),'explicitDeny');
 for(const value of [{Effect:'Allow',NotAction:'s3:PutObject',Resource:'*'},{Effect:'Allow',Action:'*',Resource:'*',Condition:{IpAddress:{'aws:SourceIp':'127.0.0.1'}}}])assert.equal(localDecision({Statement:[value]},'s3:PutObject','*'),'unverified');
});

test('resource/condition scenarios cover release file types, both subnets, role-versus-profile and numeric ASG versions',()=>{
 for(const scenario of scenarios)assert.equal(inferLocally(policy,scenario).status,'pass',scenario.id);
 const launches=scenarios.filter(scenario=>scenario.id.startsWith('launch-in-'));assert.equal(launches.length,2);
 for(const launch of launches){assert.equal(launch.resourceHandlingOption,'EC2-VPC-EBS-Subnet');assert.equal(launch.resources.length,8);assert.equal(launch.simulationOnlyResources.length,3);assert.ok(launch.resources.includes(expected.image));assert.ok(launch.resources.includes(expected.keyPair));}
 assert.equal(byId('pass-actual-ec2-role').resources[0],expected.roleArn);assert.match(byId('pass-instance-profile-is-not-role').resources[0],/:instance-profile\//);
 assert.equal(byId('update-template-alias').context['autoscaling:LaunchTemplateVersionSpecified'],'false');assert.equal(byId('upload-without-conditional-header').context['s3:if-none-match'],undefined);
 assert.throws(()=>permissionScenarios({commit:'short',resources}),/40-character/);
});

test('principal requests never supplement the installed identity, while custom requests stay separate',()=>{
 const scenario=byId('launch-in-'+expected.subnets[0]);
 const principal=simulationInput(scenario,'principal',policy),custom=simulationInput(scenario,'custom',policy);
 assert.equal(principal.PolicySourceArn,USER_ARN);assert.equal(principal.PolicyInputList,undefined);assert.equal(principal.ResourcePolicy,undefined);assert.equal(principal.PolicyExclusionList,undefined);
 assert.equal(custom.PolicySourceArn,undefined);assert.deepEqual(JSON.parse(custom.PolicyInputList[0]),policy);assert.equal(custom.CallerArn,USER_ARN);
 assert.equal(principal.ResourceHandlingOption,'EC2-VPC-EBS-Subnet');assert.equal(simulationInput(byId('update-numeric-template'),'principal',policy).ContextEntries.find(entry=>entry.ContextKeyName==='autoscaling:LaunchTemplateVersionSpecified').ContextKeyType,'boolean');
});

test('simulation parsing requires every resource and honors the current aggregate/nested result shape',()=>{
 const scenario=byId('launch-in-'+expected.subnets[0]),input=simulationInput(scenario,'principal',policy),response=evaluated(input);
 assert.equal(evaluateSimulation(scenario,response.EvaluationResults,'aws-principal-simulated').status,'pass');
 const incomplete=structuredClone(response);incomplete.EvaluationResults[0].ResourceSpecificResults.pop();assert.equal(evaluateSimulation(scenario,incomplete.EvaluationResults,'aws-principal-simulated').status,'incomplete');
 const denied=structuredClone(response);denied.EvaluationResults[0].ResourceSpecificResults[0].EvalResourceDecision='explicitDeny';denied.EvaluationResults[0].EvalDecision='explicitDeny';assert.equal(evaluateSimulation(scenario,denied.EvaluationResults,'aws-principal-simulated').status,'mismatch');
 const inconsistent=structuredClone(response);inconsistent.EvaluationResults[0].EvalDecision='implicitDeny';assert.equal(evaluateSimulation(scenario,inconsistent.EvaluationResults,'aws-principal-simulated').status,'incomplete');
 assert.equal(evaluateSimulation(scenario,[],'aws-principal-simulated').status,'incomplete');
});

test('unexpected missing context and conflicting boundary decisions never pass; intended absent conditions remain negative tests',()=>{
 const scenario=byId('create-template-version'),response=evaluated(simulationInput(scenario,'principal',policy));
 for(const extra of [{MissingContextValues:['aws:SourceIp']},{PermissionsBoundaryDecisionDetail:{AllowedByPermissionsBoundary:false}},{OrganizationsDecisionDetail:{AllowedByOrganizations:false}}]){
  const altered=structuredClone(response);Object.assign(altered.EvaluationResults[0],extra);assert.equal(evaluateSimulation(scenario,altered.EvaluationResults,'aws-principal-simulated').status,'incomplete');
 }
 const missing=byId('upload-without-conditional-header'),negative=evaluated(simulationInput(missing,'principal',policy));negative.EvaluationResults[0].ResourceSpecificResults[0].MissingContextValues=['s3:if-none-match'];assert.equal(evaluateSimulation(missing,negative.EvaluationResults,'aws-principal-simulated').status,'pass');
});

test('legacy single-resource results work only with a concrete matching resource and known decision',()=>{
 const scenario=byId('create-template-version');
 assert.equal(evaluateSimulation(scenario,[{EvalActionName:scenario.action,EvalResourceName:scenario.resources[0],EvalDecision:'allowed'}],'aws-principal-simulated').status,'pass');
 for(const name of ['*','arn:${Partition}:ec2:::${Resource}','another-resource'])assert.equal(evaluateSimulation(scenario,[{EvalActionName:scenario.action,EvalResourceName:name,EvalDecision:'allowed'}],'aws-principal-simulated').status,'incomplete');
});

test('simulation pagination is bounded and detects missing/repeated markers rather than dropping results',async()=>{
 const scenario=byId('launch-in-'+expected.subnets[0]);let calls=0;
 const aws=async({input})=>{calls++;const response=evaluated(input);response.EvaluationResults[0].ResourceSpecificResults=response.EvaluationResults[0].ResourceSpecificResults.slice(calls===1?0:4,calls===1?4:8);return {...response,IsTruncated:calls===1,...(calls===1?{Marker:'next'}:{})};};
 assert.equal((await simulateScenario({scenario,mode:'principal',policy,aws})).status,'pass');assert.equal(calls,2);
 for(const response of [{EvaluationResults:[],IsTruncated:true},{EvaluationResults:[],IsTruncated:true,Marker:'same'}]){
  const result=await simulateScenario({scenario,mode:'principal',policy,aws:async()=>response});assert.equal(result.status,'incomplete');assert.equal(result.errorCode,'INCOMPLETE_PAGINATION');
 }
});

test('AWS mode confirms actual deployer reads and separately labels principal/custom authorization models',async()=>{
 const api=infrastructure(),report=await verifyPermissions({...contract,mode:'aws',aws:api.aws});
 assert.equal(report.status,'modeled-checks-passed');assert.equal(report.productionReady,false);assert.equal(report.configuration.desiredCapacity,0);assert.equal(report.configuration.kind,'mixed');assert.equal(report.configuration.version,'6');assert.equal(report.resourceEvidence.role,'aws-read-confirmed');
 assert.ok(report.reads.every(read=>read.evidence==='aws-read-confirmed'&&read.callerArn===USER_ARN));
 assert.ok(report.scenarios.every(scenario=>scenario.principal.evidence==='aws-principal-simulated'&&scenario.custom.evidence==='aws-custom-policy-simulated'));
 assert.equal(api.group.DesiredCapacity,0);assert.ok(api.calls.every(call=>READ_ONLY_OPERATIONS.has(call.service+':'+call.operation)));
});

test('a simulator denial produces incomplete evidence and never falls back to claiming the local example is installed',async()=>{
 const api=infrastructure({principalDenied:true,customDenied:true,contextDenied:true}),report=await verifyPermissions({...contract,mode:'aws',aws:api.aws});
 assert.equal(report.status,'incomplete');assert.equal(report.exitCode,2);assert.ok(report.scenarios.every(scenario=>scenario.principal.evidence==='unverified'&&scenario.custom.evidence==='unverified'&&scenario.local.status==='pass'));
 assert.equal(api.calls.filter(call=>call.operation==='simulate-principal-policy').length,1);assert.equal(api.calls.filter(call=>call.operation==='simulate-custom-policy').length,1);
 assert.equal(report.contextDiscovery.errorCode,'AccessDenied');
});

test('auditor credentials are used only for audit calls and do not replace main deployer read evidence',async()=>{
 const api=infrastructure(),report=await verifyPermissions({...contract,mode:'aws',profile:'deployer',simulatorProfile:'auditor',aws:api.aws});
 assert.equal(report.status,'modeled-checks-passed');assert.match(report.simulatorIdentity.arn,/:role\//);
 for(const call of api.calls)if(call.service==='iam')assert.equal(call.profile,'auditor');else if(call.operation!=='get-caller-identity')assert.equal(call.profile,'deployer');
 const wrong=infrastructure({wrongUser:true});await assert.rejects(()=>verifyPermissions({...contract,mode:'aws',aws:wrong.aws}),/main AWS profile/);assert.equal(wrong.calls.length,1);
});

test('identity, zero capacity, numeric version, layout, bucket and launch-resource mismatches fail without mutations',async()=>{
 for(const modify of [
  api=>api.group.DesiredCapacity=1,
  api=>api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version='$Latest',
  api=>api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.Version='7',
  api=>{api.group.LaunchTemplate=api.group.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification;delete api.group.MixedInstancesPolicy;},
  api=>api.group.VPCZoneIdentifier='subnet-00000000000000000',
  api=>api.version.ImageId='ami-00000000000000000',
 ]){const api=infrastructure();modify(api);const report=await verifyPermissions({...contract,mode:'aws',aws:api.aws});assert.equal(report.status,'mismatch');assert.equal(report.exitCode,1);assert.equal(api.calls.some(call=>call.operation.startsWith('simulate-')),false);}
 const unversioned=infrastructure({unversioned:true}),report=await verifyPermissions({...contract,mode:'aws',aws:unversioned.aws});assert.equal(report.status,'mismatch');assert.match(report.discoveryFailure,/versioning/);
 const wrongAccount=infrastructure({wrongAccount:true});await assert.rejects(()=>verifyPermissions({...contract,mode:'aws',aws:wrongAccount.aws}),/main AWS profile/);
});

test('a denied discovery read retains partial AWS evidence without inventing an ASG ARN or simulating writes',async()=>{
 const api=infrastructure(),raw=api.aws;
 const aws=async request=>{if(request.operation==='describe-auto-scaling-groups')throw new ReadOnlyAwsError('autoscaling',request.operation,'AccessDenied');return raw(request);};
 const report=await verifyPermissions({...contract,mode:'aws',aws});assert.equal(report.status,'incomplete');assert.equal(report.exitCode,2);assert.equal(report.reads[0].evidence,'aws-read-confirmed');assert.equal(report.reads[1].errorCode,'AccessDenied');assert.ok(report.scenarios.every(scenario=>!scenario.principal));assert.equal(report.resourceEvidence.asg,'policy-pattern-only');assert.equal(api.calls.filter(call=>call.operation.startsWith('simulate-')).length,0);
});

test('a changed ending capacity is reported without taking any corrective action',async()=>{
 const api=infrastructure(),raw=api.aws;let simulated=false;
 const aws=async request=>{if(request.operation==='simulate-custom-policy')simulated=true;if(simulated&&request.operation==='describe-auto-scaling-groups')api.group.DesiredCapacity=1;return raw(request);};
 const report=await verifyPermissions({...contract,mode:'aws',aws});assert.equal(report.status,'mismatch');assert.equal(report.finalConfiguration.desiredCapacity,1);assert.equal(report.exitCode,1);assert.equal(api.group.DesiredCapacity,1);assert.ok(api.calls.every(call=>READ_ONLY_OPERATIONS.has(call.service+':'+call.operation)));
});

test('missing profile reads stay incomplete and a verified conflicting role is a mismatch',async()=>{
 for(const option of [{roleDenied:true},{wrongRole:true}]){const api=infrastructure(option),report=await verifyPermissions({...contract,mode:'aws',aws:api.aws});assert.equal(report.status,option.wrongRole?'mismatch':'incomplete');assert.equal(report.productionReady,false);}
});

test('extra effective grants or denied required actions are reported, even when the custom example passes',async()=>{
 for(const source of [{Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'*',Resource:'*'}]},{Version:'2012-10-17',Statement:[{Effect:'Deny',Action:'*',Resource:'*'}]}]){
  const api=infrastructure({attachedPolicy:source}),report=await verifyPermissions({...contract,mode:'aws',aws:api.aws});assert.equal(report.status,'mismatch');assert.equal(report.exitCode,1);assert.ok(report.scenarios.some(scenario=>scenario.principal.status==='mismatch'));assert.ok(report.scenarios.every(scenario=>scenario.custom.status==='pass'));
 }
});

test('the AWS adapter rejects deployment operations and suppresses credentials and provider diagnostics',async()=>{
 let invoked=false;
 for(const [service,operation] of [['s3api','put-object'],['ec2','run-instances'],['autoscaling','start-instance-refresh'],['autoscaling','update-auto-scaling-group'],['iam','put-user-policy']])await assert.rejects(()=>readOnlyAws({service,operation},async()=>{invoked=true;}),/read-only allowlist/);
 assert.equal(invoked,false);
 await assert.rejects(()=>readOnlyAws({service:'iam',operation:'simulate-principal-policy'},async()=>{throw {stderr:'An error occurred (AccessDenied) SECRET_PROVIDER_DETAILS',message:'AWS_SECRET_ACCESS_KEY=secret'};}),error=>error.code==='AccessDenied'&&!/SECRET_PROVIDER|secret/.test(error.message));
});

test('the AWS adapter serializes simulation inputs privately, removes endpoint overrides and cleans temporary files',async()=>{
 let requestFile;
 const response=await readOnlyAws({service:'iam',operation:'simulate-principal-policy',profile:'existing-auditor',input:simulationInput(byId('create-template-version'),'principal',policy)},async(command,args,options)=>{
  assert.equal(command,'aws');assert.ok(args.includes('--no-paginate'));assert.ok(args.includes('--profile'));assert.equal(options.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS,'true');assert.equal(options.env.AWS_ACCESS_KEY_ID,undefined);assert.equal(Object.keys(options.env).some(name=>name.startsWith('AWS_ENDPOINT_URL')),false);
  requestFile=args[args.indexOf('--cli-input-json')+1].slice('file://'.length);assert.equal((await fs.stat(requestFile)).mode&0o777,0o600);assert.equal((await fs.stat(path.dirname(requestFile))).mode&0o777,0o700);assert.equal(JSON.parse(await fs.readFile(requestFile,'utf8')).PolicySourceArn,USER_ARN);
  return {stdout:JSON.stringify({EvaluationResults:[]})};
 });
 assert.deepEqual(response,{EvaluationResults:[]});await assert.rejects(()=>fs.access(requestFile));
});

test('offline CLI writes a private new report, refuses overwrite and needs no AWS executable',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-permission-cli-'));
 try{
  const file=path.join(directory,'report.json'),script=new URL('./verify-aws-permissions.mjs',import.meta.url).pathname;
  const args=[script,'offline','--commit',commit,'--report',file],env={...process.env,PATH:directory};
  await execute(process.execPath,args,{env});assert.equal((await fs.stat(file)).mode&0o777,0o600);const saved=await fs.readFile(file,'utf8');assert.equal(JSON.parse(saved).status,'local-checks-passed');
  await assert.rejects(()=>execute(process.execPath,args,{env}),error=>error.code===1);assert.equal(await fs.readFile(file,'utf8'),saved);
  await assert.rejects(()=>execute(process.execPath,[script,'offline','--commit',commit,'--profile','auditor'],{env}),/profiles are only/);
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});
