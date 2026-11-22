# Previous automatic deployment design and shared recovery reference

**Automatic AWS deployment is disabled and its GitHub deployment job has been removed. GitHub Actions is used for CI/build/package checks only.** Use the current [Mac manual deployment instructions](README.md#manual-setup-and-read-only-review) and `npm run deploy:aws`, with profile `bloodlink-deploy` in `ap-southeast-2`. A push or workflow dispatch does not publish to AWS or roll out production.

The historical workflow description below is retained to explain the shared rollout engine, IAM inventory and full-policy recovery procedure. References to GitHub deployment credentials, branch-triggered rollout and production workflow serialization describe the former design, not setup steps for the current path. Do not re-enable that design while introducing manual deployment. Current manual execution requires its own terminal approval and local lock; the known desired capacity **0** still blocks publication/rollout.

The recovery commands below can modify AWS and must be reviewed and separately authorized before use. Select `AWS_PROFILE=bloodlink-deploy`, preserve the original receipt/full Mixed Instances Policy, and confirm positive safe capacity; never raise capacity as a recovery side effect. Preparing these documents performs no AWS mutation, commit or push.

## Existing resources and GitHub configuration

| Setting | Required value |
| --- | --- |
| AWS account | `753974371855` |
| AWS Region | `ap-southeast-2` |
| Artifact bucket | `bloodlink-artifacts-753974371855` |
| Release prefix | `releases/` |
| Auto Scaling group | `blood-link-asg` |
| Expected Launch Template ID | `lt-07e111ef481d12102`; verified against the actual ASG at runtime |
| Known-good Launch Template version | `6`, as verified by the user |
| Reported Launch Template default | `5`; the helper does not change the default |
| Reported ASG configuration | `MixedInstancesPolicy`, with no top-level `LaunchTemplate` |
| Reported ASG version selection | Explicit version `6` in `MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification` |
| Reported desired capacity | `0`; connection checks can pass, but the production capacity gate blocks publication and rollout |
| Reported instance requirements | `VCpuCount`: minimum `1`, maximum `3`; `MemoryMiB`: minimum `8192`, maximum `20480` |
| AMI | `ami-025e9e08247b74eeb` |
| Security group | `sg-00836aafaa6f999fe` |
| Key-pair name | `key-pair-1` |
| ASG subnets | `subnet-0f2159876469690b8`, `subnet-0aca3deaa513e462f` |
| EC2 instance profile | `arn:aws:iam::753974371855:instance-profile/BloodLink-EC2-SSM-Role` |
| Actual application IAM role | `arn:aws:iam::753974371855:role/BloodLink-EC2-SSM-Role` |
| Public health check | `https://bloodlink24.in/health` |
| Deployment branch | `production-readiness` |
| GitHub secret | `AWS_ACCESS_KEY_ID` |
| GitHub secret | `AWS_SECRET_ACCESS_KEY` |
| GitHub repository variable | `AWS_TARGET_GROUP_ARN`: the existing instance target group's full ARN in the account and Region above |

The infrastructure values above were supplied as verified by the user; this local update did not access AWS. The latest reported configuration already selects numeric version **6** through a Mixed Instances Policy. `$Latest` and `$Default` remain unsupported aliases in either ASG layout. Default version **5** does not need to change. Future template versions are created from the ASG's explicit selection; no future version number is assumed. The existing instance requirements are retained, and no distribution settings are invented for this snapshot.

The separate `.github/workflows/aws-connection-test.yml` workflow is manually triggered and read-only. It supports either a top-level `LaunchTemplate` or the mixed policy's `LaunchTemplateSpecification`, requires the expected template ID and explicit version **6**, verifies desired capacity **0**, and checks bucket versioning. A connection-test pass proves the checked identity/configuration can be read; it does not enable the automatic production rollout. The production workflow has a separate read-only capacity gate before publication, and the deployment helper requires positive desired capacity and a healthy baseline. Neither raises desired capacity to make that precondition pass.

Use the existing secrets through `aws-actions/configure-aws-credentials`. The deployment job does not request an OIDC token or assume the former artifact-upload role. `AWS_ARTIFACT_ROLE_ARN`, `AWS_ARTIFACT_BUCKET` and `AWS_ARTIFACT_PREFIX` are not configuration inputs to this automatic deployment path; the bucket and release prefix are fixed to the reviewed resources above. Do not add the database password, Resend key or runtime secret contents to GitHub build settings.

Obtain the real target-group ARN from the existing ASG or AWS console; do not invent it from the display name. The helper requires that the supplied target group belongs to this account/Region and is attached to this ASG. The ARN is configuration, not a password. GitHub secrets must identify a narrowly scoped deployment principal in the expected account, not an administrator. Rotate its access keys through the normal account process. Optional GitHub production-environment approval rules can be added by an administrator, but they are not silently created or assumed by this implementation.

Protect `production-readiness` with reviewed pull requests and required CI checks. Review workflow/deployment-script changes as privileged code: a person who can change production deployment code can exercise the configured deployment identity. Protect other branches' workflow changes and restrict who may edit Actions secrets and variables as well.

## What a deployment does

1. **Verify and package.** The workflow runs the existing application tests against disposable PostGIS with email disabled, then calls the existing `scripts/build-aws.sh` inside Amazon Linux 2023 with Node.js 22 on x86-64. It retains the archive, checksum and metadata as one run's GitHub artifact. It does not run an AL2023 build on a Mac.
2. **Check the deployment context and capacity.** Only the exact push event and production branch can reach the deployment job. It checks that the commit is still the branch tip before deploying, configures the existing secret-based credentials and verifies the AWS account and Region. Its read-only capacity gate blocks publication and rollout when the ASG's desired capacity is **0**, and records that result in the workflow summary. Tests, packaging and retention of the build's GitHub artifact can still complete; that is not an AWS release publication or deployment.
3. **Inspect the live configuration without changing it.** The helper reads the named ASG, its current Launch Template/version, User Data, attached target group, current refresh status and bucket versioning. It supports either the top-level `LaunchTemplate` or `MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification`; ambiguous dual references and legacy launch configurations are refused. The selected version must be numeric; `$Latest` and `$Default` are refused rather than silently resolved or changed. It requires a literal AMI ID, ELB health checks, a positive desired instance capacity and an existing healthy/InService baseline, with no suspended ASG processes or standby/scale-in-protected instances. The attached target group must use instance targets, `/health` and the exact HTTP success matcher `200`. Unsupported configuration is refused rather than rebuilt from the repository's example. The fixed expected Launch Template ID is a guard, not evidence that the supplied ID is correct; runtime discovery must match it.
4. **Validate and publish the release.** The archive's SHA-256 must match its checksum and metadata, including the commit, operating system, CPU and Node major. All three files use immutable keys under `releases/<commit>/`. Conditional writes never replace an existing key. An existing key is reusable only when its exact stored bytes match the validated local file; changed bytes for the same commit are a failure. Publication captures the archive's actual S3 VersionId and SHA-256.
5. **Patch only artifact references.** The helper reads and decodes the ASG's actual User Data. The supported bootstrap has exactly one simple assignment for each of `ARTIFACT_KEY`, `ARTIFACT_VERSION_ID` and `ARTIFACT_SHA256`. Only those values change. The actual `ARTIFACT_BUCKET`, `AWS_REGION`, secret identifiers, systemd configuration and all other User Data bytes are preserved. Unsupported MIME/cloud-config layouts, duplicates or dynamic assignments are rejected for review.
6. **Create and verify a template version.** The source is the ASG's already pinned current numeric version, not an unrelated default. The helper creates a new version using that source and patches User Data, preserving block-device mappings explicitly when necessary. It then verifies that the returned template data differs only in User Data before touching the ASG. A mismatching newly created version is left unused for operator inspection; no default template version is changed. AWS documents source-version inheritance and its snapshot caveat in [CreateLaunchTemplateVersion](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateLaunchTemplateVersion.html).
7. **Roll out only this ASG.** The helper rechecks for configuration drift, updates only `blood-link-asg` to the explicit numbered version, starts an instance refresh and monitors its status. A simple ASG uses `--launch-template`; a mixed ASG uses `--mixed-instances-policy` with its preserved complete policy. Mixed overrides, `InstanceRequirements` and instance-distribution settings are retained; the group is never converted to a simple template configuration. Attribute-based groups start against the ASG policy already installed by the helper, omitting both `DesiredConfiguration` and `SkipMatching`. Other supported groups supply the respective desired-configuration container and enable skip matching. Refresh preferences keep 100% minimum healthy capacity, allow up to 110% capacity and use a configured nonnegative ASG default warm-up or a 180-second fallback. Existing protected/standby instances and pre-existing active refreshes block a deployment before publication. It checks that the resulting ASG instances use the intended version, their configured target group is healthy and the public health URL returns the expected BloodLink response before reporting success. It does not change desired capacity, subnets, AMIs, security groups, scaling policies, target-group configuration or the Launch Template default.

AWS rejects `SkipMatching` and `DesiredConfiguration` when a mixed policy uses `InstanceRequirements`. Omitting both preserves attribute-based selection and deliberately refreshes the group against its selected numeric template version. The helper records whether it uses `group-configuration` or `desired-configuration` mode. It owns only the exact refresh ID returned by its own start request; it never resumes or adopts a pre-existing refresh by comparing desired configuration or history. See [AWS instance-refresh limitations](https://docs.aws.amazon.com/autoscaling/ec2/userguide/instance-refresh-overview.html).

Mixed overrides that omit `LaunchTemplateSpecification` continue inheriting the base template. An explicit override template is supported only when it names the same approved template ID and the same numeric base version; that override's version is advanced with the base. Different templates, different versions, aliases or name-only override references require review and are refused, so a new artifact cannot silently leave an override using old User Data. Conflicting modern and legacy distribution representations are also refused rather than normalizing them in a way that could remove a setting. Existing attribute-based instance requirements remain unchanged; operators still need to review compatible instance offerings, availability and pricing before a production rollout.

AWS describe responses can include both a template ID and its derived name. Request copies use the verified ID and omit the redundant name, while retaining every other policy setting. Fleet validation totals reported capacity weights when present instead of assuming desired units equal the number of instances. See [the ASG update API](https://docs.aws.amazon.com/autoscaling/ec2/APIReference/API_UpdateAutoScalingGroup.html) and [refresh desired configuration](https://docs.aws.amazon.com/autoscaling/ec2/APIReference/API_DesiredConfiguration.html).

### Zero-capacity rollout lock

The confirmed ASG configuration is pinned mixed-policy version **6** with desired capacity **0**. Production activation is blocked in that state. The workflow does not call `RunInstances`, change `DesiredCapacity`, increase minimum/maximum capacity, or start a refresh to create a baseline. Establishing positive capacity is a separate operator decision outside this workflow.

The workflow uses `check-capacity --commit SHA` in its `capacity` step. That read-only check verifies the account and named ASG, then publishes `allowed` and `desired_capacity` step outputs. `allowed=false` at zero means the release-publication/rollout step is skipped and the summary reports the block. This does not require any new AWS API action or write permission.

The helper also re-reads capacity before **every** AWS mutation instead of trusting the workflow gate alone: each S3 `PutObject`, template-version creation, ASG configuration update, refresh start and recovery cancellation/update. A zero observed on a later read stops further deployment writes for that run, even if an external action subsequently raises capacity. A running helper records `blockedByZeroCapacity=true`, normally with phase `blocked-zero-capacity`; if zero is detected while recovering another failure, the original failure can remain the phase with the blocking flag set. Earlier immutable uploads or an unused template version may already exist and are retained. If the ASG was already updated, stopped recovery can require manual review using the original receipt; the helper does not change capacity or override the zero to restore configuration. When the workflow gate skips the helper entirely, there need not be a deployment-recovery receipt because no deployment was attempted.

The final read before each ASG mutation also verifies the complete expected launch configuration. Forward updates require the saved previous configuration; refresh starts, cancellations and restoration require the configuration installed by this deployment. A newly observed override or distribution change blocks the write rather than being overwritten from a stale snapshot.

These are fail-closed checks, not a server-side transaction. The AWS APIs used here provide no atomic compare-and-set between reading desired capacity/configuration and making the following write. An external scaling action or operator can change them in that interval. Coordinate production configuration/capacity changes with the serialized workflow; do not treat GitHub serialization as a lock on other AWS principals. Offline tests prove the checked behavior and request shapes, not the absence of an external race in a live account.

Release objects are named:

```text
releases/<commit>/bloodlink-<commit>.tar.gz
releases/<commit>/bloodlink-<commit>.tar.gz.sha256
releases/<commit>/bloodlink-<commit>.metadata.json
```

Rebuilding one commit can produce different framework-generated bytes. A rerun must reuse the original validated release bytes or use a new reviewed commit; immutability takes priority over making a rerun pass. Do not delete an existing key or remove conditional writes to force publication.

## Permissions and missing-permission checks

`github-deployment-policy.json.example` is populated with the user-verified resources above and contains no unresolved resource placeholders. It remains a locally reviewed identity-policy example, not an applied or live-validated policy. It scopes S3 reads/writes to the three generated release-file patterns, template-version creation to `lt-07e111ef481d12102`, and ASG mutations to `blood-link-asg` in account `753974371855`, Region `ap-southeast-2`. Describe actions use `Resource: "*"` where AWS requires it, with a Region condition. It grants no Secrets Manager reads, bucket reconfiguration, template-default changes, deletions or changes to other ASGs. The conditional `ec2:RunInstances` grant is a launch-authorization dependency, not a command invoked by the runner.

### Exact AWS API inventory

The checked-in helper and workflow use **15 distinct AWS API operations**. Repeated status polls and recovery calls reuse these operations:

| Service | API operations | When used |
| --- | --- | --- |
| STS | `GetCallerIdentity` | Credential/account validation; also used by the pinned credential action |
| S3 | `GetBucketVersioning`, `PutObject` | Check the existing bucket; conditionally upload archive, checksum and metadata |
| S3 | `HeadObject`, `GetObject` | Only when reusing/reconciling an existing object; GET supplies its exact `VersionId` |
| EC2 | `DescribeLaunchTemplates`, `DescribeLaunchTemplateVersions`, `CreateLaunchTemplateVersion` | Verify the existing template, read its selected version and create an artifact-only version when needed |
| Auto Scaling | `DescribeAutoScalingGroups`, `DescribeInstanceRefreshes` | Inspect configuration and poll the rollout/recovery |
| Auto Scaling | `UpdateAutoScalingGroup`, `StartInstanceRefresh`, `CancelInstanceRefresh` | Select a numeric version, start its rollout; cancel an owned active refresh and restore the old pointer on failure |
| ELBv2 | `DescribeTargetGroups`, `DescribeTargetHealth` | Verify the attached target group and every refreshed instance's health |

`HeadObject` without a version maps to **`s3:GetObject`** permission. The helper's `GetObject --version-id` maps to **`s3:GetObjectVersion`**, so both grants are needed. There is no `s3:HeadObject` IAM action. The helper does not request HEAD checksum mode. See [HeadObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html) and [versioned GetObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html).

The workflow passes the two static credential secrets to the [pinned credential action](https://github.com/aws-actions/configure-aws-credentials/blob/e1253824e5c10ff9df46874f81ed3ec929e19cfd/src/CredentialsClient.ts). It configures no role assumption or OIDC flow: `AssumeRole`, `AssumeRoleWithWebIdentity`, `GetSessionToken` and IAM role-management calls are not part of this deployment. GitHub's branch-tip API request and HTTPS `/health` probe need no AWS IAM actions.

### Verified authorization decisions

1. **Keep `ec2:RunInstances` for the deployment identity.** Auto Scaling checks the caller's launch authorization when the ASG selects a new numbered template version. Subsequent instance launches use the ASG service-linked role; that separate service role does not remove the caller check. AWS explicitly describes this check for updates to a new template or version in [EC2 launch-policy guidance](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ExamplePolicies_EC2.html#ec2-example-instance-metadata). The runner itself never executes `RunInstances`.
2. **Keep `iam:PassRole` if the inherited template contains an instance profile.** Scope it to that profile's actual IAM role and `iam:PassedToService=ec2.amazonaws.com`. An unchanged profile still participates in ASG launch authorization. This is a permission check, not a standalone `PassRole` API call. The application instance role, ASG service-linked role and GitHub deployment identity are three separate identities. See [AWS instance-role permissions](https://docs.aws.amazon.com/autoscaling/ec2/userguide/us-iam-role.html). The helper does not change `ServiceLinkedRoleARN`, so it needs no grant to pass or create an ASG service-linked role.
3. **`s3:if-none-match` is supported.** It is a String condition key applicable to `PutObject` in an IAM policy. The original `Null: {"s3:if-none-match":"false"}` was valid; this example now uses `StringEquals: {"s3:if-none-match":"*"}` to require the helper's exact asterisk header value. `StringEquals` treats the asterisk literally; `StringLike` would treat it as a wildcard. The helper uses single `PutObject` requests, so no multipart bypass or multipart API permissions are needed. See the [S3 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_s3.html) and [conditional-write examples](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html).
4. **Keep `autoscaling:LaunchTemplateVersionSpecified` on `UpdateAutoScalingGroup` only.** It is supported and its Boolean `true` matches explicit numeric template versions in simple or mixed-policy deployment and restoration requests. Do not copy that condition onto `StartInstanceRefresh` or `CancelInstanceRefresh`: their action rows do not support it. See [Auto Scaling's numbered-version policy](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-launch-template-permissions.html) and the [Auto Scaling authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_autoscaling.html).
5. **Omit an explicit `sts:GetCallerIdentity` Allow.** The API remains in the deployment, but AWS states that it needs no permission, even when explicitly denied. Valid credentials and successful service connectivity are still necessary. See [the STS API reference](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html).

Both ELB describe actions, including `DescribeTargetHealth`, lack resource-level scoping in the [ELBv2 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_elbv2.html). Their regional `Resource: "*"` statements are intentional; replacing them with a target-group ARN would not authorize these calls. The helper separately verifies `AWS_TARGET_GROUP_ARN` against the ASG.

The `ec2:RunInstances` statement now contains the supplied AMI, security group, key-pair name and **both** ASG subnets. `iam:PassRole` names only `arn:aws:iam::753974371855:role/BloodLink-EC2-SSM-Role`, with the existing EC2 recipient-service condition. The similarly named **instance-profile** ARN is deliberately not a PassRole resource. The application role still needs its own pinned-artifact and runtime-secret read permissions, independently of the GitHub principal; those attached role policies have not been inspected.

| Permission group | Needed for |
| --- | --- |
| STS identity check: no explicit Allow required | Reject the wrong account; the API is callable without an identity-policy grant |
| `s3:GetBucketVersioning` | Require the existing bucket's Versioning status to be Enabled |
| `s3:PutObject`, with `StringEquals` on `s3:if-none-match` | Create only the archive/checksum/metadata file patterns, with the exact `*` header |
| `s3:GetObject`, `s3:GetObjectVersion` | Compare an existing immutable key and read its exact pinned version |
| `ec2:DescribeLaunchTemplates`, `ec2:DescribeLaunchTemplateVersions` | Verify template identity and preserve the current version's configuration |
| `ec2:CreateLaunchTemplateVersion` | Create one reviewed artifact-only template version |
| `autoscaling:DescribeAutoScalingGroups`, `autoscaling:DescribeInstanceRefreshes` | Read the target ASG and monitor refresh progress |
| `autoscaling:UpdateAutoScalingGroup` | Set this ASG's explicit numeric template version, including restoring the old pointer on failure |
| `autoscaling:StartInstanceRefresh`, `autoscaling:CancelInstanceRefresh` | Start this rollout; stop only a refresh owned by this deployment when handling failure |
| `elasticloadbalancing:DescribeTargetGroups`, `elasticloadbalancing:DescribeTargetHealth` | Verify the attached target group and refreshed-instance health |
| `ec2:RunInstances`, narrowly scoped to preserved resources | Auto Scaling's permission validation for using the inherited template |
| `iam:PassRole`, only the inherited EC2 role and `ec2.amazonaws.com` | Permission validation for its unchanged instance profile |

The existing uploader-only policy is insufficient for automatic deployment. Auto Scaling can validate associated EC2 launch and role permissions even when the helper is only changing an artifact version. If the preserved template specifies launch tags, add `ec2:CreateTags` limited to the relevant instance/volume resources with `ec2:CreateAction=RunInstances`. SSM AMI parameters/aliases are unsupported by this helper and fail preflight; adding `ssm:GetParameters` does not make that configuration supported. The existing ASG service-linked role must retain its own launch permissions; creating or replacing that role is separate administration, not a grant required by this helper. See [AWS template permission validation](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-launch-template-permissions.html).

The `RunInstances` statement covers eight supported resource types with nine ARN entries: the Launch Template, AMI, two subnets, security group, key pair, network interfaces, instances and volumes. The AMI ARN correctly has an empty account field; the key-pair ARN uses its supplied name. These resource types and the `ec2:LaunchTemplate` ARN condition are supported by the [EC2 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html). New instance, volume and network-interface IDs cannot be known before launch, so their ARNs retain account/Region-scoped ID wildcards under the exact Launch Template condition. No wildcard AMI, subnet, security-group or key-pair grant was added. Additional resources such as reservations, placement groups or pre-existing interfaces would require a separate configuration review if the real template uses them; they have not been asserted or invented here.

### Final condition and request compatibility review

Each resource-specific row for `RunInstances` in the [EC2 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html#amazonec2-RunInstances) lists the condition independently:

| Listed resource type | `ec2:LaunchTemplate` supported |
| --- | --- |
| `image` | Yes |
| `instance` | Yes |
| `key-pair` | Yes |
| `launch-template` | Yes |
| `network-interface` | Yes |
| `security-group` | Yes |
| `subnet` (both supplied subnets) | Yes |
| `volume` | Yes |

The shared `ArnEquals` condition remains appropriate. No statement split, removal of the condition or `ArnEqualsIfExists` fallback is needed. Local policy tests check the expression and ARN boundaries with fixture context; the AWS schema review supplies the compatibility evidence, and neither proves live account authorization.

The actual `CreateLaunchTemplateVersion` request supplies the pinned source version and overrides only `UserData` and inherited `BlockDeviceMappings`. It does not create a Launch Template or tag the template/version. Inherited `LaunchTemplateData.TagSpecifications` describe tags on future launched resources; they do not make this request a template-tagging operation. Existing `ec2:CreateLaunchTemplateVersion` and profile-role `iam:PassRole` permissions cover the identified version-creation dependencies. No `ec2:CreateLaunchTemplate`, `ec2:ModifyLaunchTemplate`, `ec2:DescribeImages` or template-tagging grant is justified by this request. See [the version-creation API](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateLaunchTemplateVersion.html).

The ASG update sends only the group name and its existing configuration kind: either the explicit simple template reference or the complete Mixed Instances Policy with only supported template-version references advanced. For groups without `InstanceRequirements`, refresh desired configuration contains that same configuration; attribute-based groups omit it and use the already-selected full policy. No request changes `ServiceLinkedRoleARN`, ASG tags or IAM roles. Consequently, no `iam:CreateServiceLinkedRole`, permission to pass an ASG service-linked role, `autoscaling:CreateOrUpdateTags` or IAM role-discovery grant was added. Supporting the mixed request shape adds no new AWS API operation to the inventory above.

**Conditional tagging prerequisite:** caller `ec2:CreateTags` can still be required when Auto Scaling validates a tagged launch from the inherited template. The real version-6 `TagSpecifications` and ASG propagated tags have not been supplied. If launch tags require that grant, review the actual resource types and allow only their account/Region ARNs with `ec2:CreateAction=RunInstances`; optionally constrain verified tag keys/values. This is not permission to tag arbitrary existing resources. The automatic ASG group-name tag alone does not establish a need for an unconditional caller grant. See [EC2 tag-on-create authorization](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/supported-iam-actions-tagging.html). The base policy remains unchanged pending those configuration facts.

The policy restricts permissions, not every deployment invariant: the helper enforces commit/checksum binding and artifact-only edits. IAM's version-creation permission is not limited to the User Data field, and the ASG update grant is not a field-level artifact-only restriction. `ec2:RunInstances` is scoped to the approved template/resources, but is not a dry-run-only or ASG-only IAM grant. Other attached policies can also grant broader access; the conditional Allow here is not an account-wide Deny or S3 Object Lock. Review the deployment identity's complete effective permissions before using it.

**Conditional encryption prerequisites:** the helper makes no direct KMS requests and does not select a new S3 encryption key. The real S3 encryption mode/key and any customer-managed AMI/EBS keys have not been supplied. Preserve this distinction:

| Operation/configuration | Principal and conditional permission |
| --- | --- |
| S3 single `PutObject`, when SSE-KMS applies | Deployment identity: `kms:GenerateDataKey` on the actual S3 KMS key |
| Version-pinned S3 `GetObject` for immutable reuse, when SSE-KMS applies | Deployment identity: `kms:Decrypt` on the actual object-encryption key |
| S3 `HeadObject` as currently requested | No checksum-mode KMS dependency; the helper does not request `--checksum-mode` |
| S3 SHA-256 upload checksum | Does not itself imply KMS encryption or permission |
| ASG launches using customer-managed encrypted AMI/EBS data | ASG service-linked role: appropriate key-policy/grant authorization; not an automatic GitHub-user KMS grant |

See [S3's operation-specific permissions matrix](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html), [HEAD checksum permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html) and [ASG EBS key-policy requirements](https://docs.aws.amazon.com/autoscaling/ec2/userguide/key-policy-requirements-EBS-encryption.html). AWS-managed default EBS encryption needs no extra ASG authorization. For a customer-managed key, review its exact ARN, key policy and relevant principal; do not add `kms:*` or invent a key. If SSE-KMS applies to the artifacts, verify effective KMS authorization before publication/reuse. The base policy grants no KMS actions; add an exact-key supplement only if the existing identity/key policies and grants do not already provide the required access. S3 SSE-S3 requires no deployment KMS grant. Existing bucket and VPC endpoint policies must permit the release prefix and instance role. Do not require the GitHub runner to arrive through an EC2 VPC endpoint.

A read-only preflight is available after the reviewed script is committed and normal AWS credentials are configured:

```sh
AWS_TARGET_GROUP_ARN='<existing target-group ARN>' \
node scripts/deploy-aws.mjs preflight --commit '<full 40-character commit SHA>'
```

This performs read calls against AWS; it was **not** run while implementing these files. It does not grant or simulate every future mutation permission. An administrator must review the populated policy and effective permissions before the first deployment. `AccessDenied`, `UnauthorizedOperation` and launch-permission errors must fail the run; review the named failing operation and associated policy/SCP/boundary/key policy. Do not print the credentials, full AWS response or decoded User Data to investigate. A successful read-only check cannot prove that `PutObject`, template creation or refresh operations will be allowed.

## Failure handling and rollback

The shared engine writes a private deployment-state receipt; current manual attempts use the unique receipt paths described in the [manual guide](README.md#verify-and-recover-a-manual-deployment), rather than a GitHub deployment job. Updates are atomic. A receipt records `configurationKind` (`simple` or `mixed`), `previousAsgConfiguration`, `newAsgConfiguration`, previous/new template versions, refresh ID, `refreshMode`, `refreshStartOutcome`, immutable artifact identity and progress (`phase`, `rollbackRequired`, `pointerRestored`, and `blockedByZeroCapacity` when applicable). Each saved ASG configuration is API-shaped: either `{ "LaunchTemplate": ... }` or `{ "MixedInstancesPolicy": ... }`. The complete saved mixed policy is necessary to preserve overrides, requirements and distribution settings during recovery. These records contain deployment configuration, not Launch Template User Data or runtime secrets. Keep the original receipt with the rollout record and limit access to operators who need it.

Before an ASG change, a failure stops without changing its version or instances. Uploaded objects and unused template versions are retained. Refresh monitoring is bounded to 60 minutes, with 15-second status checks; failure cleanup can wait up to five more minutes. For an error after the ASG update, the helper attempts to stop only its own known-ID refresh, wait for a terminal state and restore `previousAsgConfiguration` **only if the whole current ASG launch configuration still matches what it installed, capacity remains positive and no foreign refresh is active**. A mixed group is restored with its full mixed policy, never a standalone top-level template reference. Restoration is reported only after a follow-up read verifies the saved configuration. If a rejected or unsubmitted update left the previous configuration intact and no refresh started, `previousConfigurationVerified=true` records that readback without a restoration write. `pointerUpdateOutcome` distinguishes that case from an acknowledged or uncertain write: stale old-pointer reads after the latter get bounded convergence checks and cannot clear `rollbackRequired` by themselves. A denied refresh start is not treated as an accepted start. It does not overwrite an operator's later override/distribution changes, delete artifacts or assume that restoring launch configuration replaces instances already rolled out. Zero capacity, interrupted runners, missing permissions or failed cleanup can require operator intervention; no automatic-recovery success is promised when it cannot be verified.

The receipt records `refreshStartOutcome=submitting` before the start call. A returned exact ID establishes an accepted start; a rejected or unsubmitted request is distinguished from an uncertain result. A timed-out request, missing ID or interrupted submission requires manual reconciliation: the helper never retries or adopts a refresh from matching history, and does not cancel or restore the ASG pointer while the start outcome is uncertain, even when no active refresh is visible yet. A rejected `InstanceRefreshInProgress` start records `refreshConflict` and requires the same manual reconciliation, regardless of an empty history read. A timeout while monitoring a known-ID refresh can enter guarded cancellation and recovery. The cancellation API accepts an ASG name rather than an expected refresh ID; prechecks and returned-ID verification reduce risk but cannot eliminate races with external operators. There is no distributed lock across Macs or the AWS Console, so coordinate all changes during rollout and recovery.

Native automatic refresh rollback is not used after the explicit ASG update: the refresh's initial template would already be the new version. A partial rollout therefore requires an intentional recovery refresh to the saved old numeric version. A new deployment does not resume an interrupted refresh and cannot reconstruct its original known-good pointer from the current ASG; use the **original** receipt for recovery. Re-read the current ASG before issuing recovery commands; do not substitute `$Latest` or `$Default`.

Operator recovery procedure, to be reviewed **before running**:

1. Stop concurrent deployment commands and check whether a deployment process is still active. Inspect the original receipt and current ASG. Identify the previous known-good numbered version and any active refresh. If the start outcome is uncertain or the process stopped at `submitting`, reconcile ownership before any recovery write; an empty refresh-history result alone is not proof that the request was rejected.
2. Only if this failed rollout's exact known refresh ID is still active, cancel it, verify the returned cancellation ID, then poll `describe-instance-refreshes` until it is terminal. A cancellation request alone is not confirmation that replacement work has stopped. Do not cancel another operator's refresh, and coordinate access because cancellation targets the ASG rather than an ID.
3. Confirm positive capacity, no active refresh, and that the full current ASG policy still matches the failed deployment's installed policy. Restore the saved configuration for **only** `blood-link-asg`, verify that full policy by readback, then start a deliberate recovery refresh after reviewing current capacity/health. Preserve the configuration kind: never use `--launch-template` to recover a mixed group. For the currently reported attribute-based mixed configuration, the following example extracts the protected saved policy and omits unsupported refresh parameters. These commands are operator instructions requiring separate authorization; they are not executed by preparing this repository:

```sh
(
set -Eeuo pipefail
umask 077
STATE_FILE='<private path to the original deployment receipt>'
export AWS_PROFILE=bloodlink-deploy AWS_REGION=ap-southeast-2
RECOVERY_DIRECTORY="$(mktemp -d)"
trap 'rm -rf -- "$RECOVERY_DIRECTORY"' EXIT
python3 - "$STATE_FILE" "$RECOVERY_DIRECTORY" <<'PY'
import json, os, pathlib, sys
with open(sys.argv[1], encoding='utf-8') as source:
    state = json.load(source)
configuration = state.get('previousAsgConfiguration')
installed = state.get('newAsgConfiguration')
if (state.get('asg') != 'blood-link-asg'
        or state.get('configurationKind') != 'mixed'
        or not isinstance(configuration, dict)
        or set(configuration) != {'MixedInstancesPolicy'}
        or not isinstance(installed, dict)
        or set(installed) != {'MixedInstancesPolicy'}):
    raise SystemExit('Review the receipt: expected the original BloodLink mixed configuration.')
if state.get('refreshConflict') or state.get('refreshStartOutcome') in {'submitting', 'uncertain'}:
    raise SystemExit('Stop: reconcile the uncertain or conflicting start through a separately reviewed recovery procedure.')
policy = configuration['MixedInstancesPolicy']
specification = policy['LaunchTemplate']['LaunchTemplateSpecification']
version = specification.get('Version', '')
if (specification.get('LaunchTemplateId') != 'lt-07e111ef481d12102'
        or not isinstance(version, str) or not version.isdigit() or int(version) < 1):
    raise SystemExit('Review the saved explicit template ID/version before recovery.')
for name, value in [('mixed-policy.json', policy), ('installed-policy.json', installed['MixedInstancesPolicy'])]:
    destination = pathlib.Path(sys.argv[2]) / name
    with destination.open('x', encoding='utf-8') as output:
        json.dump(value, output)
    os.chmod(destination, 0o600)
PY
cat >"$RECOVERY_DIRECTORY/verify-state.py" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
expected = json.loads((root / sys.argv[2]).read_text())
identity = json.loads((root / 'identity.json').read_text())
response = json.loads((root / 'readback.json').read_text())
history = json.loads((root / 'refreshes.json').read_text())
groups = response.get('AutoScalingGroups', [])
if (identity.get('Account') != '753974371855'
        or not re.fullmatch(r'arn:aws:(?:iam|sts)::753974371855:.+', identity.get('Arn', ''))):
    raise SystemExit('Recovery stopped: the approved account was not verified.')
if len(groups) != 1:
    raise SystemExit('Recovery stopped: expected exactly one ASG.')
group = groups[0]
capacity = group.get('DesiredCapacity')
if (group.get('AutoScalingGroupName') != 'blood-link-asg'
        or not re.fullmatch(r'arn:aws:autoscaling:ap-southeast-2:753974371855:autoScalingGroup:[^:]+:autoScalingGroupName/blood-link-asg', group.get('AutoScalingGroupARN', ''))
        or type(capacity) is not int or capacity <= 0
        or group.get('LaunchTemplate') is not None or group.get('LaunchConfigurationName')):
    raise SystemExit('Recovery stopped: exact BloodLink identity, positive capacity and mixed configuration were not verified.')
actual = group.get('MixedInstancesPolicy')
if not isinstance(actual, dict):
    raise SystemExit('Recovery stopped: expected the full mixed policy.')
for policy in (expected, actual):
    template = policy['LaunchTemplate']
    specifications = [template['LaunchTemplateSpecification']]
    specifications += [override['LaunchTemplateSpecification'] for override in template.get('Overrides', []) if 'LaunchTemplateSpecification' in override]
    for specification in specifications:
        version = specification.get('Version', '')
        if (specification.get('LaunchTemplateId') != 'lt-07e111ef481d12102'
                or not isinstance(version, str) or not version.isdigit() or int(version) < 1):
            raise SystemExit('Recovery stopped: expected the exact template and numeric versions.')
        specification.pop('LaunchTemplateName', None)
active = {'Pending', 'InProgress', 'Baking', 'Cancelling', 'RollbackInProgress'}
terminal = {'Successful', 'Failed', 'Cancelled', 'RollbackFailed', 'RollbackSuccessful'}
refreshes = history.get('InstanceRefreshes')
if (not isinstance(refreshes, list) or history.get('NextToken')
        or any(item.get('Status') not in terminal for item in refreshes)):
    raise SystemExit('Recovery stopped: a refresh is active or its complete terminal state is unverified.')
if actual != expected:
    raise SystemExit('Recovery stopped: the complete current mixed policy differs from the expected snapshot.')
PY
aws sts get-caller-identity --region ap-southeast-2 >"$RECOVERY_DIRECTORY/identity.json"
aws autoscaling describe-auto-scaling-groups \
  --region ap-southeast-2 \
  --auto-scaling-group-names blood-link-asg >"$RECOVERY_DIRECTORY/readback.json"
aws autoscaling describe-instance-refreshes \
  --region ap-southeast-2 \
  --auto-scaling-group-name blood-link-asg >"$RECOVERY_DIRECTORY/refreshes.json"
python3 "$RECOVERY_DIRECTORY/verify-state.py" "$RECOVERY_DIRECTORY" installed-policy.json
aws autoscaling update-auto-scaling-group \
  --region ap-southeast-2 \
  --auto-scaling-group-name blood-link-asg \
  --mixed-instances-policy "file://$RECOVERY_DIRECTORY/mixed-policy.json"
aws autoscaling describe-auto-scaling-groups \
  --region ap-southeast-2 \
  --auto-scaling-group-names blood-link-asg >"$RECOVERY_DIRECTORY/readback.json"
aws autoscaling describe-instance-refreshes \
  --region ap-southeast-2 \
  --auto-scaling-group-name blood-link-asg >"$RECOVERY_DIRECTORY/refreshes.json"
python3 "$RECOVERY_DIRECTORY/verify-state.py" "$RECOVERY_DIRECTORY" mixed-policy.json
aws autoscaling start-instance-refresh \
  --region ap-southeast-2 \
  --auto-scaling-group-name blood-link-asg \
  --strategy Rolling \
  --preferences '{"MinHealthyPercentage":100,"MaxHealthyPercentage":200,"AutoRollback":false}'
)
```

4. Record the returned recovery refresh ID, monitor that specific refresh to success and verify the full saved policy, ASG instance versions, target health and `https://bloodlink24.in/health`. If the start response is uncertain, stop and reconcile it instead of repeating the start or inferring ownership from history. For a simple ASG, restore its saved `previousAsgConfiguration.LaunchTemplate` with `--launch-template`; supported non-attribute groups may supply desired configuration and skip matching, but never copy those parameters into an `InstanceRequirements` refresh. A healthy old instance behind the ALB alone does not prove that all replacements succeeded.

Retain the earlier S3 object versions, AMI and compatible runtime secret version. Restoring application files does not reverse database schema or data changes. `/health` checks the server, not the database/email provider; also verify sign-in, request matching and designated test email delivery after a rollout. This web rollout does not migrate the email worker to Lambda or enable a worker on every web instance.

## Before the first deployment

Activation is **not ready** while desired capacity remains **0**. The remaining account checks were not performed during this offline review: confirm `AWS_TARGET_GROUP_ARN`, the deployment principal's effective grants and any launch-tag/KMS requirements, the AMI/runtime and private bootstrap routes, a healthy ELB-backed baseline, and the separate Neon/Resend network paths described in the main deployment guide. `/health` alone does not prove database or email connectivity. Any capacity activation or canary run requires a separate operator decision; none is performed by preparing or testing these files.

1. Review these changes locally, including the User Data patching/configuration tests; do not run the AL2023-only packaging script on macOS.
2. Review the user-verified known-good version **6**, already reported as selected through the ASG's Mixed Instances Policy. Preserve that policy and its overrides/requirements/distribution settings; do not replace it with a simple top-level template reference. Default version **5** does not need to change. The selected template must use the supplied literal AMI ID; `$Latest`, `$Default` and SSM AMI aliases are unsupported. Check the selected version's User Data has the three supported literal artifact assignments, expected bucket/Region and intended runtime secret references. Keep its full contents private. No ASG or template-default change is made by this local update.
3. Set `AWS_TARGET_GROUP_ARN`. Confirm the two existing GitHub AWS secrets belong to the reviewed deployment principal in account `753974371855` and review/apply the populated IAM grants separately through your normal administration process.
4. Confirm bucket versioning, TLS, immutable-artifact retention, instance-role object-version reads and any KMS policies. The reported desired capacity is **0**: the workflow capacity gate blocks S3 publication, template updates and production rollout until an operator separately approves and establishes positive capacity in units and a healthy baseline. The helper does not start instances or increase capacity to bypass that guard. Verify all existing ASG instances Healthy/InService, no suspended processes and no standby/scale-in-protected instances. Confirm ELB health checks and instance targets using `/health` with exact success matcher `200`. Check sufficient capacity/quota for the refresh's healthy-capacity bounds and that warm-up/grace settings suit bootstrap duration. Coordinate external scaling/configuration changes for the deployment window. An unsupported or unhealthy starting state blocks automatic deployment.
5. Confirm private instances can reach S3/Secrets Manager and that the application has its separately approved Neon/provider connectivity. Set the production email URL to `https://bloodlink24.in` in the runtime secret when email is enabled.
6. Protect the branch, review/commit the changes and arrange a controlled push to `production-readiness`. Observe its full test/package/deployment run and retain its state receipt when deployment is attempted. A successful eligible push deploys only after the capacity gate permits it and readiness checks pass; at zero it can finish building without publishing or rolling out. PR runs and manual workflow dispatches never deploy.

The [manual build path](MANUAL-BUILD.md) remains available. Its packages use the same immutable release layout, but manual publication itself does not update the ASG. Do not run manual and automatic production rollouts concurrently.
