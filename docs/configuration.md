# Configuration

Settings are environment variables. A `.env` file in the project directory is read at start-up and by the scripts; variables already set in the environment take precedence. Copy `.env.example` to begin.

Booleans must be `true` or `false`.

## Storage and database

Relative paths are resolved from the project directory. The data directory, its subdirectories and the SQLite files are made owner-only. SQLite and MySQL are both supported; switching drivers is done with a backup and restore.

| Variable | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `./data` | Base directory for metadata, objects, temporary files and backups |
| `STORAGE_ROOT` | `DATA_DIR/objects` | Encrypted object blobs |
| `TMP_ROOT` | `DATA_DIR/tmp` | In-progress uploads; must be on the same filesystem as STORAGE_ROOT |
| `BACKUP_DIR` | `DATA_DIR/backups` | Default destination for backups, including pre-update backups |
| `DB_DRIVER` | `sqlite` | Metadata database: sqlite or mysql |
| `DB_PATH` | `DATA_DIR/metadata.db` | SQLite database file |
| `MYSQL_HOST` | `localhost` | MySQL server host |
| `MYSQL_PORT` | `3306` | MySQL server port |
| `MYSQL_USER` | `object_storage` | MySQL user |
| `MYSQL_PASSWORD` | (empty) | MySQL password |
| `MYSQL_DATABASE` | `object_storage` | MySQL database; must already exist |
| `MYSQL_CONNECTION_LIMIT` | `10` | MySQL connection pool size |

## Encryption

Encryption at rest is always on. Generate a key with `node scripts/generate-master-key.js`. Keep a copy away from the server and its backups: without it nothing can be recovered.

| Variable | Default | Meaning |
|---|---|---|
| `ENCRYPTION_MASTER_KEY` | (empty) | Required. 32 random bytes as base64 or 64 hex characters |
| `ENCRYPTION_MASTER_KEY_PREVIOUS` | (empty) | The old master key, set only while rotating keys |

## Network and TLS

By default the API and console require HTTPS. Either set both `TLS_CERT_FILE` and `TLS_KEY_FILE` (TLS 1.2 or newer is terminated here), or leave both empty and put a proxy listed in `TRUSTED_PROXIES` in front. Without native TLS, requests that do not come from a trusted proxy with `X-Forwarded-Proto: https` are refused (health checks excepted). `X-Forwarded-*` headers are ignored when TLS is native.

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `0.0.0.0` | Address the API listeners bind to |
| `PORT` | `8080` | Main API port |
| `CONSOLE_HOST` | `127.0.0.1` | Address the console binds to |
| `CONSOLE_PORT` | `8081` | Console and admin API port |
| `CONSOLE_PATH` | (empty) | For example /admin: serve the console under this path on PORT instead of on CONSOLE_PORT |
| `HTTP_PORT` | `8082` | Plain-HTTP API port, used only when ALLOW_HTTP=true |
| `ALLOW_HTTP` | `false` | Open the plain-HTTP API port for applications that allow it |
| `REQUIRE_HTTPS` | `true` | Set false (development and UAT only) to serve the API and console over plain HTTP without a certificate |
| `TLS_CERT_FILE` | (empty) | PEM certificate chain; with TLS_KEY_FILE the service terminates TLS itself |
| `TLS_KEY_FILE` | (empty) | PEM private key |
| `TRUSTED_PROXIES` | `127.0.0.1/32,::1/128` | Without native TLS: proxies whose X-Forwarded-* headers are believed |
| `PUBLIC_BASE_URL` | `<derived>` | Public URL of the API, used in presigned links and samples |
| `PUBLIC_HTTP_URL` | `<derived>` | Public URL of the plain-HTTP API port |
| `CONSOLE_PUBLIC_URL` | (empty) | Public URL of the console; when set, other origins are rejected |

## API behaviour and limits

Per-tenant and per-application quotas and rate limits are set in the console. Rate limits are held in memory, per process.

