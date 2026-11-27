# BloodLink

BloodLink is a website that connects people looking for blood donors with willing donors nearby. Donors decide when they are available and whether to respond to a request. Their contact details are shared with the requester only after they accept.

BloodLink helps people make a connection. Blood donation, screening and compatibility checks take place at a hospital or blood centre.

## System Architecture

![BloodLink AWS architecture showing the web service, notification pipeline and deployment components](docs/images/aws-architecture.png)

The diagram presents the architecture in **ap-southeast-2 (Sydney)**. Its VPC CIDR and EC2 instance count are illustrative, not verified production settings. SQS, S3, Lambda, Secrets Manager and CloudWatch are managed services outside the VPC network boundary, despite their placement in the illustration.

| Component | Responsibility |
| --- | --- |
| **Route 53 and ACM** | Route 53 resolves the domain to the ALB. Clients then connect **directly to the ALB over HTTPS**; the ALB uses an ACM-managed certificate. DNS is not an HTTP proxy. |
| **VPC and subnets** | The illustrated network spans public subnets in two Availability Zones, with security groups controlling access between the ALB and application instances. |
| **ALB and EC2 Auto Scaling Group** | The ALB forwards requests to healthy targets on port 3000. The ASG maintains the configured instance capacity using a versioned Launch Template. |
| **Next.js and background worker** | Separate **systemd** services run the website/API and notification worker on EC2. The worker processes in-app alerts and, depending on configuration, direct email or SQS publication. |
| **SQS and Dead Letter Queue** | The outbox publisher sends notification identifiers to `bloodlink-jobs`. Repeatedly unsuccessful queue processing can move messages to `bloodlink-jobs-dlq` for investigation. |
| **Lambda notification worker** | An event source mapping polls SQS and invokes the consumer, which loads persisted notification data and records delivery outcomes. |
| **Neon PostgreSQL and PostGIS** | Stores accounts, sessions, requests, donation progress and the transactional outbox; PostGIS performs the 10 km radius search. Neon is external to the application VPC. |
| **Resend** | Sends donor-request emails using a hosted template and stable idempotency keys. Provider acceptance is distinct from inbox delivery. |
| **S3** | Stores private, versioned application release artifacts used by EC2 bootstrap and rollback. |
| **Secrets Manager, IAM, CloudWatch and Systems Manager** | Provide runtime secrets, scoped AWS permissions, monitoring/logging and instance administration respectively. |

### Request and notification workflows

- **Synchronous web requests:** DNS resolution → client HTTPS connection to ALB → Next.js → PostgreSQL → HTTP response. Creating a request commits matching notifications and email outbox records in the same database transaction; the response does not wait for email delivery.
- **Asynchronous notifications:** the worker processes durable jobs after commit. In the illustrated SQS mode, the publisher sends identifier-only messages → Lambda consumes them → Resend handles email delivery. Direct email remains the default transport; the diagram does not establish that production SQS cutover is complete.

### Deployment Architecture

Production deployments are **manually initiated and require interactive approval**. GitHub Actions runs CI and artifact checks; it does not deploy to AWS.

1. Build a clean committed checkout in a Docker-based **Amazon Linux 2023, Linux AMD64, Node.js 22** environment.
2. Package the standalone application and worker with release metadata and a **SHA-256 checksum**; validate the archive before publication.
3. Publish immutable commit-based release files to versioned **S3**, recording the archive's object VersionId and checksum.
4. Create a numeric **Launch Template version** that preserves existing settings while updating the artifact references, then select it for the ASG.
5. Perform a monitored **ASG instance refresh**, checking replacement instance and ALB target health. The deployment helper blocks rollout when desired capacity is zero.
6. **EC2 bootstrap** downloads the pinned artifact, verifies SHA-256, loads protected runtime configuration from Secrets Manager and initializes the web and worker systemd services.

See the [AWS deployment guide](deploy/aws/README.md), [manual build instructions](deploy/aws/MANUAL-BUILD.md) and [notification queue runbook](deploy/aws/NOTIFICATION-QUEUE.md) for release, configuration and recovery procedures.

