import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomBytes,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify,isDeepStrictEqual} from 'node:util';
import {createInterface} from 'node:readline/promises';
import {PRODUCTION,DEFAULT_EXPECTED_VERSION,AwsOperationError,ZeroDesiredCapacityError,ApprovalDeclinedError,asgTemplateConfiguration,configurationReference,validateRelease,productionPreflight,deploymentConfiguration,deploymentReview,deployManually,assertHealthyFleet,publicHealth} from './deploy-aws.mjs';
import {sanitizedGitEnvironment,localProfileEnvironment,DEFAULT_PROFILE} from './manual-aws.mjs';

const execute=promisify(execFile),project=fileURLToPath(new URL('../',import.meta.url));
export const PROFILE=DEFAULT_PROFILE;
const writes=new Set(['s3api:put-object','ec2:create-launch-template-version','autoscaling:update-auto-scaling-group','autoscaling:start-instance-refresh','autoscaling:cancel-instance-refresh']);
const reads=new Set(['sts:get-caller-identity','s3api:get-bucket-versioning','s3api:head-object','s3api:get-object','ec2:describe-launch-templates','ec2:describe-launch-template-versions','autoscaling:describe-auto-scaling-groups','autoscaling:describe-instance-refreshes','elbv2:describe-target-groups','elbv2:describe-target-health']);
const commitValue=value=>{if(!/^[a-f0-9]{40}$/.test(value||''))throw Error('--commit must be the full lowercase 40-character Git SHA.');return value;};
const versionValue=value=>{if(!/^[1-9][0-9]*$/.test(String(value)))throw Error('--expected-version must be an explicit numeric Launch Template version.');return String(value);};

export function manualAwsEnvironment(source=process.env){
 // Filter credential-variable names before reading any values. The AWS CLI
 // resolves the named profile itself; this program never opens AWS files.
 return localProfileEnvironment(source);
}
export function profileAws({isApproved=()=>false,runner=execute,sourceEnvironment=process.env}={}){
 return async(service,operation,args=[])=>{
  const key=service+':'+operation;
  if(!reads.has(key)&&!writes.has(key))throw Error('AWS operation is outside the reviewed manual deployment flow.');
  if(writes.has(key)&&!isApproved())throw new ApprovalDeclinedError();
  const env={...manualAwsEnvironment(sourceEnvironment),AWS_MAX_ATTEMPTS:operation==='start-instance-refresh'?'1':'3'};
  try{
   const result=await runner('aws',[service,operation,...args,'--profile',PROFILE,'--region',PRODUCTION.region,'--output','json','--no-cli-pager','--cli-connect-timeout','10','--cli-read-timeout','60'],{env,maxBuffer:4*1024**2,timeout:90_000});
   return result.stdout.trim()?JSON.parse(result.stdout):{};
  }catch(error){
   const stderr=error.stderr||'',provider=/An error occurred \(([A-Za-z0-9_.-]{1,80})\)/.exec(stderr)?.[1];
   const code=provider||(error.code==='ENOENT'?'AWS_CLI_NOT_INSTALLED':/config profile .*could not be found/i.test(stderr)?'AWS_PROFILE_NOT_FOUND':/Unable to locate credentials/i.test(stderr)?'AWS_CREDENTIALS_UNAVAILABLE':/SSO.*(?:expired|invalid)|Token has expired/i.test(stderr)?'AWS_SESSION_EXPIRED':/Could not connect to the endpoint URL|Failed to connect to proxy URL|Could not resolve|Name or service not known/i.test(stderr)?'AWS_NETWORK_UNAVAILABLE':'AWS_CLI_ERROR');
   throw new AwsOperationError(service,operation,code);
  }
 };
}

