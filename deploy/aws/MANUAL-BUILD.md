# Build a BloodLink release manually

This path uses **your Mac → private S3 source objects → an Amazon Linux 2023 x86-64 / Node.js 22 builder → immutable S3 release objects**. GitHub Actions and GitHub credentials on EC2 are not needed. It reuses `scripts/build-aws.sh`, and the final release remains compatible with `deploy/aws/user-data.sh`.

The bucket is `bloodlink-artifacts-753974371855`, in the deployment Region `ap-southeast-2`. The scripts do not create or reconfigure the bucket, IAM roles, instances, Launch Templates or ASG. Source and release uploads happen only when explicitly requested; they create objects and never replace existing release keys.

## Before starting

On the Mac, use Node.js 22 or a supported newer development runtime, Git and standard archive tools. Install AWS CLI v2 separately and use your normal short-lived AWS CLI session, such as IAM Identity Center/SSO, for source uploads. Do not put access keys in scripts or source files. Packaging without upload does not need AWS access.

Use a separate **build instance** with AL2023 x86-64, Node.js 22, npm, Git, Python 3, AWS CLI v2, GNU tar/gzip and standard disk/locking tools already installed. Run the builder as an unprivileged account such as `ec2-user`, not root. This instance needs HTTPS access to the npm registry for `npm ci`. It needs no GitHub access.

The private application ASG instances can still start without npm or internet access from the finished release. An instance with only an S3 endpoint and no npm registry route cannot perform the build. Do not run the builder on a serving production instance: builds consume disk, CPU and memory, and no runtime database or email secrets are required.

Use persistent EBS-backed build storage. The builder checks for at least **6 GiB free**, refuses memory-backed work directories, and places its temporary files and npm cache under its build workspace rather than relying on `/tmp`. Ensure the filesystem has enough inodes as well as bytes. The free-space threshold is a conservative preflight, not a guarantee for arbitrary future dependencies.

The S3 bucket must already be private and have Versioning enabled. These scripts verify that prerequisite rather than enabling it. Retain the real object VersionIds and SHA-256 checksums in the upload output.

## 1. Commit the implementation and application changes on the Mac

Work from the existing BloodLink checkout. Review and commit the changes you want to build. Do not add `.env.local` or other secrets. A clean checkout is required; the source command rejects staged, modified or untracked non-ignored files.

```sh
git status --short
git rev-parse HEAD
node scripts/manual-aws.mjs create-source
```

The last command packages source locally under `.next/manual-source`; it does not contact AWS. An alternate output location can be supplied with `--output-dir`. Keep generated output outside the tracked source or in an ignored build directory.

The source bundle includes only committed build inputs and the manual build helpers. It reads file bytes from Git objects, not ignored local files. It omits `.env*` files, local `node_modules`, `.next`, screenshots, tests, Git remotes, hooks, credentials, reflogs and older commits. The separate builder script also comes from that same commit.

The verification checkout contains the original HEAD commit, its tree metadata and only the blobs needed for the allowlisted build files. The commit object necessarily includes its author/committer identity and message. It does not contain a GitHub token or repository URL. Do not use a commit whose source or commit message contains a hardcoded secret.

This is a sparse verification checkout, not a development clone. Excluded blobs/history are intentionally absent. The verifier checks each included file against the original commit and reconstructs an index with omitted paths marked skip-worktree, so the existing build script can verify a clean checkout and the exact commit SHA. Do not run fetch, pull, checkout of old commits, or a full-repository `git fsck` on this reduced checkout.

## 2. Upload the source from the Mac

After reviewing the local output and signing in through your normal AWS CLI method:

```sh
node scripts/manual-aws.mjs create-source --upload
```

This creates a new temporary source location under:

```text
s3://bloodlink-artifacts-753974371855/temporary-sources/<commit>/<unique-upload>/
```

The command uploads the source archive and its supporting metadata/checksum, plus the committed EC2 builder script. Conditional S3 writes prevent replacing an existing key. The bucket's VersionIds, trusted SHA-256 values and exact EC2 commands are recorded in the local output.

The local `.upload.json` receipt records all uploaded versions. The matching `.ec2.sh` file contains a guarded, copyable Bash block with the trusted checksums. Copy its complete contents from your Mac to a private file such as `~/bloodlink-ec2-build.sh` on the builder, then run:

```sh
chmod 700 "$HOME/bloodlink-ec2-build.sh"
bash "$HOME/bloodlink-ec2-build.sh" --publish
```

Omit `--publish` for a build-only run. Choose one mode for the initial build; to publish an already completed build without rebuilding it, use step 4. The generated command file accepts only this optional flag and never executes a downloaded builder after a failed checksum.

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

## 4. Publish the verified release

The builder defaults to build-only. Add its **`--publish`** option to the generated command to publish after successful verification/build, or use the documented `publish-release` command on the existing completed build. Publishing uses the instance role, not a GitHub credential or static AWS key.

To publish an already completed build without rebuilding it, set these values from the builder's output. `VERIFIED_SOURCE` is the printed run directory followed by `/source`; adjust `BUILD_WORK_DIR` if you used `--work-dir`:

```sh
BUILD_WORK_DIR="$HOME/bloodlink-build"
VERIFIED_SOURCE='<printed run directory>/source'
COMMIT_SHA='<full commit SHA from the trusted Mac output>'
node "$VERIFIED_SOURCE/scripts/manual-aws.mjs" publish-release \
  --directory "$BUILD_WORK_DIR/releases" \
  --commit "$COMMIT_SHA" \
  --bucket bloodlink-artifacts-753974371855 \
  --region ap-southeast-2
```

The release keys follow the existing deployment contract:

```text
releases/<commit>/bloodlink-<commit>.tar.gz
releases/<commit>/bloodlink-<commit>.tar.gz.sha256
releases/<commit>/bloodlink-<commit>.metadata.json
```

The publisher rechecks the archive checksum, commit SHA, Linux/x64/Node-22 metadata and expected filenames before uploading. It requires bucket versioning and conditional creation. A publication failure must not be bypassed by overwriting or deleting an already referenced release. Inspect the output; for a partial publication, retain the existing objects and use a reviewed new commit when publishing a replacement.

Record the archive's actual S3 key, VersionId and SHA-256. Supply them to the existing Launch Template fields `ARTIFACT_BUCKET`, `ARTIFACT_KEY`, `ARTIFACT_VERSION_ID` and `ARTIFACT_SHA256`. Runtime Secrets Manager fields remain unchanged. Source bundles are **not** application deployment artifacts; never point User Data at a source archive.

No instance refresh or deployment occurs as part of publication. Validate a canary and roll out only through your existing manual deployment process.

## IAM permissions

Two example identity policies are provided; neither is applied automatically:

- `manual-source-upload-policy.json.example`: the Mac's existing AWS identity can check bucket versioning and conditionally create objects only in `temporary-sources/`.
- `manual-builder-policy.json.example`: the EC2 instance role can read pinned source versions and conditionally create objects only in `releases/`, plus check bucket versioning.

The builder needs no permission to read production Secrets Manager values, change IAM, change bucket settings or modify the ASG. The application instance profile can retain its existing release-read/configuration permissions; do not give every application instance the builder's publish permissions. AWS CLI retrieves the builder's temporary role credentials through IMDSv2. See [AWS instance-role credentials](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-metadata.html).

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
