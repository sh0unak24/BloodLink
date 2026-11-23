# Read-only deployment permission verification

The current Mac deployment command uses profile `bloodlink-deploy`; GitHub's artifact workflow is CI-only and the old Actions connection diagnostic is disabled. This separate simulator still targets the explicitly named former deployment IAM user below. Its live mode is applicable to the Mac profile only if that profile resolves to that exact user. Do not treat simulation of the old user as evidence for a different principal; use `npm run deploy:aws -- status --expected-version 7` to inspect the Mac profile's actual identity and review its effective permissions separately.

`scripts/verify-aws-permissions.mjs` compares the deployment implementation with the local example IAM policy and can request AWS IAM simulations. It never uploads an object, creates a template version, updates the ASG, starts or cancels a refresh, launches an instance, or changes capacity. Simulating one of those actions does **not** execute it.

The current operator-reported production ASG uses a standard top-level `LaunchTemplate`, numeric version **7**, desired capacity **1**. Use `npm run deploy:aws -- status --expected-version 7` and the manual read-only plan for that state. The legacy simulator's fixed mixed-policy/version-6/zero-capacity expectations below are historical fixtures; its live configuration check is **not compatible with the current production state** and must not be satisfied by changing AWS configuration. Offline policy comparison is still available.

The target is IAM user `arn:aws:iam::753974371855:user/bloodlink-github-deployer` in account `753974371855`, Region `ap-southeast-2`. Configuration inspection requires `blood-link-asg` to use a Mixed Instances Policy with desired capacity **0** and explicit Launch Template `lt-07e111ef481d12102`, version **6**. Initial and final reads check that state; they do not lock against external changes between snapshots. The bucket is `bloodlink-artifacts-753974371855`. Passing this check does not activate production; the existing zero-capacity deployment safeguard remains in effect.

This implementation was validated offline. **No AWS-confirmed permission results are claimed until an operator runs the `aws` command below.** The existing deployment workflow, deployment helper and example policy are not changed by this tool.

## Commands

Use Node.js 22. From the existing project directory, run the offline comparison first:

```sh
cd /Users/shounakjoshi/Documents/ChatGPT/BloodLink
node --version
COMMIT_SHA="$(git rev-parse HEAD)"
node scripts/verify-aws-permissions.mjs offline --commit "$COMMIT_SHA"
```

Offline mode needs no AWS credentials, network connection, database or built application. The commit identifies the three prospective release-object names; the tool does not build, publish or require those objects to exist. Offline ASG/resource patterns and future instance identifiers are simulation inputs, not discovered infrastructure.

For AWS inspection, use AWS CLI v2 with an **already configured** local profile whose credentials resolve to the deployment user:

```sh
node scripts/verify-aws-permissions.mjs aws \
  --commit "$COMMIT_SHA" \
  --profile bloodlink-github-deployer \
  --report "/tmp/bloodlink-permissions-$(date +%Y%m%dT%H%M%S).json"
```

The profile name is a local configuration example. Substitute your existing profile name if different. Omit `--profile` to use the AWS CLI's normal credential selection; the actual caller must still be the exact deployment user. Do not paste access keys into commands or commit a credentials file.

If that user cannot call the IAM simulator, an **existing authorized auditor profile in the same account** can supply only the simulation and optional instance-profile resolution permissions:

```sh
node scripts/verify-aws-permissions.mjs aws \
  --commit "$COMMIT_SHA" \
  --profile bloodlink-github-deployer \
  --simulator-profile aws-permission-auditor \
  --report "/tmp/bloodlink-permissions-audited-$(date +%Y%m%dT%H%M%S).json"
```

The primary profile still performs configuration reads and must identify the deployment user. Auditor simulation always targets the fixed deployment-user ARN; it does not substitute the auditor's privileges for the target's policies. The tool does not create either profile or grant audit permissions.

Reports contain infrastructure/authorization details, not credentials or decoded User Data. A supplied report path must have an existing parent directory and must not already exist. The report is created with mode `0600`; without `--report`, JSON is printed to standard output. Keep reports private.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | The requested local comparison or modeled AWS checks passed; this is not deployment approval |
| `1` | Configuration, policy, inventory or permission expectations failed |
| `2` | Verification is incomplete, such as unavailable simulation access or missing context |

The report always retains `productionReady: false`. In particular, a successful IAM simulation at desired capacity zero is not permission to roll out production.

## Complete deployment API inventory

The shared rollout helper uses **15 distinct AWS API operations**, mapped to **14 direct IAM actions**. Repeated checks and recovery reuse these calls. The CI-only artifact workflow makes none of these AWS calls.

| AWS API | IAM authorization in the example policy |
| --- | --- |
| STS `GetCallerIdentity` | No explicit Allow is required |
| S3 `GetBucketVersioning` | `s3:GetBucketVersioning` on the exact bucket |
| S3 `PutObject` | `s3:PutObject` on the three release-file patterns, with literal `s3:if-none-match=*` |
| S3 `HeadObject` | `s3:GetObject`; no separate `s3:HeadObject` IAM action |
| S3 `GetObject` with `VersionId` | `s3:GetObjectVersion` |
| EC2 `DescribeLaunchTemplates` | `ec2:DescribeLaunchTemplates` |
| EC2 `DescribeLaunchTemplateVersions` | `ec2:DescribeLaunchTemplateVersions` |
| EC2 `CreateLaunchTemplateVersion` | `ec2:CreateLaunchTemplateVersion` on the approved template |
| Auto Scaling `DescribeAutoScalingGroups` | `autoscaling:DescribeAutoScalingGroups` |
| Auto Scaling `DescribeInstanceRefreshes` | `autoscaling:DescribeInstanceRefreshes` |
| Auto Scaling `UpdateAutoScalingGroup` | `autoscaling:UpdateAutoScalingGroup` on this ASG, with `autoscaling:LaunchTemplateVersionSpecified=true` |
| Auto Scaling `StartInstanceRefresh` | `autoscaling:StartInstanceRefresh` on this ASG |
| Auto Scaling `CancelInstanceRefresh` | `autoscaling:CancelInstanceRefresh` on this ASG |
| ELBv2 `DescribeTargetGroups` | `elasticloadbalancing:DescribeTargetGroups` |
| ELBv2 `DescribeTargetHealth` | `elasticloadbalancing:DescribeTargetHealth` |

