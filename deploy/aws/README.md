# BloodLink on private EC2 instances

Target: **Amazon Linux 2023, x86_64/AMD64, Node.js 22, ap-southeast-2**. Instances run the packaged standalone server on port **3000**, behind the existing target group. Launch Template User Data retrieves a versioned S3 object and Secrets Manager configuration. It does not clone Git, install npm packages or install OS packages.

Production deployment is manually initiated from your Mac using **`npm run deploy:aws`** and the existing AWS CLI profile **`bloodlink-deploy`**. GitHub Actions performs CI and artifact validation only; a push or manual Actions run does not deploy. Preparing these files does not upload or change AWS resources. The ASG's latest operator-reported desired/minimum/maximum capacity is **0/0/3**; every plan rechecks the live state. A desired capacity of **0 blocks production rollout**. This command never increases capacity or starts a builder to bypass that block.

The deployment account is `753974371855`, bucket `bloodlink-artifacts-753974371855`, ASG `blood-link-asg`, and Launch Template `lt-07e111ef481d12102`, currently reported as pinned to numeric version **7** through a standard top-level `LaunchTemplate`, with `MixedInstancesPolicy: null`. Both supported ASG types retain their original configuration type: a standard group remains standard, and a mixed group retains its entire policy. Production URL: `https://bloodlink24.in`.

Build a compatible release separately using [the manual build instructions](MANUAL-BUILD.md), then follow the approval-gated release steps below. No GitHub credential is needed on EC2. [The previous automatic-deployment guide](AUTOMATIC-DEPLOYMENT.md) remains an architecture/IAM and recovery reference, not an active deployment trigger.