export async function manualStatus({aws=profileAws(),expectedVersion=DEFAULT_EXPECTED_VERSION}={}){
 expectedVersion=versionValue(expectedVersion);
 const identity=await aws('sts','get-caller-identity');
 if(identity.Account!==PRODUCTION.account||!new RegExp('^arn:aws:(?:iam|sts)::'+PRODUCTION.account+':').test(identity.Arn||''))throw Error('The named AWS profile did not verify the expected account and principal ARN.');
 const response=await aws('autoscaling','describe-auto-scaling-groups',['--auto-scaling-group-names',PRODUCTION.asg]),group=response.AutoScalingGroups?.[0];
 if(response.AutoScalingGroups?.length!==1||group?.AutoScalingGroupName!==PRODUCTION.asg||!new RegExp('^arn:aws:autoscaling:'+PRODUCTION.region+':'+PRODUCTION.account+':autoScalingGroup:[^:]+:autoScalingGroupName/'+PRODUCTION.asg+'$').test(group?.AutoScalingGroupARN||''))throw Error('The exact BloodLink ASG could not be verified.');
 const configuration=asgTemplateConfiguration(group),reference=configurationReference(configuration);
 if(!Number.isInteger(group.DesiredCapacity)||group.DesiredCapacity<0)throw Error('The ASG desired capacity could not be verified.');
 const reasons=[];
 if(group.DesiredCapacity===0)reasons.push('ZERO_DESIRED_CAPACITY');
 if(reference.Version!==expectedVersion)reasons.push('UNEXPECTED_TEMPLATE_VERSION');
 return {readOnly:true,profile:PROFILE,...PRODUCTION,principalArn:identity.Arn,configurationKind:configuration.MixedInstancesPolicy?'mixed':'simple',currentVersion:reference.Version,expectedVersion,desiredCapacity:group.DesiredCapacity,minimumCapacity:group.MinSize,maximumCapacity:group.MaxSize,targetGroupArns:group.TargetGroupARNs||[],rolloutAllowed:reasons.length===0,blockedBy:reasons,configuration};
}
function targetFor(status,env){
 const selected=env.AWS_TARGET_GROUP_ARN||(status.targetGroupArns.length===1?status.targetGroupArns[0]:null);
 if(!selected||!status.targetGroupArns.includes(selected))throw Error('Set AWS_TARGET_GROUP_ARN to one attached BloodLink target group; none is guessed when there are multiple.');
 return selected;
}
export async function manualPlan({directory,commit,expectedVersion=DEFAULT_EXPECTED_VERSION,env=process.env,aws=profileAws()}={}){
 commitValue(commit);const release=await validateRelease(directory,commit),status=await manualStatus({aws,expectedVersion});
 if(!status.rolloutAllowed)return {...status,commit,archiveSha256:release.sha256,phase:'blocked',noAwsWrites:true};
 const config=deploymentConfiguration({...env,AWS_TARGET_GROUP_ARN:targetFor(status,env)}),source=await productionPreflight({config,aws});
 if(source.version!==String(expectedVersion)||!isDeepStrictEqual(source.configuration,status.configuration))throw Error('The ASG changed during plan inspection; obtain a fresh plan.');
 return {...deploymentReview({config,source,release,commit}),profile:PROFILE,expectedVersion:String(expectedVersion),readOnly:true,noAwsWrites:true,phase:'ready-for-approval',config};
}

