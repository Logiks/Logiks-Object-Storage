# Integration

A JSON REST API over HTTPS. **It is not S3-compatible**: AWS SDKs, the AWS CLI and MinIO clients cannot be used.

## Model

Tenant → application → bucket → object. An access key belongs to one application and sees only that application's buckets. Anything belonging to another application or tenant is reported as not existing. Bucket names are unique per application: 3–63 characters of `a-z 0-9 . -`. Object keys are any UTF-8 text of 1–1024 bytes, compared byte by byte; they are names, not paths.

## Authentication

Each key uses one method, chosen when it is created. The secret is shown once.

### Bearer

```
Authorization: Bearer <key id>.<secret>
```

HTTPS only.

### Signed requests (HMAC)

| Header | Value |
|---|---|
| `x-los-date` | UTC time, `2026-01-31T12:00:00Z`, within `CLOCK_SKEW_SECONDS` (300) of the server |
| `x-los-content-sha256` | Lowercase hex SHA-256 of the body (of nothing for no body), or `UNSIGNED-PAYLOAD` (not over plain HTTP when there is a body) |
| `Authorization` | `LOS1-HMAC-SHA256 Credential=<key id>, SignedHeaders=<names>, Signature=<hex>` |

The signature is `HMAC-SHA256(secret, string)` in hex, where `string` is these lines joined with `\n` (no trailing newline):

```
LOS1-HMAC-SHA256
<METHOD>
<path and query, exactly as sent>
<signed header names, lowercase, sorted, joined with ";">
<name>:<value, trimmed>            one line per signed header, in the same order
```

You must sign `host`, `x-los-date`, every `x-los-*` header and, when present, `content-type`, `range`, `if-match`, `if-none-match`, `if-modified-since`, `if-unmodified-since` and `if-range`. Watch for HTTP libraries that add a `Content-Type` by themselves, or that rewrite the path after you signed it. A signed request can be replayed until its time window closes, which matters only where it can be captured (plain HTTP).

[curl.txt](../curl.txt) has a shell function that signs requests.

## Operations

| Operation | Request |
|---|---|
| Health | `GET /api/v1/health` (no key) |
| List buckets | `GET /api/v1/buckets` |
| Create / inspect / delete bucket | `PUT` / `GET` / `DELETE /api/v1/buckets/{bucket}` |
| List objects | `GET /api/v1/objects/{bucket}?prefix=&delimiter=&limit=&cursor=&startAfter=` |
| Upload | `PUT /api/v1/objects/{bucket}/{key}` |
| Download / metadata | `GET` / `HEAD /api/v1/objects/{bucket}/{key}` |
| Delete | `DELETE /api/v1/objects/{bucket}/{key}` |
| Delete several | `POST /api/v1/delete/{bucket}` with `{"keys":["a","b"]}` (up to 1000) |
| Copy | `PUT /api/v1/objects/{bucket}/{key}` with `x-los-copy-source: {bucket}/{key}` (URL-encoded) |
| Presigned link | `GET /api/v1/url/{bucket}/{key}?method=GET\|PUT&ttl=3600` |
| Start multipart | `POST /api/v1/multipart/{bucket}/{key}` |
| Upload part | `PUT /api/v1/multipart/{uploadId}/{partNumber}` |
| Complete | `POST /api/v1/multipart/{uploadId}/complete` with optional `{"parts":[{"partNumber":1,"etag":"…"}]}` |
| List parts / abort | `GET` / `DELETE /api/v1/multipart/{uploadId}` |
| List unfinished uploads | `GET /api/v1/multipart/{bucket}` |

Percent-encode each `/`-separated segment of a key. Keys with `.` or `..` segments cannot be sent by clients that normalise URLs (browsers, `fetch`, axios).

### Uploads

`Content-Type` is stored (guessed from the key if absent). Headers `x-los-meta-<name>` store metadata (names `a-z0-9-`, printable ASCII values, 2 KB in total). Send `x-los-content-sha256` to have the body verified, with either key type. Response `201`:

```json
{"bucket":"media","key":"a.txt","size":5,"sha256":"2cf2…","etag":"\"2cf2…\"","contentType":"text/plain","url":"https://…"}
```

