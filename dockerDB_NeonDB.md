# Outreach_AI: use the live Neon setup without Docker Desktop

## Implementation update — 2 October 2026

The current instructions are in [docs/NO_DOCKER.md](docs/NO_DOCKER.md).
The September guide below is retained as historical migration/recovery context;
its Docker startup commands and comments about the old helper scripts are
superseded. The Compose file and `db:up` / `db:down` scripts have been removed.

- The configured Neon database was reached successfully: 33 leads, 11 campaigns.
- The live health endpoint reported database/queue/mailboxes up, worker down.
  Its latest heartbeat was 18 September 2026; hosted scheduling needs repair.
- A native-tool Neon backup was created at
  `backups/neondb-2026-10-02T07-47-38.dump` (402,747 bytes), and its archive
  listing was read successfully. An isolated full restore has not been run.
- Use `npm run db:backup:prod` for Neon. Tools now preserve the configured
  destination and never fall back to Docker.
- Local Docker development is retired: `.env.local` has no active database
  URL. Configure a separate development database before starting localhost.
- Local Docker data was unavailable (connection refused), so unique local
  records have not been backed up. No volumes or database records were deleted.
- Docker Desktop has not been uninstalled. Fly's remote image build and GitHub
  CI's hosted PostgreSQL containers remain; neither runs on this PC.

---

## Historical guide (26 September; see update above before using commands)

Prepared 26 September 2026. This is a guide for later implementation. Creating this file does not back up, migrate, deploy, stop, or delete anything.

## 1. Understand the destination

You use **https://app.byfrontage.com** for your real leads and campaigns. Repository configuration describes this setup:

| Component | Configured location | Needs Docker Desktop on your PC? |
| --- | --- | --- |
| Production website | Vercel | No |
| Production database | Neon | No |
| Background worker | Fly.io, app `outreach-worker` | No, if the hosted worker is actually running |
| Local development database | Docker, `outreach-postgres`, localhost:5433 | Yes, until replaced or retired |

The deployed settings still need verification. Local `.env.production.local` is evidence of intended configuration, not proof of what Vercel and Fly currently use.

**The objective is independence from Docker Desktop on this PC.** Fly still uses a container image in the cloud. Keep `Dockerfile.worker` and `fly.toml`; Fly can build remotely without local Docker. Removing all container technology from the hosting architecture is a different project and is unnecessary for uninstalling Docker Desktop.

There is normally no Docker-to-Neon data migration needed for your existing live website. Do not overwrite Neon with the local Docker database. The two databases may have different records.

Work through one phase at a time. Keep Docker available as a fallback until verification finishes. Other projects, especially Lead Generator, need their own migration before uninstalling Docker globally.

## 2. Confirm which cloud database contains your real data

1. Sign into `app.byfrontage.com`. Record several known lead names, campaign names, campaign states, and recent activity. Note the date/time and totals where shown. Keep this record private.
2. In Vercel, open the project serving that domain. Check its **Production** environment settings and the active production deployment.
3. Confirm its `DATABASE_URL` points to Neon. Note the project/branch/database and endpoint privately; do not paste passwords into this guide.
4. In Neon Console, identify that exact project, branch, and database. Confirm recognizable leads and campaigns in its Tables view or SQL editor.
5. Confirm `.env.production.local` corresponds to that same live database and has the current `DIRECT_DATABASE_URL`. Get the direct, non-pooled connection from Neon Console if needed; retain its TLS options. Do not use a URL for another branch just because the database name matches.
6. Preserve current `ENCRYPTION_KEY`, `AUTH_SECRET`, `UNSUBSCRIBE_SECRET`, OAuth credentials, and other required secrets. The production app and worker must use compatible existing secrets. Do not generate replacement keys during this work.

If these do not match, stop and resolve the source before backing up. A successful dump of the wrong database does not protect your real leads.

## 3. Prepare a private backup folder

Open a fresh PowerShell window. Run blocks in order, in this same window. If a block reports an error, stop rather than continuing.

