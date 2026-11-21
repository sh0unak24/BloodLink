import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const policy=JSON.parse(await readFile(new URL('../deploy/aws/github-deployment-policy.json.example',import.meta.url),'utf8'));
const helper=await readFile(new URL('./deploy-aws.mjs',import.meta.url),'utf8');
const workflow=await readFile(new URL('../.github/workflows/aws-artifact.yml',import.meta.url),'utf8');
const account='753974371855',region='ap-southeast-2';
const bucket='arn:aws:s3:::bloodlink-artifacts-753974371855';
const template=`arn:aws:ec2:${region}:${account}:launch-template/lt-07e111ef481d12102`;
const asg=`arn:aws:autoscaling:${region}:${account}:autoScalingGroup:fixture-id:autoScalingGroupName/blood-link-asg`;
const role=`arn:aws:iam::${account}:role/BloodLink-EC2-SSM-Role`;
const common={'aws:RequestedRegion':region,'aws:SecureTransport':'true'};
const launchContext={...common,'ec2:LaunchTemplate':template};
const verifiedLaunchResources=[
 template,
 `arn:aws:ec2:${region}::image/ami-025e9e08247b74eeb`,
 ...['subnet-0f2159876469690b8','subnet-0aca3deaa513e462f'].map(id=>`arn:aws:ec2:${region}:${account}:subnet/${id}`),
 `arn:aws:ec2:${region}:${account}:security-group/sg-00836aafaa6f999fe`,
 `arn:aws:ec2:${region}:${account}:key-pair/key-pair-1`,
 ...['network-interface','instance','volume'].map(type=>`arn:aws:ec2:${region}:${account}:${type}/*`),
];
const array=value=>Array.isArray(value)?value:[value];
const actions=policy.Statement.flatMap(statement=>array(statement.Action));
const forAction=action=>policy.Statement.filter(statement=>array(statement.Action).includes(action));

