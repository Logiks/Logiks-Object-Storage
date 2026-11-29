# Logiks Object Storage

A minimal, self-hosted, S3-style object storage server built with Express. Files are streamed straight to/from disk, so uploads, downloads, and URL-fetches are **not** buffered in memory — large files (GBs) work fine.

## Start

```bash
cp .env.example .env
docker compose up -d --build
```

Health: `GET /api/v1/health`

All API endpoints except health require `x-api-key`.

## Database

Object metadata is stored in SQLite by default (`DB_PATH`). Files are always stored on disk.

To use MySQL (8.0.19+) instead, set `DB_DRIVER=mysql` and the `MYSQL_*` variables in `.env`. Tables are created on startup. To run the bundled MySQL container:

```bash
DB_DRIVER=mysql docker compose --profile mysql up -d --build
```

For an external MySQL server, create the database first, point `MYSQL_HOST` at it and run `docker compose up -d --build`.

Notes for MySQL:

- Object keys are limited to 1024 bytes.
- Prefix listing is case-sensitive (SQLite ignores ASCII case).
- Switching drivers does not migrate existing metadata.

## Encryption at rest

Off by default. To enable it, set these in `.env` and restart:

```bash
ENCRYPTION_ENABLED=true
ENCRYPTION_MASTER_KEY=<output of: openssl rand -base64 32>
```

New uploads, including multipart parts, are encrypted with AES-256-GCM before they are written to disk, using a separate key per file that is wrapped by the master key. Downloads, including Range requests, are decrypted on the fly. Sizes, hashes and ETags describe the original content.

- **Keep the master key safe and backed up, away from the data volume.** Encrypted files cannot be recovered without it.
- Existing files are not converted. They stay unencrypted until uploaded again.
- To stop encrypting new uploads, set `ENCRYPTION_ENABLED=false` and keep the key, which is still needed to read encrypted files.
- Changing the master key is not supported: files encrypted with the old key become unreadable.
- Not encrypted: bucket names, object keys (also visible as file names) and database metadata, including content types, sizes and SHA-256 hashes.
- This does not protect data in transit. Use a TLS reverse proxy.
- Once upgraded, do not run an older version of the server against encrypted data: it would serve the encrypted bytes.

## Upload a large file

```bash
curl -X PUT \\
  -H 'x-api-key: change-me' \\
  -H 'Content-Type: application/octet-stream' \\
  --data-binary @large.zip \\
  http://localhost:8080/api/v1/objects/media/releases/large.zip
```

The request body is streamed to disk; it is not loaded into RAM.

## Download

```bash
curl -H 'x-api-key: change-me' \\
  http://localhost:8080/api/v1/objects/media/releases/large.zip -o large.zip
```

Downloads support HTTP Range requests, which is useful for video and large-file resume.

## Generate a temporary URL

```bash
curl -H 'x-api-key: change-me' \\
  'http://localhost:8080/api/v1/url/media/releases/large.zip?ttl=3600'
```

The returned URL is signed and can be fetched without the API key until expiry.

## Multipart upload

1. `POST /api/v1/multipart/:bucket/:key`
2. `PUT /api/v1/multipart/:uploadId/:partNumber` for each part
3. `POST /api/v1/multipart/:uploadId/complete`
4. `DELETE /api/v1/multipart/:uploadId` to abort

Recommended part size: 16–64 MB. Parts are streamed to temporary files.

## Storage layout

```text
data/
  metadata.db
  objects/
    media/
      releases/
        large.zip
  tmp/
```