## How it works

1. **A donor creates an account.** They enter their blood group, contact number, city and locality, and agree to receive donor alerts. They can save their location during signup or add it later in Settings. Nearby alerts start once a location is saved.
2. **A requester signs up or signs in, then submits a blood request.** They choose **Individual**, **Hospital** or **Blood bank**, then provide the facility name, required blood group, number of units, location and coordinator's contact number. Individuals enter the hospital handling their request. They set the search centre with **Use my location** or manually entered coordinates. Requester signup needs only a name, email and password. Existing donors can also request blood with their current account.
3. **BloodLink finds matching donors.** It looks for available registered donors with the same blood group whose saved location is within **10 km** of the request location. A background worker delivers an in-app notification. When email is configured, it also queues a donor-request email.
4. **Each donor chooses how to respond.** Accepting shares the donor's name and phone number with the requester. The donor can then also see the coordinator's phone number. Declining keeps their contact details private.
5. **The requester manages the request.** They can view accepted donor contacts, confirm received donations and close the request when they no longer need donors.

The requested amount must be a positive whole number of **blood units**, as specified by the hospital or blood bank. The requester type and units needed appear in private request activity and matched donor alerts. Older requests keep unknown amounts as **Units not specified**. Accepting a request does not count as a completed donation or reduce the requested quantity.

For example, a request for **2 units of B+ blood** reaches available B+ donors within 10 km of the saved request point, even if their city or locality labels differ. Donors farther away, donors without a saved location and donors with another blood group do not receive that alert.

## Donation progress

Each request has a donation target. For BloodLink's whole-blood coordination counter, **one requester-confirmed donation counts as one unit toward that target**. The hospital or blood centre still handles collection, screening and clinical requirements; the counter is not a blood-inventory or compatibility check.

A donor accepting a request only records willingness to help. After the blood centre receives the donation, the requester uses **Confirm donation received** next to that accepted donor in their private request activity. A donor counts once per request. The requester can undo an accidental confirmation, including on a closed request.

For example, a request for **50 units** with **30 confirmed donations** shows **30 of 50 donations confirmed** and **20 donations still needed**, with a progress bar. The requester and matching donors within 10 km see these totals. Other donors' identities, contact details and exact locations are not exposed in progress cards. Donor dashboards refresh every five seconds while visible.

When the target is reached, the card shows **Target reached** and no longer accepts new donor responses or sends outstanding donor alerts. The requester can still close the request explicitly. Undoing a confirmation corrects the total but never reopens a manually closed request. Older requests without a specified target do not invent a goal or allow completion confirmations.

The signed-in requester account controls confirmations and can manage requests from another browser or device. This is requester confirmation, not verification of a hospital's identity. Previously answered donor history stays available after a location or blood-group change, but live progress is hidden when the donor no longer matches the nearby request.

## Donor dashboard

After signing up or signing in, a donor is redirected to a private dashboard with three sections:

- **Overview:** donor profile, availability, recent matching requests and accepted connections.
- **Matching requests:** alerts the donor can accept or decline, with filters for pending and accepted requests.
- **Settings:** update personal details, blood group, saved location, availability and password.

Donors can pause alerts when they are unavailable and resume them later. The dashboard is separate from the public landing page and requires sign-in.

## Requester dashboard

A requester signs up with a name, email and password. The dashboard at **/requester** is private and separate from the landing page. It shows:

- Active requests, willing donors, confirmed donations and donations still needed.
- Each request’s blood group, facility, city, locality, units and status.
- Matching donor counts, delivered in-app alerts and accepted offers.
- Accepted donor names and phone numbers, with controls to confirm or undo a received donation.
- Filters for active, target reached, closed and all requests, plus a button to create another request.

Choose **New blood request** to enter the requester type, required units, coordinator number and search location. After submission, the dashboard updates automatically while visible. Requests can be closed when no more donors are needed. The requester’s selected type describes the request; it does not verify an organisation’s identity.