The ETag of a single upload is its SHA-256. For a multipart object it is the SHA-256 of the parts' hashes followed by `-<part count>`, and `sha256` is `null`.

### Multipart

Parts are numbered 1–10000; all but the last must be at least `MIN_PART_SIZE` (5 MiB). Re-sending a number replaces that part. Unfinished uploads count against storage quotas and are removed after `UPLOAD_EXPIRY_HOURS`.

### Listing

`limit` is 1–1000 (default 100). With `delimiter`, keys sharing the text up to the next delimiter are returned once in `commonPrefixes`. Pass `nextCursor` back as `cursor` until it is `null`.

### Conditions and ranges

- Download: `Range` (one range), `If-Range`, `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`.
- Upload and complete: `If-None-Match: *` (create only) and `If-Match: <etag>` (replace only that version).
- Copy: `x-los-copy-source-if-match`.

### Presigned links

The server issues them; the link carries the key ID, expiry and signature, never the secret. It allows exactly one object and one method (`GET` includes `HEAD`), until `ttl` (at most `PRESIGN_MAX_SECONDS`), and stops working when the key is revoked or expires. Anyone holding the link can use it. For applications that encrypt responses, the download header is still required.

## Errors

```json
{"error": "Bucket not found", "code": "NoSuchBucket"}
```

| Status | Codes |
|---|---|
| 400 | `InvalidRequest`, `InvalidBucketName`, `InvalidKey`, `KeyTooLong`, `ContentHashMismatch`, `IncompleteBody`, `InvalidPart`, `InvalidPartOrder`, `InvalidPartNumber`, `EntityTooSmall`, `MalformedJSON`, `MetadataTooLarge`, `NotSupported` |
| 401 | `Unauthorized`, `InvalidCredentials`, `AccessKeyRevoked`, `AccessKeyExpired`, `AuthMethodDisabled`, `UnsignedHeaders`, `InvalidDate`, `InvalidContentHash` |
| 403 | `AccessDenied`, `ReadOnlyKey`, `Disabled`, `QuotaExceeded`, `HttpsRequired`, `SignedPayloadRequired`, `RequestTimeTooSkewed`, `InvalidUrl`, `ResponseEncryptionRequired` |
| 404 | `NoSuchBucket`, `NoSuchKey`, `NoSuchUpload`, `NoSuchRoute` |
| 409 | `BucketAlreadyExists`, `BucketNotEmpty`, `Conflict` |
| 412 / 413 / 416 | `PreconditionFailed` / `EntityTooLarge` / `InvalidRange` |
| 429 | `SlowDown` (see `Retry-After`) |
| 500 / 503 / 507 | `InternalError` / `Maintenance` / `InsufficientStorage` |

## Client libraries

Single files in [clients/](../clients); copy the one you need.

| File | Needs |
|---|---|
| `logiks_storage.py` | Python 3.9+; `cryptography` only to decrypt |
| `logiks-storage-fetch.mjs` | Node.js 20+ |
| `logiks-storage-axios.mjs` | Node.js 20+, `axios` |
| `LogiksStorage.php` | PHP 8.0+ with `curl` and `openssl` |

Each is both a library and a command line tool, supports both key types, switches to multipart for large uploads and decrypts encrypted responses. Parts are held in memory one at a time (8 MiB by default). The PHP client buffers a download in a temporary file before delivering it.

```python
from logiks_storage import Storage
store = Storage("https://storage.example.com", key_id="LOS…", secret="…", response_key="…")
store.upload_file("media", "report.pdf", "report.pdf")
store.download_file("media", "report.pdf", "copy.pdf")
```

```js
import { Storage } from './logiks-storage-fetch.mjs';   // or ./logiks-storage-axios.mjs
const store = new Storage({ url: 'https://storage.example.com', keyId: 'LOS…', secret: '…', responseKey: '…' });
await store.uploadFile('media', 'report.pdf', 'report.pdf');
await store.downloadFile('media', 'report.pdf', 'copy.pdf');
```

