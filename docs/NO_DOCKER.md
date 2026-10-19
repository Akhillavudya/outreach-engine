# Outreach_AI without Docker Desktop

Updated 2 October 2026.

Validation: type checking passed; 831 unit tests passed across 57 files; lint
reported no errors (one existing React warning); the production build passed
with a dummy database URL after allowing Google Fonts downloads. Integration
tests were not run because no isolated development/test database is configured.

## Daily use

Open https://app.byfrontage.com. Its server uses Neon PostgreSQL for leads,
campaigns, authentication, messages and the job queue. Browser local storage
cannot replace this shared server database or run the worker when the browser
is closed. No local development server or local database is needed for daily use.

The production settings and existing encryption/authentication keys were preserved.
No local data was imported over Neon, no production schema changes were applied,
and no worker was started as part of removing the local Docker dependency.

## Observed status

At approximately 07:44 UTC on 2 October:

- The configured Neon database contained 33 leads and 11 campaigns.
- The live `/api/health` endpoint reported database, queue and mailboxes up.
- The worker was down, with its most recent heartbeat at
  `2026-09-18T21:37:36.514Z`. That record identified a local worker, not Fly.
- The former local database on localhost:5433 refused connections. Its contents
  could not be checked or backed up.

These observations establish that the website can reach cloud storage while
the local database is unavailable. They do not prove Vercel's exact database
identity or that hosted campaign processing works. Check Vercel's database
endpoint against the intended Neon project in the dashboards.

## Final Docker inspection (2 October, after Docker was restarted)

The earlier inaccessible local database is now backed up outside Docker:

- `backups/docker-outreach-2026-10-02.dump`: 3,233,915 bytes;
  SHA256 `0D25C287B1EB12DDFBD10F336034D754B080EFEF7BD924492AFC08CC5BE32A22`.
- `backups/docker-outreach-test-2026-10-02.dump`: separate test database backup.
- Main archive fully decoded with native `pg_restore --file=NUL`, exit 0.
  This checks archive readability, not a full database restore. Keep a protected
  second copy before removing Docker data.

Local public tables contained 40,293 rows (40,254 audit records), one lead and
one campaign. Neon contained 33 leads and 11 campaigns. A read-only full-row
hash comparison found differences in every populated local public table;
these are not identical copies. Differences can include changed versions of
the same record, not necessarily unique business records. No data was merged
into Neon. The old local data is preserved in the dump for later recovery.
The test database contained one metrics_rollups row; the maintenance `postgres`
database had no user tables.

**Do not treat this as clearance to remove all Docker data.** Other projects
were found and have not been backed up or migrated by this change:

- Running `outreach-cockpit` belongs to `leadgenerator`, binds the Windows
  `New systems/Lead Generator` folder to `/app`, and serves port 8000.
  Removing Docker stops this instance. Its bind-mounted files are on Windows,
  but container-only state and a Docker-free launch have not been checked.
- Nova: PostgreSQL volume `aivoiceagent_nova-pgdata` and an anonymous Redis volume.
- RAG SaaS: `multi-tenantragsaas_postgres_data`,
  `multi-tenantragsaas_redis_data`, `multi-tenantragsaas_qdrant_data`.
- Stopped `backend` (verdex-backend) and `frontend` containers also exist.

No containers or volumes were stopped, removed or modified during this audit.
Confirm whether those projects should be preserved before uninstalling Docker.

## Database commands

```powershell
npm run db:check:prod
npm run db:backup:prod
```

Both explicitly load `.env.production.local`. Backup prefers `DIRECT_DATABASE_URL`
and refuses a pooled Neon endpoint. Native tools are found via `PG_DUMP` /
`PG_RESTORE`, `PG_BIN`, PATH, or Windows PostgreSQL installations. There is no
Docker fallback or rewriting of the database host. Native PostgreSQL **client
tools** are sufficient for backing up Neon; no local PostgreSQL server is needed.

The backup created during this change is:

- File: `backups/neondb-2026-10-02T07-47-38.dump`
- Size: 402,747 bytes
- SHA256: `55261712ABF3B93991F4A839C64169716B2DC04F745DB9E30F8967B817B106CF`
- Archive listing: `backups/neondb-2026-10-02T07-47-38.contents.txt`

The dump completed and its listing includes the public data, extensions and
`pgboss` schema. The listing is not a full restore test. Keep a protected second
copy. To test recovery, use an isolated destination and the explicit native
restore procedure in `../dockerDB_NeonDB.md`, sections 3–5. Do not connect a
worker to a restored production copy, which contains real tokens and queued jobs.

`db:restore` still requires a scratch `--target` and drops/recreates that named
database on the configured maintenance host. It now fails on any restore error.
There is deliberately no `db:restore:prod` shortcut.

## Optional localhost development

Local Docker development has been retired. The old database URL in `.env.local`
is disabled. Existing non-database settings are preserved.

1. Create a separate **empty** Neon development database or native PostgreSQL
   database. Native PostgreSQL 18 is already installed on this PC; use its
   administrator credentials in pgAdmin to create the database and role.
2. Set `.env.local`'s `DATABASE_URL` and, for Neon, `DIRECT_DATABASE_URL`.
   Never copy the production URLs into this file. Native PostgreSQL usually
   listens on 5432; confirm the actual port and credentials.
3. Run `npm run db:check`, then `npm run db:migrate`, then `npm run dev`.
4. For integration tests create another empty database and set
   `TEST_DATABASE_URL` in `.env.test.local`; run `npm run test:integration`.
   Test setup applies migrations and deletes test data.

`npm run test` needs no database. No local service is started or stopped by npm.
The removed Compose configuration can be recovered from Git if old local data
needs recovery before Docker Desktop is uninstalled. No volume was removed.

## Hosted worker remains to be repaired

The configured Fly app is `outreach-worker`. Fly CLI was not available on PATH
during this change and hosted account access was not established. Inspect the
app in Fly's dashboard, confirm its existing secrets match Vercel/Neon, and
inspect its stopped/failed machine and logs. Review queued campaigns before
resuming: starting a worker can process real mail.

For an authorized deployment, the reviewed repository can be built remotely:

```powershell
fly deploy --remote-only -a outreach-worker
```

Keep `Dockerfile.worker`, `.dockerignore`, and `fly.toml`: Fly uses them in the
cloud. [Fly documents remote builds](https://fly.io/blog/persistent-storage-and-fast-remote-builds/)
without a local Docker daemon. GitHub CI's PostgreSQL containers likewise run on
GitHub. Removing those cloud containers is not required to uninstall Docker Desktop.

After repair, `/api/health` must show a fresh worker heartbeat. Verify normal
scheduled processing while this PC is off. Before uninstalling Docker, separately
preserve any unique local data and finish migration of other projects such as
LeadGenerator. This change does not migrate those projects or delete Docker data.
