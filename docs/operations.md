# Operating Alice

Alice is one Node process and one SQLite database (`alice.db`, WAL mode) in the data directory
(`/data` in Docker, the `alice-data` volume in Compose). Run exactly one instance per data
directory — the server refuses to start if another one holds `alice.pid`.

All commands below run with the same environment as the server. In Compose, prefix them with
`docker compose exec alice` (server running) or `docker compose run --rm alice` (server stopped).

## First-time setup

1. Configure HTTPS and SMTP, then start Alice and open `ALICE_PUBLIC_URL/setup`.
2. Enter the bootstrap token: the value of `ALICE_BOOTSTRAP_TOKEN`, or, if unset, the contents of
   `<data dir>/bootstrap-token` (written with mode `0600`; inside Docker:
   `docker compose exec alice cat /data/bootstrap-token`). The file is deleted once the owner exists.
3. Verify the Owner’s email with the emailed code and create a passkey. Bootstrap can only happen
   once. The browser used for setup becomes a trusted browser for the Owner (see
   [Owner sign-in and trusted browsers](#owner-sign-in-and-trusted-browsers)).
4. From **Admin**, create one-time invite links for teammates and create
   agent identities. Each agent token is shown exactly once; only its hash is stored. Tokens can be
   rotated or revoked at any time, and their last-used time is shown.

All members can read and write the whole workspace; only the owner manages invites, agents and
maintenance operations.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `ALICE_PUBLIC_URL` | `http://<host>:<port>` | **Required in production.** External origin users open. Must be `https://` unless it is localhost or `ALICE_ALLOW_INSECURE_HTTP=true`. |
| `ALICE_BOOTSTRAP_TOKEN` | generated | One-time secret for creating the owner account (≥ 24 chars). |
| `ALICE_DATA_DIR` | `./data` (`/data` in Docker) | Database and backups live here. |
| `ALICE_HOST` / `ALICE_PORT` | `127.0.0.1` / `8080` | Listen address. |
| `ALICE_TRUST_PROXY` | `false` | Set when behind a reverse proxy that sets `X-Forwarded-*`. |
| `ALICE_ALLOW_INSECURE_HTTP` | `false` | Permit a plain-http public URL in production on a private network. |
| `ALICE_LOG_LEVEL` | `info` | Secrets are redacted from logs. |
| `ALICE_AUTH_RATE_LIMIT` | `20` | Sign-in/bootstrap/invite attempts per IP per minute. |
| `ALICE_SMTP_URL` | — | SMTP connection URL for emailed verification codes. Use `smtps://` for implicit TLS or `smtp://` with required STARTTLS. |
| `ALICE_SMTP_FROM` | — | Sender address for verification emails. |
| `ALICE_EMAIL_OTP_SECRET` | — | Random server secret of at least 32 characters. Rotation invalidates outstanding codes. |
| `ALICE_GITLAB_URL` | — | GitLab origin for Product Spec, for example `https://gitlab.example.com`. Must be `https://` in production unless it is localhost. |
| `ALICE_GITLAB_TOKEN_<NAME>` | — | A read-only GitLab token the owner can pick by `<name>` (lower case) when connecting a project's spec. See [Product Spec from GitLab](#product-spec-from-gitlab). |
| `ALICE_PAUSE_ACCOUNT_ENROLLMENT` | `false` | Pause invitations, new membership approvals and account migration while keeping existing sign-in methods available. |
| `ALICE_MCP_RATE_LIMIT` | `600` | MCP requests per token per minute. |
| `ALICE_CLIENT_RATE_LIMIT` | `1200` | Client API requests per session (Web, Desktop, CLI) per minute. |
| `ALICE_DEVICE_RATE_LIMIT` | `60` | Device sign-in requests, polls and code checks per address per minute. |
| `ALICE_CLIENT_EVENT_RETENTION_HOURS` | `24` | How long live-update positions can be resumed. |
| `ALICE_IDEMPOTENCY_RETENTION_HOURS` | `24` | How long retried mutations are recognised. |
| `ALICE_DOWNLOADS_DIR` | `dist/downloads` | Standalone `alice.js` and `alice-mcp-stdio.js` served under `/downloads/`. |

Invalid security-sensitive configuration stops startup with a message naming the variable (values are
never printed).

Configure the three email settings together. Production email verification requires an HTTPS
public origin. Codes are valid for 10 minutes and can be tried five times. Keep SMTP credentials
and the verification secret outside source control.

When email verification is enabled, a person redeeming an invitation verifies their email first.
Set a recipient address when you create the invitation. Alice checks that the verified address
matches it before creating the member account. The member can return by choosing **Sign in with
email** and requesting a new code.

People with the server URL can choose **Request access** and verify their email before submitting.
Review requests under **Settings → Administration**. An applicant can check their own request
status and enters Alice after the Owner approves it.
The Owner can revoke a member’s access under **Settings → Administration → Members**. That
ends their web, Desktop and CLI sessions and keeps their prior work and activity history.

Verified members can add passkeys under **Settings → Devices & Sessions** in a browser. Passkeys
are tied to the server's public hostname. A member with a registered passkey can sign in when
verification email delivery is unavailable.

On an existing installation, the Owner signs in with the old account and opens
**Settings → General → Update sign-in method**. Confirm the current password, verify the email
and create a passkey before opening enrollment. Other existing members can migrate individually
from the same settings page. A successful migration preserves the account ID and history,
ends its old sessions, and turns off password sign-in for that account.

### Owner sign-in and trusted browsers

The Sign in page leads with **Sign in with a passkey**; **Use an email code instead** stays available.

- **New browser:** after the passkey, the same card continues to **Confirm your email — Step 2 of 2**.
  Alice sends a code to the Owner’s stored address (shown masked, for example `o•••@example.com`).
  Entering it signs the Owner in and makes this browser a trusted browser.
- **Trusted browser:** a passkey alone signs the Owner in. No email is sent, so this also works while
  email delivery is down. Trust belongs to the Owner account and the browser, not to one passkey: a
  synced passkey on another device still asks for an email code there once.
- **Sign out** keeps the browser trusted. **Sign out and forget this browser** (account menu, Owner
  only) also removes the trust, so the next sign-in there needs email + passkey.
- **Settings → Devices & Sessions → Trusted browsers** lists each trusted browser (browser and
  system, when it was trusted, last used, and **This browser**). **Remove** asks for confirmation and
  takes effect at once: sessions on that browser end at their next request. Removing this browser
  signs you out and forgets it. Removals appear in activity.
- Trust is stored server-side as a hash of a random value in an HttpOnly cookie. It has no time
  limit while in use; a browser unused for 400 days forgets it (the browser’s cookie limit), and
  clearing site data or using a private window counts as a new browser. A trust cookie copied to
  another server or account does not skip the email step.
- Alice removes **all** of the Owner’s trusted browsers and their sessions when Owner recovery
  completes and when the Owner’s email address is changed. An expired or abandoned recovery keeps
  them. The Owner cannot remove their last passkey, so recovery is the only way to lose every
  passkey.
- Approving Alice Desktop or the CLI still needs an email code and a passkey for each request, even
  from a trusted browser (see [device-auth.md](device-auth.md)).

**Troubleshooting: “My passkey works but I am asked for an email code.”** This browser is not
trusted yet or no longer: it is new, its site data was cleared, it was unused for 400 days, it was
removed under **Trusted browsers** or with **Sign out and forget this browser**, or Owner recovery or
an email change cleared all trust. Complete the email step once to trust it again. If the code does
not arrive, the email step shows a retry message; a browser that is still trusted can sign in with
the passkey meanwhile.

### Recover Owner access

If every Owner passkey is lost, stop the server and run `alice-server owner-recovery` using the
same environment and data directory. The command reports the location of a private token file.
Restart the server, open `/owner-recovery` on its HTTPS domain (**Recover Owner access** on the
Sign in page), and enter the token within 30 minutes. The code goes to the existing Owner email.
After you verify it and create a replacement passkey, Alice revokes the old passkeys, every session
and every trusted browser. Sign in again with the new passkey and confirm your email once more.

To cancel an unfinished recovery, stop the server and run `alice-server owner-recovery --cancel`.
Email delivery must be available to complete recovery.

In Compose, use the same data volume for the command and for the restarted server:

```bash
docker compose stop alice
docker compose run --rm alice alice-server owner-recovery
docker compose start alice
```

Have the operator read the token file from the server and deliver it to the Owner privately.
Store an independent backup passkey under **Settings → Devices & Sessions** so the Owner can
replace a lost primary passkey without taking the server offline.

`compose.yaml` also reads these from `.env`:

| Variable | Default | Notes |
|---|---|---|
| `ALICE_VERSION` | the release it came with | Server image tag; change it to upgrade or roll back. |
| `ALICE_BIND` / `ALICE_HTTP_PORT` | `127.0.0.1` / `8080` | Host address and port for Alice itself. |
| `ALICE_DOMAIN` | — | Domain for the `https` profile (Caddy). |
| `ALICE_HTTPS_PORT` / `ALICE_HTTPS_REDIRECT_PORT` | `443` / `80` | Host ports Caddy publishes. Keep the defaults for Let's Encrypt. |
| `ALICE_GITLAB_URL` / `ALICE_GITLAB_TOKEN_SPEC` | — | Passed to Alice for [Product Spec from GitLab](#product-spec-from-gitlab); leave both empty to turn it off. |

Compose passes only the variables listed in `compose.yaml` into the container. To use another credential
name, such as `ALICE_GITLAB_TOKEN_DOCS`, add it to `services.alice.environment` in a `compose.override.yaml`
(for example `ALICE_GITLAB_TOKEN_DOCS: ${ALICE_GITLAB_TOKEN_DOCS:-}`) and keep its value in `.env`.

## Server image

Releases publish `ghcr.io/kamolpopkk/alice` for `linux/amd64` and `linux/arm64`:

| Tag | Meaning |
|---|---|
| `:<version>` (e.g. `:0.2.0`) | That release. Pushed when the release is tagged; never changes afterwards. |
| `:latest` | The latest *published* release. Moves only when a release is published. |

`compose.yaml` runs `ghcr.io/kamolpopkk/alice:${ALICE_VERSION}`, so the version in `.env` decides what
runs. You need only `compose.yaml` and `.env`; no checkout. To build the image yourself from a checkout
instead, run `docker compose build` (or `docker compose up -d --build`).

## HTTPS

Desktop and the CLI sign in by opening `ALICE_PUBLIC_URL` in a browser, so a team server needs a trusted
`https://` address.

### Automatic HTTPS (bundled Caddy)

`compose.yaml` includes an optional Caddy proxy in the `https` profile. It gets and renews a Let's Encrypt
certificate on its own.

1. Point your domain's DNS at this host, and open ports **80** and **443** (TCP, and UDP 443 for HTTP/3).
2. In `.env`:

   ```bash
   ALICE_DOMAIN=alice.example.com
   ALICE_PUBLIC_URL=https://alice.example.com
   ALICE_TRUST_PROXY=true
   ```

3. Start both services:

   ```bash
   docker compose --profile https up -d
   docker compose logs -f caddy      # watch the certificate being issued
   ```

Certificates live in the `caddy-data` volume. Alice itself stays bound to `127.0.0.1`; only Caddy is
reachable from outside. Without `ALICE_DOMAIN` the proxy refuses to start and says so. Always pass
`--profile https` to later `up`, `pull` and `down` commands too.

### Your own reverse proxy

Skip the profile and point your proxy at `127.0.0.1:8080` (`ALICE_BIND`/`ALICE_HTTP_PORT` in `.env`).
Alice needs:

- `ALICE_PUBLIC_URL=https://<your domain>` and `ALICE_TRUST_PROXY=true`;
- `X-Forwarded-For`, `X-Forwarded-Proto` and `Host` passed through;
- **no buffering** of `text/event-stream` responses (live updates) and long read timeouts for them;
- request bodies up to 2 MiB.

nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;          # live updates
    proxy_read_timeout 1h;
    client_max_body_size 2m;
}
```

## Health

| Endpoint | Meaning |
|---|---|
| `GET /livez` | Process is up. |
| `GET /readyz` | `200 {"status":"ready","schemaVersion":N}` when SQLite answers and every migration is applied; `503` otherwise. |

The Docker image's `HEALTHCHECK` uses `/readyz`.

## Backup

```bash
docker compose exec alice alice-server backup                     # -> /data/backups/alice-<time>/
docker compose exec alice alice-server backup --out /data/backups/before-upgrade
```

Backups are consistent while Alice runs (SQLite online backup API). Each backup directory holds
`alice.db` and `manifest.json` (app/schema version, SHA-256, row counts). Copy backup directories
off the host, e.g. `docker compose cp alice:/data/backups ./alice-backups`.

Backups contain every table, including private Task Pads (`pads`, `pad_blocks` and their private search
index). Treat backup files as installation-sensitive data: they hold personal notes that the application
shows only to their owner.

## Restore

Restore only into a stopped installation:

```bash
docker compose stop alice
docker compose run --rm alice alice-server restore --from /data/backups/alice-<time> --replace-existing
docker compose start alice
curl -fsS http://127.0.0.1:8080/readyz
```

Restore verifies the manifest checksum, schema compatibility and SQLite integrity *before* touching
anything. A corrupted/modified backup, a backup from a newer Alice, or a running server leaves the
target unchanged and prints what to do. The previous database is moved to
`/data/pre-restore-<time>/`, never deleted. Older backups are migrated to the current schema during
restore.

## Command surface

Server lifecycle and database operations belong to `alice-server`:

| Command | Purpose |
|---|---|
| `alice-server serve` | Run the web, Client API and MCP server |
| `alice-server migrate` | Apply pending migrations and exit |
| `alice-server owner-recovery [--cancel]` | Open or cancel Owner recovery from the stopped server |
| `alice-server version [--json]` | Server version, Client API range, MCP contract and schema version |
| `alice-server backup` / `restore` / `export` / `purge` | See the sections below |

**Compatibility period.** `alice serve`, `alice migrate`, `alice backup`, `alice restore`, `alice export` and
`alice purge` (and `node dist/cli.js …`) still work in 0.2.x and 0.3.x. They forward unchanged to
`alice-server` and print a deprecation notice on stderr. **They will be removed in Alice 0.4.0.** Update
scripts, cron jobs and runbooks to `alice-server`. In the Docker image, both commands are on `PATH`.

## Upgrade

1. `docker compose exec alice alice-server backup --out /data/backups/before-<version>`
2. Set `ALICE_VERSION=<new version>` in `.env`, then `docker compose pull && docker compose up -d`.
   From a checkout that builds its own image: `git pull`, then `docker compose up -d --build`.
3. The new server applies pending migrations at startup (each migration is transactional and
   checksummed) and `/readyz` reports the new `schemaVersion`.

**0.1 → 0.2.** This upgrade applies migrations 9 and 10:

- the resumable client event feed and idempotency records;
- device authorizations and Desktop/CLI sessions.

Nothing else changes for existing users:
- web sessions stay valid;
- agent tokens, MCP clients (remote and stdio), installed skills, backups and exports keep working.

The web dashboard now uses `/client/v1`. The old `/api` routes still answer and carry a `Deprecation`
header naming their replacement (see [client-api.md](client-api.md#compatibility-and-deprecation-policy)).
To let people use Alice Desktop and the CLI, make sure `ALICE_PUBLIC_URL` is the `https://` origin people
open, so that device approval links work.

**Document knowledge rollout.** Migrations 16 and 17 add lifecycle metadata, tags/keywords, typed
document relations and rebuild the FTS index. Existing documents retain bodies, revisions and
Task/Project links; they start `unreviewed` with empty metadata. Alice makes and verifies a
pre-migration backup before opening a Local workspace. Server operators should take the explicit backup
in step 1. A failed migration is transactional and can be retried; do not run an older build against the
newer schema.

**Authentication rollout.** Back up and rehearse restore on a stopped disposable instance before
opening enrollment. Use a stable HTTPS hostname and configure SMTP before attempting Owner
migration. Confirm the Owner can receive a code and complete a fresh sign-in with their passkey. Existing
Owner sessions keep working after the upgrade; no browser is trusted until the Owner’s next
email + passkey sign-in, after which that browser needs only the passkey.
Then test a new member invitation or access request and the account migration path. If SMTP is
failing, members with an existing passkey can continue to sign in, and so can the Owner on a
trusted browser. New applicants, and the Owner on a browser that is not trusted, must wait until
email delivery is restored.

Set `ALICE_PAUSE_ACCOUNT_ENROLLMENT=true` and restart to pause new admissions and account migration
while investigating an issue. Existing accounts continue to use their current sign-in methods.

## Rollback

For authentication rollout issues, pause enrollment first and fix forward on the current schema.
Restoring a pre-upgrade backup returns the database to that snapshot. Assess any work written
after the snapshot before choosing a restore.

Migrations are forward-only. To roll back, set `ALICE_VERSION` back to the previous version and restore
the backup taken in step 1 of the upgrade:

```bash
docker compose stop alice
docker compose run --rm alice alice-server restore --from /data/backups/before-<version> --replace-existing
docker compose up -d
```

A newer database is refused by an older build (`schema vN is newer than this build`), so you cannot
accidentally run old code against upgraded data.

**Rolling back 0.2 → 0.1.** After restoring the pre-upgrade backup, Desktop and CLI sessions no longer
exist, because 0.1 has no Client API. Desktop and the CLI report the server as incompatible: Client API
missing. Web users are unaffected, apart from signing in again if their session was created after the
backup. Desktop and CLI users sign in again once you upgrade back.

## Export

```bash
docker compose exec alice alice-server export --out /data/exports/$(date +%F)
```

Produces `workspace.json` using `alice-export` format v5 (all entities: actors, projects with their
Default workflow, project members, milestones, tasks with the workflow version each follows,
relationships, comments, document lifecycle metadata, tags, keywords, reviews, typed relations,
revisions, links, knowledge topics, workflow templates with their published versions and publishers,
workflow runs with steps and who last held each step, approval decisions and linked spec revisions,
Product Spec links and readers, and activity) and Markdown files under `documents/` and `tasks/` named
`<slug>--<id>.md` with JSON front matter. Passwords, sessions and token hashes are never exported. A Product Spec link keeps only the
credential's name (for example `spec`); the GitLab token stays in the server's environment.

Private Task Pads are not part of the workspace export. Each human exports their own Pads from the Web
dashboard (Task Pads → Export) or `GET /client/v1/pads/export`; tasks created from Pads are ordinary tasks and
are included here.

## Maintenance purge

Normal use never deletes data permanently. Old content can be removed only by the operator:

```bash
alice-server purge --before 2025-01-01 --revisions --archived --activity       # dry run: prints exact effects + a code
alice-server purge --before 2025-01-01 --revisions --archived --activity --execute --confirm <code>
```

- `--revisions`: superseded document revisions created before the cutoff (current revision kept).
- `--archived`: tasks, documents and empty projects archived before the cutoff, with their comments
  and links. Archived tasks that belong to a workflow run, and archived projects that still contain tasks
  or workflow templates, are skipped. Task blocks in Task Pads that point at a purged task are removed,
  and Pad defaults that point at a purged project are cleared.
- `--activity`: activity events before the cutoff.

The confirmation code is a hash of the plan; if anything changed since the dry run, execution is
refused. The `Untitled` system project is never purged. The purge itself is recorded as a
`maintenance.purged` activity event attributed to the owner.

## Secrets

Configure secrets (`ALICE_BOOTSTRAP_TOKEN`, `ALICE_GITLAB_TOKEN_*`) through `.env` or your orchestrator, never in committed
files. Logs redact authorization headers, cookies, CSRF tokens and invite tokens.

## Product Spec from GitLab

Projects can show a spec folder from one GitLab host, read-only.

1. Create a GitLab token that can only read: a project or group access token, or a personal access token of
   a reader account, with the `read_api` scope (add `read_repository` if you like). Do not give it `api`,
   `write_repository` or any other write scope: Alice refuses to connect or read with such a token.
2. Set `ALICE_GITLAB_URL` and `ALICE_GITLAB_TOKEN_<NAME>` (for example `ALICE_GITLAB_TOKEN_SPEC`) in the
   server's environment and restart. Several tokens can be configured under different names. With Compose,
   put both in `.env` (`chmod 600 .env`) and run `docker compose up -d`; `compose.yaml` passes
   `ALICE_GITLAB_TOKEN_SPEC` through, and other names need a `compose.override.yaml` (see above).
3. In the project's Spec tab, the owner picks the GitLab project, folder, branch and credential name and
   chooses who may read.

The database stores only the credential name. Rotate a token by changing the environment variable and
restarting; bindings keep working under the same name. Alice checks the token's scopes again at least once a
minute while it is used, and sends only `GET` requests to GitLab.

## Project knowledge preparation and recovery

Knowledge source tables are authoritative; inline-link tables are rebuildable projections. Remote
prepares before listen/readyz; Local prepares before publishing its locator. Failed/interrupted
preparation is visible and resumes on restart without changing source bodies/history/review. Verified
SQLite backups count and preserve all four new tables. Portable export (v3 and later) includes authoritative
knowledgeTopics/knowledgeTopicDocuments, not derived edge/state authority. It is not a new importer.
Old binaries reject newer schemas. Downgrade requires restoring a verified pre-upgrade backup and
reverts subsequent writes; preserve the upgraded copy. See [Project knowledge](project-knowledge.md).
