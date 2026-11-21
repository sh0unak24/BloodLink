import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const workflow=await fs.readFile(new URL('../.github/workflows/aws-connection-test.yml',import.meta.url),'utf8');
const account='753974371855',region='ap-southeast-2',template='lt-07e111ef481d12102';
const operations=['sts:get-caller-identity','autoscaling:describe-auto-scaling-groups','ec2:describe-launch-templates','ec2:describe-launch-template-versions','s3api:get-bucket-versioning'];
const asgQuery='AutoScalingGroups[].{Name:AutoScalingGroupName,DesiredCapacity:DesiredCapacity,LaunchTemplate:LaunchTemplate,LaunchConfigurationName:LaunchConfigurationName,MixedInstancesPolicy:MixedInstancesPolicy}';

// Execute the workflow's actual Bash/Python blocks against a fake AWS executable.
// It has no fallback to the real CLI and refuses every operation outside this
// fixed read-only allowlist. No AWS, HTTP or database calls are made.
function runBlocks(text){
 const lines=text.split('\n'),blocks=[];
 for(let i=0;i<lines.length;i++)if(/^ {8}run: \|$/.test(lines[i])){
  const block=[];for(i++;i<lines.length;i++){
   if(lines[i].startsWith('          '))block.push(lines[i].slice(10));
   else if(!lines[i].trim())block.push('');
   else {i--;break;}
  }
  blocks.push(block.join('\n'));
 }
 return blocks;
}
const blocks=runBlocks(workflow);
const reference=()=>({LaunchTemplateId:template,Version:'6'});
function fixture(kind='simple'){
 const asg={AutoScalingGroupName:'blood-link-asg',DesiredCapacity:0,LaunchTemplate:kind==='simple'?reference():null};
 if(kind==='mixed')asg.MixedInstancesPolicy={LaunchTemplate:{LaunchTemplateSpecification:reference(),Overrides:[{InstanceRequirements:{VCpuCount:{Min:1,Max:3},MemoryMiB:{Min:8192,Max:20480}}}]},InstancesDistribution:{OnDemandBaseCapacity:0,OnDemandPercentageAboveBaseCapacity:100}};
 return {identity:{Account:account,Arn:`arn:aws:iam::${account}:user/bloodlink-github-deployer`},groups:[asg],templates:[{Id:template,DefaultVersion:5,LatestVersion:8}],versions:[{Id:template,Version:6}],versioning:'Enabled'};
}

