# BloodLink on private EC2 instances

Target: **Amazon Linux 2023, x86_64/AMD64, Node.js 22, ap-southeast-2**. Instances run the packaged standalone server on port **3000**, behind `bloodlink-target-group`. Launch Template User Data retrieves a versioned S3 object and Secrets Manager configuration. It does not clone Git, install npm packages or install OS packages. These files do not create or modify AWS resources.

To build without GitHub Actions or GitHub credentials on EC2, use [the manual Mac-to-S3 build workflow](MANUAL-BUILD.md). It produces the same release layout and User Data inputs.

## A network requirement still needs resolving

S3 and Secrets Manager endpoints are sufficient to retrieve a release and its configuration. They do **not** provide connectivity to the existing public Neon PostgreSQL endpoint or `https://api.resend.com`. With only those endpoints and no other permitted route, `/health` can pass while sign-in, dashboards, matching and email remain unavailable. Neither IAM permissions nor packaging can fix this routing constraint.

The database architecture and email provider have been preserved. Before accepting users, arrange approved private database connectivity and an approved path for the email provider, or explicitly approve a different architecture. Neon documents regional and plan requirements for its private networking; a Sydney endpoint alone does not privately connect an existing database in another Region. Keep email off until its network and recipient-verification requirements are resolved. See [Neon private networking](https://neon.com/docs/guides/neon-private-networking) and [Resend's HTTPS API](https://resend.com/docs/api-reference/introduction).

## Files and release contents

| File | Purpose |
| --- | --- |
| `scripts/build-aws.sh` | Install locked dependencies, build and package on compatible Linux |
| `.github/workflows/aws-artifact.yml` | Node 22 tests, AL2023 packaging and optional OIDC S3 upload |
| `deploy/aws/user-data.sh` | EC2 bootstrap; fill its deployment fields in the Launch Template |
| `deploy/aws/render-runtime.py` | Validate Secrets Manager JSON and render a protected service environment file |
| `deploy/aws/bloodlink-worker.service.template` | Separate worker service; not enabled by web bootstrap |
| `deploy/aws/*policy.json.example`, `github-oidc-trust.json.example` | IAM templates with placeholders, not deployed policies |

Each archive contains `server.js`, the standalone runtime dependency tree, `.next/static`, any existing `public` assets, and the worker's source and traced dependencies. This repository currently has no `public` directory; the packaging script handles that normally. Bootstrap helpers are included. Source credentials, `.env*` files, `.git`, tests and development screenshots are excluded.

Builds use the lockfile, Node 22, AL2023 and x64. The Git SHA supplies the build ID, and tar metadata is normalized. Next.js can generate per-build framework data, so a rebuild is not promised to be byte-for-byte identical. The recorded SHA-256 identifies the **exact** archive; deploy that object version, rather than rebuilding the same commit on an instance. Do not add a fixed public encryption key to force identical builds.

## Build and validate

Use the GitHub workflow for the supported Linux build. A macOS build is useful for local checks but is not an EC2 artifact. On a compatible AL2023 x64 builder with Node 22 and build tools installed:

```sh
bash scripts/build-aws.sh
```

The script performs `npm ci` and `npm run build`, assembles the release and creates the archive, checksum and metadata. Read its final output for their exact locations. It rejects an incompatible build platform. The GitHub packaging job has internet access; the EC2 startup path does not need it.

The workflow runs the full application tests against disposable PostGIS with email disabled. Packaging also checks standalone startup, `/health` and static asset serving. No tests use the production Neon database. The normal CI workflow also uses Node 22.

## Private S3 bucket and endpoint

Create a private general-purpose S3 bucket in **ap-southeast-2**. You choose its name; none has been invented in this repository. Enable **Block Public Access**, **Bucket owner enforced** object ownership, **Versioning** and server-side encryption. SSE-S3 avoids an additional customer-managed KMS dependency. Retain previous release versions for rollback; do not expire versions still referenced by a Launch Template.

Set a release prefix and use the same value in the IAM policy and GitHub variable. Uploads use immutable commit-based keys and conditional creation; existing keys are not overwritten. A failed rerun must not be worked around by replacing an already referenced object. Download the existing release or publish a new commit. The published object VersionId and trusted archive checksum become Launch Template inputs.

Create the **S3 Gateway Endpoint** for Sydney and associate it with every private subnet route table used by the ASG. Its endpoint policy must allow the instance role to read the release prefix with `s3:GetObjectVersion`. Check instance egress rules, S3 prefix-list routing, DNS and network ACL return traffic. A gateway endpoint is Regional; keep the bucket in this Region. See [AWS S3 gateway endpoint requirements](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html).

Require TLS in the bucket policy. Restrict EC2 reads through the intended endpoint where appropriate. Do not apply an unconditional endpoint-only deny to all bucket operations: the GitHub OIDC uploader reaches S3 outside this VPC endpoint. Conditional writes can also be enforced through a bucket policy; see [AWS conditional-write policies](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html).

## Runtime configuration and Secrets Manager

Create one Secrets Manager **SecretString containing a JSON object** in Sydney. Store real values there, not in Git, User Data, the AMI or the application archive. The bootstrap accepts a full secret ARN; optionally pin its version for a repeatable rollout. Without a version it retrieves `AWSCURRENT` at bootstrap. Existing running instances do not automatically reload a rotated secret.

Minimal secret shape, with your real database URL supplied securely:

```json
{
  "DATABASE_URL": "<production PostgreSQL URL with TLS>",
  "RESEND_EMAIL_MODE": "off"
}
```

For live email, add the existing settings `RESEND_API_KEY`, `RESEND_FROM`, `RESEND_DONOR_ALERT_TEMPLATE_ID` and `BLOODLINK_APP_URL`. The sender may use the already verified `updates.bloodlink24.in` domain. The public website URL is still **pending**; do not invent it or use localhost in production emails. Do not include the development inbox allowlist.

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

Replace every `${...}` placeholder in the JSON example files with your real identifiers before using them. They intentionally contain no fabricated account IDs, bucket names, role ARNs or secret ARNs. Review permissions in your account; the repository does not apply policies.

**EC2 instance profile:** trust the EC2 service and attach the rendered `ec2-instance-policy.json.example`. It permits the pinned release version and the selected runtime secret. No GitHub, npm, ASG modification or AWS administrator permissions are required. Use IMDSv2 for role credentials. The script never supplies static AWS keys.

If artifact encryption uses a customer-managed KMS key instead of SSE-S3, add narrowly scoped `kms:Decrypt` for EC2 and allow that role in the key policy. That permission is separate from a Secrets Manager encryption key. The S3 service handles object decryption; bootstrap makes no direct KMS call.

**GitHub artifact role:** use the OIDC trust template and artifact policy. Configure GitHub's identity provider with audience `sts.amazonaws.com` and restrict `sub` to this repository's permitted `main` branch subject. Confirm the exact subject format for this repository, including immutable repository/owner IDs if enabled, before setting `${GITHUB_OIDC_SUBJECT}`. Do not use a repository-wide wildcard. See [GitHub's AWS OIDC guide](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws).

The uploader can check versioning and conditionally create objects in the release prefix. It cannot change the ASG, Launch Template, instance profile, secret, or running application. For SSE-KMS, additionally grant its key's required `kms:GenerateDataKey` permission and key-policy access. Read the final workflow if you change its upload method; permissions must match that method.

## GitHub configuration and publishing

Set these **repository variables**, not long-lived credential secrets:

| Repository variable | Value you supply |
| --- | --- |
| `AWS_ARTIFACT_BUCKET` | Existing private versioned bucket name |
| `AWS_ARTIFACT_PREFIX` | Release prefix, matching IAM; defaults to `releases` |
| `AWS_ARTIFACT_ROLE_ARN` | OIDC-assumable uploader role ARN |

No `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` repository secrets are required. Do not add the database URL or Resend key to the build job. The AWS Region is Sydney as requested.

PR and normal build runs validate/package only. After reviewing a green build and merging the workflow, manually dispatch it on `main` with **`publish_to_s3=true`** to upload. Its default is false. S3 upload uses OIDC and publishes the archive, checksum and metadata under the source SHA. Record the exact S3 archive key, VersionId and SHA-256 returned by the successful upload. Uploading does not deploy or refresh instances.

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
6. Only after validation, manually select the new template version and initiate the ASG rollout/instance refresh according to your capacity and availability plan. This repository never starts an instance refresh automatically.

User Data downloads the pinned archive using the instance profile, verifies SHA-256 before extraction, retrieves configuration privately, activates a release under `/opt/bloodlink`, and enables `bloodlink.service`. It keeps prior releases for rollback. A rerun performs validation before replacing a running release and does not install new packages.

The standalone entry point is:

```sh
HOSTNAME=0.0.0.0 PORT=3000 node server.js
```

The systemd unit supplies those values and production mode without an interactive shell. Startup needs neither GitHub nor npm registry connectivity. The legacy `/healthy` path remains compatible; `/health` is the intended ALB path. `/api/public` is a separate database-backed readiness check and may return 503.

## Background worker

The worker polls PostgreSQL for pending in-app alerts and email outbox jobs. Email claims use row locks, leases, claim tokens and stable provider idempotency keys; in-app delivery updates pending rows. These controls support overlapping workers, but do not provide a shared Resend request-rate limiter or remove polling/connection overhead. Each Node process has a pool of up to four PostgreSQL connections.

Run one separately managed worker initially, with the same release and runtime settings as the web service. The provided worker unit is a template and is **not enabled on each web ASG instance**. A dedicated EC2 worker needs the same private release/configuration connectivity, working database access and provider connectivity when email is enabled. After deploying that release there, install the template as `bloodlink-worker.service`, reload systemd and explicitly enable/start it. Watch logs and verify in-app delivery before enabling live email. Size and scale workers only after checking database and provider limits.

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

For a new version, publish a new commit's immutable archive, create a new Launch Template version with its key/version/checksum, validate, then manually roll out. For rollback, select the prior **Launch Template version** with the prior known archive and matching configuration version, and manually refresh instances after assessing availability. Retain the previous artifact, secret version and AMI. The script's local release history helps troubleshooting but does not replace an ASG rollback plan.

Rollback of application files does **not** reverse PostgreSQL schema or data changes. The existing app checks/updates its schema at first DB connection; coordinate backups and schema compatibility before a rollout. No database migration or provider switch is added by this deployment work.

## Verification limits and remaining inputs

The bucket name/prefix, object VersionId, role ARNs, secret ARN, public URL, AMI ID, subnet/endpoint IDs and actual ASG/Launch Template IDs are supplied by you, not guessed. The target-group name and Region above were supplied in the task. A local macOS check cannot prove AL2023 native compatibility; the Linux packaging workflow is the supported artifact validation path. IAM, endpoint routing, actual bootstrap, ALB registration, rollback capacity and dependency connectivity require controlled testing in your AWS environment after configuration.
