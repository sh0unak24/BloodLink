# BloodLink notification outbox, SQS and Lambda

This is a preparation guide. No database migration, IAM grant, Lambda publication, SQS trigger change or production rollout is performed by adding these files. Every production change below needs separate operator authorization. Keep automatic deployment disabled and use the existing manual Mac deployment workflow.

## Files in this change

| Area | Created | Modified |
| --- | --- | --- |
| Delivery and database | `lib/notification-outbox-schema.mjs`, `lib/sqs-outbox-publisher.mjs`, `lib/sqs-notification-consumer.mjs`, `lib/notification-worker-config.mjs` | `lib/db.mjs`, `lib/resend-email.mjs` |
| Worker and packaging | `scripts/lambda-notification-worker.mjs`, `scripts/package-notification-lambda.mjs` | `scripts/worker.mjs`, `scripts/package-aws.mjs`, `deploy/aws/user-data.sh`, `deploy/aws/bloodlink-worker.service.template` |
| Tests | `scripts/sqs-outbox-db.test.mjs`, `scripts/sqs-outbox-publisher.test.mjs`, `scripts/sqs-notification-consumer.test.mjs`, `scripts/notification-lambda-package.test.mjs` | `scripts/email-outbox.test.mjs`, `scripts/resend-email.test.mjs`, `scripts/aws-artifact.test.mjs`, `deploy/aws/test_runtime_config.py` |
| Runtime/dependencies | — | `.env.example`, `package.json`, `package-lock.json`, `deploy/aws/render-runtime.py` |
| Deployment preparation | This guide, `deploy/aws/notification-publisher-policy.json.example`, `deploy/aws/notification-lambda-policy.json.example`, `deploy/aws/notification-event-source.json.example` | `deploy/aws/README.md`, `scripts/deploy-aws.mjs`, `scripts/manual-aws.mjs`, `scripts/aws-deployment.test.mjs`, `scripts/aws-manual-source.test.mjs` |

## Pre-deployment review fixes

The independent review changed these twelve implementation files further; the full integration still spans the twenty-five files above:

- `scripts/worker.mjs`, `scripts/sqs-outbox-publisher.test.mjs`: preserve the existing three-second direct polling cadence; only SQS publishing uses fifteen seconds.
- `lib/resend-email.mjs`, `lib/notification-worker-config.mjs`, `scripts/resend-email.test.mjs`, `scripts/sqs-notification-consumer.test.mjs`: reject SDK debug logging before claims/sends, including cached Lambda configuration; test actual SDK responses with mocked HTTP and captured logs.
- `lib/db.mjs`, `lib/notification-outbox-schema.mjs`, `scripts/sqs-outbox-db.test.mjs`: direct queueing requires its key while SQS remains keyless; add a bounded, serialized manual migration and preservation tests.
- `scripts/package-notification-lambda.mjs`, `scripts/notification-lambda-package.test.mjs`: verify raw committed source and hidden Git flags; freshly install integrity-pinned locked dependencies without host npm configuration or lifecycle scripts; verify package ownership, including nested package metadata; fix npm's distinct-configuration-file requirement.
- `deploy/aws/NOTIFICATION-QUEUE.md`: record blocked AWS audit results and define a gated twelve-step runbook with direct backlog drainage, pause-before-permissions ordering, exact mapping target checks, a canary before normal SQS writers, compatible configuration rollback and private environment loading.

## Existing flow and the integration

The blood-request API already inserts the request, nearby donor notifications and prepared `notification_emails` snapshots in one PostgreSQL transaction. In-app notification delivery is separate. The existing email worker claims rows with `FOR UPDATE SKIP LOCKED`, a 60-second lease and a unique lease token; sends the persisted payload using `sendDonorAlert()`; and saves acceptance or failure. Retrying keeps the same `bloodlink-donor-alert/<email-job-id>` key. Provider acceptance is not proof of inbox delivery.

The new path retains those rows and delivery functions. Each email records its transport (`direct` or `sqs`), defaulting to `direct` for existing rows. A separate `notification_email_publications` row tracks SQS publication, without reusing the email's delivery status. Request creation inserts its SQS publication in the same database transaction. The publisher sends only `{schemaVersion:1,type:"donor-alert",notificationId,generation}`. Names, recipient addresses, blood-request details, credentials and the email body remain outside SQS.

Publication claims have their own lease/token. SQS acknowledgement is required before marking a publication published. A timeout may have published a message: the lease/backoff permits another attempt, so duplicate messages are expected. Generation and token checks prevent a slow publisher from overwriting a newer retry. Publisher crashes and queue outages leave retryable database work. Publication retries are not limited to the SQS queue's receive count.

Lambda validates the queue and message, then uses the same database email lease, payload snapshot and Resend sender. Successful, cancelled and terminal failed rows can be acknowledged. A retryable provider error is acknowledged only after PostgreSQL atomically saves the next email attempt and creates the next publication generation. This is a durable hand-off, not a lost retry. Unknown jobs, DB errors, uncertain writes, lost leases and unprocessed/time-budget records return `batchItemFailures`. SQS handles those redeliveries and eventually its DLQ. Published rows are not automatically re-enqueued to bypass that DLQ.

Both transports stop automatic email retries at five send attempts or 23 hours after creation. After an uncertain provider response or a crash after acceptance, the same payload/key is retried only inside that window. The provider's idempotency cache is finite, so this is not permanent exactly-once delivery. Expired/exhausted jobs stay failed for an operator to reconcile against Resend. Never reset attempts/creation time or invent a new key to retry an ambiguous email without reviewing whether it was already accepted.

## Configuration

Current infrastructure supplied by the operator: account `753974371855`, region `ap-southeast-2`, production URL `https://bloodlink24.in`, production Launch Template **v8**, ASG desired/minimum/maximum **0/0/3**, SQS `bloodlink-jobs`, DLQ `bloodlink-jobs-dlq`, and Node.js 22 Lambda `bloodlink-notification-worker` with no active SQS trigger. Retain the existing Lambda execution role; its IAM/environment setup and EC2 role `BloodLink-EC2-SSM-Role` SendMessage permission are operator-reported complete. These are configuration inputs, not a fresh AWS audit. This preparation leaves capacity and trigger state unchanged.

| Component | Settings |
| --- | --- |
| EC2 web process | Existing `DATABASE_URL`; `RESEND_EMAIL_MODE=live`; retain `RESEND_API_KEY` through direct backlog drainage; verified `RESEND_FROM`; published `RESEND_DONOR_ALERT_TEMPLATE_ID`; `BLOODLINK_APP_URL=https://bloodlink24.in`; transport defaults to `direct` until approved cutover |
| EC2 publisher worker | Shared `bloodlink/production/runtime` JSON eventually contains `NOTIFICATION_EMAIL_TRANSPORT=sqs`, `BLOODLINK_SQS_QUEUE_URL=https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs` and preferably `AWS_REGION=ap-southeast-2`; region is optional because the publisher defaults/fixes it. Use existing EC2 role credentials |
| Lambda | Node.js 22.x; x86_64; handler `scripts/lambda-notification-worker.handler`; timeout **30 seconds**; `AWS_REGION` supplied by Lambda; `NOTIFICATION_EMAIL_TRANSPORT=sqs`; `RESEND_EMAIL_MODE=live`; the same verified sender, published template ID and public app URL; `RESEND_SECRET_ARN` pointing to the verified `bloodlink/production/resend` secret |
| Lambda database | Selected design: `DATABASE_SECRET_ARN=bloodlink/production/runtime` (or its verified full ARN). The existing secret must contain JSON `DATABASE_URL`. The loader reads only that field; no new database role, secret or raw Lambda `DATABASE_URL` is required |

Web snapshot preparation does not need the Resend API key. Enabled email configuration/recipient errors are recorded as durable failed email rows rather than silently discarded. `off` still deliberately creates no email jobs and does not backfill older notifications. The publisher does not need access to the Resend secret. Lambda loads and caches its secret values in memory; never log them or copy the full runtime secret into function environment settings.