// This small evaluator checks the conditions and ARN boundaries of this example
// only. It is not an IAM simulator and makes no claims about an account's other
// policies, service authorization context, permission boundaries or SCPs.
// Independent schema review: the RunInstances action row lists
// ec2:LaunchTemplate for image, instance, key-pair, launch-template,
// network-interface, security-group, subnet and volume individually:
// https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html#amazonec2-RunInstances
// The fixture context below checks our policy expression; it cannot prove
// what context AWS will supply for a particular live authorization request.
function glob(pattern,value){return new RegExp('^'+pattern.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(value);}
function conditionsMatch(conditions={},context={}){
 return Object.entries(conditions).every(([operator,entries])=>Object.entries(entries).every(([key,expected])=>{
  if(operator==='Null')return String(context[key]===undefined||context[key]===null)===String(expected);
  assert.ok(['StringEquals','ArnEquals','Bool'].includes(operator),'Review newly introduced IAM condition semantics: '+operator);
  return context[key]!==undefined&&array(expected).some(value=>String(value)===String(context[key]));
 }));
}
function allows(action,resource,context={}){
 const matching=forAction(action).filter(statement=>array(statement.Resource).some(pattern=>glob(pattern,resource))&&conditionsMatch(statement.Condition,context));
 return !matching.some(statement=>statement.Effect==='Deny')&&matching.some(statement=>statement.Effect==='Allow');
}

const apiPermissions={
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
};

test('the deployment policy covers the exact helper API inventory plus explicit launch-validation dependencies',()=>{
 const actual=[...new Set([...helper.matchAll(/\baws\('([a-z0-9]+)','([a-z0-9-]+)'/g)].map(match=>match[1]+':'+match[2]))].sort();
 assert.deepEqual(actual,Object.keys(apiPermissions).sort(),'Review new or removed AWS calls and their IAM authorization before updating the contract');
 const expected=[...Object.values(apiPermissions).filter(Boolean),'ec2:RunInstances','iam:PassRole'].sort();
 assert.deepEqual([...new Set(actions)].sort(),expected);
 assert.match(helper,/aws\('s3api','get-object',[^\n]*'--version-id'/,'GetObjectVersion permission assumes the actual pinned-version request');
 assert.doesNotMatch(helper,/aws\('ec2','run-instances'|aws\('iam','pass-role'/,'RunInstances/PassRole are checked by AWS, not directly called by this helper');
});

test('static GitHub AWS credentials require no STS assume-role grant and caller identity has no explicit allow',()=>{
 assert.match(workflow,/aws-access-key-id: \$\{\{ secrets\.AWS_ACCESS_KEY_ID \}\}/);
 assert.match(workflow,/aws-secret-access-key: \$\{\{ secrets\.AWS_SECRET_ACCESS_KEY \}\}/);
 assert.doesNotMatch(workflow,/role-to-assume:|id-token:|web-identity-token/);
 assert.equal(actions.some(action=>action.startsWith('sts:')),false);
 assert.equal(forAction('sts:GetCallerIdentity').length,0,'GetCallerIdentity remains an API call but requires no explicit permission');
});

test('single PutObject writes require the literal If-None-Match star, not a wildcard condition',()=>{
 const statements=forAction('s3:PutObject');assert.equal(statements.length,1);
 assert.equal(statements[0].Condition?.StringEquals?.['s3:if-none-match'],'*');
 assert.equal(statements[0].Condition?.StringLike?.['s3:if-none-match'],undefined);
 assert.match(helper,/'put-object',[^\n]*'--if-none-match','\*'/);
 const resource=bucket+'/releases/'+'a'.repeat(40)+'/bloodlink-'+'a'.repeat(40)+'.tar.gz';
 assert.equal(allows('s3:PutObject',resource,{...common,'s3:if-none-match':'*'}),true);
 for(const value of [undefined,'','some-etag','anything'])assert.equal(allows('s3:PutObject',resource,{...common,'s3:if-none-match':value}),false);
});

test('S3 object grants cover only the three generated release file patterns in the existing bucket',()=>{
 const resources=['.tar.gz','.tar.gz.sha256','.metadata.json'].map(suffix=>bucket+'/releases/*/bloodlink-*'+suffix).sort();
 for(const action of ['s3:PutObject','s3:GetObject','s3:GetObjectVersion']){
  const entries=forAction(action);assert.equal(entries.length,1);assert.deepEqual(array(entries[0].Resource).sort(),resources);
  const context={...common,'s3:if-none-match':'*'};
  for(const suffix of ['.tar.gz','.tar.gz.sha256','.metadata.json'])assert.equal(allows(action,bucket+'/releases/commit/bloodlink-commit'+suffix,context),true);
  for(const invalid of [bucket+'/temporary-sources/commit/bloodlink-commit.tar.gz',bucket+'/releases/commit/.env',bucket+'/releases/commit/other.tar.gz',bucket+'/releases/commit/bloodlink-commit.zip',bucket.replace('753974371855','999999999999')+'/releases/commit/bloodlink-commit.tar.gz'])assert.equal(allows(action,invalid,context),false);
 }
 assert.equal(allows('s3:GetBucketVersioning',bucket,common),true);
 assert.equal(allows('s3:GetBucketVersioning',bucket+'-other',common),false);
 assert.equal(actions.some(action=>['s3:ListBucket','s3:DeleteObject','s3:PutBucketPolicy','s3:PutBucketVersioning'].includes(action)),false);
});

test('numeric-version enforcement applies to ASG update and rollback without an unsupported refresh condition',()=>{
 const updates=forAction('autoscaling:UpdateAutoScalingGroup');assert.equal(updates.length,1);
 assert.equal(updates[0].Condition?.Bool?.['autoscaling:LaunchTemplateVersionSpecified'],'true');
 assert.equal(allows('autoscaling:UpdateAutoScalingGroup',asg,{...common,'autoscaling:LaunchTemplateVersionSpecified':'true'}),true);
 for(const value of ['false',undefined])assert.equal(allows('autoscaling:UpdateAutoScalingGroup',asg,{...common,'autoscaling:LaunchTemplateVersionSpecified':value}),false);
 for(const action of ['autoscaling:StartInstanceRefresh','autoscaling:CancelInstanceRefresh']){
  assert.ok(forAction(action).every(statement=>!JSON.stringify(statement.Condition||{}).includes('LaunchTemplateVersionSpecified')));
  assert.equal(allows(action,asg,common),true);
 }
 for(const action of ['autoscaling:UpdateAutoScalingGroup','autoscaling:StartInstanceRefresh','autoscaling:CancelInstanceRefresh']){
  for(const invalid of [asg.replace('blood-link-asg','blood-link-asg-other'),asg.replace(account,'999999999999'),asg.replace(region,'us-east-1')])assert.equal(allows(action,invalid,{...common,'autoscaling:LaunchTemplateVersionSpecified':'true'}),false);
 }
});

test('Launch Template creation and EC2 validation use exactly the verified resources and preserved template condition',()=>{
 assert.equal(allows('ec2:CreateLaunchTemplateVersion',template,common),true);
 for(const invalid of [template.replace('lt-07e111ef481d12102','lt-other'),template.replace(account,'999999999999')])assert.equal(allows('ec2:CreateLaunchTemplateVersion',invalid,common),false);
 const launches=forAction('ec2:RunInstances');assert.equal(launches.length,1);
 assert.equal(launches[0].Condition?.ArnEquals?.['ec2:LaunchTemplate'],template);
 const resources=array(launches[0].Resource);
 assert.deepEqual([...resources].sort(),[...verifiedLaunchResources].sort());
 for(const resource of verifiedLaunchResources){
  const example=resource.replace(/\*$/,'future-id');
  assert.equal(allows('ec2:RunInstances',example,launchContext),true,resource);
  assert.equal(allows('ec2:RunInstances',example,common),false,'A launch without the approved template condition is refused');
  assert.equal(allows('ec2:RunInstances',example,{...common,'ec2:LaunchTemplate':template.replace('lt-07e111ef481d12102','lt-other')}),false);
  assert.equal(allows('ec2:RunInstances',example.replace(region,'us-east-1'),launchContext),false,'The resource Region is fixed');
  if(example.includes(account))assert.equal(allows('ec2:RunInstances',example.replace(account,'999999999999'),launchContext),false,'The resource account is fixed');
 }
 assert.equal(resources.includes('*'),false);
});

test('both verified ASG subnets are allowed while unapproved AMIs, subnets, security groups and key pairs are refused',()=>{
 for(const subnet of ['subnet-0f2159876469690b8','subnet-0aca3deaa513e462f'])assert.equal(allows('ec2:RunInstances',`arn:aws:ec2:${region}:${account}:subnet/${subnet}`,launchContext),true);
 for(const invalid of [
  `arn:aws:ec2:${region}::image/ami-00000000000000000`,
  `arn:aws:ec2:${region}:${account}:subnet/subnet-00000000000000000`,
  `arn:aws:ec2:${region}:${account}:security-group/sg-00000000000000000`,
  `arn:aws:ec2:${region}:${account}:key-pair/other-key`,
 ])assert.equal(allows('ec2:RunInstances',invalid,launchContext),false,invalid);
});

test('the deployment policy has no unresolved resource placeholders',()=>{
 assert.doesNotMatch(JSON.stringify(policy),/\$\{|PRESERVED_/);
});

test('PassRole uses the verified IAM role ARN, never its instance profile, and restricts the recipient service to EC2',()=>{
 const entries=forAction('iam:PassRole');assert.equal(entries.length,1);const [entry]=entries;
 assert.equal(entry.Resource,role);
 assert.equal(entry.Condition?.StringEquals?.['iam:PassedToService'],'ec2.amazonaws.com');
 assert.equal(allows('iam:PassRole',entry.Resource,{...common,'iam:PassedToService':'ec2.amazonaws.com'}),true);
 assert.equal(allows('iam:PassRole',entry.Resource,{...common,'iam:PassedToService':'lambda.amazonaws.com'}),false);
 assert.equal(allows('iam:PassRole',entry.Resource,common),false);
 for(const invalid of [role.replace(':role/',':instance-profile/'),role.replace(account,'999999999999'),role.replace('BloodLink-EC2-SSM-Role','OtherRole')])assert.equal(allows('iam:PassRole',invalid,{...common,'iam:PassedToService':'ec2.amazonaws.com'}),false,invalid);
 assert.doesNotMatch(entry.Resource,/instance-profile|:role\/\*/);
});

test('describe permissions use the supported regional wildcard scope and no unrelated administrative actions are granted',()=>{
 const descriptions=actions.filter(action=>action.includes(':Describe'));
 assert.deepEqual(descriptions.sort(),['ec2:DescribeLaunchTemplates','ec2:DescribeLaunchTemplateVersions','autoscaling:DescribeAutoScalingGroups','autoscaling:DescribeInstanceRefreshes','elasticloadbalancing:DescribeTargetGroups','elasticloadbalancing:DescribeTargetHealth'].sort());
 for(const action of descriptions){
  assert.ok(forAction(action).every(statement=>statement.Resource==='*'&&statement.Condition?.StringEquals?.['aws:RequestedRegion']===region));
  assert.equal(allows(action,'*',common),true);assert.equal(allows(action,'*',{'aws:RequestedRegion':'us-east-1'}),false);
 }
 assert.ok(actions.every(action=>!action.includes('*')),'No wildcard actions');
 assert.ok(actions.every(action=>!/^secretsmanager:|^kms:|^iam:(?!PassRole$)|^sts:/.test(action)),'Unknown secret/key grants and IAM administration need separate review');
 assert.ok(actions.every(action=>!/:Delete|:Terminate|:CreateAutoScalingGroup|:CreateLaunchTemplate$|:ModifyLaunchTemplate/.test(action)));
});