## Nearby location matching

**Use my location** asks the browser for permission to capture a location once. It does not track movement. Donors can update or remove their saved point in Settings; removing it stops new nearby alerts. Requests need a location so BloodLink can enforce the 10 km radius. If permission is denied, the form explains how to retry. **Enter coordinates manually** is also available on signup, requests and donor Settings. Enter both latitude (−90 to 90) and longitude (−180 to 180) in decimal degrees; this does not request device access. Invalid or partial coordinates cannot be saved.

The distance is measured in a straight line between saved coordinates, rather than by road. Accuracy depends on the device and browser. City and locality are readable labels, not matching rules. A request can use the requester's current location or manually entered coordinates; choosing a hospital on a map is not implemented.

The browser's Geolocation API does not require a paid API key. PostgreSQL's PostGIS extension performs the radius search inside the existing Neon database. No maps, address lookup or external geocoding service is required. Normal database, hosting and notification usage costs still apply. Browser location requires HTTPS in production; localhost works for development.

Existing donors can add their location in Settings. Older requests without coordinates remain in their owner's history, but do not generate new nearby alerts. Create a new request with a location to search nearby donors. Previously accepted connections remain available.

### Test matching with manual coordinates

Open **Enter coordinates manually** and use these fictional test scenarios. Register available donors with the same blood group as the request.

| Record | Latitude | Longitude | Expected match |
| --- | --- | --- | --- |
| Blood request | 18.5204 | 73.8567 | Search centre |
| Nearby donor | 18.5304 | 73.8567 | Within 10 km; receives an alert |
| Farther donor | 18.7204 | 73.8567 | Outside 10 km; no new alert |

On Settings, choose **Save changes** after entering or removing coordinates. Signup and request forms save them when the form is submitted. Both fields must be supplied together; clearing both removes an optional donor location. Keep the notification worker running to deliver queued in-app alerts.

## Privacy and account safety

- The public landing page shows community counts, without listing individual donors or blood requests.
- Donor contact details stay private until the donor accepts a request.
- Exact donor coordinates are available only in that donor's signed-in profile. They are not included in public pages, requester contacts, alerts or emails.
- Passwords are stored as salted hashes, rather than readable text. Signing out invalidates the session.
- Phone numbers must contain exactly **10 digits**, without a country code or spaces. Email addresses must have a valid format.
- New passwords must contain **6–128 characters** and at least one special character, such as `!`, `@` or `#`.
- Changing an email address requires the current password. Changing a password signs out the account's other sessions.

Requesters manage their requests at **/requester** after signing in. Requests belong to the account and remain available from another browser or device. Signing out removes access, even if the browser keeps its old tracking cookie. Older browser-only requests are linked once to the signed-in account when opened from their original browser; already linked requests cannot be reassigned by switching accounts.

## Technology

| Part | Technology |
| --- | --- |
| Website and API | Next.js and React |
| Database and radius search | PostgreSQL with PostGIS, currently hosted on Neon |
| Donor notifications | PostgreSQL transactional outbox with a Node.js worker; optional SQS/Lambda email delivery |
| Donor-request emails | Resend, using a hosted email template |
| Styling | CSS with a shared beige, sage grey and burgundy theme |

The landing page includes scroll animations and supports reduced-motion preferences. The forms, donor dashboard and requester dashboard have their own layouts and loading indicators.

## Run the project locally

Use **Node.js 22**, matching the deployment and CI runtime, plus npm and a PostgreSQL database connection with permission to enable PostGIS. Neon supports this extension.

### 1. Install dependencies

From the project folder, run:

```sh
npm install
```

### 2. Configure the database

If `.env.local` is already configured, keep the existing file. For a fresh setup, create it from the example:

```sh
cp .env.example .env.local
```

Set `DATABASE_URL` in `.env.local` to your PostgreSQL connection string. Neon connection strings are supported. Keep this file private and out of Git.

BloodLink enables PostGIS in the `public` schema and creates its tables in the database's `bloodlink` schema when it first connects. Saved points use a spatial index for the radius search.