```php
require 'LogiksStorage.php';
$store = new LogiksStorage('https://storage.example.com', ['key_id' => 'LOS…', 'secret' => '…', 'response_key' => '…']);
$store->uploadFile('media', 'report.pdf', 'report.pdf');
$store->downloadFile('media', 'report.pdf', 'copy.pdf');
```

For a private CA: Python `ca_file=` or `LOS_CA_FILE`; fetch `NODE_EXTRA_CA_CERTS`; axios `caFile` or `LOS_CA_FILE`; PHP `ca_file` or `LOS_CA_FILE`.

## Encrypted responses

When an application has **Encrypt responses** on, `GET` of an object must carry `x-los-response-encryption: v1` and the body is encrypted with the application's 32-byte response key (shown, as base64, on the application page). Without the header the download fails with `403 ResponseEncryptionRequired`. Uploads, listings, `HEAD` and console downloads are unchanged. This is a second layer on top of TLS, so that proxies, caches or links in between see only ciphertext.

Response headers: `x-los-response-encryption: v1`, `x-los-range-start`, `x-los-plaintext-length`, `x-los-total-length`, `x-los-content-type` (the stored type) and `ETag`.

Format:

```
body  = "LOSRSP01" | salt (16 bytes) | chunk 0 | chunk 1 | …
chunk = AES-256-GCM(up to 65536 bytes of plaintext) | tag (16 bytes)
IV    = chunk number as 12 bytes, big-endian
AAD   = one byte: 1 for the last chunk, otherwise 0
key   = HKDF-SHA256(ikm = response key, salt = salt, info, 32 bytes)
info  = "los-response-v1\n<bucket>\n<key>\n<ETag>\n<range start>\n<plaintext length>\n<total length>"
```

`<bucket>` and `<key>` are the ones **you asked for**, not taken from the response. A correct client also requires the encryption header to be present (otherwise a downgrade goes unnoticed), checks that the range matches the request (a full download has start 0 and plaintext length equal to total length), and discards everything if any chunk fails.

### Decryption samples

**curl** (curl and the `openssl` command cannot decrypt AES-GCM, so the Python client does that step):

```bash
curl -sS --fail -D headers.txt -o body.enc \
  -H "Authorization: Bearer $LOS_KEY" -H 'x-los-response-encryption: v1' \
  'https://storage.example.com/api/v1/objects/media/report.pdf'
LOS_RESPONSE_KEY='<base64 key>' python3 clients/logiks_storage.py decrypt media report.pdf headers.txt body.enc report.pdf
```

**Node.js**

```js
import fs from 'node:fs';
import { Storage } from './logiks-storage-fetch.mjs';
const store = new Storage({ url, keyId, secret, responseKey: process.env.LOS_RESPONSE_KEY });
fs.writeFileSync('report.pdf', await store.get('media', 'report.pdf'));
```

To decrypt a response you fetched yourself, use the exported `decryptResponse(keyBuffer, bucket, key, lowercaseHeaders, bodyIterable, rangeStart)`.

**Python**

```python
from logiks_storage import Storage, decrypt_response
data = Storage(url, key_id=key_id, secret=secret, response_key=response_key).get("media", "report.pdf")
# or, for a response fetched yourself:
decrypt_response(base64.b64decode(response_key), "media", "report.pdf", headers, body_stream, output_stream)
```

**PHP**

```php
$data = (new LogiksStorage($url, ['key_id' => $id, 'secret' => $secret, 'response_key' => $responseKey]))->get('media', 'report.pdf');
// or, for a response fetched yourself:
LogiksStorage::decryptResponse(base64_decode($responseKey), 'media', 'report.pdf', $headers, $bodyStream, $outputStream);
```

## Not supported

The S3 protocol (SigV4, XML, S3 SDKs and CLI), virtual-host addressing, object versioning, bucket policies and ACLs, public buckets, lifecycle and retention rules, object lock, tagging, CORS (browsers on other origins cannot call the API, apart from following links), form `POST` uploads, `Content-Range` uploads, several ranges in one request, server-side copy of a part, event notifications, replication and customer-supplied encryption keys.
