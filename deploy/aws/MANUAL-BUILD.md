# Build a BloodLink release manually

The recommended existing-builder path is **your Mac → private S3 source objects → a prepared Amazon Linux 2023 x86-64 / Node.js 22 builder → verified release files returned to the Mac → approval-gated publication and rollout**. GitHub Actions and GitHub credentials on EC2 are not needed. It reuses `scripts/build-aws.sh`; the release remains compatible with `deploy/aws/user-data.sh` and the [manual deployment command](README.md#manual-setup-and-read-only-review).

The bucket is `bloodlink-artifacts-753974371855`, in Region `ap-southeast-2`. Building does not activate the production ASG. **Desired capacity 0 blocks rollout**; the deployment command never increases it. None of these build helpers provisions a builder or changes IAM, bucket settings, Launch Templates or the ASG. Source upload is a separate AWS mutation that needs approval before its upload command is run. Release publication is left to the Mac deployment command's explicit approval step in the recommended flow.

## Choose the builder after reviewing costs

| Build option | Compatibility and practical requirements | Costs to review before choosing |
| --- | --- | --- |
| Existing approved AL2023 x86-64 builder | Directly supported by the existing EC2 wrapper; Node.js 22, tools, instance role, registry access and persistent free space must already be prepared | Existing compute/storage still cost money while used; source-version storage and S3 requests are additional |
| Separately approved temporary EC2 builder | Practical when no compatible machine exists, but requires an AMI, builder role, network path and costed instance/storage choice; this implementation does not create one | Sydney instance compute, EBS storage, any public IPv4, S3 storage/requests, and network/NAT usage; burstable instances can add surplus CPU-credit charges |
| Local Docker on the Mac | AL2023 `linux/amd64` can be used with the existing build script; Apple Silicon needs emulation, sufficient memory/disk and a running Docker daemon | No EC2 compute charge; consumes Mac resources and may require a Docker Desktop subscription depending on use |

The current Mac is ARM-based and its Docker daemon was not running during review. No container, builder or compatible build was started. An already prepared native builder is the clearest route to reuse now; if none exists, review a Sydney estimate in the [AWS Pricing Calculator](https://calculator.aws/) before selecting a temporary one. No Sydney instance hourly rate is assumed here. [Linux On-Demand billing](https://aws.amazon.com/ec2/pricing/on-demand/) has a 60-second minimum; [EBS](https://aws.amazon.com/ebs/pricing/) continues to cost money while retained, including after compute stops. [Public IPv4 and network/NAT pricing](https://aws.amazon.com/vpc/pricing/) and versioned S3 storage are separate line items. Do not assume stopping a builder removes its retained storage or address charges.

For a future local-container route, use the official [AL2023 container image](https://docs.aws.amazon.com/linux/al2023/ug/base-container.html), require `--platform linux/amd64`, install Linux x64 Node.js 22 inside it, and build only verified filtered source. [Docker documents the cost of emulation in performance](https://docs.docker.com/build/building/multi-platform/) and [Desktop subscription eligibility](https://docs.docker.com/subscription-billing/desktop-license/). Do not mount AWS credential directories, `.env` files, Mac dependencies or production secrets into it. Call `scripts/build-aws.sh` inside the compatible container; do not relax the EC2 wrapper's IMDSv2/persistent-filesystem checks to make that wrapper run in Docker. This route has not been executed or validated in this preparation pass.

## Before starting

On the Mac, use Node.js 22, Git and standard archive tools. Install AWS CLI v2 separately and authenticate the existing `bloodlink-deploy` profile through your normal approved CLI method. Do not put access keys in scripts or source files, read or copy credential-file contents, or send static AWS credentials to a builder. Packaging without upload does not need AWS access.

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
export AWS_PROFILE=bloodlink-deploy
export AWS_REGION=ap-southeast-2
```

The Mac source uploader and rollout adapter both select `bloodlink-deploy` explicitly and ignore exported credential/role/endpoint overrides. The optional shell cleanup shown above also removes those overrides without reading or printing their contents; it does not edit credential files. On the EC2 builder, the existing instance-profile-only behavior is unchanged.

Use a separate **build instance** with AL2023 x86-64, Node.js 22, npm, Git, Python 3, AWS CLI v2, GNU tar/gzip and standard disk/locking tools already installed. Run the builder as an unprivileged account such as `ec2-user`, not root. This instance needs HTTPS access to the npm registry for `npm ci`. It needs no GitHub access.

The private application ASG instances can still start without npm or internet access from the finished release. An instance with only an S3 endpoint and no npm registry route cannot perform the build. Do not run the builder on a serving production instance: builds consume disk, CPU and memory, and no runtime database or email secrets are required.

Use persistent EBS-backed build storage. The builder checks for at least **6 GiB free**, refuses memory-backed work directories, and places its temporary files and npm cache under its build workspace rather than relying on `/tmp`. Ensure the filesystem has enough inodes as well as bytes. The free-space threshold is a conservative preflight, not a guarantee for arbitrary future dependencies.

The S3 bucket must already be private and have Versioning enabled. These scripts verify that prerequisite rather than enabling it. Retain the real object VersionIds and SHA-256 checksums in the upload output.

## 1. Commit the implementation and application changes on the Mac

Work from the existing BloodLink checkout. Review and commit the changes you want to build through your normal Git process, **only after explicit approval**; preparation does not stage, commit or push them. Do not add `.env.local` or other secrets. A clean checkout is required; the source command rejects staged, modified or untracked non-ignored files. `.gitignore` excludes the machine files, review ZIPs, private AWS/SSH files and generated outputs; these remain on disk and are not deleted.

### Files to include in the reviewed commit

The current manual-deployment change consists of these **19 files**. Include the complete set together so the command, CI-only rules, safety tests and instructions agree:

```text
.gitignore
package.json
.github/workflows/aws-artifact.yml
.github/workflows/aws-connection-test.yml
.github/workflows/aws-permissions-test.yml
scripts/deploy-aws-manual.mjs
scripts/deploy-aws.mjs
scripts/manual-aws.mjs
scripts/verify-aws-permissions.mjs
scripts/aws-manual-deployment.test.mjs
scripts/aws-manual-source.test.mjs
scripts/aws-deployment-config.test.mjs
scripts/aws-deployment-policy.test.mjs
scripts/aws-connection-workflow.test.mjs
scripts/aws-permission-verification.test.mjs
deploy/aws/README.md
deploy/aws/MANUAL-BUILD.md
deploy/aws/AUTOMATIC-DEPLOYMENT.md
deploy/aws/PERMISSION-VERIFICATION.md
```

No `.env` file, AWS credential file, `.DS_Store`, review ZIP, `.next` output, generated source/release archive or private receipt belongs in this commit. The existing unchanged `.env.example` template is not part of this change. No IAM policy JSON change is pending. Review exact paths rather than staging everything with `git add .`.

### Bind the fresh build to the final commit

The three existing `bloodlink-1b086b3978bb60c9bcb68f841bcd345c12913ba0.*` release files are historical output. Do not select, rename, rehash into new metadata, or upload them for this release. After the approved commit exists, capture its actual full SHA; do not substitute a SHA from this document:

```sh
nvm use 22
git status --short
COMMIT_SHA="$(git rev-parse HEAD)"
node scripts/manual-aws.mjs create-source \
  --output-dir ".next/manual-source/$COMMIT_SHA"
```

Stop if `git status` shows pending changes. The source command independently enforces the clean-checkout requirement. It packages the final commit locally under `.next/manual-source/<final SHA>` and does not contact AWS. Its `gitCommit` must equal `COMMIT_SHA`. Any later source, deployment-script or documentation edit requires a new approved commit and a fresh build; do not alter a built artifact's declared commit.

The source bundle includes only committed build inputs and the manual build helpers. It reads file bytes from Git objects, not ignored local files. It omits `.env*` files, local `node_modules`, `.next`, screenshots, tests, Git remotes, hooks, credentials, reflogs and older commits. The separate builder script also comes from that same commit.

The verification checkout contains the original HEAD commit, its tree metadata and only the blobs needed for the allowlisted build files. The commit object necessarily includes its author/committer identity and message. It does not contain a GitHub token or repository URL. Do not use a commit whose source or commit message contains a hardcoded secret.

This is a sparse verification checkout, not a development clone. Excluded blobs/history are intentionally absent. The verifier checks each included file against the original commit and reconstructs an index with omitted paths marked skip-worktree, so the existing build script can verify a clean checkout and the exact commit SHA. Do not run fetch, pull, checkout of old commits, or a full-repository `git fsck` on this reduced checkout.

## 2. Upload the source from the Mac

The next command **writes private source objects to S3**. Run it only after separately approving that upload and its storage/request costs, reviewing the local output and authenticating the existing profile. It is not a read-only check or part of the deployment approval prompt:

```sh
node scripts/manual-aws.mjs create-source \
  --output-dir ".next/manual-source/$COMMIT_SHA" --upload
```

This creates a new temporary source location under:

```text
s3://bloodlink-artifacts-753974371855/temporary-sources/<commit>/<unique-upload>/
```

The command uploads the source archive and its supporting metadata/checksum, plus the committed EC2 builder script. Conditional S3 writes prevent replacing an existing key. The bucket's VersionIds, trusted SHA-256 values and exact EC2 commands are recorded in the local output.

The local `.upload.json` receipt records all uploaded versions. The matching `.ec2.sh` file contains a guarded, copyable Bash block with the trusted checksums. Copy its complete contents from your Mac to a private file such as `~/bloodlink-ec2-build.sh` on the builder, then run:

```sh
chmod 700 "$HOME/bloodlink-ec2-build.sh"
bash "$HOME/bloodlink-ec2-build.sh"
```

This is the recommended **build-only** mode: do not add `--publish`. The generated file also supports that legacy explicit publication option, but publishing there would be a separate AWS mutation outside the Mac deployment approval. The generated command never executes a downloaded builder after a failed checksum.

If the default `$HOME/bloodlink-build` workspace is unsuitable, add `--work-dir '/absolute/path/on/your/build/volume'` to the final builder invocation inside your trusted `.ec2.sh` file before running it. The builder creates and protects this directory, checks its filesystem and free space, and puts its temporary files, npm cache and release outputs there.

Copy the generated commands from your trusted Mac output to the builder. Do not replace the expected checksum with a value fetched from the same untrusted download you are trying to verify, and do not use an S3 ETag as a SHA-256 digest.

## 3. Download and build on the EC2 builder

Use the commands generated by the upload. They download the **pinned builder-script version**, verify its SHA-256, and run it with the pinned source key/version, expected source SHA-256 and original commit SHA. Do not execute a downloaded script before checking that trusted checksum.

The builder:

1. Validates AL2023, x86-64, Node.js 22, required tools and persistent disk space.
2. Uses the EC2 instance profile for AWS authentication, ignoring baked CLI credentials and profiles.
3. Downloads the pinned source version and checks SHA-256 before extracting it.
4. Rejects unsafe archive paths, links and unexpected files, then independently verifies the committed source and reduced Git metadata.
5. Sets the build workspace's `TMPDIR` and npm cache, and runs the existing `scripts/build-aws.sh` with the verified commit SHA.
6. Produces the standalone release, SHA-256 file and metadata without production credentials.

The build uses a disposable workspace and a lock; it does not modify `/opt/bloodlink`, the running service or the ASG. A failure leaves useful local diagnostics and produces a nonzero exit code. Existing immutable output is not silently overwritten. Follow the error rather than using `sudo npm`, disabling checksum checks or copying your Mac's `node_modules`.

## 4. Return the exact release files to the Mac

Use an existing approved SSH/SCP or Session Manager transfer path; the tool does not provision access, install an SSH key or open a security group. Set the real existing builder SSH alias and its printed absolute release path, plus a private existing local output directory. The following commands only copy the three completed files back:

```sh
COMMIT_SHA='<full commit SHA from the trusted Mac output>'
BUILDER_SSH_ALIAS='<existing approved SSH alias>'
REMOTE_RELEASE_DIRECTORY='<absolute builder release directory from its output>'
RELEASE_DIRECTORY='<existing absolute private release directory on the Mac>'
scp "$BUILDER_SSH_ALIAS:$REMOTE_RELEASE_DIRECTORY/bloodlink-$COMMIT_SHA.tar.gz" \
  "$RELEASE_DIRECTORY/"
scp "$BUILDER_SSH_ALIAS:$REMOTE_RELEASE_DIRECTORY/bloodlink-$COMMIT_SHA.tar.gz.sha256" \
  "$RELEASE_DIRECTORY/"
scp "$BUILDER_SSH_ALIAS:$REMOTE_RELEASE_DIRECTORY/bloodlink-$COMMIT_SHA.metadata.json" \
  "$RELEASE_DIRECTORY/"
```

Keep the archive's trusted SHA-256 from the verified builder output and compare it on the Mac with `shasum -a 256`; do not substitute an ETag. The manual deploy command independently verifies the sidecar, archive digest and metadata against the chosen commit and AL2023/x64/Node-22 target.

Use a separate output directory such as `.next/aws-artifacts/<final SHA>` so the earlier release cannot be selected accidentally. Once the newly built files are returned, validate them locally and obtain a read-only plan:

```sh
COMMIT_SHA="$(git rev-parse HEAD)"
RELEASE_DIRECTORY="$(pwd)/.next/aws-artifacts/$COMMIT_SHA"
shasum -a 256 "$RELEASE_DIRECTORY/bloodlink-$COMMIT_SHA.tar.gz"
npm run deploy:aws -- validate \
  --directory "$RELEASE_DIRECTORY" --commit "$COMMIT_SHA"
npm run deploy:aws -- plan \
  --directory "$RELEASE_DIRECTORY" --commit "$COMMIT_SHA" \
  --expected-version 7
```

Before copying files, create that ignored local output directory through your normal build preparation; the copy commands above use the exact existing path you select. Compare the printed archive digest with the trusted builder output. The plan performs no AWS writes and remains blocked if live desired capacity is **0**. Production is currently operator-reported as standard `LaunchTemplate` version **7**, desired capacity **1**; verify those values without changing capacity during preparation. A future deployment is a separate explicitly approved action; none of the build/validation steps authorizes it.

If the same release was already published through a separately authorized legacy `--publish`/`publish-release` action, preserve the original receipt. Download each of the three files using its **own exact S3 VersionId** from that receipt, then validate and reuse those exact bytes. Do not rebuild the same commit to replace existing immutable objects. Legacy publisher commands are retained for compatibility but are not invoked automatically by the Mac deployment command.

## 5. Review, approve and publish from the Mac

Use the [manual deployment setup, plan, approval, verification and recovery instructions](README.md#manual-setup-and-read-only-review). `npm run deploy:aws -- plan` is read-only. `npm run deploy:aws -- deploy` is an AWS mutation command requiring a live terminal and the exact typed approval phrase after current preflight. At desired capacity **0**, deployment is blocked before the approval step and publication; capacity activation is a separate decision, never a side effect of building.

The release keys follow the existing deployment contract:

```text
releases/<commit>/bloodlink-<commit>.tar.gz
releases/<commit>/bloodlink-<commit>.tar.gz.sha256
releases/<commit>/bloodlink-<commit>.metadata.json
```

The shared publisher rechecks the archive checksum, commit SHA, Linux/x64/Node-22 metadata and expected filenames before uploading. It requires bucket versioning and conditional creation. An existing key may be reused only if its exact versioned bytes match. A publication failure must not be bypassed by overwriting or deleting an already referenced release. Retain existing objects on partial failure; different build bytes require a reviewed new commit.

The Mac rollout receipt records the archive's actual S3 key, VersionId and SHA-256. The engine patches only those three artifact references in the existing User Data and preserves runtime Secrets Manager settings, all other template settings and the full Mixed Instances Policy. Do not manually paste a simplified User Data/template over version 6 to deploy a normal release. Source bundles are **not** application deployment artifacts; never point User Data at one. The command monitors refresh/health and keeps the original private receipts needed for safe recovery.

## IAM permissions

Two example identity policies are provided; neither is applied automatically:

- `manual-source-upload-policy.json.example`: the Mac's existing AWS identity can check bucket versioning and conditionally create objects only in `temporary-sources/`.
- `manual-builder-policy.json.example`: the EC2 instance role can read pinned source versions and conditionally create objects only in `releases/`, plus check bucket versioning.

The recommended build-only builder needs version-pinned source reads; it does not need release-publication permission for that mode. The retained builder example includes optional legacy publication grants that should be reviewed separately, not added automatically. The builder needs no production Secrets Manager, IAM/bucket administration or ASG modification permissions. The Mac rollout principal needs the separately reviewed shared publication/rollout scope; the source-upload-only example is insufficient. Do not give every application instance the builder's permissions. AWS CLI retrieves the builder's temporary role credentials through IMDSv2. See [AWS instance-role credentials](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-metadata.html).

If the bucket uses a customer-managed KMS key, review its key policy and the chosen S3 operation's `kms:GenerateDataKey` and `kms:Decrypt` requirements; source decryption also needs permission for the builder. SSE-S3 needs no customer-managed KMS permissions. Bucket/endpoint policies must also allow these identities and prefixes. Do not copy a GitHub-only OIDC condition into the builder's instance role or require the Mac uploader to come through an EC2 VPC endpoint.

## Troubleshooting and cleanup

- **Dirty checkout:** review and commit your intended changes. The command will not stash, reset, commit or upload uncommitted work for you.
- **Low disk or `/tmp` full:** use a larger persistent EBS-backed workspace and rerun with `--work-dir`; the build temporary directory and npm cache stay there. Do not build on a small tmpfs.
- **Wrong platform or Node major:** use the prepared AL2023 x86-64 / Node.js 22 builder. A Mac production artifact is refused by the existing build script.
- **npm registry connection failure:** the builder needs approved registry access. S3-only private connectivity is insufficient for compilation.
- **Access denied or missing VersionId:** check the instance profile/session, bucket versioning, prefix policies and any KMS policy. Scripts never enable versioning or broaden permissions automatically.
- **Checksum/commit mismatch:** stop. Obtain the expected values from the trusted Mac output and investigate; do not execute or build the downloaded files.
- **Existing release key:** the conditional upload correctly refused replacement. Do not reuse that key for different bytes.

Temporary source objects contain private application source and necessary commit metadata. Restrict access and clean them up through an approved manual retention process after validating the release. The workflow does not delete S3 objects or configure lifecycle rules. Local failed build workspaces and npm caches can be removed deliberately after inspecting diagnostics; no running application path is used.

This manual build path does not resolve the separate private-network routes needed by the deployed application to reach Neon and, from its worker, Resend. See the main deployment guide for those remaining launch requirements.