async function simulate(value){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-connection-test-')));
 try{
  const bin=path.join(root,'bin'),data=path.join(root,'fixture.json'),log=path.join(root,'calls.jsonl'),summary=path.join(root,'summary.md');
  await fs.mkdir(bin);await fs.writeFile(data,JSON.stringify(value));
  const fake=`#!${process.execPath}
const fs=require('node:fs'),assert=require('node:assert/strict');
const args=process.argv.slice(2),op=args[0]+':'+args[1],allowed=${JSON.stringify(operations)},value=flag=>args[args.indexOf(flag)+1];
if(!allowed.includes(op))throw Error('Forbidden AWS operation: '+op);
assert.equal(value('--region'),${JSON.stringify(region)});
fs.appendFileSync(process.env.FIXTURE_LOG,JSON.stringify({op,args})+'\\n');
const fixture=JSON.parse(fs.readFileSync(process.env.FIXTURE_DATA,'utf8'));
let result;
switch(op){
 case 'sts:get-caller-identity':result=fixture.identity;break;
 case 'autoscaling:describe-auto-scaling-groups':
  assert.equal(value('--auto-scaling-group-names'),'blood-link-asg');
  assert.equal(value('--query'),${JSON.stringify(asgQuery)});
  result=fixture.groups.map(group=>({Name:group.AutoScalingGroupName,DesiredCapacity:group.DesiredCapacity,LaunchTemplate:group.LaunchTemplate??null,LaunchConfigurationName:group.LaunchConfigurationName??null,MixedInstancesPolicy:group.MixedInstancesPolicy??null}));break;
 case 'ec2:describe-launch-templates':assert.equal(value('--launch-template-ids'),${JSON.stringify(template)});result=fixture.templates;break;
 case 'ec2:describe-launch-template-versions':assert.equal(value('--launch-template-id'),${JSON.stringify(template)});assert.equal(value('--versions'),'6');result=fixture.versions;break;
 case 's3api:get-bucket-versioning':assert.equal(value('--bucket'),'bloodlink-artifacts-753974371855');assert.equal(value('--query'),'Status');process.stdout.write(fixture.versioning);process.exit(0);
}
process.stdout.write(JSON.stringify(result));
`;
  await fs.writeFile(path.join(bin,'aws'),fake,{mode:0o700});
  const env={PATH:bin+path.delimiter+process.env.PATH,FIXTURE_DATA:data,FIXTURE_LOG:log,GITHUB_STEP_SUMMARY:summary};
  let output='',failed=false;
  for(const [index,block] of blocks.entries()){
   const file=path.join(root,'step-'+index+'.sh');await fs.writeFile(file,block);await execute('bash',['-n',file]);
   try{const result=await execute('bash',[file],{cwd:root,env,timeout:15000});output+=result.stdout+result.stderr;}
   catch(error){failed=true;output+=(error.stdout||'')+(error.stderr||'');break;}
  }
  const calls=(await fs.readFile(log,'utf8')).trim().split('\n').map(JSON.parse);
  const report=await fs.readFile(summary,'utf8').catch(()=> '');
  assert.ok(calls.every(call=>operations.includes(call.op)));
  assert.doesNotMatch(output,/AWS_ACCESS_KEY_ID=|AWS_SECRET_ACCESS_KEY=|UserData|InstanceRequirements|InstancesDistribution/);
  return {failed,output,calls,summary:report};
 }finally{await fs.rm(root,{recursive:true,force:true});}
}

test('connection workflow is manual-only, uses pinned secret credentials, and contains only read operations',()=>{
 assert.match(workflow,/^on:\n  workflow_dispatch:\n/m);assert.doesNotMatch(workflow,/^  (?:push|pull_request|schedule|workflow_run):/m);
 assert.match(workflow,/permissions: \{\}/);assert.match(workflow,/runs-on: ubuntu-24\.04/);
 assert.match(workflow,/if: github\.event_name == 'workflow_dispatch'/);
 assert.match(workflow,/aws-actions\/configure-aws-credentials@[a-f0-9]{40}/);
 assert.match(workflow,/aws-access-key-id: \$\{\{ secrets\.AWS_ACCESS_KEY_ID \}\}/);assert.match(workflow,/aws-secret-access-key: \$\{\{ secrets\.AWS_SECRET_ACCESS_KEY \}\}/);
 assert.match(workflow,/aws-region: ap-southeast-2/);assert.match(workflow,/allowed-account-ids: '753974371855'/);
 assert.equal(blocks.length,3);
 const calls=[...blocks.join('\n').matchAll(/\baws\s+([a-z0-9]+)\s+([a-z0-9-]+)/g)].map(match=>match[1]+':'+match[2]);assert.deepEqual(calls,operations);
 assert.doesNotMatch(blocks.join('\n'),/set -[^\n]*x|printenv|echo[^\n]*(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)/);
});

for(const kind of ['simple','mixed'])test('read-only connection check accepts the '+kind+' ASG layout at version 6 and capacity zero',async()=>{
 const original=fixture(kind),before=structuredClone(original),result=await simulate(original);
 assert.equal(result.failed,false,result.output);assert.deepEqual(original,before);
 assert.deepEqual(result.calls.map(call=>call.op),operations);assert.match(result.summary,/explicit version \*\*6\*\*/);assert.match(result.summary,/Desired capacity: \*\*0\*\*/);
 assert.match(result.summary,new RegExp('ASG configuration: `'+(kind==='mixed'?'MixedInstancesPolicy':'LaunchTemplate')+'`'));
});