export async function inspectManualCheckout({root=project,commit,requireClean=false}={}){
 const args=['--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.allow=never'];
 const run=async extra=>{try{return (await execute('git',[...args,...extra],{cwd:root,env:sanitizedGitEnvironment(manualAwsEnvironment()),maxBuffer:2*1024**2})).stdout.trim();}catch{throw Error('The local Git checkout could not be verified.');}};
 const head=commitValue(await run(['rev-parse','HEAD']));
 if(commit!==undefined&&head!==commitValue(commit))throw Error('Check out the exact reviewed release commit before a manual deployment; HEAD and --commit must match.');
 const dirty=Boolean(await run(['status','--porcelain','--untracked-files=normal']));
 if(requireClean&&dirty)throw Error('Manual deployment requires a clean committed checkout. Review modified and untracked files; nothing is stashed, deleted or committed automatically.');
 return {commit:head,dirty};
}
async function outputDirectory(root){
 const directory=path.join(root,'.next');await fs.mkdir(directory,{recursive:true,mode:0o700});
 const info=await fs.lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())throw Error('The deployment output directory must be a regular local directory.');
 return directory;
}
export async function withManualLock({root=project,commit},run){
 const directory=await outputDirectory(root),file=path.join(directory,'aws-deployment-manual.lock');let lock;
 try{lock=await fs.open(file,'wx',0o600);}catch(error){if(error.code==='EEXIST')throw Error('Another or interrupted manual deployment holds the local lock. Review the existing receipt/process before deliberately removing a stale lock.');throw error;}
 try{await lock.writeFile(JSON.stringify({pid:process.pid,commit,asg:PRODUCTION.asg,startedAt:new Date().toISOString()})+'\n');return await run(directory);}
 finally{await lock.close();await fs.unlink(file);}
}
export function approvalPhrase(commit){return 'DEPLOY '+PRODUCTION.asg+' '+commitValue(commit);}
export async function terminalApproval(review,{input=process.stdin,output=process.stdout}={}){
 if(!input.isTTY||!output.isTTY)throw Error('Deployment approval requires an interactive terminal; no noninteractive approval flag is supported.');
 const summary={...review};delete summary.previousAsgConfiguration;delete summary.config;
 summary.asgConfigurationSha256=createHash('sha256').update(JSON.stringify(review.previousAsgConfiguration)).digest('hex');
 output.write(JSON.stringify(summary,null,2)+'\n\nApproval permits immutable S3 uploads, an artifact-only template version, this ASG update/refresh, and guarded cancellation/pointer restoration on failure. It does not change desired capacity or fully roll back replaced instances.\n');
 const readline=createInterface({input,output});
 try{return await readline.question('\nType "'+approvalPhrase(review.commit)+'" to proceed, or press Enter to cancel: ')===approvalPhrase(review.commit);}
 finally{readline.close();}
}
export async function runManualDeployment({directory,commit,expectedVersion=DEFAULT_EXPECTED_VERSION,env=process.env,root=project,confirm=terminalApproval,aws,checkCheckout=inspectManualCheckout,sleep,now,fetcher}={}){
 commitValue(commit);versionValue(expectedVersion);let approved=false;
 const client=aws||profileAws({isApproved:()=>approved});
 return withManualLock({root,commit},async stateDirectory=>{
  const plan=await manualPlan({directory,commit,expectedVersion,env,aws:client});
  if(plan.blockedBy?.includes('ZERO_DESIRED_CAPACITY'))throw new ZeroDesiredCapacityError();
  if(plan.phase!=='ready-for-approval')throw Error('Manual rollout is blocked; inspect the current version and expected-version setting.');
  await checkCheckout({root,commit,requireClean:true});
  const receipt=path.join(stateDirectory,'aws-deployment-manual-'+commit+'-'+randomBytes(12).toString('hex')+'.json');
  // Reserve a private unique receipt: never overwrite an original known-good
  // snapshot needed to recover a failed or resumed rollout.
  const handle=await fs.open(receipt,'wx',0o600);await handle.close();
  try{
   const state=await deployManually({directory,commit,expectedVersion,aws:client,env:{...env,AWS_TARGET_GROUP_ARN:plan.config.targetGroupArn,AWS_DEPLOYMENT_STATE_FILE:receipt},sleep,now,fetcher,approve:async review=>{
    const answer=await confirm({...review,profile:PROFILE,receipt});
    if(answer!==true)return false;
    await checkCheckout({root,commit,requireClean:true});approved=true;return true;
   }});
   return {...state,receipt};
  }catch(error){error.receipt=receipt;throw error;}
 });
}

export async function verifyManualReceipt({receipt,env=process.env,aws=profileAws(),fetcher=fetch}={}){
 const info=await fs.lstat(receipt);if(!info.isFile()||info.isSymbolicLink()||info.size>1024**2)throw Error('Use a regular private deployment receipt.');
 const state=JSON.parse(await fs.readFile(receipt,'utf8'));commitValue(state.commit);
 if(state.asg!==PRODUCTION.asg||state.launchTemplateId!==PRODUCTION.launchTemplateId||state.bucket!==PRODUCTION.bucket)throw Error('The receipt is not a BloodLink rollout.');
 const saved=asgTemplateConfiguration(state.newAsgConfiguration),previous=asgTemplateConfiguration(state.previousAsgConfiguration),kind=saved.MixedInstancesPolicy?'mixed':'simple';
 const version=versionValue(state.newLaunchTemplateVersion);
 if(state.configurationKind!==kind||(previous.MixedInstancesPolicy?'mixed':'simple')!==kind||!isDeepStrictEqual(saved,state.newAsgConfiguration)||!isDeepStrictEqual(previous,state.previousAsgConfiguration)||configurationReference(saved).Version!==version||configurationReference(previous).Version!==versionValue(state.previousLaunchTemplateVersion))throw Error('The receipt configuration type or numeric Launch Template versions are inconsistent.');
 const status=await manualStatus({aws,expectedVersion:version});
 if(status.blockedBy.includes('ZERO_DESIRED_CAPACITY'))throw new ZeroDesiredCapacityError();
 if(!status.rolloutAllowed||!isDeepStrictEqual(status.configuration,saved))throw Error('The current complete ASG configuration does not match the saved rollout.');
 const config=deploymentConfiguration({...env,AWS_TARGET_GROUP_ARN:targetFor(status,env)}),source=await productionPreflight({config,aws});
 if(!isDeepStrictEqual(source.configuration,saved)||source.userData.artifact.key!==state.artifactKey||source.userData.artifact.versionId!==state.artifactVersionId||source.userData.artifact.sha256!==state.artifactSha256)throw Error('The current ASG configuration or pinned artifact differs from the deployment receipt.');
 if(source.active)throw Error('A refresh is still active; wait for the owned deployment to finish before reporting verification success.');
 const health=await aws('elbv2','describe-target-health',['--target-group-arn',config.targetGroupArn]);
 assertHealthyFleet(source.group,health,config,version);await publicHealth(fetcher);
 return {readOnly:true,profile:PROFILE,commit:state.commit,version,configurationKind:kind,healthy:true,noAwsWrites:true};
}

