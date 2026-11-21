import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const artifact=await readFile(new URL('../.github/workflows/aws-artifact.yml',import.meta.url),'utf8');
const ci=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
const permissions=await readFile(new URL('../.github/workflows/aws-permissions-test.yml',import.meta.url),'utf8');
const connection=await readFile(new URL('../.github/workflows/aws-connection-test.yml',import.meta.url),'utf8');

// Exercise the checked-in CI-only job graph without GitHub, AWS or a database.
function job(source,name){
 const start=source.indexOf('\n  '+name+':\n');
 assert.notEqual(start,-1,'Missing workflow job '+name);
 const rest=source.slice(start+1),end=rest.slice(1).search(/^  [A-Za-z][A-Za-z0-9_-]*:\s*$/m);
 return end===-1?rest:rest.slice(0,end+1);
}
const verify=job(artifact,'verify'),packaging=job(artifact,'package');

test('CI and artifact workflows retain branch, pull-request and manual validation coverage',()=>{
 for(const source of [ci,artifact]){
  assert.match(source,/on:\n  push:\n    branches: \[main, production-readiness\]\n  pull_request:\n    branches: \[main, production-readiness\]/);
  assert.match(source,/^  workflow_dispatch:/m);
  assert.doesNotMatch(source,/pull_request_target|workflow_run/);
 }
});

test('the AWS artifact workflow has only verification and package jobs, with no deployment job',()=>{
 const jobs=[...artifact.slice(artifact.indexOf('\njobs:\n')).matchAll(/^  ([A-Za-z][A-Za-z0-9_-]*):\s*$/gm)].map(match=>match[1]);
 assert.deepEqual(jobs,['verify','package']);
 assert.match(artifact,/^name: BloodLink AWS artifact CI$/m);
 assert.doesNotMatch(artifact,/^  deploy:|production-deployments|AWS_DEPLOYMENT_STATE_FILE|AWS_TARGET_GROUP_ARN|environment:/m);
});

test('both CI paths still build and run the existing checks against disposable PostGIS with email disabled',()=>{
 for(const source of [verify,job(ci,'build-and-test')]){
  assert.match(source,/runs-on: ubuntu-24\.04/);
  assert.match(source,/image: postgis\/postgis:17-3\.7/);
  assert.match(source,/POSTGRES_DB: bloodlink_ci/);
  assert.match(source,/DATABASE_URL: postgresql:\/\/bloodlink:bloodlink_ci@127\.0\.0\.1:5432\/bloodlink_ci/);
  assert.match(source,/RESEND_EMAIL_MODE: 'off'/);
  assert.match(source,/run: npm ci --no-audit --no-fund/);
  assert.match(source,/run: npm run build/);
  assert.match(source,/run: npm run test:ci/);
 }
});

test('Amazon Linux 2023 x64 packaging remains dependent on successful Node 22 verification',()=>{
 assert.match(packaging,/^    needs: verify$/m);
 assert.match(packaging,/runs-on: ubuntu-24\.04/);
 assert.match(packaging,/image: amazonlinux:2023/);
 assert.match(packaging,/node-version: '22'/);
 assert.match(packaging,/run: bash scripts\/build-aws\.sh/);
 assert.match(packaging,/run: git config --global --add safe\.directory "\$GITHUB_WORKSPACE"/);
 assert.doesNotMatch(packaging,/if:.*always\(/);
});

test('packaging saves only the commit-bound bundle as a GitHub artifact, without publishing to AWS',()=>{
 assert.match(packaging,/actions\/upload-artifact@[a-f0-9]{40}/);
 assert.match(packaging,/name: bloodlink-aws-\$\{\{ github\.sha \}\}/);
 assert.match(packaging,/\.next\/aws-artifacts\/bloodlink-\$\{\{ github\.sha \}\}\.tar\.gz\n/);
 assert.match(packaging,/\.next\/aws-artifacts\/bloodlink-\$\{\{ github\.sha \}\}\.tar\.gz\.sha256/);
 assert.match(packaging,/\.next\/aws-artifacts\/bloodlink-\$\{\{ github\.sha \}\}\.metadata\.json/);
 assert.match(packaging,/include-hidden-files: true/);
 assert.match(packaging,/if-no-files-found: error/);
 assert.match(packaging,/retention-days: 14/);
 assert.doesNotMatch(packaging,/actions\/download-artifact|path:.*(?:user-data|\.env)/i);
});

test('CI workflows never configure AWS credentials, request an identity token or invoke deployment commands',()=>{
 for(const source of [artifact,ci,permissions]){
  assert.match(source,/permissions:\n  contents: read/);
  assert.doesNotMatch(source,/secrets\.|configure-aws-credentials|id-token:|role-to-assume:|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_ARTIFACT_ROLE_ARN/);
  assert.doesNotMatch(source,/scripts\/(?:deploy-aws|deploy-manual-aws|manual-deploy-aws|manual-aws)\.mjs|npm run deploy(?::aws)?|\baws\s+(?:s3|s3api|ec2|autoscaling|iam)\b|--upload|--publish/);
  assert.doesNotMatch(source,/curl .*\|\s*(?:sh|bash)|set -[^\n]*x|printenv/);
 }
 for(const source of [verify,packaging,job(ci,'build-and-test')])assert.match(source,/persist-credentials: false/);
});

test('the permission workflow is offline-only and the old AWS connection job cannot run',()=>{
 assert.match(permissions,/node scripts\/verify-aws-permissions\.mjs offline/);
 assert.match(permissions,/node --test scripts\/aws-deployment-policy\.test\.mjs scripts\/aws-permission-verification\.test\.mjs/);
 assert.doesNotMatch(permissions,/verify-aws-permissions\.mjs aws|configure-aws-credentials|secrets\.|\baws sts\b/);
 assert.match(connection,/^    if: \$\{\{ false \}\}$/m);
});

test('superseded artifact validation can cancel because it has no production rollout to interrupt',()=>{
 assert.match(artifact,/concurrency:\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}/);
 assert.match(artifact,/^  cancel-in-progress: true$/m);
 assert.doesNotMatch(artifact,/if: >-\n\s+if:|cancel-in-progress: false/);
});