The default Lambda networking option can make outbound TLS connections to Neon and Resend. A VPC/NAT is not required merely to reach these public services. Keep PostgreSQL certificate verification enabled. Private endpoints, IP restrictions or a future private database may change this assessment. DB pool size is one connection per warm Lambda environment; reserved concurrency controls the potential connection count. Confirm Neon limits and credentials before activation.

Reuse the existing runtime secret and database credentials for this release. Lambda's sender/template/mode/transport settings still come from Lambda environment variables, so a `direct` EC2 runtime secret does not override Lambda's `sqs` setting. IAM authorizes reading the whole secret even though the loader extracts only `DATABASE_URL`; do not claim database least privilege from field selection. The earlier local dedicated database design, role SQL and its tests are optional hardening material, superseded as release prerequisites by this decision and excluded from this release commit. Do not execute those grants or create their secret as part of this release.

The committed older renderer rejects `NOTIFICATION_EMAIL_TRANSPORT`, `BLOODLINK_SQS_QUEUE_URL` and `AWS_REGION` as unknown keys. The updated renderer accepts both old configuration and the new configuration. Keep all three absent from the shared runtime secret through the first compatible web rollout and canary. Direct is the default when transport is absent. Supply the queue/region/transport only as process overrides for the temporary canary publisher. Add shared SQS keys only after the canary and queued-duplicate checks pass and all bootable releases use the compatible renderer.

EC2 User Data reads the runtime secret once, renders `/opt/bloodlink/shared/runtime.env`, and installs the final file as root:bloodlink mode **0640**. Both web and worker units use that EnvironmentFile. Editing Secrets Manager does not refresh existing files/processes. A nonempty `CONFIG_SECRET_VERSION_ID` pins an old version even when AWSCURRENT changes. The production v8 bootstrap still installs only the web unit. The updated repository `user-data.sh` now installs/enables/starts the worker after web health succeeds and restores both services on activation failure. Applying that full reviewed bootstrap to the actual launch configuration remains a separate approval: an artifact-only rollout preserves existing User Data and cannot install the new behavior. Never assume an operator-started worker survives replacement.

## Read-only review evidence — 23–24 November 2026

The `bloodlink-deploy` profile authenticated as `arn:aws:iam::753974371855:user/bloodlink-manual-deployer`. The ASG read succeeded: standard `LaunchTemplate` version **8**, desired **0**, minimum **0**, maximum **3**. **Production rollout is blocked by zero desired capacity.** This review does not authorize or perform baseline activation; resume production steps only after a separate activation decision and a verified healthy baseline. Do not increase capacity to bypass this deployment safeguard.

The profile could not complete these reads: Lambda `GetFunctionConfiguration`, `GetFunctionConcurrency`, `ListEventSourceMappings` (`AccessDeniedException`); SQS `GetQueueAttributes` for both queues (`AccessDenied`); Secrets Manager `DescribeSecret` for `bloodlink/production/resend` and the runtime secret (`AccessDeniedException`); CloudWatch Logs `DescribeLogGroups` (`AccessDeniedException`); IAM `ListAttachedUserPolicies`, `ListUserPolicies`, `ListGroupsForUser`, and `SimulatePrincipalPolicy` (`AccessDenied`). No permissions were expanded. **These read denials do not prove that write actions are denied or allowed.** Effective deployment authorization, the actual Lambda/mapping configuration, runtime role grants, secret ARNs and encryption remain unverified.

The read-only `status --expected-version 8` command was refreshed on 24 November and again returned desired/minimum/maximum capacity **0/0/3**, standard template version **8**, `rolloutAllowed:false`, `blockedBy:["ZERO_DESIRED_CAPACITY"]` and exit code2. No capacity change was attempted. An authorized administrator must complete the missing configuration/permission audit; positive baseline capacity is a separate approval after those prerequisites, not a deployment-script workaround.

## Local review validation

The earlier review verified 270 relevant Node.js22 tests, 28 of them against disposable loopback PostGIS, including a reconstructed v8 table with no transport/publication schema. A real fresh `npm ci`, native-free Lambda staging/import and sanitized Next.js production build also passed. The earlier release-preparation pass reran 244 offline Node tests. After implementing automatic worker startup, the current pass reran **246 offline Node tests**, all passing, and separately confirmed **26 Python bootstrap checks**. Coverage includes real-source worker lifecycle with eight direct/SQS, signal and in-flight scenarios; first-boot/repeated startup; prior service-state restoration; fresh-unit cleanup; failed rollback with protected-backup retention; missing-template rejection; and current/legacy worker metadata. The unchanged database code retains the previous **28 passing SQL/outbox tests**, giving 274 relevant Node tests across current/reused results. Dependency review confirmed 97 registry packages with SHA-512 integrity and matching installed/locked SDK versions. Queue/provider calls were mocked. No production release was labeled with uncommitted changes, and no production secrets or donor data were used.

An authorized administrator can inspect these without retrieving secret values: **Lambda → bloodlink-notification-worker → Configuration → Permissions / Triggers / Environment variables / VPC**, **SQS → bloodlink-jobs and bloodlink-jobs-dlq → Configuration / Access policy / Encryption**, **Secrets Manager → each secret → Secret details**, **CloudWatch → Log groups → /aws/lambda/bloodlink-notification-worker**, and **IAM → Users → bloodlink-manual-deployer → Permissions / Groups / Permissions boundary**. Review the Lambda execution role and EC2 instance role separately. Record only configuration, identifiers and policy decisions; do not copy environment secrets or click to expose secret values for this audit.

## IAM review

These examples are additive, narrowly scoped grants, not replacements for the existing EC2 deployment/runtime role:

- [notification-publisher-policy.json.example](notification-publisher-policy.json.example): only `sqs:SendMessage` on the existing jobs queue over TLS. The publisher uses the EC2 instance role, not access keys. No queue discovery, queue creation, Lambda invocation or DLQ access is needed.
- [notification-lambda-policy.json.example](notification-lambda-policy.json.example): reference scope for the existing execution role's poller receive/delete/attribute operations on that queue, exact verified **runtime and Resend** secret resources, and writes to the existing function log group. Replace secret ARN placeholders with actual ARNs, including their generated suffixes. Retain the existing execution role ARN and its `lambda.amazonaws.com` trust relationship; do not create or attach a replacement role for this release. The log group must exist first; this example does not grant arbitrary log-group creation.

The actual Lambda execution role ARN, exact runtime/Resend secret ARNs, queue encryption mode and customer-managed key ARNs must be recorded from authorized metadata checks; do not guess them. Account boundaries, SCPs, resource policies and key policies can still deny an otherwise matching identity policy. The database-secret permission in this release refers to **`bloodlink/production/runtime`**, not a dedicated database secret. Existing IAM setup is reported complete: verify it rather than reapplying policies automatically. Adding a scoped policy does not remove broader grants already supplied by other attached policies; any adjustment is a separate IAM decision, not a reason to change the role ARN during deployment.

If the queue uses a customer-managed KMS key, review narrowly scoped producer `kms:GenerateDataKey`/`kms:Decrypt` and consumer `kms:Decrypt` grants on that exact key, plus the key policy. Secrets encrypted by a customer-managed key need consumer `kms:Decrypt` on that exact secret key. No blanket KMS grant is included. Retain old queue keys while messages encrypted under them remain. See [SQS key-management requirements](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-key-management.html).

## Queue and function settings to review

Use the existing queue and DLQ. Check their actual ARNs, policies, encryption and retention; do not recreate them. Source visibility **180 seconds**, function timeout **30 seconds**, batch window **0** and maximum receives **5** match the intended initial setup. The DLQ should retain messages longer than the source queue. The handler's database lease is 60 seconds, longer than one invocation and shorter than one visibility period. Preserve the 15-second provider timeout and the handler's time budget; do not increase function timeout independently of visibility/lease review.