```powershell
Set-Location "C:\Users\91888\OneDrive\Desktop\New systems\Outreach_AI"
$ErrorActionPreference = "Stop"
$pgBin = "C:\Program Files\PostgreSQL\18\bin"
foreach ($pgTool in @("pg_dump.exe", "pg_restore.exe", "psql.exe", "createdb.exe")) {
    if (-not (Test-Path -LiteralPath (Join-Path $pgBin $pgTool))) {
        throw "Missing PostgreSQL tool: $pgTool"
    }
}
node --version
if ($LASTEXITCODE -ne 0) { throw "Node.js is required for reading the environment file." }
& "$pgBin\pg_dump.exe" --version
if ($LASTEXITCODE -ne 0) { throw "pg_dump is not working." }

$backupStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupFolder = Join-Path (Get-Location) "backups\neon-before-docker-removal-$backupStamp"
New-Item -ItemType Directory -Path $backupFolder | Out-Null
foreach ($settingsFile in @(".env", ".env.local", ".env.production.local")) {
    if (Test-Path -LiteralPath $settingsFile) {
        Copy-Item -LiteralPath $settingsFile -Destination $backupFolder
    }
}
Write-Host "Backup folder: $backupFolder"
```

PostgreSQL 18 and its native tools were found on this PC during inspection. The dump client must support the source server version; stop on a version mismatch and install matching or newer client tools before retrying.

The folder contains private credentials and, shortly, real lead data. `backups/` is already ignored by Git. Store a second protected copy on a separate drive or private encrypted backup location. Do not attach it to a public issue. A database dump does not contain your Vercel/Fly settings, provider accounts, or files stored outside PostgreSQL; preserve those separately if used.

## 4. Back up the real Neon database using native Windows tools

Do **not** use bare `npm run db:backup` for this operation: the existing command normally loads `.env.local`, which currently points at Docker. Also avoid its automatic Docker tool fallback: `scripts/pg.ts` rewrites the host to the local container when that fallback is selected.

The following explicitly reads `.env.production.local`, requires a direct Neon endpoint, and uses native `pg_dump`. It captures credentials into variables without printing them.

```powershell
$neonJson = @'
const fs = require("node:fs");
const dotenv = require("dotenv");
const env = dotenv.parse(fs.readFileSync(".env.production.local"));
if (!env.DIRECT_DATABASE_URL) throw new Error("DIRECT_DATABASE_URL is missing");
const u = new URL(env.DIRECT_DATABASE_URL);
if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("Not a PostgreSQL URL");
if (!u.hostname.endsWith(".neon.tech") || u.hostname.includes("-pooler")) {
  throw new Error("Expected the direct Neon endpoint; verify in Neon Console");
}
console.log(JSON.stringify({
  host: u.hostname, port: u.port || "5432",
  database: decodeURIComponent(u.pathname.slice(1)),
  user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
  sslmode: u.searchParams.get("sslmode") || "require",
  channelBinding: u.searchParams.get("channel_binding") || "prefer"
}));
'@ | node
if ($LASTEXITCODE -ne 0) { throw "Cannot read the production Neon connection." }
$neonSettings = $neonJson | ConvertFrom-Json
if ($neonSettings.sslmode -notin @("require", "verify-ca", "verify-full")) {
    throw "Expected a TLS-protected Neon connection. Check its connection string."
}

$env:PGHOST = $neonSettings.host
$env:PGPORT = $neonSettings.port
$env:PGDATABASE = $neonSettings.database
$env:PGUSER = $neonSettings.user
$env:PGPASSWORD = $neonSettings.password
$env:PGSSLMODE = $neonSettings.sslmode
$env:PGCHANNELBINDING = $neonSettings.channelBinding
$env:PGCONNECT_TIMEOUT = "30"
Remove-Item Env:PGSERVICE -ErrorAction SilentlyContinue
Remove-Item Env:PGOPTIONS -ErrorAction SilentlyContinue

Write-Host "Source host: $env:PGHOST"
Write-Host "Source database: $env:PGDATABASE"
& "$pgBin\psql.exe" -X -w -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, version();"
if ($LASTEXITCODE -ne 0) { throw "Cannot connect to the source Neon database." }
```

Check that the printed host/database is the production source confirmed in Step 2. Then:

```powershell
$dumpFile = Join-Path $backupFolder "neon-production.dump"
& "$pgBin\pg_dump.exe" -w --format=custom --no-owner --no-acl --file $dumpFile
if ($LASTEXITCODE -ne 0) { throw "Backup failed. Do not treat the partial file as usable." }
if ((Get-Item -LiteralPath $dumpFile).Length -eq 0) { throw "Backup file is empty." }

& "$pgBin\pg_restore.exe" --list --file "$backupFolder\archive-contents.txt" $dumpFile
if ($LASTEXITCODE -ne 0) { throw "Cannot read the backup archive." }
Get-Item -LiteralPath $dumpFile | Select-Object FullName, Length, LastWriteTime
Get-FileHash -LiteralPath $dumpFile -Algorithm SHA256 |
    Format-List | Out-File "$backupFolder\backup-sha256.txt"
```