test('both ASG layouts reject aliases, a different numeric version, the wrong template and nonzero capacity',async()=>{
 for(const kind of ['simple','mixed'])for(const change of ['latest','default','wrong-version','wrong-template','capacity']){
  const data=fixture(kind),asg=data.groups[0],ref=kind==='simple'?asg.LaunchTemplate:asg.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification;
  if(change==='latest')ref.Version='$Latest';if(change==='default')ref.Version='$Default';if(change==='wrong-version')ref.Version='5';if(change==='wrong-template')ref.LaunchTemplateId='lt-other';if(change==='capacity')asg.DesiredCapacity=1;
  const result=await simulate(data);assert.equal(result.failed,true,kind+' '+change);assert.ok(!result.calls.some(call=>call.op==='s3api:get-bucket-versioning'));
 }
});

test('ambiguous, missing and malformed ASG template configurations are refused',async()=>{
 const variants=[];
 let data=fixture('mixed');data.groups[0].LaunchTemplate=reference();variants.push(data);
 data=fixture();data.groups[0].LaunchTemplate=null;variants.push(data);
 data=fixture('mixed');delete data.groups[0].MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification;variants.push(data);
 data=fixture('mixed');data.groups[0].MixedInstancesPolicy={};variants.push(data);
 data=fixture('mixed');data.groups[0].MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification='malformed';variants.push(data);
 data=fixture();data.groups[0].LaunchConfigurationName='legacy-config';variants.push(data);
 data=fixture();data.groups[0].DesiredCapacity=false;variants.push(data);
 data=fixture();data.groups=[];variants.push(data);
 for(const value of variants){const result=await simulate(value);assert.equal(result.failed,true);}
});

test('mixed overrides accept only the same approved template and explicit version 6',async()=>{
 const valid=fixture('mixed');valid.groups[0].MixedInstancesPolicy.LaunchTemplate.Overrides[0].LaunchTemplateSpecification=reference();
 const before=structuredClone(valid),accepted=await simulate(valid);assert.equal(accepted.failed,false,accepted.output);assert.deepEqual(valid,before);
 for(const override of [
  {LaunchTemplateId:template,Version:'$Latest'},
  {LaunchTemplateId:template,Version:'$Default'},
  {LaunchTemplateId:'lt-other',Version:'6'},
  {LaunchTemplateName:'name-only-is-ambiguous',Version:'6'},
  {LaunchTemplateId:template},
  null,
 ]){
  const data=fixture('mixed');data.groups[0].MixedInstancesPolicy.LaunchTemplate.Overrides[0].LaunchTemplateSpecification=override;
  const result=await simulate(data);assert.equal(result.failed,true);assert.ok(!result.calls.some(call=>call.op==='s3api:get-bucket-versioning'));
 }
 for(const overrides of [{},null,['not-an-object']]){
  const data=fixture('mixed');data.groups[0].MixedInstancesPolicy.LaunchTemplate.Overrides=overrides;
  const result=await simulate(data);assert.equal(result.failed,true);assert.match(result.output,/overrides must be an array of objects/);
 }
});

test('wrong caller identities stop before reading deployment configuration',async()=>{
 for(const change of ['account','user','role']){
  const data=fixture();if(change==='account')data.identity.Account='000000000000';if(change==='user')data.identity.Arn=`arn:aws:iam::${account}:user/other`;if(change==='role')data.identity.Arn=`arn:aws:sts::${account}:assumed-role/bloodlink-github-deployer/session`;
  const result=await simulate(data);assert.equal(result.failed,true);assert.deepEqual(result.calls.map(call=>call.op),['sts:get-caller-identity']);
 }
});

test('unreadable version 6 and disabled S3 versioning cannot report a successful connection check',async()=>{
 for(const change of ['missing-version','wrong-version','suspended','unversioned']){
  const data=fixture('mixed');if(change==='missing-version')data.versions=[];if(change==='wrong-version')data.versions[0].Version=5;if(change==='suspended')data.versioning='Suspended';if(change==='unversioned')data.versioning='None';
  const result=await simulate(data);assert.equal(result.failed,true);assert.doesNotMatch(result.summary,/Read-only connection checks: \*\*passed\*\*/);
 }
});