[notification-event-source.json.example](notification-event-source.json.example) prepares a **disabled** mapping with batch size **1**, `ReportBatchItemFailures` and maximum concurrency **2**. Do not enable it while uploading code. If a mapping already exists, record its UUID and inspect/update that mapping under separate approval; do not create a second competing consumer. Reserve sufficient concurrency for the chosen mapping after reviewing account limits. See [AWS SQS mapping guidance](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html) and [partial batch responses](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html).

The SQS publisher polls every 15 seconds and sends serially with spacing; direct delivery retains its three-second polling interval. This and a concurrency cap of two are not a global Resend rate limiter: two EC2 publishers, redelivery or other senders can still burst. Start with one publisher process, keep the consumer concurrency low and monitor provider 429 responses. They are durably retried with backoff. Review the account's current provider limits before increasing throughput.

## Local release preparation

After review and an explicitly approved new commit, use a clean checkout and locked dependencies. The already-built `1380c6b4b1c94e9174b234e53eaeea929028ebac` release predates this integration and must not be relabeled or reused as the new release.

The optional superseded hardening files `deploy/aws/NOTIFICATION-DATABASE.md`,
`deploy/aws/notification-worker-role.sql` and
`scripts/notification-worker-role.test.mjs` are outside this release commit list.
Leave them intact locally; do not stage them with the SQS release. They must not
appear as untracked files in the clean build checkout, so use the reviewed clean
checkout/export workflow rather than deleting or stashing unrelated material.

### Exact local commit and build commands (review only)

Nothing below has been staged, committed or built by this preparation pass.
Run the commit commands only after explicit commit approval. The 33-file list
excludes the three superseded hardening files, actual environment files,
credentials, ZIPs and generated output. Stop if anything else is already staged.

```sh
git diff --cached --name-only
git diff --check
git add -- \
  .env.example \
  deploy/aws/NOTIFICATION-QUEUE.md \
  deploy/aws/notification-event-source.json.example \
  deploy/aws/notification-lambda-policy.json.example \
  deploy/aws/notification-publisher-policy.json.example \
  deploy/aws/render-runtime.py deploy/aws/test_runtime_config.py \
  deploy/aws/user-data.sh deploy/aws/bloodlink-worker.service.template deploy/aws/README.md \
  lib/db.mjs lib/notification-outbox-schema.mjs \
  lib/notification-worker-config.mjs lib/resend-email.mjs \
  lib/sqs-notification-consumer.mjs lib/sqs-outbox-publisher.mjs \
  package.json package-lock.json \
  scripts/aws-artifact.test.mjs scripts/email-outbox.test.mjs \
  scripts/aws-deployment.test.mjs scripts/aws-manual-source.test.mjs \
  scripts/deploy-aws.mjs scripts/manual-aws.mjs \
  scripts/lambda-notification-worker.mjs \
  scripts/notification-lambda-package.test.mjs scripts/package-aws.mjs \
  scripts/package-notification-lambda.mjs scripts/resend-email.test.mjs \
  scripts/sqs-notification-consumer.test.mjs scripts/sqs-outbox-db.test.mjs \
  scripts/sqs-outbox-publisher.test.mjs scripts/worker.mjs
git diff --cached --check
git diff --cached --stat
git diff --cached
```

After reviewing that exact staged diff and with commit approval:

```sh
git commit -m 'feat(notifications): add manual SQS and Lambda delivery'
git rev-parse HEAD
git status --short
```

The original checkout will still contain the three preserved untracked
hardening files; do not assert that it is clean or bypass a packager guard.
The commands below create a disposable **local shallow clone** of the approved
commit under the Mac temporary directory, without GitHub access, hardlinks or
copying untracked files. Review/approve the build scratch directory before
running them. Do not delete the original optional work.

```sh
nvm use 22
BLOODLINK_REPOSITORY="$PWD"
BLOODLINK_RELEASE_COMMIT="$(git rev-parse HEAD)"
BLOODLINK_BUILD_SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/bloodlink-release.XXXXXXXX")"
git -c core.hooksPath=/dev/null clone --no-local --depth 1 --no-checkout \
  "$BLOODLINK_REPOSITORY" "$BLOODLINK_BUILD_SCRATCH/checkout"
git -C "$BLOODLINK_BUILD_SCRATCH/checkout" -c core.hooksPath=/dev/null \
  checkout --detach "$BLOODLINK_RELEASE_COMMIT"
cd "$BLOODLINK_BUILD_SCRATCH/checkout"
test "$(git rev-parse HEAD)" = "$BLOODLINK_RELEASE_COMMIT"
test -z "$(git status --porcelain --untracked-files=normal)"
node scripts/manual-aws.mjs check-disk --directory "$BLOODLINK_REPOSITORY" --min-free-gib 6
node scripts/manual-aws.mjs check-disk --directory "$BLOODLINK_BUILD_SCRATCH" --min-free-gib 6
mkdir -p .next "$BLOODLINK_REPOSITORY/.next"
node scripts/package-notification-lambda.mjs --commit "$BLOODLINK_RELEASE_COMMIT" \
  --output "$BLOODLINK_REPOSITORY/.next/bloodlink-notification-worker-$BLOODLINK_RELEASE_COMMIT.zip"
BLOODLINK_SOURCE_DIRECTORY="$BLOODLINK_REPOSITORY/.next/manual-source/$BLOODLINK_RELEASE_COMMIT"
node scripts/manual-aws.mjs create-source --output-dir "$BLOODLINK_SOURCE_DIRECTORY" \
  > "$BLOODLINK_BUILD_SCRATCH/source-result.json"
BLOODLINK_SOURCE_METADATA="$(node -e 'const fs=require("node:fs"),path=require("node:path");process.stdout.write(path.basename(JSON.parse(fs.readFileSync(process.argv[1])).metadataFile));' "$BLOODLINK_BUILD_SCRATCH/source-result.json")"
BLOODLINK_WEB_DIRECTORY="$BLOODLINK_REPOSITORY/.next/aws-artifacts/$BLOODLINK_RELEASE_COMMIT"
mkdir -p "$BLOODLINK_WEB_DIRECTORY"
docker info >/dev/null
docker system df
BLOODLINK_BUILD_IMAGE="$(docker image inspect --format '{{.Id}}' amazonlinux:2023)"
docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$BLOODLINK_BUILD_IMAGE"
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$BLOODLINK_BUILD_IMAGE")" = linux/amd64
```

Stop if the image is absent/not `linux/amd64`, any disk check fails, or immutable
output names already exist. Do not overwrite or relabel a previous artifact.
The following local-only build uses the selected cached AL2023 image with explicit
AMD64. Only the filtered source bundle is mounted read-only; the other mount is
the selected empty release output directory. No checkout, home directory, AWS
credentials, socket, production configuration or host dependencies are mounted.
DNF installs namespaced Node.js22/npm; the existing build script still verifies
OS, CPU, Node, commit, checksums, native files and runtime health. It makes no AWS
calls. Do not run the EC2 builder's `main` or use `--publish`/`--upload`.