This dumps the database, including application tables, schema, sequences, and queue data accessible to the database role. There is no `--schema` or `--table` filter that would intentionally omit campaign-related tables. Ownership and grants are not preserved by this procedure; recovery must configure suitable roles separately.

The live app can remain running during the dump. PostgreSQL takes a consistent snapshot; activity after that snapshot is not included. Archive listing and a nonzero size are preliminary checks, not a substitute for restoring the file.

### Record source row counts

```powershell
$countsSql = @'
SELECT format('SELECT %L AS table_name, count(*) AS row_count FROM %I.%I;', schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  AND schemaname NOT LIKE 'pg_toast%'
ORDER BY schemaname, tablename;
\gexec
'@
$countsSql | Set-Content -LiteralPath "$backupFolder\counts.sql" -Encoding UTF8
& "$pgBin\psql.exe" -X -w -v ON_ERROR_STOP=1 -A -t -f "$backupFolder\counts.sql" -o "$backupFolder\source-counts.txt"
if ($LASTEXITCODE -ne 0) { throw "Source row count collection failed." }
```

These counts are collected after the dump, so changing tables can legitimately differ from the restored snapshot. Worker heartbeats and job tables are especially likely to change. Exact count comparison requires a coordinated write-free window; do not shut down production just to obtain one without planning its effect on campaigns.

Clear the source credentials before the local restore:

```powershell
foreach ($pgEnvName in @("PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSSLMODE", "PGCHANNELBINDING", "PGCONNECT_TIMEOUT")) {
    Remove-Item "Env:$pgEnvName" -ErrorAction SilentlyContinue
}
$neonJson = $null
$neonSettings = $null
```

**Checkpoint:** you now have a production dump, archive listing, settings copies, checksum, and source counts. Copy the backup folder to your second protected location. Nothing has been migrated or stopped.

## 5. Test restoring into a separate native Windows database

Use the installed PostgreSQL service only as a restore-test destination. Production stays on Neon. Do not point an app or worker at the restored copy: it contains real credentials and queued campaign jobs.

1. Open Windows Services or run `Get-Service postgresql*`. Confirm the native service is running.
2. Confirm its port in pgAdmin or its configuration. The commands below assume **127.0.0.1:5432**, user **postgres**. Change `$localPgPort` if its actual port differs. Docker's 5433 is not this destination.
3. Use the native PostgreSQL administrator password when prompted. If unknown, stop and resolve access; do not reinstall over existing data or weaken authentication.

In the same PowerShell window:

```powershell
$localPgPort = "5432"
& "$pgBin\psql.exe" -X -h 127.0.0.1 -p $localPgPort -U postgres -W -d postgres -v ON_ERROR_STOP=1 -c "SELECT current_database(), inet_server_addr(), inet_server_port(), version();"
if ($LASTEXITCODE -ne 0) { throw "Cannot verify the native PostgreSQL server." }
```

Confirm this reports your native server, then create a uniquely named EMPTY database. No existing database will be dropped:

```powershell
$restoreDb = "outreach_neon_verify_" + (Get-Date -Format "yyyyMMdd_HHmmss")
& "$pgBin\createdb.exe" -h 127.0.0.1 -p $localPgPort -U postgres -W --template=template0 $restoreDb
if ($LASTEXITCODE -ne 0) { throw "Cannot create the separate restore-test database." }

& "$pgBin\pg_restore.exe" -h 127.0.0.1 -p $localPgPort -U postgres -W --dbname $restoreDb --no-owner --no-acl --exit-on-error --single-transaction $dumpFile
if ($LASTEXITCODE -ne 0) { throw "Restore failed. Investigate the error before proceeding." }

& "$pgBin\psql.exe" -X -h 127.0.0.1 -p $localPgPort -U postgres -W -d $restoreDb -v ON_ERROR_STOP=1 -A -t -f "$backupFolder\counts.sql" -o "$backupFolder\restored-counts.txt"
if ($LASTEXITCODE -ne 0) { throw "Restored row count collection failed." }

Compare-Object (Get-Content "$backupFolder\source-counts.txt") (Get-Content "$backupFolder\restored-counts.txt")
Write-Host "Restore-test database: $restoreDb"
```

No comparison output means the collected lines match. Investigate differences; account for live changes since the dump. Inspect the restored database in pgAdmin and check known leads, campaigns, campaign membership, message history, suppression records, and recent dates. Count equality alone does not prove every value or application behavior is correct.