### 3. Start the application

```sh
npm run dev
```

Open [BloodLink](http://127.0.0.1:3000).

This command starts both the website and the notification worker. The worker checks for queued notifications every three seconds. Press **Ctrl+C** to stop both processes.

To use another port:

```sh
npm run dev -- --port 3001
```

## Donor-request email alerts

Email is optional. A fresh installation has `RESEND_EMAIL_MODE=off`, so in-app alerts work without an email account or API key. In **test mode**, all emails go to Resend's simulated `delivered@resend.dev` address. They do not reach donors' inboxes.

The email contains the blood group, matching location and hospital, with a link to the signed-in dashboard. It does not include patient details or either person's phone number. Accepting or declining still happens inside BloodLink.

The server-only settings in `.env.local` are:

| Setting | Purpose |
| --- | --- |
| `RESEND_EMAIL_MODE` | `off`, `test` or `live` |
| `RESEND_API_KEY` | A sending-only key; keep it secret |
| `RESEND_DONOR_ALERT_TEMPLATE_ID` | A published template ID or alias, such as `bloodlink-donor-alert` |
| `RESEND_FROM` | Your sender address; test mode always uses `BloodLink <onboarding@resend.dev>` |
| `RESEND_TEST_TO` | A simulated Resend recipient, defaulting to `delivered@resend.dev` |
| `BLOODLINK_APP_URL` | Website URL used for the dashboard link |
| `RESEND_LOCAL_TEST_RECIPIENTS` | Optional comma-separated allowlist of real inboxes you own, for restricted local testing outside production |

The hosted template requires these exact variables: `DONOR_NAME`, `BLOOD_GROUP`, `CITY`, `LOCALITY`, `HOSPITAL` and `DASHBOARD_URL`. The template's HTML lives in Resend and can be updated there without changing the application.

Check configuration without sending anything:

```sh
npm run email:check
```

Restart `npm run dev` after changing email settings so both the website and worker load them.

Only new matching requests create email jobs. Existing alerts are not emailed when the feature is enabled. Each queued message keeps the same content and idempotency key across retries. The worker retries temporary failures with backoff, respects provider retry instructions and stops after five attempts or 23 hours. It cancels alerts when the donor is unavailable, the request closes, the donor responds, or the donor's email or matching location changes. Email delays do not delay in-app notifications.

Jobs are stored in `bloodlink.notification_emails`. An `accepted` status means Resend accepted the message, **not** that it reached an inbox. Check delivery status in the Resend dashboard; delivery webhooks are not connected yet.

To email real donors, first verify a domain you own in Resend. A personal Gmail address cannot be used to verify `gmail.com`. Use a sender on your verified domain, a sending-only key restricted to that domain, a public HTTPS `BLOODLINK_APP_URL`, and then set `RESEND_EMAIL_MODE=live`. Test jobs cannot turn into live emails when the mode changes. Configure delivery-event handling and recipient verification before enabling real donor alerts.

### Test delivery to your own inboxes locally

To check real email delivery while the website is still local, use `RESEND_EMAIL_MODE=live`, your verified sender and published template, and a loopback `BLOODLINK_APP_URL` such as `http://127.0.0.1:3000`. Set `RESEND_LOCAL_TEST_RECIPIENTS` to a comma-separated list of real email addresses you own. Run the app and worker outside production, then create a new matching request.

This restricted test checks the recipient allowlist both when preparing alerts and before sending stored messages. Addresses outside the list cannot receive local test emails. Subjects start with **BloodLink test —**. The dashboard link opens the local app, so it works only on the computer running BloodLink; this does not publish the website.

Leave `RESEND_LOCAL_TEST_RECIPIENTS` blank for normal use. Production live email always rejects local dashboard links, even when an allowlist is present. Public live email continues to require HTTPS, and `test` mode continues to use simulated Resend recipients.

## Main pages

| Page | Purpose |
| --- | --- |
| `/` | Public landing page |
| `/signup` | Create a donor account |
| `/signin` | Sign in to a donor or requester workspace |
| `/signup?role=requester` | Create a requester account |
| `/signin?role=requester` | Requester sign-in |
| `/requester` | Private requester dashboard and donation confirmations |
| `/request` | Create a blood request; sign-in required |
| `/dashboard` | Private donor overview |
| `/dashboard/requests` | Matching donor alerts |
| `/dashboard/settings` | Profile and account settings |

## Check the application

Check the database connection:

```sh
node --env-file=.env.local scripts/db-check.mjs
```

With the development server running on port 3000, run the tests in another terminal:

```sh
npm test
```

For a server running on port 3001:

```sh
TEST_URL=http://127.0.0.1:3001 npm test
```

The tests cover donor and requester registration, sign-in, account-owned request history, route protection, validation, privacy, 10 km matching boundaries, missing and changed locations, browser-location errors, donor responses, account settings and email queue reliability. Location tests use synthetic coordinates and do not capture your device location. Email unit tests use a mocked provider. The outbox integration test uses a temporary database schema and removes it afterward. Other API tests create temporary sample records in the configured database and remove them afterward. Run API tests against a server started with `RESEND_EMAIL_MODE=off` to avoid generating provider test messages.

To check the production build:

```sh
npm run build
```

To run that build, use `npm start` for the website and `npm run worker:production` as a separate service. Set `COOKIE_SECURE=true` when serving through HTTPS. Production cookies also default to Secure when this setting is omitted; local HTTP tests explicitly use `false`.

For private EC2/ASG deployment without startup internet access, use [the AWS deployment guide](deploy/aws/README.md). It covers the standalone S3 artifact, Secrets Manager, the Launch Template script and manual rollout. The existing Neon database and Resend still need approved connectivity; S3 connectivity alone is insufficient. [The general production guide](PRODUCTION.md) retains the application launch checks.

## Continuous integration

GitHub Actions runs **BloodLink CI** for pull requests and pushes to `main` and `production-readiness`, and manual runs from the repository's **Actions** tab.

The pipeline:

1. Installs the locked dependencies with `npm ci` on Node.js 22.
2. Creates the production build.
3. Starts the built website and waits for both the app and database to respond.
4. Runs the full test suite against a fresh PostgreSQL/PostGIS service.
5. Stops the test server and discards the temporary database when the job finishes.

No repository secrets are needed. CI does not use the Neon connection or email credentials. Email delivery is disabled, and the notification worker is not started because the tests control notification delivery themselves. Tests run sequentially so their nearby donor fixtures do not interfere with each other.

The workflow lives in **.github/workflows/ci.yml**. It uses a read-only repository token, pinned GitHub action revisions, a 20-minute job limit, and cancellation of superseded runs. The database is a [GitHub Actions service container](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers) using the maintained [PostGIS image](https://github.com/postgis/docker-postgis).

For an equivalent local run, build the app and run `npm run test:ci` with an explicit `DATABASE_URL` for a disposable local database named **bloodlink_ci**. The database must have PostGIS available. The runner starts its own production server on port 3000; set `CI_PORT` if that port is occupied. It deliberately refuses remote database hosts and other database names, and never loads `.env.local` as its test configuration.

After the first successful GitHub run, **Build and test** can be selected as a required status check in the repository's branch protection settings. CI reports failures; merge blocking depends on that setting. The separate **BloodLink AWS artifact CI** workflow validates and packages compatible Linux releases. Production publication and deployment remain manually approved operations; neither workflow deploys automatically.

## Current limitations

- In-app notifications are available. Email supports Resend test mode; real donor emails require a verified sending domain. WhatsApp messaging is not connected yet.
- Matching uses the same blood group and a 10 km radius around saved coordinates. It does not determine medical compatibility or travel time.
- The worker must be running to deliver queued alerts. Requests are not automatically matched again when a new donor registers later.
- Email and phone verification, password recovery and account deletion are not implemented yet.
- A donor accepting a request confirms willingness to help. It does not guarantee a donation or blood availability.