```sh
docker run --rm --pull never --platform linux/amd64 \
  --mount "type=bind,src=$BLOODLINK_SOURCE_DIRECTORY,dst=/input,readonly" \
  --mount "type=bind,src=$BLOODLINK_WEB_DIRECTORY,dst=/output" \
  --env "BLOODLINK_RELEASE_COMMIT=$BLOODLINK_RELEASE_COMMIT" \
  --env "BLOODLINK_SOURCE_METADATA=$BLOODLINK_SOURCE_METADATA" \
  --env AWS_EC2_METADATA_DISABLED=true \
  "$BLOODLINK_BUILD_IMAGE" bash -s <<'BUILD'
set -Eeuo pipefail
mkdir -p /work/source
df -Pk /work | awk 'NR==2 {if ($4 < 6291456) exit 1}'
dnf install -y git tar gzip findutils python3 nodejs22 nodejs22-npm
alternatives --set node /usr/bin/node-22
node --version
test "$(node -p 'process.versions.node.split(".")[0]+"/"+process.platform+"/"+process.arch')" = 22/linux/x64
python3 - /input "$BLOODLINK_SOURCE_METADATA" "$BLOODLINK_RELEASE_COMMIT" <<'VERIFY'
import hashlib,json,pathlib,subprocess,sys
root=pathlib.Path(sys.argv[1]); meta=json.loads((root/sys.argv[2]).read_text())
assert meta['gitCommit']==sys.argv[3] and meta['containsHistory'] is False
for name,digest in [('archive','sha256'),('builder','builderSha256')]:
    value=meta[name]
    assert pathlib.Path(value).name==value
    assert hashlib.sha256((root/value).read_bytes()).hexdigest()==meta[digest]
subprocess.run(['bash','-c','source "$1"; extract_source "$2" "$3"','verified-helper',
                str(root/meta['builder']),str(root/meta['archive']),'/work/source'],check=True)
VERIFY
cd /work/source
node scripts/manual-aws.mjs verify-source --source-dir /work/source --commit "$BLOODLINK_RELEASE_COMMIT"
node scripts/manual-aws.mjs check-disk --directory /work --min-free-gib 6
export GITHUB_SHA="$BLOODLINK_RELEASE_COMMIT"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
bash scripts/build-aws.sh /output
BUILD
cd "$BLOODLINK_REPOSITORY"
(cd .next && shasum -a 256 -c "bloodlink-notification-worker-$BLOODLINK_RELEASE_COMMIT.zip.sha256")
npm run deploy:aws -- validate --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT"
```

