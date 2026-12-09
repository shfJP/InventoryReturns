# Manager Equipment Collection Portal

Lightweight manager-facing web UI to view equipment assigned to direct/indirect reports, mark items as collected, and track collection events with IT notifications and close-out.

---

## Handoff documentation

If you're onboarding to this codebase or handing off to a client, start here:

| Document | Purpose |
|----------|---------|
| **[DELIVERABLE_Software_Description_and_Integrations.md](./DELIVERABLE_Software_Description_and_Integrations.md)** | Full deliverable description: how the software maps to the original project outline, all integrations (database, ref tab, AD/Entra, notifications, auth), data model, deployment, and suggested next steps. Use this as the main handoff reference. |
| **[API_CONNECTIONS.md](./API_CONNECTIONS.md)** | Condensed reference for every external connection: env vars, Reftab HMAC + `/assets` contract, notifications, and auth. |
| **[.env.example](./.env.example)** | Template for all environment variables. Copy to `.env` and fill in values for local or deployed environments. |

The deliverable document also describes capabilities outside the web UI (APIs, data, and integration points) for integration or future clients.

---

## Is it ready to run? (API, Coolify, Docker)

**API & app:** Yes. The Next.js app includes manager reporting, collection and
IT close-out, active-owner reconciliation, correction queues, account
remediation, organization/value reporting, rollout controls, and their API
routes.

**Coolify / Nixpacks:** Yes. The repo includes `nixpacks.toml`; Coolify can build with Nixpacks (or use the Dockerfile). Build runs `npm ci`, `prisma generate`, `npm run build`; start runs `sh start.sh`, which pushes the Prisma schema and starts the background sync worker. Set all env vars from `.env.example` in Coolify.

**Docker:** Yes. The `Dockerfile` builds a standalone image and runs `sh start.sh`. Use **PostgreSQL** (`DATABASE_URL=postgresql://...`). The startup script runs `prisma db push` when the DB is available.

Owner changes, missing-asset imports, and decommission creation use a durable
`ReconciliationJob` queue. Saving an approval returns immediately, even when
the worker or Reftab is unavailable. Accepted items leave Ownership Review and
its remediation counts and appear under **Actions & Audit**
(`/admin/reconciliation-actions`). Failed and held approvals stay there until
completed or explicitly returned to review. The original approver and intended
recipient remain attached to every background attempt; a changed recipient
blocks execution instead of redirecting the approval.

`start.sh` starts the independent worker before the sync daemon. For custom
startup/local development, run `npm run db:prepare` and
`npm run worker:reconciliation` alongside the web server. The schema additions
are applied by the normal startup database preparation. Coolify maintenance
in `all`, `inventory`, `owners`, or `sync` mode also processes up to 100 saved
actions after attempting sync, including when a sync stage fails. Safe failures
retry after five minutes with exponential backoff capped at 24 hours. Fix the
reported credentials, sync, or category issue; no new approval is needed.
Actions & Audit also provides **Retry now** and **Set category & retry**.

House and -LT automation now save actions to this same queue. The automation
page reports how many actions were saved; execution outcomes appear in
Actions & Audit. Ownership Review shows a saved-action summary and excludes
reserved asset tags as well as device IDs, including failed and held actions.
Database preparation at startup and scheduled maintenance recover earlier
unlinked failed attempts into saved actions, retaining the recorded actor,
recipient email, and decommission category. Definite failures are scheduled
for retry; uncertain writes await readback. If the original email/category
was not recorded, the recovered action stays blocked in Actions & Audit
until explicitly returned for a new approval. Later completions and existing
saved or cancelled actions prevent recovery from reviving obsolete failures.

The queue list refreshes every five seconds and audit/decommission history
every ten seconds. Leaving the page does not cancel saved decisions. Keep a
bulk submission page open until all decisions have been saved; execution then
continues in the background. Audit entries distinguish staff approval,
background execution, and automatic policy actions. Saving an approval alone
does not count as a completed reconciliation in the Excel report.

