import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const production=await readFile(new URL('../.github/workflows/aws-artifact.yml',import.meta.url),'utf8');
const ci=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');

// These checks exercise the actual event guards and the deployment job graph.
// They do not contact GitHub, AWS, the application, or a database.
function job(source,name){
 const start=source.indexOf('\n  '+name+':\n');
 assert.notEqual(start,-1,'Missing workflow job '+name);
 const rest=source.slice(start+1),end=rest.slice(1).search(/^  [A-Za-z][A-Za-z0-9_-]*:\s*$/m);
 return end===-1?rest:rest.slice(0,end+1);
}
function eventCondition(source){
 const matched=/^    if: >-\n((?: {6}.+\n)+)/m.exec(source);
 assert.ok(matched,'Expected an explicit production event guard');
 const expression=matched[1].trim().split('\n').map(line=>line.trim()).join(' ');
 return github=>Function('github','"use strict"; return ('+expression+');')(github);
}
const verify=job(production,'verify'),packaging=job(production,'package'),deploy=job(production,'deploy');

test('CI and artifact workflows keep main coverage and check production branch pushes and pull requests',()=>{
 for(const source of [ci,production]){
  assert.match(source,/on:\n  push:\n    branches: \[main, production-readiness\]\n  pull_request:\n    branches: \[main, production-readiness\]/);
  assert.match(source,/^  workflow_dispatch:/m);
  assert.doesNotMatch(source,/pull_request_target|workflow_run/);
 }
});

test('production deployment permits only a production-readiness push, never pull requests or manual runs',()=>{
 const allowed=eventCondition(deploy);
 for(const event_name of ['push','pull_request','pull_request_target','workflow_dispatch','workflow_run','schedule']){
  for(const ref of ['refs/heads/production-readiness','refs/heads/main','refs/pull/1/merge','refs/heads/production-readiness-extra','refs/tags/production-readiness']){
   assert.equal(Boolean(allowed({event_name,ref})),event_name==='push'&&ref==='refs/heads/production-readiness',event_name+' '+ref);
  }
 }
});

test('deployments wait for unchanged CI checks and Amazon Linux x64 release packaging',()=>{
 assert.match(deploy,/^    needs: \[verify, package\]$/m);
 for(const source of [verify,job(ci,'build-and-test')]){
  assert.match(source,/image: postgis\/postgis:17-3\.7/);
  assert.match(source,/POSTGRES_DB: bloodlink_ci/);
  assert.match(source,/RESEND_EMAIL_MODE: 'off'/);
  assert.match(source,/run: npm ci --no-audit --no-fund/);
  assert.match(source,/run: npm run build/);
  assert.match(source,/run: npm run test:ci/);
 }
 assert.match(packaging,/^    needs: verify$/m);
 assert.match(packaging,/image: amazonlinux:2023/);
 assert.match(packaging,/node-version: '22'/);
 assert.match(packaging,/run: bash scripts\/build-aws\.sh/);
 assert.match(packaging,/bloodlink-\$\{\{ github\.sha \}\}\.tar\.gz\.sha256/);
 assert.match(packaging,/bloodlink-\$\{\{ github\.sha \}\}\.metadata\.json/);
});

test('production jobs are serialized and a newer push cannot cancel an active deployment',()=>{
 assert.match(deploy,/concurrency:\n      group: bloodlink-production-deployments\n      cancel-in-progress: false/);
 const expression=/^  cancel-in-progress: \$\{\{ (.+) \}\}$/m.exec(production)?.[1];assert.ok(expression);
 const cancel=github=>Function('github','"use strict"; return ('+expression+');')(github);
 assert.equal(cancel({event_name:'push',ref:'refs/heads/production-readiness'}),false);
 assert.equal(cancel({event_name:'pull_request',ref:'refs/pull/1/merge'}),true);
 assert.equal(cancel({event_name:'push',ref:'refs/heads/main'}),true);
});

test('only the guarded deployment job receives pinned AWS secret credentials, with no OIDC permissions',()=>{
 assert.doesNotMatch(production,/id-token:|role-to-assume:|AWS_ARTIFACT_ROLE_ARN|publish_to_s3/);
 for(const source of [verify,packaging,ci])assert.doesNotMatch(source,/secrets\.AWS_|configure-aws-credentials|id-token:/);
 assert.match(deploy,/aws-actions\/configure-aws-credentials@[a-f0-9]{40}/);
 assert.match(deploy,/aws-access-key-id: \$\{\{ secrets\.AWS_ACCESS_KEY_ID \}\}/);
 assert.match(deploy,/aws-secret-access-key: \$\{\{ secrets\.AWS_SECRET_ACCESS_KEY \}\}/);
 assert.match(deploy,/allowed-account-ids: '753974371855'/);
 assert.match(deploy,/aws-region: ap-southeast-2/);
 assert.match(deploy,/mask-aws-account-id: true/);
 assert.match(deploy,/unset-current-credentials: true/);
 assert.doesNotMatch(deploy,/set -[^\n]*x|printenv|env\s*\||echo[^\n]*secrets\./);
});