The checksum sidecar contains a basename, so its verification runs inside
`.next`. After validation, an optional read-only plan is
`npm run deploy:aws -- plan --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT" --expected-version 8`.
At capacity0, expect the existing rollout block. Stop there; no deployment is
authorized. Retain the scratch checkout while the original checkout has the
three preserved untracked files. A future manually approved deployment also
requires a clean checkout at the exact release commit: run it from this verified
checkout with absolute artifact paths, or resolve the original untracked-file
scope first. Remove only the printed scratch path after it is no longer needed.
AL2023 Node package names/alternatives are documented by [AWS](https://docs.aws.amazon.com/linux/al2023/ug/nodejs.html).

Packaging performs no AWS calls, but needs HTTPS access to the npm registry. It rejects hidden Git index flags, checks raw source bytes against the approved Git objects, and writes a verified source snapshot. A fresh isolated `npm ci --omit=dev --ignore-scripts` uses that snapshot’s committed package/lock files, separate empty private npm configuration files and a private cache; host `node_modules`, npm authentication and user configuration are not copied. The fresh installation’s Next.js file tracer resolves the handler, and traced dependency versions are checked against the committed lock. Unsafe/private paths and native binaries are refused, and the staged handler is imported without invoking it or sending mail. It produces three files directly in the existing `.next` directory:

```text
bloodlink-notification-worker-<full commit>.zip
bloodlink-notification-worker-<full commit>.zip.sha256
bloodlink-notification-worker-<full commit>.metadata.json
```

Node.js 22 and Python 3 are required. This is a pure JavaScript Lambda package; native dependencies are refused, so a Mac ARM64 native binary cannot accidentally enter the x86_64 release. The ZIP contains its handler path and ESM `package.json` at the root, plus traced runtime modules, no `.env` files, local caches or production configuration. It refuses dirty source, inconsistent commits and existing immutable output filenames. Verify the ZIP sidecar with `shasum -a 256` and inspect its metadata before publication.

Build a **fresh AL2023 x86_64 / Node.js 22 web release for the same approved commit** using the existing [manual build guide](MANUAL-BUILD.md). Its worker trace includes the publisher and AWS SDK. Run web artifact validation and the read-only deployment plan with `--expected-version 8`; stop if production has moved to another version. Do not use `deploy` while reviewing the plan.

## Exact manual deployment checklist — prepared, not executed

Every production-changing step needs separate explicit approval. The current zero-capacity state and denied audit reads block activation. Commands below are review material, not permission to run them. Use `AWS_PROFILE=bloodlink-deploy`, `AWS_REGION=ap-southeast-2`, Node.js 22 and the existing checkout. Never copy a secret into a shell command or replace a complete Lambda environment map with a partial one.

### 1. Final review and read-only gates

**Production change: no.** Run locally:

```sh
nvm use 22
git status --short
git diff --check
node --test scripts/aws-*.test.mjs scripts/notification-lambda-package.test.mjs scripts/resend-email.test.mjs scripts/sqs-notification-consumer.test.mjs scripts/sqs-outbox-publisher.test.mjs
export AWS_PROFILE=bloodlink-deploy
export AWS_REGION=ap-southeast-2
aws sts get-caller-identity --profile bloodlink-deploy --region ap-southeast-2
npm run deploy:aws -- status --expected-version 8
```

For database tests, use only a disposable loopback `bloodlink_ci` PostGIS instance and an explicitly supplied test URL; do not use `npm test` with a production `.env.local`. The integration test command is `node --test --test-concurrency=1 scripts/email-outbox.test.mjs scripts/sqs-outbox-db.test.mjs` with that isolated URL.

An authorized auditor must additionally run or inspect the Console equivalents:

```sh
aws lambda get-function-configuration --function-name bloodlink-notification-worker --profile bloodlink-deploy --region ap-southeast-2 --query '{Runtime:Runtime,PackageType:PackageType,Architectures:Architectures,Handler:Handler,Timeout:Timeout,Role:Role,State:State,LastUpdateStatus:LastUpdateStatus,RevisionId:RevisionId,CodeSha256:CodeSha256,VpcId:VpcConfig.VpcId}'
aws lambda list-event-source-mappings --event-source-arn arn:aws:sqs:ap-southeast-2:753974371855:bloodlink-jobs --profile bloodlink-deploy --region ap-southeast-2 --query 'EventSourceMappings[].{UUID:UUID,FunctionArn:FunctionArn,State:State,BatchSize:BatchSize,Window:MaximumBatchingWindowInSeconds,Responses:FunctionResponseTypes,Scaling:ScalingConfig}'
aws sqs get-queue-attributes --queue-url https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs --attribute-names QueueArn VisibilityTimeout RedrivePolicy MessageRetentionPeriod KmsMasterKeyId SqsManagedSseEnabled --profile bloodlink-deploy --region ap-southeast-2
aws sqs get-queue-attributes --queue-url https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs-dlq --attribute-names QueueArn MessageRetentionPeriod KmsMasterKeyId SqsManagedSseEnabled --profile bloodlink-deploy --region ap-southeast-2
aws secretsmanager describe-secret --secret-id bloodlink/production/resend --profile bloodlink-deploy --region ap-southeast-2 --query '{ARN:ARN,KmsKeyId:KmsKeyId}'
```

**Expected/verify:** tests and diff check pass; identity/account match; explicit v8, positive separately approved capacity and healthy targets; Lambda is Zip/Node.js 22/x86_64 with the intended role/configuration; one or zero known mappings, no competing trigger; queue visibility 180 seconds, maxReceiveCount 5, correct DLQ and encryption. The current observed `ZERO_DESIRED_CAPACITY` is a successful read but a failed readiness gate. Read-only checks cannot establish successful future writes. **Failure/recovery:** stop at any mismatch, read denial, zero capacity or unknown permission. An authorized administrator completes the missing audit; do not grant broad permissions or start instances as a side effect.

The queue-wide mapping query intentionally includes consumers on other functions. The supported target for this runbook is exactly `arn:aws:lambda:ap-southeast-2:753974371855:function:bloodlink-notification-worker`, without an alias/version suffix. If an existing mapping points to a qualified version or alias, stop for a separate version-publication/alias-promotion plan: updating or testing `$LATEST` does not update that mapping's target. Do not retarget it automatically. Recheck the full `FunctionArn` before code changes, the canary and activation.

### 2. Review and approve the exact commit

**Production change: no; local Git changes only after approval.** Use the exact 33-file staging list in the local commit/build section above. Review every file and credential scan, then obtain explicit commit approval. Suggested message: `feat(notifications): add manual SQS and Lambda delivery`.

```sh
git diff --cached --check
git diff --cached
git commit -m 'feat(notifications): add manual SQS and Lambda delivery'
git rev-parse HEAD
git status --short
```

**Expected/verify:** the new full 40-character SHA and approved staged paths only. The original checkout retains the three explicitly excluded untracked hardening files; the temporary build checkout must be clean. No `.env` values, credentials or generated outputs are staged. **Failure/recovery:** do not commit unexpected files; preserve changes for review rather than stashing or deleting automatically.

### 3. Build fresh matching web and Lambda releases

**Production change: no.** Run the exact local build recipe above from its clean shallow checkout once. It packages Lambda with fresh locked dependencies, generates the filtered source bundle and runs the unchanged AL2023 x64/Node22 builder in Docker. npm/DNF downloads are expected; AWS credentials are not needed. Do not rerun packaging over existing immutable output. Use the original checkout's existing `.next` paths only for generated outputs; source and commit verification happen in the clean scratch checkout.

```sh
BLOODLINK_WEB_DIRECTORY=".next/aws-artifacts/$BLOODLINK_RELEASE_COMMIT"
node -e 'const fs=require("node:fs"),p=".next/bloodlink-notification-worker-"+process.argv[1]+".metadata.json";const m=JSON.parse(fs.readFileSync(p));if(m.gitCommit!==process.argv[1]||m.runtime!=="nodejs22.x"||m.architecture!=="x86_64"||m.nativeBinaries!==0)process.exit(1);console.log(m.sha256)' "$BLOODLINK_RELEASE_COMMIT"
(cd .next && shasum -a 256 -c "bloodlink-notification-worker-$BLOODLINK_RELEASE_COMMIT.zip.sha256")
npm run deploy:aws -- validate --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT"
npm run deploy:aws -- plan --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT" --expected-version 8
```

**Expected/verify:** Lambda ZIP, checksum and metadata match the new commit and lock digest; web archive, checksum, metadata, BUILD_ID, Linux native audit and smoke tests pass. Plan returns `ready-for-approval`, `noAwsWrites:true`, expected baseline8; it currently blocks at capacity 0. **Failure/recovery:** stop; preserve diagnostics. Never rename the old1380 artifact, weaken validation, overwrite an immutable release or bypass zero capacity.

### 4. Approve and apply the additive migration

**Production change: YES, only after approval.** Print the bounded migration locally:

```sh
node --input-type=module -e 'import {NOTIFICATION_OUTBOX_MIGRATION_SQL as sql} from "./lib/notification-outbox-schema.mjs"; process.stdout.write(sql);'
```

After a backup/recovery-point review, open the authorized **Neon Console → correct project/branch/database → SQL Editor**, paste exactly that SQL and execute. It uses bounded lock/statement timeouts and the existing schema advisory lock. Do not expose the database password or run it against an assumed branch.

```sql
SELECT transport,status,count(*) FROM bloodlink.notification_emails GROUP BY transport,status;
SELECT count(*) FROM bloodlink.notification_email_publications;
SELECT column_name,column_default,is_nullable FROM information_schema.columns
 WHERE table_schema='bloodlink' AND table_name='notification_emails' AND column_name='transport';
```

**Expected/verify:** commit succeeds; `transport` is non-null with defaultdirect; pre-existing jobs retain direct mode and original payload/status; no historical publication backfill. The new table, constraints and due indexes exist. **Failure/recovery:** a timeout/error requires `ROLLBACK` if the editor session remains in an aborted transaction, then investigate locks and retry only after review. Do not drop existing tables or bulk-rewrite jobs. The migration remains in place during code rollback.

### 5. Verify the existing IAM role, runtime secret and connectivity settings

Reuse the existing runtime secret and existing Lambda execution role. No dedicated PostgreSQL login, database secret, role replacement or shared ACL hardening is required for this release. Verify `DATABASE_SECRET_ARN` identifies `bloodlink/production/runtime`; the secret's existing JSON `DATABASE_URL` remains the EC2 and Lambda database connection. Local disposable tests do not establish production connectivity or effective permissions.

**Production change: YES, only after approval. Before granting permissions or changing function configuration**, inspect all mappings/triggers and other invokers identified in step1. An enabled but unauthorized SQS mapping can resume polling as soon as its missing role permissions are granted. Separately approve pausing each relevant existing mapping, then wait until it is Disabled and in-flight invocations have finished:

```sh
aws lambda update-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --no-enabled --profile bloodlink-deploy --region ap-southeast-2
aws lambda get-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --query '{State:State,FunctionArn:FunctionArn,EventSourceArn:EventSourceArn}' --profile bloodlink-deploy --region ap-southeast-2
```

Use each actual audited UUID; if no mapping exists, no pause call is needed. Stop if another invoker cannot be safely coordinated. After this gate, verify the EC2 role from the actual instance-profile association and retain the Lambda role ARN from the function configuration. The operator reports these permissions complete: EC2 SendMessage only to `bloodlink-jobs`; consumer Receive/Delete/GetAttributes on that queue, GetSecretValue on the exact **runtime and Resend** secrets, and log writes to the existing function log group. Compare with the rendered policy examples without applying changes. Verify log-group retention, applicable KMS grants and key policies separately. Report missing access as a blocker; do not replace the role or expand permissions during release preparation.

The operator identity separately needs the web deployment permissions and the specific Lambda operations used below (`GetFunctionConfiguration`, `ListEventSourceMappings`, `GetEventSourceMapping`, `UpdateFunctionCode`, `UpdateFunctionConfiguration` if configuration changes, `CreateEventSourceMapping` only if none exists, `UpdateEventSourceMapping`, `InvokeFunction` for the canary). The Console deployment-package export for rollback also requires scoped `lambda:GetFunction`; alternatively retain a verified matching prior ZIP outside AWS before proceeding. Treat its temporary download URL as private. Updating code/configuration without changing the role does not require passing a new role. IAM administration need not be granted to the deployment user. The current profile's denied read/simulation calls leave those effective grants unverified.

Verify the already-configured Lambda sender/template/app settings, `NOTIFICATION_EMAIL_TRANSPORT=sqs`, enabled email mode, verified Resend secret reference and `DATABASE_SECRET_ARN` for `bloodlink/production/runtime`. Do not set reserved `AWS_REGION` manually in Lambda. The Lambda secret loader reads only `DATABASE_URL` from runtime; other settings come from the function environment. Confirm default Lambda internet access or a proven VPC egress path to Neon, Resend and Secrets Manager; attaching a function to a public subnet does not itself provide internet access. No new NAT/VPC is required for public endpoints. Verify TLS hostname/certificate validation and Neon connection limits.

**Expected/verify:** mappings remain Disabled before and after grants/configuration; administrator policy review/simulation covers actual resources, permissions boundary/SCP/key/resource policies, secret formats and network configuration. No broad PowerUser policy or static AWS keys. **Failure/recovery:** stop with mappings disabled and request the narrow missing permission/configuration from its owner; do not expand permissions based on a denied diagnostic alone or automatically resume a paused consumer.

### 6. Deploy Lambda with every relevant queue mapping disabled

**Production change: YES, only after approval.** First inspect **Lambda → bloodlink-notification-worker → Configuration → Triggers**. Record each actual UUID and confirm the intended mapping is `Disabled` before replacing code; a disabled example file does not disable an existing trigger. If a live mapping exists, pause it only after separate approval and wait for state Disabled/in-flight invocations to finish. Stop if other unreviewed production integrations invoke this function.

If no mapping exists, separately approve this creation; it creates a disabled mapping:

```sh
aws lambda create-event-source-mapping --cli-input-json file://deploy/aws/notification-event-source.json.example --profile bloodlink-deploy --region ap-southeast-2
```

Record its returned UUID as `BLOODLINK_MAPPING_UUID`; never invent a UUID or create a second consumer. Save the previous code package through **Lambda Console → Actions → Export function → deployment package**, and record its code SHA, revision and private configuration for rollback. Do not proceed without a recoverable previous code/configuration snapshot.

```sh
BLOODLINK_LAMBDA_REVISION="$(aws lambda get-function-configuration --function-name bloodlink-notification-worker --query RevisionId --output text --profile bloodlink-deploy --region ap-southeast-2)"
aws lambda update-function-code --function-name bloodlink-notification-worker --revision-id "$BLOODLINK_LAMBDA_REVISION" --zip-file "fileb://.next/bloodlink-notification-worker-$BLOODLINK_RELEASE_COMMIT.zip" --profile bloodlink-deploy --region ap-southeast-2
aws lambda wait function-updated-v2 --function-name bloodlink-notification-worker --profile bloodlink-deploy --region ap-southeast-2
aws lambda get-function-configuration --function-name bloodlink-notification-worker --query '{Runtime:Runtime,PackageType:PackageType,Architectures:Architectures,Handler:Handler,Timeout:Timeout,CodeSha256:CodeSha256,State:State,LastUpdateStatus:LastUpdateStatus}' --profile bloodlink-deploy --region ap-southeast-2
aws lambda get-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --query '{State:State,FunctionArn:FunctionArn,BatchSize:BatchSize,Window:MaximumBatchingWindowInSeconds,Responses:FunctionResponseTypes}' --profile bloodlink-deploy --region ap-southeast-2
```

**Expected/verify:** updateSuccessful/Active, Node.js 22/x86_64, correct handler, timeout30, code SHA equals the local ZIP's base64 SHA256, and mapping remainsDisabled with batch1/window0/partial failures. Configure any missing handler/runtime/environment through reviewed Console changes while disabled; preserve the complete existing environment map. **Failure/recovery:** leave the mapping disabled and restore the saved code/configuration under approval. A revision conflict means an external update occurred: inspect rather than overwriting it. See [AWS code-update options](https://docs.aws.amazon.com/cli/latest/reference/lambda/update-function-code.html).

### 7. Coordinate legacy workers and direct backlog before cutover

**Production change: inventory is read-only; stopping/restarting workers needs approval.** Use an authorized session on every actual worker host: inspect `sudo systemctl is-active bloodlink-worker.service` and `sudo systemctl show bloodlink-worker.service -p MainPID -p ActiveState -p ActiveEnterTimestamp -p FragmentPath -p EnvironmentFiles`, plus worker/scheduler inventory. Inspect any service definitions privately; do not dump inline Environment settings, full environments or command lines that may contain credentials. Coordinate duplicate terminal/cron workers and ASG instance replacements.

Keep the existing direct path and Resend API key while the new Lambda/mapping remains disabled and the phase-one web rollout uses `direct`. No SQS creation is permitted while an old unfiltered sender can run. Arrange the updated transport-aware direct drainer before any SQS runtime cutover. Count all direct pending/processing rows, including future retries:

```sql
SELECT status,count(*) FROM bloodlink.notification_emails
 WHERE transport='direct' AND status IN ('pending','processing') GROUP BY status;
```

**Expected/verify:** every legacy sender has an identified owner and planned stop; API key retained until the direct backlog is terminal; no SQS jobs can be claimed by old code. **Failure/recovery:** remain in direct mode and do not enable the mapping. A missing/unknown worker state is a cutover blocker, not evidence that no worker exists.

### 8. Manually deploy the new web release from the reviewed v8 baseline

**Production change: YES, only after approval and positive healthy capacity.** Keep the existing runtime secret compatible with v8: leave the three new transport/queue/region keys absent, retaining the direct default and sending key for this first code rollout. Do not write even `NOTIFICATION_EMAIL_TRANSPORT=direct` into the shared secret until compatible code is in place. Review the plan and approve only in the existing interactive terminal:

```sh
npm run deploy:aws -- plan --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT" --expected-version 8
npm run deploy:aws -- deploy --directory "$BLOODLINK_WEB_DIRECTORY" --commit "$BLOODLINK_RELEASE_COMMIT" --expected-version 8
```

The exact typed approval phrase is `DEPLOY blood-link-asg <full new commit SHA>`. Use the unique receipt path printed by this attempt for `npm run deploy:aws -- verify --receipt '<actual printed receipt path>'`. Record the receipt's actual new numeric version as `BLOODLINK_WEB_VERSION`; do not assume it will be9. The current capacity 0 blocks this command before approval/publication, and must not be bypassed.

Once all serving instances run the new release, separately approve stopping every old sender and installing/enabling/restarting the updated direct worker against the new release while the environment is still direct. The current bootstrap does not install the worker unit, and the deployment helper changes only artifact references. A worker started manually on one host is insufficient for ASG replacement readiness: the approved launch configuration must run the reviewed worker startup procedure on every replacement after web/configuration validation. Preserve the complete current User Data and all non-worker launch settings when preparing that separately approved template change; do not imply the artifact helper performs it. A replacement can pause background processing; jobs remain durably queued and must be drained by the updated worker. Do not claim uninterrupted background sending solely from web health. Block SQS writer cutover if replacement-worker startup has not been verified.

The complete worker-startup implementation is now in [user-data.sh](user-data.sh),
with its packaged [worker unit](bloodlink-worker.service.template). Do not append
the earlier standalone startup snippet: it lacks the new rollback protections.
After all release/configuration checks, bootstrap stops an existing worker before
switching `current`/runtime.env, validates web health, installs the worker unit,
then enables/restarts it and requires enabled/active state. Missing transport
continues to mean direct. On failure it restores previous units, configuration,
release and active/enabled states. Failed rollback retains private backups and
reports their location for operator recovery; never print their secret contents.

New release metadata declares `workerEnabledByDefault:true` for this updated
bootstrap. Validators accept both that boolean and legacy `false`; old archives
and their metadata/checksums must remain immutable. The flag does not prove that
an existing launch template actually uses the updated bootstrap.

Before replacement readiness can pass, separately approve applying the full
reviewed `user-data.sh` to a new numeric version derived from the **actual current**
template. Preserve its real release key, S3 VersionId, SHA-256, secret ARN/version
and every unrelated launch setting; review the fully populated script against
EC2's 16KiB limit. The artifact helper will not incorporate this bootstrap change.
Record the returned numeric baseline and use it for later `--expected-version`,
rather than assuming8 after that change. Validate one approved replacement's web
health, worker enabled/active state and safe outcomes. On every instance/reboot
using the updated bootstrap/unit, the main worker starts with the configured
transport. Service active state is not queue/database/provider readiness; the
canary remains mandatory. Existing v8 hosts do not change during this preparation.

**Expected/verify:** receipt successful, ASG and every instance pinned to the actual new version, healthy ALB targets and publichealth 200; sign-in/request checks pass; direct backlog continues draining with the unchanged polling cadence and sender/key. **Failure/recovery:** use the original receipt and existing guarded pointer/fleet recovery procedure; keep transportdirect and mappingDisabled. Do not repeat a failed attempt to manufacture a clean receipt, or assume pointer restoration reversed replaced instances.

### 9. Approve a temporary publisher while normal requests stay direct

**Production change: YES, separate worker approval required.** Keep all web processes and the main updated direct worker in their current direct configuration. Do not change the shared runtime secret or replace instances for this canary. Confirm every running sender uses the updated transport filter and retain the direct sender's key/template/settings. First run this aggregate check in the authorized Neon SQL Editor:

```sql
SELECT count(*) AS nonterminal_sqs_jobs FROM bloodlink.notification_emails
 WHERE transport='sqs' AND status IN ('pending','processing');
```

Require zero before creating the dedicated canary; otherwise stop and reconcile/approve that existing workload first. Also inspect existing source/DLQ counts and age in the SQS Console; a zero database count does not prove the queue is empty. Resolve any unexplained queued workload without purging it. Verify there are no other SQS writers or publishers. The only new SQS job in steps9–10 must be the explicit canary. With every relevant mapping still Disabled, start a temporary updated publisher whose transport override applies to that process only:

```sh
sudo systemd-run --unit=bloodlink-sqs-canary-publisher --collect --uid=bloodlink --gid=bloodlink --property=WorkingDirectory=/opt/bloodlink/current --property=EnvironmentFile=/opt/bloodlink/shared/runtime.env /usr/bin/env NOTIFICATION_EMAIL_TRANSPORT=sqs BLOODLINK_SQS_QUEUE_URL=https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs AWS_REGION=ap-southeast-2 /usr/bin/node /opt/bloodlink/current/scripts/worker.mjs
sudo systemctl is-active bloodlink-sqs-canary-publisher.service bloodlink-worker.service
```

PID1 reads the protected EnvironmentFile before dropping privileges. Do not source or print it. This temporary worker handles SQS rows only; the main updated direct worker continues handling direct rows. Its in-app tick is idempotent. No global writer configuration changes in this step. Use the same systemd EnvironmentFile mechanism for the canary in step10. The current bootstrap's final file is root:bloodlink mode0640; the renderer's temporary output is mode0600. Do not rely on shell sourcing or ad hoc dotenv parsing for either format.

**Expected/verify:** both approved processes are active on the new release, web/main worker remain direct, no SQS jobs exist before the canary, mapping remains Disabled. **Failure/recovery:** stop only the temporary canary unit with `sudo systemctl stop bloodlink-sqs-canary-publisher.service`; preserve direct delivery and any durable canary records. Do not stop the direct worker merely because the canary failed.

### 10. Run one controlled canary before enabling the mapping

**Production change: YES — fixture creation, SQS publication and manual Lambda invocation require approval.** Use a specifically approved non-login donor/request fixture, created only for this check, with a Resend simulated `delivered+<unique label>@resend.dev` recipient. Create only its explicit notification, never a general matching request that could notify real nearby donors. Use the new snapshot/outbox helper in a transaction and retain its exact identifiers. An authorized operator may run this from the new release with protected runtime configuration; do not paste a key/database URL into the command:

```sh
sudo systemd-run --unit=bloodlink-notification-canary --collect --wait --pipe --uid=bloodlink --gid=bloodlink --property=WorkingDirectory=/opt/bloodlink/current --property=EnvironmentFile=/opt/bloodlink/shared/runtime.env /usr/bin/env NOTIFICATION_EMAIL_TRANSPORT=sqs /usr/bin/node --input-type=module <<'CANARY'
import {randomUUID} from 'node:crypto';
import {db,queueNotificationEmails} from '/opt/bloodlink/current/lib/db.mjs';
if(process.env.NOTIFICATION_EMAIL_TRANSPORT!=='sqs'||process.env.RESEND_EMAIL_MODE!=='live')throw Error('Review canary configuration first');
const pool=await db(),c=await pool.connect(),account=randomUUID(),donor=randomUUID(),request=randomUUID(),notification=randomUUID();
const recipient='delivered+canary_'+randomUUID().replaceAll('-','')+'@resend.dev';
try{
 await c.query('BEGIN');
 await c.query("INSERT INTO bloodlink.accounts(id,name,email,password_hash) VALUES($1,'Notification canary',$2,'CANARY_NO_LOGIN')",[account,recipient]);
 await c.query("INSERT INTO bloodlink.donors(id,owner_key,account_id,name,phone,blood,city,locality,latitude,longitude) VALUES($1,'notification-canary',$2,'Notification canary','0000000000','B+','Canary','Canary',-60,-140)",[donor,account]);
 await c.query("INSERT INTO bloodlink.requests(id,owner_key,hospital,phone,blood,city,locality,requester_type,units_required,latitude,longitude) VALUES($1,'notification-canary','Notification canary','0000000000','B+','Canary','Canary','hospital',1,-60,-140)",[request]);
 await c.query("INSERT INTO bloodlink.notifications(id,request_id,donor_id,status) VALUES($1,$2,$3,'delivered')",[notification,request,donor]);
 if(await queueNotificationEmails(c,[notification],process.env)!==1)throw Error('Canary outbox was not created');
 await c.query('COMMIT');console.log(JSON.stringify({accountId:account,donorId:donor,requestId:request,notificationId:notification}));
}catch(error){await c.query('ROLLBACK');throw Error('Canary fixture creation failed; inspect privately without logging connection or payload data');}
finally{c.release();await pool.end();}
CANARY
```

A unique-phone conflict must stop/roll back this fixture; do not delete an unrelated donor to make it fit. Verify only this fixture's persisted recipient privately, plus email pending/sqs and publicationpublished/message_id/generation. Do not inspect general queue messages through ReceiveMessage as a supposedly passive read; that changes visibility. In **Lambda → Test → private test event**, use the exact stored message ID, notification ID and generation:

```json
{"Records":[{"messageId":"<canary publication message_id>","eventSource":"aws:sqs","eventSourceARN":"arn:aws:sqs:ap-southeast-2:753974371855:bloodlink-jobs","body":"{\"schemaVersion\":1,\"type\":\"donor-alert\",\"notificationId\":\"<approved canary notification UUID>\",\"generation\":1}"}]}
```

Use the actual generation if it differs and select the verified unqualified `$LATEST` function in the Console. All normal web requests must still create direct jobs during this test. **Expected/verify:** `{ "batchItemFailures": [] }`, canary emailaccepted/provider ID persisted; repeating the same event causes no new provider call and remainsaccepted. Mapping staysDisabled. This validates the handler path, not SQS poll/delete authorization; that final integration is observed in step11. Never invoke an arbitrary real donor notification ID as a probe. **Failure/recovery:** keep mappingDisabled, retain the original canary IDs/keys and inspect safe error codes; do not reset attempts or create a new key for an ambiguous acceptance. Keep the canary row until its queued duplicate is acknowledged, otherwise deletion would create a poison missing-job message.

After successful verification, separately authorize making the synthetic fixture inactive in the Neon SQL Editor, using only the recorded IDs:

```sql
UPDATE bloodlink.donors SET available=false
 WHERE id='<recorded canary donor UUID>' AND owner_key='notification-canary';
UPDATE bloodlink.requests SET status='closed'
 WHERE id='<recorded canary request UUID>' AND owner_key='notification-canary';
```

Require exactly one row for each update. Retain its accepted email, notification and publication records so any delayed duplicate remains a durable no-send result. Never delete an unrelated account or clear an entire queue to clean up this test.

### 11. Approve trigger activation and the controlled SQS writer rollout

**Production change: YES; this can release all queued real donor jobs, not just the canary.** Recheck current queue/DLQ age/count, healthy function configuration, role grants and absence of competing consumers. Obtain explicit approval for the queued delivery scope, then use the recorded actual UUID:

```sh
aws lambda update-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --enabled --profile bloodlink-deploy --region ap-southeast-2
aws lambda get-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --query '{State:State,FunctionArn:FunctionArn,LastProcessingResult:LastProcessingResult,BatchSize:BatchSize,Responses:FunctionResponseTypes,Scaling:ScalingConfig}' --profile bloodlink-deploy --region ap-southeast-2
```

**Expected/verify:** state Enabled, batch1/window0/ReportBatchItemFailures, concurrency2; the already-accepted canary copy is acknowledged without a second email; normal jobs advance durably, source queue age falls and no unexpected DLQ arrivals occur. **Failure/recovery:** separately authorize `update-event-source-mapping --uuid "$BLOODLINK_MAPPING_UUID" --no-enabled` using the same profile/region, wait for Disabled/in-flight completion, and investigate. Never purge or blindly redrive. See [AWS mapping update options](https://docs.aws.amazon.com/cli/latest/reference/lambda/update-event-source-mapping.html).

Only after the accepted canary's queued duplicate has been processed successfully should normal writers move to SQS. Obtain separate approval for this configuration rollout and record the prior compatible secret version, template version and healthy fleet. Keep the EC2 sending key until direct backlog drainage finishes.

1. In **Secrets Manager → the verified runtime secret → Retrieve secret value → Edit**, privately preserve all current settings and set the reviewed transport/queue settings. Do not copy secret values into commands or this document. In **EC2 → Launch Templates → actual current numeric version → User data**, privately check whether `CONFIG_SECRET_VERSION_ID` is pinned. If it is unpinned, retain the current numeric template version; new instances can read the approved AWSCURRENT configuration. If it is pinned, separately approve **Actions → Modify template (Create new version)** from the exact current source, preserve every artifact/AMI/profile/network/storage setting, change only the reviewed configuration-version reference, and record the returned new numeric version. Update only `blood-link-asg` to that explicit version without changing capacity. Do not guess a version number.
2. The artifact deployment helper changes only artifact references; rerunning the same healthy artifact may return `already-deployed` without reloading configuration. In **EC2 → Auto Scaling Groups → blood-link-asg → Instance refresh → Start instance refresh**, perform the separately approved configuration refresh with **Skip matching disabled**, minimum healthy100%, maximum healthy110%, and the reviewed existing warmup. Confirm positive capacity and adequate existing maximum capacity first. Preserve all other ASG settings. Monitor that exact refresh ID, EC2 bootstrap logs, full target health and `/health`; stop and use the recorded recovery configuration if a replacement fails. This is an explicit operator configuration rollout, outside the artifact-only helper; no code here starts it automatically.
3. On the healthy new-code/SQS-config host, coordinate stopping the temporary publisher on its old host and every legacy unfiltered sender. Start an updated direct-only drainer for existing direct rows, then restart the main worker so it loads SQS settings:

   ```sh
   sudo systemd-run --unit=bloodlink-direct-drain --collect --uid=bloodlink --gid=bloodlink --property=WorkingDirectory=/opt/bloodlink/current --property=EnvironmentFile=/opt/bloodlink/shared/runtime.env /usr/bin/env NOTIFICATION_EMAIL_TRANSPORT=direct /usr/bin/node /opt/bloodlink/current/scripts/worker.mjs
   sudo systemctl restart bloodlink-worker.service
   sudo systemctl is-active bloodlink-direct-drain.service bloodlink-worker.service
   ```

   Use only after confirming the protected runtime file selects SQS, the retained direct key/template are valid, and both commands use the reviewed new release. `restart` is intentional: `start` would not reload a still-running direct process. Verify new PID/start time and publication counters without dumping environments. The main worker's User Data hook starts only the configured main transport; it does not recreate this transient direct drainer. For every replacement while direct work remains, explicitly start the same direct-drain command on the new healthy host and verify it before retiring the previous host's drainer. Block further replacement/cutover if that handoff cannot be supervised; do not create multiple uncontrolled services.
4. Complete this transition in the agreed maintenance window. If publisher startup or consumer health is not verified within five minutes of the first SQS writer, stop the rollout, preserve durable jobs and restore direct configuration for new writes through the reviewed recovery process. Do not leave emergency notifications waiting on an unapproved or broken consumer. Retire the drainer and remove the EC2 sending key only after all old/direct writers are gone and direct pending/processing counts stay zero across checks, including scheduled retries.

**Final verification/recovery:** record the actual configuration refresh ID, template version, secret version and healthy instance IDs in a separate configuration-change record. Preserve the original web artifact receipt unmodified; it does not describe a later configuration-only refresh. Normal jobs should advance through publication/acceptance without DLQ growth, direct jobs must reach terminal states, and no old worker may claim SQS rows. On failure, pause the exact mapping/publisher only under approval, retain the additive schema/rows, and restore compatible code/configuration from the recorded states. Never bulk-convert SQS jobs to direct, reset ambiguous provider attempts, or raise zero capacity to bypass safeguards.

### 12. Monitor and preserve a recoverable rollback

**Production change: monitoring reads are no; alarm/configuration changes or rollback are YES.** In **CloudWatch → Lambda/function metrics and its existing log group**, review errors, throttles, near30-second duration and safe outcome codes. In **SQS → Monitoring**, review source age/backlog and DLQ visible count; configure separately approved alarms and the real operator notification destination. Monitor database terminal/error counts without recipient data:

```sql
SELECT transport,status,last_error_code,count(*) FROM bloodlink.notification_emails
 GROUP BY transport,status,last_error_code;
SELECT p.status,count(*) FROM bloodlink.notification_email_publications p
 JOIN bloodlink.notification_emails e USING(notification_id)
 WHERE e.status IN ('pending','processing') GROUP BY p.status;
```

**Expected/verify:** stable healthy web targets, bounded publication/retry age, no unexplained terminal failures, no DLQ growth, no duplicate provider sends and direct backlogterminal before retiring its drainer/key. Accepted is not inbox-delivered; check provider events for the approved recipient only. Record final actual ASG/Lambda versions, release checksums, receipts and compatible secret versions privately.

**Failure/recovery:** pause the exact mapping and publisher under approval; let invocations/leases settle; keep durable rows/schema. Restore the recorded Lambda code/configuration and use the original web deployment receipt plus compatible runtime secret version for guarded recovery. Do not revive the old unfiltered email worker while SQS work exists. Use the monitored DLQ process below; code rollback never reverses database data changes or provider acceptance.

## Monitoring, investigation and recovery

Use structured non-sensitive counters and the existing function log group. Alarm on Lambda errors/throttles/duration near the timeout, source queue age/backlog, and any DLQ visible message. PostgreSQL publication rows pending or processing beyond their lease and failed email rows also require monitoring: provider failures that are successfully persisted/requeued can be acknowledged and therefore do not always become Lambda errors or DLQ messages. Monitor last error codes, attempts, old pending publication age and terminal failed counts without selecting recipient payloads into logs. Resend API acceptance is only one delivery stage; use provider delivery events/dashboard for reconciliation.

For a DLQ message, keep its original notification ID and generation. Fix the underlying DB/configuration/permission issue first. Review its current durable email state and the 23-hour retry window. Redrive through an authorized operator action only; do not blindly resend, reset state or create a new logical ID. An accepted job is a no-send duplicate; a job past its safe window stays failed for manual review. Retain the source and DLQ keys if encryption changes.

To pause, separately authorize disabling the exact event-source mapping and stopping the publisher. Keep the additive schema and durable records. A running invocation may still finish; wait for it and all relevant leases to expire before recovery edits. Roll back Lambda code/configuration to the recorded known-good version and web code through its existing manual receipt/rollback process. Do not drop tables or convert existing `sqs` rows to `direct` while messages/invocations may still exist. Switching the environment default to direct changes only new email rows; it does not drain SQS jobs. After reconciliation, either resume the SQS consumer or explicitly plan a guarded transport migration. Never start the old direct worker as an automatic rollback shortcut.

Older web releases reject the new runtime configuration keys. A code-only rollback with the new Secrets Manager JSON can therefore fail bootstrap validation. Retain the previous compatible configuration/secret version and review its restoration together with the web release; do not simply select an older artifact while leaving incompatible new keys in its runtime object. Keep legacy email workers stopped until all SQS jobs and in-flight invocations are reconciled, even if the earlier web release has become healthy. The durable SQS records and additive schema must survive that rollback.

The prepared code does not verify effective AWS permissions, queue encryption, actual role/secret ARNs, Neon network access, running production workers or live provider delivery. Those remain mandatory operator checks before activation. Existing deployment approval, health verification, immutable artifacts, numeric launch-template selection and zero-capacity safeguards remain in force.
