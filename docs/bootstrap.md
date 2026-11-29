# Installing and operating

- [Requirements](#requirements) · [Install](#install) · [TLS](#tls) · [No certificate](#without-a-certificate-development-and-uat) · [Behind a proxy](#behind-a-proxy) · [Plain HTTP](#plain-http)
- [PM2](#pm2) · [systemd](#systemd) · [Docker](#docker) · [MySQL](#mysql)
- [Backup and restore](#backup-and-restore) · [Key rotation](#master-key-rotation) · [Updating](#updating) · [Checks](#checks)
- [Upgrading from 0.1](#upgrading-from-01)

## Requirements

- Linux or macOS, Node.js 22.12 or newer, and a local disk.
- `openssl` for development certificates; Git for updating.
- One running instance per data directory. Do not use PM2 cluster mode or several containers on one volume.

## Install

```bash
sudo useradd --system --create-home --home-dir /opt/object-storage objstore
sudo -u objstore -i
git clone <repository url> app && cd app
npm ci --omit=dev
cp .env.example .env && chmod 600 .env
node scripts/generate-master-key.js     # paste into .env
node scripts/create-superadmin.js admin
node scripts/check.js
```

`STORAGE_ROOT` and `TMP_ROOT` must be on the same filesystem, because uploads are moved into place atomically. Set `DATA_DIR` to a volume with enough space.

## TLS

**Native:** point `TLS_CERT_FILE` (full chain) and `TLS_KEY_FILE` at your files. TLS 1.2 and 1.3 are accepted. Restart after renewing a certificate.

**Development:** `node scripts/dev-cert.js storage.local 192.168.1.10` creates a private CA and a certificate for those DNS and IP names in `certs/`. Clients must trust `certs/ca.pem`.

HTTPS responses carry `Strict-Transport-Security`. Browsers apply it to every port of that host name.

## Without a certificate (development and UAT)

```ini
REQUIRE_HTTPS=false
# leave TLS_CERT_FILE and TLS_KEY_FILE unset
PUBLIC_BASE_URL=http://localhost:8080
```

The API is then at `http://<host>:8080` and the console at `http://<host>:8081`. The console listens on this machine only unless `CONSOLE_HOST=0.0.0.0`. **Passwords, session cookies, bearer keys and files travel unencrypted**, so never use this in production or across an untrusted network. Per-application "Allow plain HTTP" and `HTTP_PORT` are not needed in this mode.

## Behind a proxy

The proxy holds the certificate and speaks plain HTTP to the service. Leave the TLS settings empty. The service then listens in plain HTTP and accepts requests only from `TRUSTED_PROXIES` that say `X-Forwarded-Proto: https`. Bind it where only the proxy can reach it:

```ini
HOST=127.0.0.1
CONSOLE_HOST=127.0.0.1
TRUSTED_PROXIES=127.0.0.1/32,::1/128
PUBLIC_BASE_URL=https://storage.example.com
CONSOLE_PUBLIC_URL=https://console.example.com
```

The proxy must pass the original `Host` header (request signatures include it) and must not rewrite or re-encode paths. nginx:

```nginx
server {
    listen 443 ssl;
    server_name storage.example.com;
    ssl_certificate     /etc/ssl/storage.pem;
    ssl_certificate_key /etc/ssl/storage.key;
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 0;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    location / {
        proxy_pass http://127.0.0.1:8080;          # no path after the port
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
server {
    listen 443 ssl;
    server_name console.example.com;
    ssl_certificate     /etc/ssl/console.pem;
    ssl_certificate_key /etc/ssl/console.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 0;
    proxy_request_buffering off;
    # Restrict who can reach the console, for example:
    # allow 10.0.0.0/8; deny all;
    location / {
        proxy_pass http://127.0.0.1:8081;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

Anyone who can connect from a trusted address can claim to be any client, so keep the list short.

If the proxy runs on another machine or in another container, set `HOST` and `CONSOLE_HOST` to an address it can reach and put its address in `TRUSTED_PROXIES`.

If a proxy cannot send `X-Forwarded-Proto`, set `REQUIRE_HTTPS=false`. The service then cannot tell whether a request was encrypted: it accepts all of them, and without the header it sends no `Secure` cookie flag or HSTS. Make sure only the proxy can reach the ports.

## Console on the API port

Set `CONSOLE_PATH=/admin` to serve the console at `https://<host>:8080/admin/` instead of on its own port (`CONSOLE_HOST` and `CONSOLE_PORT` are then unused). A proxy needs only one site; do not strip the path.

The console is then reachable by everyone who can reach the API. If that is too wide, restrict `/admin` in the proxy (`location /admin { allow 10.0.0.0/8; deny all; … }`) or keep the separate port. If `CONSOLE_PUBLIC_URL` is set, it is the API's public address. The plain-HTTP port (`HTTP_PORT`) never serves the console.

## Plain HTTP

Avoid it. If a device cannot use TLS: set `ALLOW_HTTP=true` (opens `HTTP_PORT`), then turn on **Allow plain HTTP** for that application only. On that port:

- only the object API is served, never the console or admin API;
- bearer keys are refused, and the bodies of signed requests must be covered by the signature (uploads through presigned links are not);
- file contents and names travel unencrypted, and a captured request can be replayed within `CLOCK_SKEW_SECONDS`.

## PM2

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup        # follow the printed command
```

Keep `instances: 1`, fork mode and `watch: false`.

## systemd

`/etc/systemd/system/object-storage.service`:

```ini
[Unit]
Description=Logiks Object Storage
After=network-online.target
Wants=network-online.target

[Service]
User=objstore
WorkingDirectory=/opt/object-storage/app
ExecStart=/usr/bin/node src/server.js
# "always" is needed so that a restart requested from the console comes back.
Restart=always
RestartSec=2
UMask=0077
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
# Include the app directory only if web updates are enabled.
ReadWritePaths=/opt/object-storage/app

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now object-storage
journalctl -u object-storage -f
```

If the data directory is outside the app directory, add it to `ReadWritePaths`.

## Docker

```bash
cp .env.example .env                        # set ENCRYPTION_MASTER_KEY
node scripts/dev-cert.js                    # or put server.pem and server-key.pem in certs/
UID=$(id -u) GID=$(id -g) docker compose up -d --build
docker compose exec object-storage node scripts/create-superadmin.js admin
```

The compose file publishes the console on `127.0.0.1` only. Data lives in `./data`. Updating from the console does not work in containers: rebuild the image instead.

## MySQL

MySQL 8.0.19 or newer. Create the database and a user with full rights on it, set `DB_DRIVER=mysql` and the `MYSQL_*` variables, and start; tables are created automatically. Object bytes are still stored on local disk. The bundled container: `DB_DRIVER=mysql docker compose --profile mysql up -d --build`.

To move between SQLite and MySQL: stop the service, `node scripts/backup.js /path/backup`, change the settings, then `node scripts/restore.js /path/backup`.

## Backup and restore

```bash
node scripts/backup.js                       # to BACKUP_DIR/<timestamp>
node scripts/backup.js /mnt/backups/today --verify
node scripts/backup.js --database-only
```

Backups can be taken while the service runs: the database is read from one consistent snapshot and files are kept on disk until copied. Each backup is a complete copy (there are no incremental backups). Copy them off the machine.

**The master key is not in the backup.** Store it separately. Backup directories contain encrypted objects but readable metadata (names, sizes, users, hashes).

Restoring (stop the service first):

```bash
node scripts/restore.js /mnt/backups/today            # onto an empty installation
node scripts/restore.js /mnt/backups/today --force    # replaces existing data
node scripts/check.js --deep
```

All checksums and the master key are verified before anything is changed. Console users must sign in again. If a restore is interrupted, run it again.

## Master key rotation

Only the keys that wrap data keys are rewritten; stored objects are not touched.

1. `node scripts/backup.js` and keep the old key with that backup.
2. In `.env`: set `ENCRYPTION_MASTER_KEY` to a new key and `ENCRYPTION_MASTER_KEY_PREVIOUS` to the old one.
3. Restart the service.
4. `node scripts/rotate-key.js`
5. Remove `ENCRYPTION_MASTER_KEY_PREVIOUS`, restart, and run `node scripts/check.js`.

Older backups still need the old key. Presigned links signed before step 3 keep working until step 5.

## Updating

### From the console

Set `ALLOW_WEB_UPDATE=true`, restart, and use **Updates** as a superadmin. Requirements: the application is a Git checkout on a branch, it can fetch from `UPDATE_REMOTE` without prompting (for example a read-only deploy key), tracked files are unmodified, and the service user can write to the checkout.

An update: backs up the database, fast-forwards, runs `npm ci --omit=dev` if dependencies changed, migrates, verifies the new version by starting it on temporary ports, then restarts. Writes are refused meanwhile. If a step fails, the previous commit and database are restored. If the new version fails on its first real start, it rolls back as it exits and the supervisor starts the old one. A crash that happens later is not rolled back automatically.

**Anyone who can push to the tracked branch can run code on the server.** Protect it accordingly.

The Updates page asks for no password: Update and Restart need only the typed confirmation. Anyone using a signed-in superadmin session can therefore run them, so turn on two-factor sign-in and leave `ALLOW_WEB_UPDATE=false` if that is not acceptable.

### By hand

```bash
node scripts/backup.js
git pull --ff-only
npm ci --omit=dev
node scripts/migrate.js
node scripts/check.js --verify
sudo systemctl restart object-storage      # or: pm2 restart logiks-object-storage
```

To go back: check out the previous commit, `npm ci --omit=dev`, `node scripts/restore.js <backup> --force`, restart.

## Checks

```bash
node scripts/check.js          # configuration, keys, permissions, certificate, missing files, counters
node scripts/check.js --deep   # also decrypts and verifies every object
```

Health endpoints: `GET /api/v1/health` on the API and console ports.

## Upgrading from 0.1

0.2 replaces the single shared `x-api-key` API with tenants, applications and access keys. **Existing clients stop working and must be changed.**

1. Stop the old service and copy your whole data directory somewhere safe.
2. In `.env` set `ENCRYPTION_MASTER_KEY` (reuse the old one if you had encryption on) and TLS or proxy settings. `STORAGE_ROOT`, `TMP_ROOT` and `DB_*`/`MYSQL_*` keep their meaning.
3. `node scripts/migrate.js` — the old tables are renamed to `legacy_*`; nothing is deleted.
4. Create a superadmin, a tenant and an application, and copy the application ID from its page.
5. `node scripts/import-legacy.js --app <id> --dry-run`, then without `--dry-run`. Use `--rename old=new` for bucket names that are no longer valid, and `LEGACY_MASTER_KEY` if the new key differs from the old.
6. Verify with `node scripts/check.js --deep`, then remove the old files (the bucket-named folders in `STORAGE_ROOT`) and the `legacy_*` tables yourself.

Unfinished multipart uploads are not imported.