Interrupted or uncertain external writes are held and checked against Reftab
every 30 minutes. Readback requires exactly one active loan for the approved
asset and recipient, then refreshes local ownership before marking completion.
An interrupted job is automatically requeued only when no external-write audit
was started and no uncertain external write exists for the asset. Partially
applied or ambiguous outcomes remain held for investigation, rather than
replaying writes. Historical jobs without a saved recipient cannot be retried
without a new approval. Decommission creation still requires visual confirmation
before optional removal from NinjaOne.

If an import cannot infer a category, set it on the failed saved action or set
`REF_TAB_CREATE_ASSET_CATEGORY_ID` / the device-type category defaults.

### Coolify / production: env vars for pilot auth and “Mark collected”

Server-side routes (`/api/collect`, `/api/staff`, `/api/equipment`, etc.) resolve the current manager from environment variables, **not** from the browser login screen. If these don’t match rows in your `User` table, the API returns 401/403/404 and the staff page will show an error banner after you click **Mark collected**.

| Variable | Required | Notes |
|----------|----------|--------|
| `DATABASE_URL` | Yes | Must point to a DB where `prisma db push` (and ideally seed or your AD sync) has run so `User` rows exist. |
| `MANAGER_EMPLOYEE_IDS` | Yes (pilot) | Comma-separated pilot identities; the first existing ID is the login fallback when no current-user override is set. Manager status and report scope come from the directory hierarchy. |
| `CURRENT_USER_EMPLOYEE_ID` | No | If set, that existing `User.employeeId` is the current pilot user for all API calls. If unset, the **first** value in `MANAGER_EMPLOYEE_IDS` is used. |

**Checklist:** In Coolify, set `MANAGER_EMPLOYEE_IDS` (and optionally `CURRENT_USER_EMPLOYEE_ID`) to IDs that actually exist in your deployed database. Default seed uses `EMP001`–`EMP025`; production directory sync should use your real IDs.

---

## With env files set — what can it do?

Once you set env vars (from `.env.example`) and run the app with a migrated (and optionally seeded) database:

| What you configure | What works |
|--------------------|------------|
| **Minimum:** `DATABASE_URL` + `MANAGER_EMPLOYEE_IDS` (and you’ve run `prisma db push` + `db:seed`) | App runs. Manager can log in (pilot: first manager in list or `CURRENT_USER_EMPLOYEE_ID`). Staff list (from DB), equipment from **seed/cache only**, mark collected, collection log, close-out. **No** IT notifications (call fails quietly); **no** live ref tab. |
| **+ Employee directory PostgreSQL:** `DIRECTORY_DATABASE_URL` and optional directory settings | The app snapshots canonical employee state into `DirectoryEmployeeState`, updates `User` activity, manager relationships, division, department, and subdivision, and exposes active, terminated, and review states under **Admin → Directory**. This source is authoritative when configured; Microsoft Graph remains the fallback. |
| **+ Reftab:** `REF_TAB_API_URL` (default `https://www.reftab.com/api`), `REF_TAB_API_PUBLIC_KEY`, `REF_TAB_API_SECRET_KEY` | Everything above, plus equipment is **merged from Reftab** via `GET /assets` (HMAC auth). Optional field mapping env vars — see [API_CONNECTIONS.md](./API_CONNECTIONS.md). If Reftab is not configured or returns nothing, cached/seed equipment still shows. |
| **+ Notifications:** `NOTIFICATION_PROVIDER` + one of `WEBHOOK_URL` / `TEAMS_WEBHOOK_URL` / SMTP vars | When a manager marks an item collected, **IT is notified** (webhook POST, Teams message, or email). Collection event is still stored even if the notification fails. |
| **+ NinjaOne:** `NINJAONE_*` credentials | Active-employee reconciliation compares device identity and likely-user evidence with Reftab. Human reviewers see the match reason/confidence and decide Yes, No, Unsure, or Defer. |
| **+ Role configuration:** role employee-ID lists and/or Entra group IDs | Admin, IT close-out, reconciliation, executive analytics, and account-support capabilities fail closed in production. |
| **+ Snowflake:** `SNOWFLAKE_*` credentials and `SNOWFLAKE_SYNC_ENABLED=true` | Publishes the current organization inventory/value snapshot at startup and on the configured independent interval. |
| **+ `APP_BASE_URL`** | Links in notifications point to this URL (e.g. collection page). |
| **+ `CURRENT_USER_EMPLOYEE_ID`** (pilot) | Override which existing user is “logged in” for testing. |