Two additional authorization dependencies bring the example to **16 IAM actions**: `ec2:RunInstances` and `iam:PassRole`. They are checked when Auto Scaling authorizes use of a template/version; neither is a direct deployment API invocation. The role resource is the actual role `arn:aws:iam::753974371855:role/BloodLink-EC2-SSM-Role`, not its similarly named instance-profile ARN. See [Auto Scaling launch authorization](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-launch-template-permissions.html). Public `/health` probes add no AWS IAM action.

## What the verification checks

- Exact action inventory and local policy coverage, without modifying either source.
- Actual caller, ASG identity/Mixed Instances Policy/version/capacity, selected template version, bucket versioning, attached target groups, health reads and refresh history. Template inspection excludes User Data from the CLI output consumed by the verifier.
- Positive and negative S3 cases for all three commit-specific release files, conditional-header values and release-resource boundaries. `StringEquals` treats the asterisk literally; see [S3 conditional-write policy examples](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html).
- EC2 launch authorization for each ASG subnet, with the required resource types, approved template context and key-pair scope. Future instance, network-interface and volume IDs are explicitly simulation-only fixtures. `EC2-VPC-EBS-Subnet` is a simulation shape, not a launch request.
- Role/service boundaries for `iam:PassRole`, including rejection of an instance-profile resource or wrong service.
- ASG resource boundaries and the numeric-version condition on updates. The numeric-version condition is not added to start/cancel-refresh checks.
- Missing context, incomplete pagination, malformed simulator results and unexpected permissions. Per-resource coverage is checked using `ResourceSpecificResults`, rather than assuming one aggregate result proves every resource.

## Reading the evidence

| Evidence | What it establishes |
| --- | --- |
| AWS read confirmed | The named caller successfully performed that specific read against the observed configuration |
| AWS principal simulated | AWS evaluated attached deployment-user policies for the supplied action/resource/context; no operation was executed |
| AWS custom-policy simulated | AWS evaluated the local example document; this does not show that document is attached to the user |
| Local policy inferred | The supported local policy expressions match the supplied case; no AWS authorization confirmation |
| Unverified / not reliably simulated | Required information or a reliable authorization model is unavailable |

Principal simulation uses `SimulatePrincipalPolicy` with the fixed user as `PolicySourceArn`. It deliberately does **not** add the local policy as `PolicyInputList`, because that would grant hypothetical extra permissions inside the simulation. Custom-policy evaluation is separate and cannot turn a missing/denied principal result into a confirmed principal permission. See the [principal](https://docs.aws.amazon.com/IAM/latest/APIReference/API_SimulatePrincipalPolicy.html) and [custom](https://docs.aws.amazon.com/IAM/latest/APIReference/API_SimulateCustomPolicy.html) APIs.

The existing example deployment policy does not grant the audit-only IAM calls. An unavailable audit call is reported, not fixed by changing that policy. The optional audit identity needs only the relevant existing permissions: `iam:SimulatePrincipalPolicy` and `iam:GetContextKeysForPrincipalPolicy` on the target user, `iam:SimulateCustomPolicy` on `*` (AWS provides no resource scope for this action), and `iam:GetInstanceProfile` on the actual profile when resolving its role. Configuration reads remain governed by the deployment user's own permissions. See [minimum simulator permissions](https://docs.aws.amazon.com/IAM/latest/UserGuide/permissions-required_policy-simulator.html).

## Limits before production activation

Simulation is not a service-level authorization test. No S3 conditional upload, template creation, launch, role pass, ASG update or refresh is executed here. Resource policies are not automatically fetched, and the verifier does not claim to evaluate unknown bucket/key policies, VPC endpoint policies, resource control policies, trust policies, KMS grants or every service-generated context value. Missing context is never filled with guessed production values. Current AWS documentation includes SCP evaluation, but context discovery does not enumerate SCP-only conditions; review organization restrictions separately. See [current simulator behavior and limitations](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_testing-policies.html).

An allowed `autoscaling:StartInstanceRefresh` simulation does not validate its request parameters. Groups using `InstanceRequirements` must omit both `DesiredConfiguration` and `SkipMatching`; the deployment helper selects that strategy while preserving the full ASG policy. This compatibility change adds no AWS API operation or IAM grant to the inventory above. See [AWS instance-refresh limitations](https://docs.aws.amazon.com/autoscaling/ec2/userguide/instance-refresh-overview.html).

Customer-managed encryption keys, launch-tag authorization, the ASG service-linked role's permissions, instance offerings/quotas, bootstrap connectivity and refresh viability still require account-specific review. A read-only report cannot prove the instance role can retrieve runtime secrets or that the application can reach Neon/email services. Do not change production capacity as part of permission verification. A zero-capacity ASG remains blocked; positive capacity still requires a healthy baseline and fresh manual approval before rollout. Follow [automatic-deployment prerequisites and recovery instructions](AUTOMATIC-DEPLOYMENT.md) before any later rollout.

Offline tests for this tool are run without AWS credentials or provider traffic:

```sh
node --test scripts/aws-permission-verification.test.mjs
```