test('invalid target group configuration and stale pushes are checked before acquiring AWS credentials',()=>{
 const configuration=deploy.indexOf('- name: Validate deployment configuration'),latest=deploy.indexOf('- name: Confirm this push is still the production branch tip'),credentials=deploy.indexOf('- name: Configure the existing AWS deployment credentials');
 assert.ok(configuration>=0&&configuration<latest&&latest<credentials);
 assert.match(deploy,/AWS_TARGET_GROUP_ARN: \$\{\{ vars\.AWS_TARGET_GROUP_ARN \}\}/);
 assert.match(deploy,/targetgroup\/\[A-Za-z0-9-\]\+\/\[a-f0-9\]\{16\}/);
 assert.match(deploy,/GH_TOKEN: \$\{\{ github\.token \}\}/);
 assert.match(deploy,/gh api "repos\/\$GITHUB_REPOSITORY\/git\/ref\/heads\/production-readiness"/);
 assert.match(deploy,/\[\[ "\$latest" == "\$GITHUB_SHA" \]\]/);
 for(const name of ['Configure the existing AWS deployment credentials','Check production capacity without changing it']){
  const start=deploy.indexOf('- name: '+name),end=deploy.indexOf('\n      - name:',start+1);
  assert.ok(start>=0);assert.match(deploy.slice(start,end<0?undefined:end),/^        if: steps\.latest\.outputs\.current == 'true'$/m);
 }
});

test('a read-only production capacity gate precedes publication and zero capacity cannot reach rollout',()=>{
 const capacity=deploy.indexOf('- name: Check production capacity without changing it'),publication=deploy.indexOf('- name: Publish validated release and refresh only the production ASG');
 assert.ok(capacity>deploy.indexOf('- name: Configure the existing AWS deployment credentials')&&capacity<publication);
 assert.match(deploy,/id: capacity/);assert.match(deploy,/node scripts\/deploy-aws\.mjs check-capacity --commit "\$GITHUB_SHA"/);
 const guard=/name: Publish validated release and refresh only the production ASG\n        if: (.+)/.exec(deploy)?.[1];assert.ok(guard);
 const allowed=steps=>Function('steps','"use strict"; return ('+guard+');')(steps);
 for(const latest of ['true','false'])for(const capacity of ['true','false',undefined])assert.equal(Boolean(allowed({latest:{outputs:{current:latest}},capacity:{outputs:{allowed:capacity}}})),latest==='true'&&capacity==='true');
});

test('the deploy job validates only this run’s immutable bundle before authenticating and uses the deployment helper',()=>{
 assert.match(packaging,/name: bloodlink-aws-\$\{\{ github\.sha \}\}/);
 assert.match(deploy,/name: bloodlink-aws-\$\{\{ github\.sha \}\}/);
 assert.match(deploy,/actions\/download-artifact@[a-f0-9]{40}/);
 assert.match(deploy,/sha256sum --check "bloodlink-\$GITHUB_SHA\.tar\.gz\.sha256"/);
 assert.match(deploy,/metadata\['operatingSystem'\] == 'Amazon Linux 2023'/);
 assert.ok(deploy.indexOf('- name: Verify archive checksum and target metadata')<deploy.indexOf('- name: Configure the existing AWS deployment credentials'));
 assert.match(deploy,/node scripts\/deploy-aws\.mjs deploy --directory \.next\/aws-artifacts --commit "\$GITHUB_SHA"/);
 assert.doesNotMatch(deploy,/aws (?:ec2|autoscaling)|curl .*\|\s*(?:sh|bash)/);
});

test('recovery state is retained on failure without uploading a Launch Template or User Data dump',()=>{
 assert.match(deploy,/AWS_DEPLOYMENT_STATE_FILE: \.next\/aws-deployment-state\.json/);
 assert.match(deploy,/name: Retain deployment recovery identifiers\n        if: always\(\) && steps\.latest\.outputs\.current == 'true'/);
 assert.match(deploy,/path: \.next\/aws-deployment-state\.json/);
 assert.match(deploy,/if-no-files-found: ignore/);
 assert.match(deploy,/retention-days: 14/);
 assert.match(deploy,/timeout-minutes: 90/);
 assert.doesNotMatch(deploy,/path:.*(?:launch-template|user-data|\.env)/i);
 for(const source of [verify,packaging,deploy,job(ci,'build-and-test')])assert.match(source,/persist-credentials: false/);
});