**Summary:** With **only** database + manager list + seed data, the app already does: manager dashboard (staff + equipment from DB), staff detail, mark collected, collection history, and close-out. Adding **Reftab** public/secret keys (see [Reftab API docs](https://www.reftab.com/api-docs)) turns on live equipment from **`GET /assets`**; adding notification env vars turns on IT alerts. No code changes required—just env and one-time DB setup.

---

## Implemented operational workflows

### Employee lifecycle and manager reporting

- Direct and cascading manager views use the replicated Paycom hierarchy.
- Active reports remain visible even when they have no assigned equipment.
- Inactive reports remain visible while an `EquipmentAssignment` or unresolved
  collection exists and fall out of the active return workflow after the last
  item is marked collected.
- Direct and cascade views include card layouts on smaller screens and
  division, department, and subdivision filters.

### Equipment return and notification handling

- **Admin → Return Workflow** selects allowed return recipients (supervisor,
  HR, IT, or designated recipient), instructions, and whether a return location
  is required.
- Marking an item collected creates a durable `CollectionEvent`, removes the
  outstanding assignment, and records the intended recipient/location.
- Each notification records `PENDING`, `SENT`, or `FAILED`, the provider
  reference when available, and a bounded error message. IT/admin users can
  retry failed notifications from **Collection log**.
- Only IT/admin capability holders can perform final close-out.

### Ownership accuracy and correction

- **Owner Reconcile** compares Reftab assignments to NinjaOne device identity
  and likely-user signals for active employees.
- Results show device match reasons and a separate owner support signal based
  on distinct observed logins, frequency, share, days of use, and recency over
  30 days. Coverage and competing users are visible; collection grows during
  NinjaOne syncs, so sessions between syncs can be missed.
- Yes writes the approved owner
  to Reftab; No and Unsure create correction requests; Defer hides the review
  until `RECONCILIATION_DEFER_HOURS` has elapsed.
- A searchable audit log on the same page records reviewer, previous/proposed
  owners, evidence at review, and completed/failed/incomplete actions. Existing
  review decisions are imported at startup as historical records.
- Reconciliation results are cached for
  `OWNER_RECONCILIATION_CACHE_MINUTES`, invalidated by Reftab/NinjaOne sync and
  approved changes, and can be recalculated manually.
- **Corrections** provides a tracked request/audit workflow for inaccurate
  assignments. Managers see their own/team requests; IT/reconciliation users
  can manage the queue.

### Portal modules, reporting, and rollout

- **Modules** is the common entry point for equipment returns and account
  remediation. The module selector only advertises capabilities granted to the
  current user.
- **Account Remediation** accepts provisioning/access issues from authenticated
  users and gives account-support users a managed, audited queue.
- **Organization Analytics** groups assets and employees by division or
  department using the current directory snapshot and reports active/inactive
  headcount plus purchase, replacement, and book value. Headcount excludes
  employees whose termination date is more than one year old. Department
  listings and filter options include only departments with assigned assets.
  **Admin → Asset Valuations** maintains per-asset values.
- **Admin → Rollout Readiness** combines a sign-off checklist with live data
  quality counts and configuration checks for a controlled pilot.

### Role and pilot configuration

Capabilities can be granted by Entra security-group object ID in production or
by employee ID for local/pilot operation:

| Capability | Group variable | Employee-ID variable |
|------------|----------------|----------------------|
| Administrator | `ADMIN_GROUP_IDS` | `ADMIN_EMPLOYEE_IDS` |
| IT close-out | `IT_GROUP_IDS` | `IT_EMPLOYEE_IDS` |
| Ownership reconciliation | `RECONCILIATION_GROUP_IDS` | `RECONCILIATION_EMPLOYEE_IDS` |
| Organization analytics | `EXECUTIVE_GROUP_IDS` | `EXECUTIVE_EMPLOYEE_IDS` |
| Account support | `ACCOUNT_SUPPORT_GROUP_IDS` | `ACCOUNT_SUPPORT_EMPLOYEE_IDS` |

Set `PILOT_MODE_ENABLED=true` and populate `PILOT_EMPLOYEE_IDS` to restrict the
entire portal to a small allowlist. Group claims require the Entra `groups`
claim. `ALLOW_MANAGER_ADMIN_FALLBACK` is development-only; production does not
grant admin merely because a user is a manager.

---

## Quick start

```bash
cp .env.example .env
# Edit .env: set DATABASE_URL to PostgreSQL
npm install
npx prisma db push
npm run db:seed
npm run dev
```

If `npm install` fails with ENOTEMPTY, remove `node_modules` and run `npm install` again.

Open http://localhost:3000. Pilot auth uses `CURRENT_USER_EMPLOYEE_ID` (or first entry in `MANAGER_EMPLOYEE_IDS`). Seed creates manager `EMP001` (Alice) with reports EMP003–EMP005 and sample equipment.

---

## API connections required

### 1) **Database**

- **What:** PostgreSQL.
- **Env:** `DATABASE_URL`
  - Example: `postgresql://user:pass@host:5432/dbname?schema=public`
- **Usage:** Replicated users and employee states, equipment cache, and collection events. The app owns this target DB.

---

### 2) **Reftab API (equipment source)**

- **What:** [Reftab](https://www.reftab.com/api-docs) asset management API. Create keys under **Settings → API Keys**.
- **Auth:** **Public + secret key pair** with **HMAC-SHA256** (`Authorization: RT {public}:{token}`, header `x-rt-date`). Matches Reftab’s [Postman](https://www.reftab.com/faq/postman-reftab-api) instructions and [ReftabNode](https://github.com/Reftab/ReftabNode).
- **How the portal uses it:** `GET {REF_TAB_API_URL}/assets?limit=…` (Reftab Cloud default base `https://www.reftab.com/api`), then keeps assets whose assignee field matches each report’s `User.employeeId`.
- **Env:** `REF_TAB_API_PUBLIC_KEY`, `REF_TAB_API_SECRET_KEY`, optional URL, limits, and field mapping — see [API_CONNECTIONS.md](./API_CONNECTIONS.md).
- **Legacy:** If only `REF_TAB_API_KEY` is set, the app calls a **custom** Bearer `/assignments?employee_id=` gateway (not the live Reftab cloud API).
- **Usage:** Merged with DB-cached equipment in the manager UI. If Reftab keys are unset, only DB cache is used (e.g. seed data).

---

### 3) **Employee directory PostgreSQL + Microsoft Entra**

- **Authoritative employee state:** Configure `DIRECTORY_DATABASE_URL` to read the lifecycle table (default `paycom.paycom_employee_state`). The account should have only `CONNECT`, schema `USAGE`, and table `SELECT`.
- **Canonical identity:** One row per trimmed employee code is selected. `MERGED_DUPLICATE` rows are excluded and the newest `last_paycom_sync_at` observation wins; lifecycle state and source key provide deterministic tie-breakers.
- **State mapping:** `employee_status=A` with `state_status=ACTIVE` is active. `employee_status=T` with `state_status=OFFBOARDING` is terminated. `NEEDS_REVIEW` remains visible for follow-up.
- **Organization mapping:** Optional `DIRECTORY_DIVISION_COLUMN`,
  `DIRECTORY_DEPARTMENT_COLUMN`, and `DIRECTORY_SUBDIVISION_COLUMN` settings
  copy those source values into both the snapshot and `User`.
- **Target:** Every sync refreshes `DirectoryEmployeeState`, upserts the `User` table, rebuilds manager links, and marks missing directory-sourced users inactive.
- **Manager views:** When the PostgreSQL directory is configured, report hierarchies use only canonical directory users. Active reports are always shown; inactive reports remain in operational views only while assigned or unresolved equipment still requires collection.
- **Safety:** `DIRECTORY_SYNC_MIN_ROWS` aborts an unexpectedly small source read before stale target rows are removed.
- **SSO:** Microsoft Entra remains the sign-in provider. SSO identities are matched case-insensitively against employee ID, UPN, and email, preferring the active, recently synced directory row when legacy UPN-based rows coexist. If `DIRECTORY_DATABASE_URL` is absent, Microsoft Graph remains the backward-compatible user/manager sync source.
- **Operations:** Run manually from **Admin → Sync Directory** or enable startup/scheduled sync in **Settings → Sync automation**.

---

### 4) **IT notifications (when an item is marked collected)**

Exactly one channel is used, driven by `NOTIFICATION_PROVIDER` and the corresponding env vars.

| Provider   | Env vars | Purpose |
|-----------|----------|--------|
| **webhook** | `WEBHOOK_URL` | POST JSON to URL (e.g. n8n, Zapier). Default if set. |
| **teams**   | `TEAMS_WEBHOOK_URL` | Microsoft Teams incoming webhook. |
| **email**   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `NOTIFICATION_EMAIL_TO` | SMTP (e.g. O365) to notify IT. |

- **Payload (webhook):**  
  `event`, `assetTag`, `serial`, `employeeId`, `employeeName`, `markedByManagerId`, `markedByManagerName`, `notes`, `markedAt`, `eventId`, `message`, `link` (portal collection page).
- **Usage:** Called automatically when a manager marks an item as collected.
  Delivery status/reference/error is persisted on the collection event and
  failed sends can be retried by IT/admin users.

---

### 5) **Authentication (pilot vs production)**

- **Pilot:** No SSO. Current user is determined by:
  - `CURRENT_USER_EMPLOYEE_ID` if set, else
  - First value in `MANAGER_EMPLOYEE_IDS`.
  Manager hierarchy still comes from `User.isManager` and manager
  relationships. Capability lists above control privileged modules.
- **Production:** Entra/OIDC resolves the signed-in user from the token and maps
  employee ID/UPN/email to `User`. Entra group claims grant privileged
  capabilities.

---

## Summary table

| Connection        | Type        | Required for pilot? | Env / config |
|------------------|-------------|----------------------|--------------|
| Database         | Internal DB | Yes                  | `DATABASE_URL` |
| Reftab           | HTTP API    | No (use seed data)   | `REF_TAB_API_URL`, `REF_TAB_API_PUBLIC_KEY`, `REF_TAB_API_SECRET_KEY` (+ optional field envs) |
| Employee directory | PostgreSQL snapshot → DB | No (use seed) | `DIRECTORY_DATABASE_URL` plus optional `DIRECTORY_*` settings |
| Microsoft Entra  | SSO + fallback Graph sync | No (pilot mode) | `AZURE_AD_TENANT_ID`, `AZURE_AD_CLIENT_ID`, `AZURE_AD_CLIENT_SECRET`, `NEXTAUTH_SECRET` |
| IT notification  | Webhook/Teams/Email | Yes (to alert IT) | `NOTIFICATION_PROVIDER` + `WEBHOOK_URL` or `TEAMS_WEBHOOK_URL` or SMTP vars |
| NinjaOne         | OAuth2 client credentials | No | `NINJAONE_BASE_URL`, `NINJAONE_CLIENT_ID`, `NINJAONE_CLIENT_SECRET` |
| Snowflake        | SQL connection | No | `SNOWFLAKE_*`, `SNOWFLAKE_SYNC_ENABLED` |
| Auth / roles     | Env or Entra SSO/groups | Yes | `CURRENT_USER_EMPLOYEE_ID`, `MANAGER_EMPLOYEE_IDS`, role ID/group variables |

---

## Deployment (Coolify / Nixpacks)

- **Build:** Nixpacks (or Docker) uses `npm ci`, `prisma generate`, `npm run build`. The build does **not** need an existing database.
- **Start:** The startup script (`start.sh`) **automatically** runs `prisma db push` (creates/syncs tables) and seeds pilot data (if the User table is empty) before starting Next.js. No manual DB setup is needed.
- **Env:** Set all variables from `.env.example` in Coolify (or your platform). For production, set `DATABASE_URL` to a Postgres URL.
- **Database:** Set `DATABASE_URL` to the internal PostgreSQL connection string from Coolify. This deployment no longer defaults to SQLite.

---

## Scripts

- `npm run dev` – dev server
- `npm run build` – Prisma generate + Next build
- `npm run db:push` – push schema (no migrations)
- `npm run db:prepare` – synchronize the schema and import historical reconciliation decisions. Both `start.sh` and `npm start` run this before serving requests. Startup stops if synchronization fails; it does not automatically accept destructive schema changes.

If reconciliation reports a missing column such as
`NinjaOneDevice.loginHistoryStartedAt`, the running application's Prisma client
is newer than the connected database schema. In the deployed app container,
with its production `DATABASE_URL`, run `npm run db:prepare`, then restart the
application. Use `sh start.sh` as the deployment start command so the background
sync worker also runs. A direct `node server.js` command bypasses database
preparation and must have `npm run db:prepare` configured as a deployment step.
- `npm run db:seed` – seed users + equipment
- `npm run db:studio` – Prisma Studio

## Automatically correct laptop ownership

After scheduled or manual NinjaOne and Reftab syncs, computers whose hostname
ends in `-LT` (case insensitive) are automatically reassigned when the app's
NinjaOne owner differs from the Reftab owner. The NinjaOne owner must resolve
to an active directory user. The app checks in the current Reftab loan, then
checks the asset out to that user. Existing eligible mismatches are corrected
on the next sync; a new ownership-change event is not required.

Each successful correction updates the local assignment and creates an audit
entry that contributes to the Excel report's completed totals. Partial or
uncertain writes wait for review before another automatic attempt. The
`7HILLS\house` policy below takes precedence, including on `-LT` computers.
This laptop rule corrects existing matched assets; it does not import missing
laptops. Opening the page or exporting a report does not trigger writes.

## Add shared house devices to Reftab

After scheduled or manual NinjaOne and Reftab syncs, the app automatically
assigns devices with the exact last login `7HILLS\house` (case insensitive) to
`ithelp@sevenhills.org`. This includes existing Reftab assets assigned to
another person and devices missing from Reftab. An old login date does not
block this explicit shared-account policy. Each successful change updates the
local assignment and records a reconciliation audit entry, which contributes
to the Excel report's completed totals.

Automatic reconciliation rechecks the saved login before writing and skips
duplicate candidates or pending/uncertain audited writes. Check the audit
and Reftab before resolving those attempts. Opening the reconciliation page
or exporting a report does not trigger ownership writes.

In **Inventory reconciliation → In NinjaOne, missing from Reftab**, devices
whose NinjaOne login is `7HILLS\house` are loaned to
`ithelp@sevenhills.org`. Use **Add all house devices** to review and import all
matching devices, including matches outside the current search. You can select
one category for the batch or let the app determine each device's category.
The individual **Add to Reftab** action uses the same recipient mapping.

The server rechecks each device's saved identity and login before creation and
records each creation/loan in the reconciliation audit. Imports run one at a
time and stop on an error, retaining completed devices. Check Reftab and the
audit history before retrying a failed or timed-out device. IT Help can be an
existing Reftab loanee without an active employee directory account; these
assignments use the same unmatched-assignee records as the normal Reftab sync.

In **Ownership Review → In NinjaOne, missing from Reftab**, use **Import Unassigned**
when a computer is still in use but its directory owner is inactive. Saving the
decision removes the row from manual review. The worker creates the asset without
a loan and records “This is an active computer that doesn't have a new assignment.”
in Reftab Asset Notes. Follow the result in **Actions & Audit**. House devices and
devices confirmed offline for at least six months keep their existing workflows.

## Decommission inactive hardware

On **Admin → Owner Reconciliation**, devices missing from Reftab and confirmed
offline for at least six calendar months offer **Decommission**. Choose a category to queue the import.
The worker loans the asset to its matched last known owner when available, then marks it **Decommissioned**.
Asset Notes record the last contact, reviewer and inactivity reason.

The confirmation dialog links to Reftab and requires visual confirmation before
keeping the device in NinjaOne or decommissioning it there. Saved reviews and the
audit log preserve each step, including uncertain API results. NinjaOne removal
requires an OAuth client with Management authorized and
`NINJAONE_SCOPE="monitoring management"`; Reftab must have a status label named
**Decommissioned**. NinjaOne may retain the device in its decommissioned view.

Reftab ownership changes check in the existing loan using `PUT /loans/{lid}`
with `status: "in"`, then check out the asset to the approved recipient.
Loan lookups filter by asset ID to avoid scanning the entire loan inventory.
The formerly shipped `loans/{loanId}/checkin` setting is automatically migrated
to `loans/{loanId}`; update that value in Coolify as well. Loans containing
multiple items require a manual check-in so reconciliation cannot return
unrelated assets.

Recipient lookups use Reftab's documented `GET /loanees?q=<email>` search,
including IT Help, instead of paging through the organization's whole directory.
Queued owner verification also filters by the approved email. Inventory syncs
still fetch the complete directory. Lookup failures stop the action before
check-in; search results with a conflicting email cannot receive the asset.
Write failures include the HTTP method and endpoint in **Actions & Audit**.
If check-in still returns 405 after redeploying, confirm Coolify is running
the latest commit, `REF_TAB_API_URL=https://www.reftab.com/api`, and
`REF_TAB_CHECKIN_ENDPOINT_TEMPLATE=loans/{loanId}` (unless using an intentional
custom proxy). A new error should show `PUT /loans/<loan ID>`; an error showing
`POST` or `/checkin` identifies an outdated worker or endpoint configuration.

Decommission creation reads the accessible labels from `GET /status` before
creating an asset. If the saved action reports missing, unreadable, or duplicate
labels, check Reftab's status-label configuration and the API key's permissions.
There must be exactly one accessible label named **Decommissioned** under
**Reftab → Settings → Status Labels**. For a failed label lookup, open **View failure**
and select **Check Reftab label** to test the integration's current access.
Use **Find saved action** to see the next retry or select **Retry now** after
correcting the configuration. Partial or uncertain writes still require verification before retry.
The startup schema sync creates the durable workflow table. See
[API_CONNECTIONS.md](./API_CONNECTIONS.md#decommissioning-inactive-hardware)
for validation and API details.

## Coolify scheduled maintenance

For external scheduling, set `SYNC_SCHEDULER=external` in the application's
Coolify environment and redeploy. This stops the internal sync daemon (including
its startup syncs) and moves automatic ownership changes out of manual sync HTTP
requests. The background worker for user-requested reconciliation actions still
runs. Disable any Coolify task for `npm run worker:reconciliation`. The worker
polls continuously and a scheduled invocation will run until Coolify stops it.
Check **Actions & Audit** for its heartbeat. Existing in-app interval settings
do not schedule external commands.

In Coolify, add a **Scheduled Task** to this application's running container:

| Setting | Value |
| --- | --- |
| Command (Docker image in this repository) | `npm --prefix /app run cron:maintenance -- all` |
| Schedule | `*/30 * * * *` (every 30 minutes) |
| Timeout | Allow enough time for complete inventory syncs and Reftab actions; start with 7200 seconds |

For Nixpacks, use the directory containing the deployed `package.json` as the
prefix if it differs from `/app`. To check the task setup, run
`npm --prefix /app run cron:maintenance -- check` once in the same container.
It checks database and queue access and the presence of the required inventory
credentials without running a sync or processing actions. A successful check
still requires a real `all` run to verify API access. **Automated Reconciliation →
Scheduled maintenance** shows the last run's stage and any recorded error.
Run inside the app container so the command has its installed dependencies and
environment variables. No public cron HTTP endpoint, login session, or OAuth
redirect is needed. Review the first task's Coolify output after deployment.
This repository supplies the command; the Coolify Scheduled Task must be added
in your deployment.

`all` refreshes the configured directory, then Reftab and NinjaOne, then calculates
and applies automatic ownership changes. It also publishes Snowflake when
configured and `SNOWFLAKE_SYNC_ENABLED=true`. If either inventory sync fails,
ownership automation does not run. Commands execute immediately regardless of
the in-app scheduling switches.

For different cadences, use these commands **instead of** the `all` task:

| Mode (append after `npm run cron:maintenance --`) | Work | Example schedule |
| --- | --- | --- |
| `inventory` (or `owners`) | Refresh Reftab and NinjaOne, then automatic ownership | `*/15 * * * *` |
| `directory` | Refresh the configured HR database or Entra directory | `7 */6 * * *` |
| `snowflake` | Publish the organizational inventory snapshot | `37 */12 * * *` |
| `sync` | Directory, Reftab and NinjaOne syncs only | As needed |

All these modes share a PostgreSQL advisory lock. If a scheduled run overlaps,
the second invocation logs a skip and exits successfully; it does not queue
another pass or overwrite the active run's status. Manual directory/Reftab/NinjaOne
sync endpoints share this lock and return a conflict while maintenance is active.
Stagger separate tasks to avoid skips. Do not run the old daemon alongside these tasks.

The policies are:

- `7HILLS\House`: assign to `ithelp@sevenhills.org`, creating a missing Reftab
  asset in the Desktop category. Imports use `REF_TAB_CREATE_ASSET_DESKTOP_CATEGORY_ID`
  when configured, otherwise the uniquely identifiable Desktop category from Reftab.
  House imports stop if the desktop category is missing or ambiguous.
- Existing Reftab devices whose hostname ends in `-LT` (case insensitive):
  check in the old loan and check out to the active directory owner identified
  by NinjaOne. House takes priority for a House laptop.
- For a device missing from Reftab with **Owner not in directory** and **Offline at least 6 months**,
  queue an unassigned Reftab import with the **Decommissioned** status. Hostnames containing
  `-LT` (including `-LTP` and `-LT5520`) select Laptop. Otherwise, hostnames containing `PC` or `-DT` select Desktop.
  Matching is case-insensitive. Other hostnames stay in manual review. The worker uses
  `REF_TAB_CREATE_ASSET_LAPTOP_CATEGORY_ID` or `REF_TAB_CREATE_ASSET_DESKTOP_CATEGORY_ID`
  when configured, or looks up the corresponding category by name. NinjaOne removal
  requires visual confirmation and over one year offline.
- Missing classified desktops and laptops with a matched directory owner (including inactive accounts) and **Offline at least 6 months** also go to
  Automated Reconciliation. If the recorded last login conflicts with the directory owner, the device stays in Ownership Review.
  The worker rechecks the NinjaOne owner and last contact,
  imports the computer, verifies its Reftab checkout to the saved owner, then marks it
  **Decommissioned** and records the overdue-loan explanation in Asset Notes. Completion
  requires Reftab to confirm that the loan to that owner is still open after the status change.

`/admin/automated-reconciliation`, available under **Automated Reconciliation**
in the Inventory sidebar, shows eligible pending changes, the last external
scheduled run, and automation audit history. Eligible changes are excluded from
the manual ownership queue and its mismatch/missing counts. Excel exports retain
full inventory coverage. Refresh status recalculates from the latest synced
inventory; the scheduled command refreshes the sources before making changes.

Audit entries retain the actor identity and show **Automation** for the reserved
`system:house-reconciliation`, `system:laptop-reconciliation`, and `system:offline-device-decommission` actors, or
**Manual · signed-in user** with the person's name. Failed and incomplete writes
remain visible. Unconfirmed prior writes are skipped, never automatically
replayed: verify Reftab and resolve the pending/review audit before another
attempt. Skipped counts also include conflicting matches and active locks.
Required import settings include `REF_TAB_CREATE_ASSET_CATEGORY_ID` or the
appropriate desktop/laptop/tablet category ID. Cron does not fix missing
credentials, category configuration, or API availability.
