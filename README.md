# Logiks Object Storage

A self-hosted, multi-tenant object storage service with a JSON REST API and a web console. Built with Express; files are streamed to and from local disk, so large objects are never held in memory.

> **Not S3-compatible.** There is no SigV4 or S3 XML, so AWS tools and SDKs do not work. Use the REST API or the bundled clients.

> **Upgrading from 0.1 breaks existing clients.** The shared `x-api-key` API is gone. See [Upgrading from 0.1](docs/bootstrap.md#upgrading-from-01).

## Features

- **Tenant → application → bucket → object**, with strict isolation
- Access keys per application: HMAC-signed or bearer, read-only or read/write, bucket limits, expiry, revocation, last use
- Uploads and downloads, listing with prefixes and cursors, multipart, ranges, conditional requests, presigned links, copy
- Quotas (storage, objects, object size, buckets) and rate limits
- **Encryption at rest** (AES-256-GCM envelope encryption, always on), optional per-application response encryption, TLS
- Console: dashboard, object browser, search, reports with CSV export, users with TOTP, audit log, updates
- SQLite or MySQL for metadata; backup, restore, key rotation and integrity checks
- Clients for PHP, Node.js (fetch and axios) and Python

## Start

```bash
npm ci
cp .env.example .env
node scripts/generate-master-key.js     # add to .env
node scripts/dev-cert.js                # add the two printed lines to .env
node scripts/create-superadmin.js admin
npm start
```

API on `https://localhost:8080`, console on `https://localhost:8081`. The full walkthrough is in the [quickstart](docs/quickstart.md).

## Documentation

| | |
|---|---|
| [Quickstart](docs/quickstart.md) | First installation to first file |
| [Installing and operating](docs/bootstrap.md) | Proxy, PM2, systemd, Docker, backups, key rotation, updates |
| [Configuration](docs/configuration.md) | Every setting |
| [Integration](docs/integration.md) | API, signing, errors, clients, response encryption |
| [openapi.yaml](openapi.yaml) | Admin API |
| [curl.txt](curl.txt) | Runnable curl examples |

## How data is protected

```
master key (environment) → HKDF → key-encryption key
  → wraps one data key per tenant
      → seals one data key per object (and access-key and response keys)
          → encrypts the object in 64 KiB AES-256-GCM chunks
```

Each chunk is bound to its tenant, bucket, object key, version, part and position, and the last chunk is marked, so altered, moved, reordered or truncated data fails to decrypt. Master key rotation re-wraps keys only. Files on disk have random names.

**Not encrypted:** metadata in the database (tenant, bucket and object names, sizes, content types, custom metadata, SHA-256 hashes, users and audit entries). Someone with the master key and the disk can read everything. Protect the host.

**Superadmins** can see all tenants' data, and downloads in the console are audited, but cannot change tenant data unless `SUPERADMIN_TENANT_WRITE=true`.

## Limits

- One process on one machine with local disk: no clustering, replication or erasure coding. Rate limits are per process.
- No S3 protocol, versioning, lifecycle rules, ACLs, public buckets, CORS, or notifications.
- Individual object uploads and deletions made with access keys are counted in activity reports but not written to the audit log.
- The audit log is an ordinary database table, not tamper-evident.

See also [what the API does not support](docs/integration.md#not-supported).

## Development

```bash
npm test                 # needs openssl, git and curl; uses throwaway directories
npm run test:mysql       # the same against a MySQL container (Docker)
npm run test:browser     # every console page in Chromium (npx playwright install chromium)
```

PHP client tests use `php` or the `php:8.3-cli` Docker image. Python decryption tests need `cryptography` (`PYTHON=/path/to/venv/bin/python npm test`). Unavailable runtimes are reported as skipped.