`citext` and `pgcrypto` are required by this app. The archive should create its extensions during restore. If an extension is unavailable, install/support it on the isolated destination and repeat into another fresh database. Do not ignore restore errors or restore into production to work around them.

Avoid the existing `npm run db:restore` for this drill: it connects according to loaded environment settings and drops/recreates its named target. The explicit native commands above keep the destination separate and fail on restore errors.

If returning another day, reopen PowerShell in the project and set `$pgBin`, `$backupFolder`, and `$dumpFile` to the actual existing paths before continuing. Do not generate a new empty folder and assume it contains yesterday's backup.

## 6. Verify the production app and background worker

### Website

1. Confirm Vercel's active Production deployment uses the correct Neon database.
2. Keep `AUTH_URL` and the app's public URL configured for `https://app.byfrontage.com`, as applicable to the existing deployment.
3. Open the website and verify the records noted in Step 2.
4. Open `https://app.byfrontage.com/api/health`. Inspect individual database, queue, worker, and mailbox components. A successful page load alone does not prove sending works.

### Worker

1. In Fly's dashboard, locate the real production worker app. The repository names it `outreach-worker`; verify the name before using commands.
2. Confirm its machine is running, its logs show normal activity, and its configuration/secrets use the same Neon branch/database as Vercel. Secret listings may show names/digests rather than values; that alone does not prove database identity.
3. Preserve its existing encryption/signing credentials. The worker uses `pg-boss` queues in PostgreSQL; no local Redis service is required by this setup.
4. Check the website health response for a fresh **worker** heartbeat. Repository code writes one about every 30 seconds and marks it stale after two minutes. `queue: up` only proves queue access, not that jobs are processed.
5. Check that normal mailbox sync and scheduled campaign processing continue. Do not start a duplicate `npm run worker:prod` on this PC as a test: it can process real campaigns.

Optional read-only CLI checks, if Fly CLI is installed and logged into the correct account:

```powershell
fly status -a outreach-worker
fly logs -a outreach-worker
```

Press Ctrl+C to stop following logs; this does not stop the worker.

If the hosted worker is absent or down, fix that before claiming independence from this PC. If it is already healthy, no redeployment is needed. When a future code/config change genuinely requires a deployment, Fly supports remote building:

```powershell
fly deploy --remote-only -a outreach-worker
```

This is a deployment command, not a diagnostic command. Run it only when ready to deploy the reviewed current source and configuration. Keep the worker's Dockerfile: remote building still needs it. Check current hosting plan/usage limits in the provider dashboards; this guide does not promise free hosting.

## 7. Test independence in two stages

### Stage A: stop only Outreach_AI's local Docker database

Finish local development work first. From this exact project folder:

```powershell
Set-Location "C:\Users\91888\OneDrive\Desktop\New systems\Outreach_AI"
docker compose stop postgres
```

This is reversible and preserves the local volume. Localhost development using port 5433 will stop working during the test, which is expected.

Now check the live website, existing records, and health endpoint. Wait at least five minutes and recheck the worker heartbeat and routine activity. Verify an ordinary reversible change in the live UI persists after refreshing, if suitable. Do not launch a campaign solely for testing. If testing email delivery is necessary, use an explicitly selected test campaign and a mailbox you control.

If anything fails, preserve the error and restore the local database with:

```powershell
docker compose start postgres
```

Investigate the actual connection/configuration instead of replacing cloud data.

### Stage B: test with this PC's Docker and local workers off

Only when it will not interrupt Lead Generator or other work:

1. Quit Docker Desktop.
2. Stop any known local Outreach_AI worker terminals/tasks gracefully, after confirming the Fly worker is healthy. Do not kill unrelated Node processes.
3. Open the live website and repeat the checks after at least five minutes.
4. For stronger evidence, shut down this PC and check the website and worker health from another device after five minutes. Inspect routine cloud activity as well.
5. Monitor through a normal scheduled processing period. A green heartbeat is necessary, but does not by itself prove every integration works.

If your live system passes with this PC off, its operation is not relying on this PC's Docker or a local worker. With hosted services healthy, data persists in Neon and cloud scheduling continues while your PC is off.

## 8. Decide what happens to local development

Your daily use can remain simply opening `app.byfrontage.com`. You do not need to run a localhost server or Windows PostgreSQL for that.

If you also want localhost development without Docker later:

1. Use a separate native Windows PostgreSQL database or an isolated Neon development database/branch.
2. Set `.env.local` to that development database, including a compatible direct URL for migration tools.
3. Ensure test databases and integration-test settings remain separate from production.
4. Use test credentials and disable real sending before running a worker against copied data. A Neon branch cloned from production can include real tokens and queued messages; branching alone does not make sending safe.
5. Follow the project's development setup for that separate database. Do not run seeds, `db:push`, resets, or development migrations against production.
6. Replace/remove local `db:up` and `db:down` scripts once the alternate development setup is verified. They currently call Docker.
7. If retaining `scripts/backup.ts` and `scripts/restore.ts`, explicitly configure native tools and the intended environment. Any future helper should fail clearly when native tools are missing rather than silently redirecting a Neon operation into Docker.

This optional development conversion is independent of your live website. Do not copy production URLs into `.env.local` merely to make localhost launch.

## 9. Retire local Docker resources only after verification

Before removing anything, decide whether local Docker contains unique leads or campaigns you want to retain. If so, start its database and take a separately labelled **local** backup using the existing backup script with native `PG_DUMP`, after verifying `.env.local` and any shell `DATABASE_URL` override target localhost:5433. Keep this archive distinct from the Neon production backup. Do not merge it into Neon by restoring over production.

After successful cloud checks, it is fine to leave the Outreach container stopped for several days. No immediate deletion is required.

If you later want to remove just this project's stopped container/network while keeping its volume:

```powershell
Set-Location "C:\Users\91888\OneDrive\Desktop\New systems\Outreach_AI"
docker compose down
```

Do not add `-v`. Do not run volume prune or Docker factory reset as part of this guide. An uninstall can remove local Docker storage, so keep a verified backup of any local data you need outside Docker first.

Uninstall Docker Desktop through Windows Settings only after **all** other projects that need it have migrated. In particular, completing this guide does not convert Lead Generator. Its separate `docker_to_nativeWindow.md` must be implemented and tested first if you still use it.

There is no need to delete `Dockerfile.worker` or `fly.toml`. `docker-compose.yml` can remain as an optional development fallback; its presence alone creates no runtime dependency.

## 10. Recovery and ongoing backups

- If stopping the local container breaks local development, restart it using `docker compose up -d postgres` while Docker is still available.
- If the live website breaks, inspect Vercel, Neon, and Fly health/configuration. Restarting an unrelated local database is not a cloud recovery procedure.
- Never overwrite live Neon with the restore-test database or an old local dump to fix connectivity.
- For genuine production data loss, use a separate recovered database, stop campaign processing during a planned cutover, validate the recovered state, and coordinate both app and worker settings. Reconcile sends after the backup timestamp before resuming to avoid repeat messages. This guide does not perform that recovery.
- Repeat the explicit Neon backup procedure regularly and before meaningful database changes. Keep dated backups and periodically repeat the isolated restore drill.
- Keep the restored test database private and disconnected from workers. Remove it through pgAdmin only after checking the exact test name and confirming that you no longer need it; never select the live database for cleanup.

## Completion checklist

- [ ] Vercel production database/branch confirmed against real records.
- [ ] Current production settings and existing secrets preserved privately.
- [ ] Neon production dump created with native tools and copied to protected storage.
- [ ] Archive restored successfully into an isolated database; important records checked.
- [ ] Fly worker confirmed on the same live Neon database with fresh heartbeats.
- [ ] Live website and normal background work verified with the local Docker database stopped.
- [ ] Live website and worker verified with this PC off.
- [ ] Any unique local Docker data backed up separately.
- [ ] Local development either retired or moved to a separate non-Docker database.
- [ ] Other projects migrated before any Docker Desktop uninstall.

## References

- Repository evidence: `.env.production.local` (private), `docker-compose.yml`, `fly.toml`, `package.json`, `scripts/pg.ts`, `scripts/load-env.ts`, `src/server/worker-health.ts`, `docs/DEPLOY.md`, and `docs/RUNBOOK.md`.
- [Neon's official export guide source](https://github.com/neondatabase/website/blob/main/content/docs/guides/export-neon-postgres-compatible.md): use a direct connection for custom-format exports.
- [PostgreSQL pg_restore documentation](https://www.postgresql.org/docs/18/app-pgrestore.html): archive listing, destination selection, ownership options, and transactional restore.
- [Fly remote build documentation](https://fly.io/docs/blueprints/infra-automation-without-terraform/): remote builds avoid needing Docker on the client machine.

Existing deployment docs include first-deployment instructions such as generating secrets and older hosting assumptions. For this existing production system, preserve its current keys and verify actual provider settings rather than repeating initial setup blindly.