| Variable | Default | Meaning |
|---|---|---|
| `AUTH_METHODS` | `hmac,bearer` | Access-key authentication methods that are switched on |
| `CLOCK_SKEW_SECONDS` | `300` | Allowed difference between client and server time for signed requests |
| `PRESIGN_MAX_SECONDS` | `604800` | Longest lifetime of a presigned link |
| `ALLOW_PUBLIC_LINKS` | `false` | Allow public links: URLs that download one file without a key, with or without an expiry |
| `MAX_OBJECT_SIZE` | `107374182400` | Largest object in bytes |
| `MIN_PART_SIZE` | `5242880` | Smallest multipart part in bytes, except the last one |
| `UPLOAD_EXPIRY_HOURS` | `24` | Unfinished multipart uploads older than this are removed |
| `CLEANUP_INTERVAL_MINUTES` | `30` | How often cleanup runs |
| `IDLE_TIMEOUT_SECONDS` | `120` | A connection that moves no data for this long is closed |
| `RATE_LIMIT_RPM` | `6000` | Default requests per minute per application; 0 means unlimited |
| `AUTH_FAILURES_PER_MINUTE` | `30` | Failed API authentications allowed per client address per minute |

## Console and accounts

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_IDLE_MINUTES` | `30` | Console session idle timeout |
| `SESSION_MAX_HOURS` | `12` | Console session absolute lifetime |
| `PASSWORD_MIN_LENGTH` | `12` | Minimum console password length |
| `INITIAL_PASSWORD_HOURS` | `72` | How long a one-time initial password stays valid |
| `LOGIN_MAX_ATTEMPTS` | `5` | Failed sign-ins before an account is locked |
| `LOCKOUT_MINUTES` | `15` | How long a locked account stays locked |
| `LOGIN_RATE_PER_MINUTE` | `20` | Sign-in attempts allowed per client address per minute |
| `SUPERADMIN_TENANT_WRITE` | `false` | Allow superadmins to change tenant data |
| `ACTIVITY_RETENTION_DAYS` | `90` | How long activity statistics are kept |

## Updates and logging

Web updates need a Git checkout and, for restarting, PM2 or systemd. Logs are JSON lines on standard output and contain no secrets or query strings.

| Variable | Default | Meaning |
|---|---|---|
| `ALLOW_WEB_UPDATE` | `false` | Allow superadmins to update and restart from the console |
| `UPDATE_REMOTE` | `origin` | Git remote used for updates |
| `UPDATE_BRANCH` | (empty) | Branch to update from; empty means the checked-out branch |
| `LOG_LEVEL` | `info` | error, warn, info, debug or silent |

## Script-only variables

| Variable | Used by | Meaning |
|---|---|---|
| `LEGACY_MASTER_KEY` | `scripts/import-legacy.js` | Key of the pre-0.2 encrypted files, if it differs from `ENCRYPTION_MASTER_KEY` |

## Per-application settings (console)

| Setting | Default | Effect |
|---|---|---|
| Encrypt responses | off | API downloads are encrypted with the application's response key. A download without the header `x-los-response-encryption: v1` is refused with `ResponseEncryptionRequired`. Console downloads are not affected. |
| Allow plain HTTP | off | The application may use the plain-HTTP port. Also needs `ALLOW_HTTP=true`. Only signed (HMAC) requests and presigned links are accepted there. |

## Public links

With `ALLOW_PUBLIC_LINKS=true`, files can be shared from the console (**Share**) or with a read/write access key. A link downloads one file without signing in, until it expires (optionally never) or is revoked. **Public links** in the console lists them all.

- Setting it back to `false` stops every link from working; they return when it is switched on again.
- A link follows the file's name: replacing the content keeps the link, deleting the file removes it.
- Revoking or expiring the access key that created a link does **not** end the link. Revoke the link itself.
- Links stop working while the tenant or application is disabled, and applications with "Encrypt responses" cannot use them.
- Links use `PUBLIC_BASE_URL` and are never served on the plain-HTTP port.
- The service keeps the token out of its logs. Configure any proxy in front of it not to log paths under `/p/`.

## Removed settings

`STORAGE_API_KEY`, `PRESIGN_SECRET` and `ENCRYPTION_ENABLED` from releases before 0.2 are no longer read and can be deleted.