async function main(){
 if(process.versions.node.split('.')[0]!=='22')throw Error('Use Node.js 22 for the manual deployment command.');
 const [command='status',...args]=process.argv.slice(2),options={};
 if(command==='--help'){console.log('BloodLink manual AWS deployment (fixed bloodlink-deploy profile, ap-southeast-2)\n\nstatus [--expected-version N]                     Read-only ASG/capacity inspection (default)\nvalidate --directory DIR --commit SHA             Offline release validation\nplan --directory DIR --commit SHA [--expected-version N]    Read-only plan\ndeploy --directory DIR --commit SHA [--expected-version N]  Interactive approval required\nverify --receipt FILE                            Read-only rollout verification\n\nNo builder is provisioned and desired capacity is never changed.');return;}
 if(!['status','validate','plan','deploy','verify'].includes(command))throw Error('Use status, validate, plan, deploy or verify. --help lists the exact options.');
 const permitted={status:['--expected-version'],validate:['--directory','--commit'],plan:['--directory','--commit','--expected-version'],deploy:['--directory','--commit','--expected-version'],verify:['--receipt']}[command];
 for(let index=0;index<args.length;index+=2){const name=args[index];if(!permitted.includes(name)||options[name]!==undefined||!args[index+1]||args[index+1].startsWith('--'))throw Error('Invalid, repeated or unsupported manual deployment option.');options[name]=args[index+1];}
 if(command==='deploy'&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('Manual deployment requires an interactive terminal. Review status/plan first; --yes and environment approval shortcuts are not supported.');
 let result;
 if(command==='status')result=await manualStatus({expectedVersion:options['--expected-version']??DEFAULT_EXPECTED_VERSION});
 else if(command==='verify'){if(!options['--receipt'])throw Error('--receipt is required.');result=await verifyManualReceipt({receipt:path.resolve(options['--receipt'])});}
 else{
  if(!options['--directory'])throw Error('--directory with the verified AL2023 x64 release files is required.');
  const directory=path.resolve(options['--directory']),commit=commitValue(options['--commit']);
  if(command==='validate'){const release=await validateRelease(directory,commit);result={readOnly:true,offline:true,commit,sha256:release.sha256,files:Object.values(release.files),target:'AL2023/linux/x64/Node22'};}
  else if(command==='plan')result=await manualPlan({directory,commit,expectedVersion:options['--expected-version']??DEFAULT_EXPECTED_VERSION});
  else result=await runManualDeployment({directory,commit,expectedVersion:options['--expected-version']??DEFAULT_EXPECTED_VERSION});
 }
 if(result.config)delete result.config;
 console.log(JSON.stringify(result,null,2));
 if(result.blockedBy?.length){console.error('Production rollout is blocked. No AWS mutation was performed.');process.exitCode=2;}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{await main();}catch(error){console.error('Manual BloodLink deployment: '+error.message);if(error.receipt)console.error('Private recovery receipt: '+error.receipt);if(error.deploymentRecovery)console.error('Deployment recovery: '+JSON.stringify(error.deploymentRecovery));process.exitCode=error instanceof ZeroDesiredCapacityError?2:1;}
