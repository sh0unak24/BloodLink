# Deploying BloodLink on EC2

For the private-subnet ASG deployment, follow [the AWS standalone deployment guide](deploy/aws/README.md), including the unresolved database/email connectivity requirements. It packages the server on compatible Linux and starts it from S3 through Launch Template User Data, without installing dependencies on the instance.

BloodLink runs as a Next.js server and a separate notification worker. The target deployment uses EC2, an Application Load Balancer, ACM certificates, Route 53 and the existing Neon database. SQS and Lambda are not required for this version. The manual commands below describe the application and checks; they are not the private EC2 bootstrap path.

## Application settings

Use Node.js 22 and the committed `package-lock.json`. The ASG bootstrap retrieves server-only values from Secrets Manager. Supply the same database and email settings to both the web service and worker. Do not copy your development file into production unchanged.

| Setting | Production value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | `3000`, matching the target group |
| `DATABASE_URL` | Your production PostgreSQL/PostGIS connection, with TLS verification |
| `COOKIE_SECURE` | `true` |
| `BLOODLINK_APP_URL` | The exact public HTTPS website URL |
| `RESEND_EMAIL_MODE` | `off` during initial infrastructure checks; `live` after email readiness is confirmed |
| `RESEND_API_KEY` | Your private sending-only key |
| `RESEND_FROM` | `BloodLink <notifications@updates.bloodlink24.in>` |
| `RESEND_DONOR_ALERT_TEMPLATE_ID` | The published donor-alert template ID or alias |
| `RESEND_LOCAL_TEST_RECIPIENTS` | Empty; this development-only option is not for production |

The email subdomain `updates.bloodlink24.in` is the sender domain. It does not determine the website URL. Use the website's actual HTTPS address for `BLOODLINK_APP_URL`.

Secrets must not use a `NEXT_PUBLIC_` prefix or be committed to Git. The worker and configuration check can use injected environment variables without a `.env.local` file.

## Install and start

Run these from this project checkout on EC2, with the production environment already supplied:

```sh
npm ci --no-audit --no-fund
npm run build
node --env-file-if-exists=.env.local scripts/db-check.mjs
npm run email:check:production
```

The database check creates or updates the existing BloodLink schema. Run it deliberately before directing user traffic to a new release. Back up an existing production database before schema changes. Each fresh application process currently also checks the schema at its first connection; a separate migration-only mechanism remains a follow-up before frequent rolling releases across many instances.

Run two separate supervised services:

```sh
# Web service; listens on 0.0.0.0 and PORT, defaulting to 3000.
npm start

# Notification worker; also runs with NODE_ENV=production.
npm run worker:production
```

Use your EC2 process supervisor, such as systemd, to start both services after reboot, restart them after failure, and collect their logs. Set their working directory to this checkout. `npm start` does not start the worker. Keep one worker initially; neither SQS nor Lambda is started by these commands.

Do not run `npm run dev` in production. Build before starting a release, and stop an old local server before rebuilding into its `.next` directory. If multiple EC2 web instances are used, give them the same built release and runtime configuration. Sessions are stored in PostgreSQL, so they do not depend on one instance's memory.

## Load balancer and domain

Use an HTTPS listener on port 443 with your ACM certificate, forwarding to an HTTP target group on the app's port, normally 3000. Redirect the public HTTP listener on port 80 to HTTPS. Point the website's Route 53 record at the load balancer.

Allow the app's EC2 port only from the load balancer's security group. Do not expose port 3000 publicly. Preserve the original Host and load balancer protocol headers so same-origin checks continue to work. The app does not accept a foreign browser origin just because a forwarded host header matches it.

Set the target health check to `GET /health`, expected status `200`. It returns `{"status":"ok","service":"bloodlink"}` without authentication or a database connection, so it checks that the web service is running. It is not cached and does not create a session. The older `/healthy` endpoint remains supported. To check database connectivity separately, `GET /api/public` returns aggregate counts and gives `503` when the database is unavailable. Monitor the database, worker and email delivery separately.

See [AWS target group documentation](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-target-groups.html) and [Next.js self-hosting guidance](https://nextjs.org/docs/app/guides/self-hosting).

## Verify after deployment

Local checks cannot verify an AWS environment that is still being created. Once the public URL is available:

1. Check that HTTP redirects to HTTPS, the certificate is valid, and targets become healthy.
2. Sign in as a donor and requester. They should open `/dashboard` and `/requester` respectively, including when signing in from Find a donor. Sign out and confirm private routes require sign-in.
3. Confirm the auth and browser-session cookies have `Secure`, `HttpOnly` and `SameSite=Strict`. Check that API responses and private pages are not publicly cached.
4. Check signup, validation, location permission and manual coordinates on a phone as well as desktop. Device location needs HTTPS.
5. With email still disabled, use designated test accounts to create a matching request and confirm the worker delivers the in-app alert. Test accept/decline, donation confirmation and closure with those accounts.
6. Validate production email configuration before enabling live delivery. Then send one intentional request to an inbox you control and check actual delivery in Resend. Provider acceptance alone does not prove inbox delivery.
7. Restart the EC2 services and confirm the web service and worker recover, sessions remain valid, and pending work continues.

Do not run the API test suite against the production Neon database. Use GitHub CI's disposable PostGIS service. The CI runner deliberately rejects remote database URLs and disables email delivery.

## Remaining launch decisions

- Decide the final website URL and supply the production environment to both services.
- Configure process supervision, alerts, log retention and database backups; verify recovery before relying on the service.
- Replace or remove the existing demo accounts before inviting public users. Do not reuse shared demo passwords for real accounts.
- Email/phone verification, password recovery, account deletion and automated email delivery-event handling are not implemented. In particular, unverified addresses should not be enrolled into unrestricted live donor emails. Keep email off for an initial staging deployment, or complete recipient verification before public email rollout.
- Review privacy and consent text for real users, including how they can request removal of contact and location data.

The app currently coordinates willingness and requester-confirmed donations. It does not verify hospitals, determine donor eligibility or guarantee blood availability.