The [reviewed commit file list and fresh-build sequence](MANUAL-BUILD.md#files-to-include-in-the-reviewed-commit) identify the intended manual-workflow change. Commit only after approval, then build for that final SHA. The existing `1b086b3…` release is historical output and must not be reused or relabeled for the new commit. Local machine files, private credentials, review ZIPs and generated outputs are ignored rather than deleted.

## A network requirement still needs resolving

S3 and Secrets Manager endpoints are sufficient to retrieve a release and its configuration. They do **not** provide connectivity to the existing public Neon PostgreSQL endpoint or `https://api.resend.com`. With only those endpoints and no other permitted route, `/health` can pass while sign-in, dashboards, matching and email remain unavailable. Neither IAM permissions nor packaging can fix this routing constraint.

The database architecture and email provider have been preserved. Before accepting users, arrange approved private database connectivity and an approved path for the email provider, or explicitly approve a different architecture. Neon documents regional and plan requirements for its private networking; a Sydney endpoint alone does not privately connect an existing database in another Region. Keep email off until its network and recipient-verification requirements are resolved. See [Neon private networking](https://neon.com/docs/guides/neon-private-networking) and [Resend's HTTPS API](https://resend.com/docs/api-reference/introduction).

## Files and release contents

| File | Purpose |
| --- | --- |
| `scripts/build-aws.sh` | Install locked dependencies, build and package on compatible Linux |
| `.github/workflows/aws-artifact.yml` | CI only: Node 22 tests and AL2023 packaging; no AWS publication or rollout job |
| `scripts/deploy-aws-manual.mjs` | Mac entry point: read-only status/plan/verification and explicit approval before publication/rollout |
| `scripts/deploy-aws.mjs` | Shared validation, immutable publication, User Data preservation, configuration-preserving rollout monitoring and recovery for standard and mixed ASGs |
| `.github/workflows/aws-connection-test.yml` | Disabled historical diagnostic retained for offline fixtures; current AWS inspection uses the Mac command |
| `deploy/aws/user-data.sh` | EC2 bootstrap; fill its deployment fields in the Launch Template |
| `deploy/aws/render-runtime.py` | Validate Secrets Manager JSON and render a protected service environment file |
| `deploy/aws/bloodlink-worker.service.template` | Worker unit installed/enabled by updated User Data after web health passes |
| `deploy/aws/*policy.json.example` | Unapplied IAM review templates; `github-deployment-policy.json.example` documents the shared rollout operation scope despite its historical name |

Each archive contains `server.js`, the standalone runtime dependency tree, `.next/static`, any existing `public` assets, and the worker's source and traced dependencies. This repository currently has no `public` directory; the packaging script handles that normally. Bootstrap helpers are included. Source credentials, `.env*` files, `.git`, tests and development screenshots are excluded.

Builds use the lockfile, Node 22, AL2023 and x64. The Git SHA supplies the build ID, and tar metadata is normalized. Next.js can generate per-build framework data, so a rebuild is not promised to be byte-for-byte identical. The recorded SHA-256 identifies the **exact** archive; deploy that object version, rather than rebuilding the same commit on an instance. Do not add a fixed public encryption key to force identical builds.

## Build and validate

GitHub CI continues validating the supported Linux package, but deployment consumes a separately selected, already built release. A macOS-native build is useful for local checks but is not an EC2 artifact. On a compatible AL2023 x64 builder with Node 22 and build tools installed:

```sh
bash scripts/build-aws.sh
```

The script performs `npm ci` and `npm run build`, assembles the release and creates the archive, checksum and metadata. Read its final output for their exact locations. It rejects an incompatible build platform; do not run it directly on macOS or copy Mac `node_modules` into a release. The builder needs npm registry access; EC2 application startup does not.

The workflow runs the full application tests against disposable PostGIS with email disabled. Packaging also checks standalone startup, `/health` and static asset serving. No tests use the production Neon database. The normal CI workflow also uses Node 22.

## Private S3 bucket and endpoint

Use the existing private general-purpose bucket **`bloodlink-artifacts-753974371855`** in **ap-southeast-2**. Confirm **Block Public Access**, **Bucket owner enforced** object ownership, **Versioning** and server-side encryption through your normal administration process. These scripts do not create or reconfigure the bucket. SSE-S3 avoids an additional customer-managed KMS dependency. Retain previous release versions for rollback; do not expire versions still referenced by a Launch Template.

The manual deployment command uses the fixed `releases/` prefix, matching the reviewed rollout policy. Uploads use immutable commit-based keys and conditional creation; existing keys are not overwritten. A failed rerun must not be worked around by replacing an already referenced object. Exact existing bytes may be reused; changed bytes require a new commit. The published object VersionId and trusted archive checksum become Launch Template inputs.

Create the **S3 Gateway Endpoint** for Sydney and associate it with every private subnet route table used by the ASG. Its endpoint policy must allow the instance role to read the release prefix with `s3:GetObjectVersion`. Check instance egress rules, S3 prefix-list routing, DNS and network ACL return traffic. A gateway endpoint is Regional; keep the bucket in this Region. See [AWS S3 gateway endpoint requirements](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html).

Require TLS in the bucket policy. Restrict EC2 reads through the intended endpoint where appropriate. Do not apply an unconditional endpoint-only deny to all bucket operations: the Mac publisher reaches S3 outside this VPC endpoint. Conditional writes can also be enforced through a bucket policy; see [AWS conditional-write policies](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html).

## Runtime configuration and Secrets Manager

Create one Secrets Manager **SecretString containing a JSON object** in Sydney. Store real values there, not in Git, User Data, the AMI or the application archive. The bootstrap accepts a full secret ARN; optionally pin its version for a repeatable rollout. Without a version it retrieves `AWSCURRENT` at bootstrap. Existing running instances do not automatically reload a rotated secret.

Minimal secret shape, with your real database URL supplied securely:

```json
{
  "DATABASE_URL": "<production PostgreSQL URL with TLS>",
  "RESEND_EMAIL_MODE": "off"
}
```

For live email, add the existing settings `RESEND_API_KEY`, `RESEND_FROM`, `RESEND_DONOR_ALERT_TEMPLATE_ID` and `BLOODLINK_APP_URL=https://bloodlink24.in`. The sender may use the already verified `updates.bloodlink24.in` domain. Do not use localhost in production emails or include the development inbox allowlist.

| Variable | Phase | Secret? | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | Runtime, web and worker | Yes | PostgreSQL/PostGIS, TLS verification; no schema migration or database move is performed by bootstrap |
| `RESEND_API_KEY` | Runtime, web and worker | Yes | Sending-only key; needed only when email is enabled |
| `RESEND_EMAIL_MODE` | Runtime | No | `off` initially; existing `test`/`live` modes remain available |
| `RESEND_FROM`, `RESEND_DONOR_ALERT_TEMPLATE_ID` | Runtime | Configuration | Required for the corresponding enabled email mode |
| `BLOODLINK_APP_URL` | Runtime | No | Actual public HTTPS website URL when email is enabled |
| `RESEND_TEST_TO` | Runtime, test email mode | No | Resend simulated delivered address only |
| `RESEND_LOCAL_TEST_RECIPIENTS` | Development only | Personal data | Must be absent or empty on these instances |
| `COOKIE_SECURE` | Runtime | No | Bootstrap fixes this to `true` |
| `NODE_ENV`, `HOSTNAME`, `PORT` | Runtime | No | Fixed to `production`, `0.0.0.0`, `3000` |
| `GITHUB_SHA` | Build only | No | Immutable source revision / Next build ID |
| `NEXT_TELEMETRY_DISABLED` | Build/check tooling | No | Disables framework telemetry during automated builds |
| `TEST_URL`, `CI_PORT`, `SEED_URL` | Test/development tooling | No | Not production application configuration |
| `NEXT_PUBLIC_*` | Build-time public bundle | Public | None are currently used or required; never put secrets here |

No database or email secrets are needed to build the app. The renderer rejects unknown keys and control characters, protects service-reserved values, and never evaluates secret contents as shell commands. The resulting file is owned by root with restricted group access and is read by systemd, not sourced by a shell.

Create `com.amazonaws.ap-southeast-2.secretsmanager` as an **interface endpoint** with private DNS. Enable VPC DNS support and hostnames. Its security group must allow TCP 443 from the instance security group, and the endpoint policy must permit the selected secret. S3 routing alone cannot retrieve secrets. See [Secrets Manager private endpoint documentation](https://docs.aws.amazon.com/secretsmanager/latest/userguide/vpc-endpoint-overview.html).

The instance role needs `secretsmanager:GetSecretValue`. If the secret uses a customer-managed KMS key, add `kms:Decrypt` for that key and permit the role in the key policy. Secrets Manager performs its decryption service-side; this script does not call KMS directly. A KMS endpoint is needed only if your chosen bootstrap/other services call that API directly. See [GetSecretValue permissions](https://docs.aws.amazon.com/cli/latest/reference/secretsmanager/get-secret-value.html).

## IAM roles

The shared rollout policy example is populated with the user-verified AMI, both ASG subnets, security group, key-pair name and actual application IAM role, in addition to the supplied account, bucket, ASG and Launch Template ID. Other JSON examples can still contain `${...}` placeholders, including runtime secret identifiers; render those separately before use. Review effective permissions in your account; the repository does not apply policies.

**EC2 instance profile:** trust the EC2 service and attach the rendered `ec2-instance-policy.json.example`. It permits the pinned release version and the selected runtime secret. No GitHub, npm, ASG modification or AWS administrator permissions are required. Use IMDSv2 for role credentials. The script never supplies static AWS keys.

If artifact encryption uses a customer-managed KMS key instead of SSE-S3, add narrowly scoped `kms:Decrypt` for EC2 and allow that role in the key policy. That permission is separate from a Secrets Manager encryption key. The S3 service handles object decryption; bootstrap makes no direct KMS call.

**Mac deployment principal:** AWS CLI resolves the already configured `bloodlink-deploy` profile. The tool checks its account and shows its actual principal ARN for approval; the profile name does not imply that it is the former GitHub IAM user. It never reads, prints or copies credential-file contents. Review `github-deployment-policy.json.example` and the [shared deployment IAM inventory](AUTOMATIC-DEPLOYMENT.md#permissions-and-missing-permission-checks) against that principal's effective permissions. The historical filename does not make the example GitHub-only: it scopes S3 publication, template-version/ASG rollout and health reads, with no runtime secret read. No IAM grant or GitHub secret is created or changed by the manual command. Older uploader-only/OIDC templates remain reference material.

The IAM inventory lists all 15 rollout AWS API operations and distinguishes direct calls from launch-authorization checks. Keep caller `ec2:RunInstances` and profile-dependent `iam:PassRole` despite the ASG service-linked role. `s3:if-none-match` and the numbered-template update condition are supported; an explicit `sts:GetCallerIdentity` Allow is unnecessary. PassRole is scoped to `arn:aws:iam::753974371855:role/BloodLink-EC2-SSM-Role`, not its instance-profile ARN. Launch-tag and customer-managed KMS requirements still depend on the actual inherited configuration. An uploader-only profile is insufficient for rollout. The manual command never broadens permissions to make a failure pass.

## Manual setup and read-only review

Use Node.js 22, Git and AWS CLI v2 on the Mac. Authenticate through your existing approved CLI method; do not paste credentials into commands or add them to `.env`, Git or a builder. The command fixes the profile and Region to the values below and verifies account `753974371855`.

```sh
cd /Users/shounakjoshi/Documents/ChatGPT/BloodLink
export AWS_PROFILE=bloodlink-deploy
export AWS_REGION=ap-southeast-2
npm run deploy:aws -- status --expected-version 7
```

`status` is read-only and works without a compiled release. It reports the selected numeric template version and desired capacity. At **0**, rollout remains blocked; no approval prompt can override that, and no command automatically starts instances, changes desired/minimum/maximum capacity, or provisions a builder. A separately approved infrastructure activation must establish a positive healthy baseline before deployment is possible.

Once the three AL2023 release files are available on the Mac, review their exact commit and paths. Replace the release-directory placeholder with your real existing output directory:

```sh
COMMIT_SHA="$(git rev-parse HEAD)"
RELEASE_DIRECTORY='<absolute directory containing the three AL2023 release files>'
npm run deploy:aws -- validate \
  --directory "$RELEASE_DIRECTORY" \
  --commit "$COMMIT_SHA"
npm run deploy:aws -- plan \
  --directory "$RELEASE_DIRECTORY" \
  --commit "$COMMIT_SHA" \
  --expected-version 7
```

`validate` is entirely offline: it checks the archive, SHA-256 sidecar and metadata without AWS access. `plan` validates the artifact and inspects AWS without writing to AWS. It checks the account, approved ASG/template relationship, current numeric version, complete standard or mixed launch configuration, bucket versioning, attached target group and positive healthy baseline. The target-group ARN must come from the real attached group; if multiple groups make selection ambiguous, supply the intended existing ARN through `AWS_TARGET_GROUP_ARN` rather than inventing it. User Data and runtime secrets are not printed.

Version **7** is the current operator-reported production baseline; confirm it using the read-only status command before planning. After an authorized deployment changes the ASG's selected version, inspect `status` and provide that actual numeric value with `--expected-version`; `$Latest` and `$Default` remain rejected. A plan does not reserve AWS state or authorize a later deployment.

## Release approval and rollout

The rollout command below is an **AWS mutation command to review before authorizing**, not part of the read-only checks. Do not run it while capacity is zero or before the build and IAM/network prerequisites are approved:

```sh
npm run deploy:aws -- deploy \
  --directory "$RELEASE_DIRECTORY" \
  --commit "$COMMIT_SHA" \
  --expected-version 7
```

Deployment requires a clean committed checkout whose HEAD equals the artifact commit. Modified/staged files and untracked non-ignored files block it; review `.DS_Store` and review ZIPs deliberately instead of letting a tool delete them. No stash, commit, push or cleanup is performed for you.

A deployment-helper correction changes the reviewed commit too. After separately approving and creating that commit, build a fresh AL2023 x64 Node 22 release for its full SHA. An older validated archive remains an archive of its original commit; do not rename it or change its metadata to match the helper fix. The clean-HEAD/artifact-SHA safeguard still applies.

After artifact verification and fresh read-only preflight, the tool shows the principal, destination, commit, SHA-256, template baseline and intended rollout. A live terminal must enter the exact phrase **`DEPLOY blood-link-asg <full commit SHA>`**. There is no `--yes` or environment-variable bypass. Refusal, closed input, noninteractive input or a zero-capacity read stops before AWS writes. Revalidation after approval and immediately before writes prevents approval of one artifact/configuration from being reused for changed inputs.

Approved execution conditionally publishes the archive/checksum/metadata under `releases/<commit>/`, retains the archive's actual S3 VersionId, and changes only `ARTIFACT_KEY`, `ARTIFACT_VERSION_ID` and `ARTIFACT_SHA256` in the existing User Data. It verifies the inherited template settings before selecting a new explicit numeric version. A standard ASG is updated with `--launch-template` and retains its standard configuration. A mixed ASG is updated with `--mixed-instances-policy`; its complete policy, including overrides, instance requirements, weights and distribution settings, is preserved for update, refresh and recovery. Neither type is converted to the other.

For a mixed policy with `InstanceRequirements`, the helper updates that full ASG policy first, then starts the refresh against the group's selected configuration. It omits both `DesiredConfiguration` and `SkipMatching`, which AWS does not support with attribute-based instance selection. Other supported groups retain those parameters. Both strategies monitor the exact returned refresh ID, the complete ASG launch configuration, every instance's template version and target health, and the public `/health` response. See [AWS instance-refresh limitations](https://docs.aws.amazon.com/autoscaling/ec2/userguide/instance-refresh-overview.html). A pre-existing active refresh blocks a new deployment before publication; the command does not adopt or resume it.

Each attempt retains a new private receipt at `.next/aws-deployment-manual-<commit>-<unique value>.json`; it does not replace an earlier receipt. Updates are written atomically and record the refresh mode and start outcome, including a submitted request whose result is uncertain. A local `.next/aws-deployment-manual.lock` prevents simultaneous deploy commands from this checkout. Do not remove a stale lock until you have verified that no deployment process is running. This lock cannot coordinate other Macs, AWS operators or scaling policies. AWS has no atomic compare-and-set between these reads and writes; coordinate external changes during the rollout.

GitHub `ci.yml` and the AL2023 artifact workflow retain build/test/package checks without a production deployment job. The permissions workflow now runs only offline policy tests/comparison. The historical connection diagnostic is explicitly disabled, so no active Actions job authenticates to AWS. Its offline fixture tests remain available. No GitHub AWS secret is needed for CI.

## Verify and recover a manual deployment

Use the exact receipt path printed by the command:

```sh
DEPLOYMENT_RECEIPT='<absolute path to this deployment receipt>'
npm run deploy:aws -- verify --receipt "$DEPLOYMENT_RECEIPT"
# Replace this placeholder with the newLaunchTemplateVersion saved in the receipt.
npm run deploy:aws -- status --expected-version '<new numeric version from receipt>'
```

Verification is read-only. It checks the saved deployment identity/configuration against the current complete standard or mixed launch configuration, intended instance versions, target health and public health. `/health` proves server availability, not database or email connectivity; complete the application checks below separately.

If publication fails, existing immutable objects are retained and the ASG is not advanced. If a rollout fails after its ASG update, the shared engine attempts to cancel only a refresh whose exact ID was returned to this attempt, then restore the saved full previous configuration while capacity stays positive, no foreign refresh is active and no external configuration change is observed. Restoration is reported only after readback. Restoring a launch pointer does **not** replace a partially refreshed fleet.

A timed-out refresh-start request, missing returned ID or interrupted submission has an uncertain outcome. The helper never retries the start or claims another refresh from matching configuration/history. It does not cancel a refresh or restore the pointer while that outcome is uncertain, even if a describe call currently shows no active refresh; use the original receipt and reconcile the request manually. The same stop applies when AWS reports another refresh in progress, even if history appears empty. A known-ID monitoring timeout enters guarded cancellation/recovery instead. Cancellation targets the ASG rather than an ID in the AWS API, so surrounding identity checks cannot eliminate an external race; coordinate operators and verify the returned cancellation ID and terminal status.

Keep the **original** receipt for a failed or interrupted deployment. Stop concurrent deployment attempts, inspect its previous configuration, refresh ID and start outcome, and read the current ASG before choosing a recovery action. A new attempt cannot reconstruct the first attempt's known-good policy from the current pointer. Use the [reviewed full-policy recovery procedure](AUTOMATIC-DEPLOYMENT.md#failure-handling-and-rollback), with `AWS_PROFILE=bloodlink-deploy` and Region `ap-southeast-2`, only after separate operator authorization. Recovery restores the receipt's previous explicit numeric version using the same configuration type: `LaunchTemplate` for a standard group, or the complete `MixedInstancesPolicy` for a mixed group. It must never convert between types, use version aliases, overwrite an external change or raise capacity to bypass zero. A deliberate recovery refresh may be needed after assessing the actual fleet.

## Prepare the custom AMI

Build an **Amazon Linux 2023 x86_64** AMI in an environment with the installation access you need. Install and patch Node.js 22 and AWS CLI v2 **before** making the AMI. Provide a stable `/usr/bin/node` path; do not depend on an interactive nvm shell. Match the release's OS/CPU/Node major and keep Node security patches current.

Also preinstall Python 3, GNU tar/gzip, SHA-256 tools, curl, flock/util-linux and normal account/systemd administration tools used by User Data. Include trusted CA certificates, working time synchronization and cloud-init. Validate the exact commands listed by `user-data.sh`; it fails clearly when a prerequisite is missing and never runs `dnf`, `npm install` or `git clone`.

Do not bake application secrets, personal AWS CLI profiles or access keys into the AMI. Permit IMDSv2 access for the AWS CLI to obtain the attached role credentials. Session Manager and CloudWatch agents are optional management choices, but their binaries and required private endpoints must be arranged separately if you use them; they are not silently installed here.

## Launch Template and initial ASG deployment

1. Supply the prepared AMI, private subnets and EC2 instance profile. Allow incoming TCP 3000 only from the ALB security group. Configure HTTPS/ACM on the ALB and the intended Route 53 records when the public URL is chosen.
2. Copy `deploy/aws/user-data.sh` into Launch Template User Data. Fill `ARTIFACT_BUCKET`, `ARTIFACT_KEY`, `ARTIFACT_VERSION_ID`, `ARTIFACT_SHA256` and `CONFIG_SECRET_ARN` from your real release/configuration. Keep `AWS_REGION=ap-southeast-2`. Optionally fill `CONFIG_SECRET_VERSION_ID`. There are no credentials in these fields. Use the checksum from the trusted build output, not an untrusted value downloaded next to a potentially replaced archive.
3. Create a **new Launch Template version** and explicitly select it for the ASG. Enable **Elastic Load Balancing health checks on the ASG**, in addition to EC2 health checks, so failed application/bootstrap instances can be replaced. Configure sufficient health-check grace and instance warm-up for download/bootstrap; see [AWS ASG health-check behavior](https://docs.aws.amazon.com/autoscaling/ec2/userguide/health-checks-overview.html). If you use launch lifecycle hooks, arrange their completion separately; this script does not signal hooks or grant ASG permissions.
4. Attach `bloodlink-target-group`, HTTP port 3000, health path **`/health`**, expected success **200**. The ALB's port 80 listener should redirect users to HTTPS. Preserve Host/protocol forwarding for sign-in checks.
5. Validate one instance first. Review bootstrap logs, service status, local health, asset serving and the dependency network paths. A passing health probe confirms the server is running, not that Neon/Resend are reachable.
6. Initial infrastructure activation is separate from this manual rollout command. Validate the existing version and a healthy baseline through the approved infrastructure process before deploying application changes. Subsequent application releases use the explicit Mac approval path above; GitHub pushes do not deploy.

Updated User Data downloads the pinned archive using the instance profile, verifies SHA-256 before extraction, retrieves configuration privately, activates a release under `/opt/bloodlink`, verifies web health, then installs/enables/starts `bloodlink-worker.service`. Both services use the same protected runtime environment; absent transport configuration preserves direct delivery. It retains the previous release, configuration and both service states for rollback. Existing workers are stopped before the release/environment switch. If either service fails during activation, it restores the previous services and their active/enabled states. If safe rollback fails, it retains protected backups and reports the recovery path rather than deleting them. A rerun validates before replacing a running release and installs no new packages.

The existing production v8 embedded User Data is unchanged by this local implementation. The artifact deployment helper patches only artifact references: applying the updated bootstrap to an actual numeric Launch Template version remains a separate approved configuration change. Preserve all real artifact/configuration references and unrelated launch settings. New artifact metadata records `workerEnabledByDefault:true` for the updated bootstrap; validators continue accepting legacy `false` metadata. Neither flag proves that a live template uses the updated bootstrap.

The standalone entry point is:

```sh
HOSTNAME=0.0.0.0 PORT=3000 node server.js
```

The systemd unit supplies those values and production mode without an interactive shell. Startup needs neither GitHub nor npm registry connectivity. The legacy `/healthy` path remains compatible; `/health` is the intended ALB path. `/api/public` is a separate database-backed readiness check and may return 503.

## Background worker

The worker polls PostgreSQL for pending in-app alerts and email outbox jobs. Email claims use row locks, leases, claim tokens and stable provider idempotency keys; in-app delivery updates pending rows. These controls support overlapping workers, but do not provide a shared Resend request-rate limiter or remove polling/connection overhead. Each Node process has a pool of up to four PostgreSQL connections.

Instances launched with the updated User Data automatically install and enable one main worker alongside the web service. The worker starts only after initial web health succeeds, runs as `bloodlink`, and is ordered after `bloodlink.service` on reboot. Its existing restart policy handles process exits. The default transport is still direct; SQS requires the reviewed runtime configuration and completed canary. Legacy templates still require their separately managed worker until their User Data is explicitly updated.

An enabled/active service proves process startup, not database, queue or provider readiness; verify safe worker outcomes and the SQS canary. Review database/provider limits before increasing ASG capacity because each replacement starts its own worker. Direct backlog drainage during the SQS transition remains a separately managed temporary service and must be handed off on replacement as described in [NOTIFICATION-QUEUE.md](NOTIFICATION-QUEUE.md).

## Logs, verification and rollback

On an instance with an approved administrative access path:

```sh
sudo tail -n 100 /var/log/cloud-init-output.log
sudo journalctl -u bloodlink --no-pager -n 100
sudo systemctl status bloodlink --no-pager
curl --fail http://127.0.0.1:3000/health
sudo journalctl -u bloodlink-worker --no-pager -n 100
```

Use the bootstrap log path printed by the script for its dedicated log. Do not print the runtime environment file or turn on shell tracing around secret retrieval. Bootstrap errors should report the failed step, not secret contents. Inspect target health/reason codes in `bloodlink-target-group` separately; no ALB API call is performed from User Data.

After network dependencies are resolved, verify donor and requester sign-in, private route protection, saved coordinates and a designated test request. Verify that the separate worker processes it and that production cookies are secure over HTTPS. Send an intentional test email only to an inbox you control and confirm actual delivery. Restart/reboot a test instance to verify service recovery. No live AWS, ASG or email test is performed by preparing these files.

For a new version, the approval-gated Mac command publishes the reviewed commit's immutable archive and rolls out a verified artifact-only Launch Template version. Follow the manual verification/recovery section above on failure. For a separately authorized rollback, use the original receipt's **full previous launch configuration and numeric Launch Template version** with its known archive and compatible configuration, then perform a deliberate recovery refresh after assessing availability. Retain the previous artifact, secret version and AMI. Local instance release history does not replace an ASG rollback plan.

Rollback of application files does **not** reverse PostgreSQL schema or data changes. The existing app checks/updates its schema at first DB connection; coordinate backups and schema compatibility before a rollout. No database migration or provider switch is added by this deployment work.

## Verification limits and remaining inputs

The shared engine pins the supplied account, bucket/prefix, ASG, expected Launch Template ID and public URL. It discovers release VersionIds and verifies the actual ASG/template relationship at runtime. The reported standard `LaunchTemplate` version **7** and desired capacity **1** must be confirmed by read-only inspection; no production mutation is performed while preparing this implementation. The target-group ARN, profile's effective IAM permissions, runtime role/secret references, inherited resources and network routes still need operator review. A local macOS check cannot prove AL2023 native compatibility; build and smoke-test the actual compatible Linux artifact. IAM, bootstrap, ALB registration, rollback capacity and dependency connectivity require separately approved controlled testing. A live zero-capacity or unhealthy state and an unbuilt/unreviewed release remain deployment blockers, not conditions this tool repairs automatically. These local compatibility changes do not themselves verify production or authorize a rollout.
