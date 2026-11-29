# Logiks Object Storage: developer integration guide

Store, retrieve and share files from your application over a REST API. Requests and responses use HTTPS and JSON; file contents are sent as raw bytes.

**Contents:** [Before you start](#before-you-start) · [Quick start](#quick-start) · [Concepts](#concepts) · [Code examples](#code-examples) · [Sharing files](#sharing-files) · [Large files](#large-files) · [API reference](#api-reference) · [Signed requests](#signed-requests-hmac) · [Errors](#errors-and-retries) · [Client libraries](#client-libraries) · [Encrypted responses](#encrypted-responses) · [Design notes](#design-notes)

## Before you start

Ask your storage administrator for:

| Item | Example | Notes |
|---|---|---|
| API address | `https://storage.example.com` | Used as `STORAGE_URL` below |
| Access key | Bearer: `<key id>.<secret>`<br>Signed: a key ID and a secret | The secret is shown only once, when the key is created |
| Key permission | Read/write or read-only | A key may also be limited to certain buckets |
| Bucket name | `my-bucket` | Or create one yourself with a read/write key |
| CA certificate | `ca.pem` | Only if the server uses a private certificate |
| Response key | base64 text | Only if your application has [encrypted responses](#encrypted-responses) on |
| Public links | on or off | Needed only for [permanent links](#public-links) |

**Keep access keys on your server.** Never put one in browser JavaScript, a mobile app or a repository.

## Quick start

These examples use a **bearer** key.

```bash
export STORAGE_URL='https://storage.example.com'
export STORAGE_KEY='<key id>.<secret>'
auth="Authorization: Bearer $STORAGE_KEY"

# 1. Create a bucket (skip if you were given one)
curl --fail-with-body -H "$auth" -X PUT "$STORAGE_URL/api/v1/buckets/my-bucket"

# 2. Upload a file
curl --fail-with-body -H "$auth" -T report.pdf "$STORAGE_URL/api/v1/objects/my-bucket/reports/report.pdf"

# 3. List files
curl --fail-with-body -H "$auth" "$STORAGE_URL/api/v1/objects/my-bucket?prefix=reports/"

# 4. Download it
curl --fail-with-body -H "$auth" -o copy.pdf "$STORAGE_URL/api/v1/objects/my-bucket/reports/report.pdf"

# 5. Delete it
curl --fail-with-body -H "$auth" -X DELETE "$STORAGE_URL/api/v1/objects/my-bucket/reports/report.pdf"
```

For a private certificate, add `--cacert ca.pem`. To check that the server is reachable (no key needed): `curl "$STORAGE_URL/api/v1/health"`.

## Concepts

- Your **application** owns **buckets**; a bucket holds **objects** (files). Your key sees only your application's buckets.
- **Bucket names** are 3 to 63 characters of `a-z 0-9 . -`, starting and ending with a letter or digit.
- **Object keys** are the file names: any UTF-8 text of 1 to 1024 bytes, compared byte by byte. `/` has no special meaning, but listing can group by it to imitate folders.
- Uploading to an existing key **replaces** the object.
- In URLs, percent-encode each `/`-separated segment of a key. Avoid segments that are exactly `.` or `..`, because browsers, `fetch` and axios rewrite them.

## Code examples

Each example uploads, lists, downloads, shares and deletes a file with a bearer key. They read `STORAGE_URL` and `STORAGE_KEY` from the environment.

### Node.js 20+ (no packages)

```js
// example.mjs
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const base = process.env.STORAGE_URL;
const auth = { authorization: `Bearer ${process.env.STORAGE_KEY}` };
const path = key => key.split('/').map(encodeURIComponent).join('/');

async function call(method, url, { headers, ...options } = {}) {
  const response = await fetch(base + url, { method, headers: { ...auth, ...headers }, ...options });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(`${response.status} ${problem.code}: ${problem.error}`);
  }
  return response;
}

fs.writeFileSync('report.txt', 'hello\n');
const bucket = 'my-bucket', key = 'reports/report.txt';

// Upload (the file is streamed from disk)
await call('PUT', `/api/v1/objects/${bucket}/${path(key)}`, {
  body: await fs.openAsBlob('report.txt', { type: 'text/plain' })
});

// List
const list = await (await call('GET', `/api/v1/objects/${bucket}?prefix=reports/`)).json();
console.log(list.objects.map(object => object.key));

// Download (streamed to disk)
const download = await call('GET', `/api/v1/objects/${bucket}/${path(key)}`);
await pipeline(Readable.fromWeb(download.body), fs.createWriteStream('copy.txt'));

// A link that works for one hour without a key
const link = await (await call('GET', `/api/v1/url/${bucket}/${path(key)}?ttl=3600`)).json();
console.log(link.url);

// Delete
await call('DELETE', `/api/v1/objects/${bucket}/${path(key)}`);
```

For a private certificate, run with `NODE_EXTRA_CA_CERTS=ca.pem node example.mjs`.

### Python 3 (`pip install requests`)

```python
# example.py
import os
from urllib.parse import quote
import requests

base = os.environ["STORAGE_URL"]
session = requests.Session()
session.headers["Authorization"] = "Bearer " + os.environ["STORAGE_KEY"]

def path(key):
    return "/".join(quote(part, safe="") for part in key.split("/"))

def call(method, url, **options):
    response = session.request(method, base + url, timeout=300, **options)
    if not response.ok:
        raise RuntimeError(f"{response.status_code}: {response.text}")
    return response

with open("report.txt", "w") as f:
    f.write("hello\n")
bucket, key = "my-bucket", "reports/report.txt"

# Upload (the file is streamed from disk)
with open("report.txt", "rb") as f:
    call("PUT", f"/api/v1/objects/{bucket}/{path(key)}", data=f, headers={"Content-Type": "text/plain"})

# List
print([o["key"] for o in call("GET", f"/api/v1/objects/{bucket}", params={"prefix": "reports/"}).json()["objects"]])

# Download (streamed to disk)
with call("GET", f"/api/v1/objects/{bucket}/{path(key)}", stream=True) as response, open("copy.txt", "wb") as out:
    for chunk in response.iter_content(1024 * 1024):
        out.write(chunk)

# A link that works for one hour without a key
print(call("GET", f"/api/v1/url/{bucket}/{path(key)}", params={"ttl": 3600}).json()["url"])

# Delete
call("DELETE", f"/api/v1/objects/{bucket}/{path(key)}")
```

For a private certificate, set `REQUESTS_CA_BUNDLE=ca.pem`.

### PHP 8+ (`curl` extension)

```php
<?php
// example.php
$base = getenv('STORAGE_URL');
$auth = 'Authorization: Bearer ' . getenv('STORAGE_KEY');
$path = fn(string $key) => implode('/', array_map('rawurlencode', explode('/', $key)));

function call(string $method, string $url, array $headers, array $options = []): string {
    $curl = curl_init($url);
    curl_setopt_array($curl, $options + [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_HTTPHEADER => $headers, CURLOPT_RETURNTRANSFER => true]);
    if ($ca = getenv('STORAGE_CA')) curl_setopt($curl, CURLOPT_CAINFO, $ca);
    $body = curl_exec($curl);
    if ($body === false) throw new RuntimeException(curl_error($curl));
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    if ($status >= 300) throw new RuntimeException("$status: $body");
    return $body === true ? '' : $body;
}

file_put_contents('report.txt', "hello\n");
$object = "$base/api/v1/objects/my-bucket/" . $path('reports/report.txt');

// Upload (the file is streamed from disk)
$file = fopen('report.txt', 'rb');
call('PUT', $object, [$auth, 'Content-Type: text/plain'], [CURLOPT_UPLOAD => true, CURLOPT_INFILE => $file, CURLOPT_INFILESIZE => filesize('report.txt')]);
fclose($file);

// List
$list = json_decode(call('GET', "$base/api/v1/objects/my-bucket?prefix=reports/", [$auth]), true);
print_r(array_column($list['objects'], 'key'));

// Download (streamed to disk)
$out = fopen('copy.txt', 'wb');
call('GET', $object, [$auth], [CURLOPT_RETURNTRANSFER => false, CURLOPT_FILE => $out, CURLOPT_FAILONERROR => true]);
fclose($out);

// A link that works for one hour without a key
$link = json_decode(call('GET', "$base/api/v1/url/my-bucket/" . $path('reports/report.txt') . '?ttl=3600', [$auth]), true);
echo $link['url'], PHP_EOL;

// Delete
call('DELETE', $object, [$auth]);
```

For a private certificate, set `STORAGE_CA=ca.pem`.

## Sharing files

There are two kinds of link. Both let anyone who holds the URL download the file without a key.

| | Presigned link | Public link |
|---|---|---|
| Lifetime | Up to 7 days (your server may set less) | Any length, or no expiry |
| Cancel one link | Not possible; revoking the key cancels all its links | Yes |
| Upload through a link | Yes (`method=PUT`) | No |
| Availability | Always | Only if the administrator has switched it on |
| Use it for | Short-lived downloads your application hands out | Stable URLs to publish or send |

Neither kind works as a plain link for applications with [encrypted responses](#encrypted-responses): presigned downloads still need the encryption header, and public links are refused.

### Presigned links

```bash
curl --fail-with-body -H "$auth" "$STORAGE_URL/api/v1/url/my-bucket/reports/report.pdf?method=GET&ttl=3600"
```

```json
{"url": "https://storage.example.com/objects/my-bucket/reports/report.pdf?los-key=…&los-expires=…&los-signature=…",
 "method": "GET", "expiresAt": "2026-01-31T13:00:00.000Z"}
```

`ttl` is in seconds (default 3600, maximum 604800). A link covers one object and one method (`GET` includes `HEAD`). It never outlives the key that made it. A `method=PUT` link needs a read/write key.

### Public links

Public links need a **read/write** key to create, list and revoke.

```bash
# Create. Send {} for a link that never expires, or {"expiresIn": seconds}, or {"expiresAt": "2027-01-31T00:00:00Z"}
curl --fail-with-body -H "$auth" -H 'Content-Type: application/json' -d '{"expiresIn": 2592000}' \
  "$STORAGE_URL/api/v1/links/my-bucket/reports/report.pdf"
```

```json
{"id": "3f9c…", "bucket": "my-bucket", "key": "reports/report.pdf",
 "url": "https://storage.example.com/p/Tq8…/report.pdf",
 "status": "active", "expiresAt": "2026-03-02T12:00:00.000Z", "createdAt": "2026-01-31T12:00:00.000Z"}
```

```bash
# List the links of a bucket, or of one file with ?key= (URL-encoded)
curl --fail-with-body -H "$auth" "$STORAGE_URL/api/v1/links/my-bucket?key=reports%2Freport.pdf"

# Revoke, using the link's id (the "_" is literal)
curl --fail-with-body -H "$auth" -X DELETE "$STORAGE_URL/api/v1/links/_/<link id>"
```

- Opening the `url` shows the file in the browser where the type allows it. Add `?download` to force a download. `Range` requests work.
- The link follows the file **name**: if you replace the file, the link serves the new content. If you delete the file, the link is removed.
- **A public link stays active after the key that created it expires or is revoked.** Revoke links you no longer want, and store each `id` with your own records.
- A listing returns at most 1000 links, newest first.
- An expired, revoked or unavailable link answers `404 NoSuchLink`.

## Large files

A single `PUT` is fine up to the server's maximum object size (`GET /api/v1/health` returns it as `maxObjectSize`). For large files or unreliable networks, upload in parts so that only a failed part is sent again.

```bash
# 1. Start (note the uploadId in the reply)
curl --fail-with-body -H "$auth" -H 'x-los-content-type: video/mp4' -X POST "$STORAGE_URL/api/v1/multipart/my-bucket/video.mp4"
# 2. Send the parts, numbered from 1
split -b 8m video.mp4 part-
n=0; for part in part-*; do n=$((n+1)); curl --fail-with-body -H "$auth" -T "$part" "$STORAGE_URL/api/v1/multipart/<uploadId>/$n"; done
# 3. Join them
curl --fail-with-body -H "$auth" -X POST "$STORAGE_URL/api/v1/multipart/<uploadId>/complete"
```

- Parts are numbered 1 to 10000. All except the last must be at least 5 MiB (a server setting).
- Sending a number again replaces that part.
- `complete` joins every uploaded part. To choose, send `{"parts":[{"partNumber":1,"etag":"…"}]}` in ascending order.
- Unfinished uploads count against the storage quota and are removed after a while (24 hours by default). Abort ones you abandon.

## API reference

All paths are relative to the API address. Authenticate every request except health and shared links.

| Operation | Request | Success |
|---|---|---|
| Health (no key) | `GET /api/v1/health` | 200 |
| List buckets | `GET /api/v1/buckets` | 200 |
| Create / inspect / delete bucket | `PUT` / `GET` / `DELETE /api/v1/buckets/{bucket}` | 201 / 200 / 204 |
| List objects | `GET /api/v1/objects/{bucket}?prefix=&delimiter=&limit=&cursor=&startAfter=` | 200 |
| Upload | `PUT /api/v1/objects/{bucket}/{key}` | 201 |
| Download / metadata | `GET` / `HEAD /api/v1/objects/{bucket}/{key}` | 200, 206 or 304 |
| Delete | `DELETE /api/v1/objects/{bucket}/{key}` | 204 |
| Delete several | `POST /api/v1/delete/{bucket}` with `{"keys":["a","b"]}` (up to 1000) | 200 |
| Copy | `PUT /api/v1/objects/{bucket}/{key}` with `x-los-copy-source: {bucket}/{key}` (URL-encoded) | 201 |
| Presigned link | `GET /api/v1/url/{bucket}/{key}?method=GET\|PUT&ttl=3600` | 200 |
| Create public link | `POST /api/v1/links/{bucket}/{key}` | 201 |
| List public links | `GET /api/v1/links/{bucket}?key=` | 200 |
| Revoke public link | `DELETE /api/v1/links/_/{linkId}` | 204 |
| Start multipart | `POST /api/v1/multipart/{bucket}/{key}` | 201 |
| Upload part | `PUT /api/v1/multipart/{uploadId}/{partNumber}` | 201 |
| Complete | `POST /api/v1/multipart/{uploadId}/complete` | 201 |
| List parts / abort | `GET` / `DELETE /api/v1/multipart/{uploadId}` | 200 / 204 |
| List unfinished uploads | `GET /api/v1/multipart/{bucket}` | 200 |

### Uploads

| Request header | Purpose |
|---|---|
| `Content-Type` | Stored with the object; guessed from the key if absent |
| `x-los-meta-<name>` | Your own metadata. Names `a-z 0-9 -`, printable ASCII values, 2 KB in total |
| `x-los-content-sha256` | Hex SHA-256 of the body; the server rejects a body that differs |
| `If-None-Match: *` | Upload only if the key does not exist |
| `If-Match: <etag>` | Replace only that version |

```json
{"bucket": "my-bucket", "key": "a.txt", "size": 5, "sha256": "2cf2…", "etag": "\"2cf2…\"",
 "contentType": "text/plain", "url": "https://storage.example.com/api/v1/objects/my-bucket/a.txt"}
```

The `url` in this reply still needs a key; use [sharing](#sharing-files) for one that does not. The ETag of a single upload is its SHA-256. For a multipart object the ETag ends in `-<part count>` and `sha256` is `null`.

### Listing

```json
{"bucket": "my-bucket",
 "objects": [{"key": "reports/a.txt", "size": 5, "content_type": "text/plain", "etag": "\"2cf2…\"",
              "created_at": "2026-01-31T12:00:00.000Z", "updated_at": "2026-01-31T12:00:00.000Z"}],
 "commonPrefixes": ["reports/2026/"],
 "nextCursor": null}
```

`limit` is 1 to 1000 (default 100). With `delimiter=/`, keys that share the text up to the next `/` appear once in `commonPrefixes`. While `nextCursor` is not `null`, request again with `cursor=<nextCursor>`.

### Downloads

Supports `Range` (one range), `If-Range`, `If-Match`, `If-None-Match`, `If-Modified-Since` and `If-Unmodified-Since`. Responses include `ETag`, `Last-Modified`, `Content-Type`, `x-los-sha256` (single uploads) and your `x-los-meta-*` headers. Copying also accepts `x-los-copy-source-if-match`.

## Signed requests (HMAC)

A **bearer** key sends its secret with each request and works only over HTTPS. A **signed** key never sends the secret: you sign each request with it. Use whichever type you were given.

| Header | Value |
|---|---|
| `x-los-date` | UTC time such as `2026-01-31T12:00:00Z`, within 5 minutes of the server's clock |
| `x-los-content-sha256` | Hex SHA-256 of the body (of empty text if there is none), or `UNSIGNED-PAYLOAD` |
| `Authorization` | `LOS1-HMAC-SHA256 Credential=<key id>, SignedHeaders=<names>, Signature=<hex>` |

`Signature` is the hex HMAC-SHA256, keyed with the secret, of these lines joined with `\n` (no trailing newline):

```
LOS1-HMAC-SHA256
<METHOD>
<path and query, exactly as sent>
<signed header names, lowercase, sorted, joined with ";">
<name>:<value, trimmed>            one line per signed header, in the same order
```

You must sign `host`, `x-los-date`, every `x-los-*` header and, when present, `content-type`, `range`, `if-match`, `if-none-match`, `if-modified-since`, `if-unmodified-since` and `if-range`. Check that your HTTP library does not add a `Content-Type` or rewrite the path after you sign.

### Python

```python
# signing.py
import datetime, hashlib, hmac
from urllib.parse import urlsplit
import requests

def signed_request(method, url, key_id, secret, body=b"", headers=None):
    parts = urlsplit(url)
    all_headers = {name.lower(): value for name, value in (headers or {}).items()}
    all_headers["host"] = parts.netloc
    all_headers["x-los-date"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    all_headers["x-los-content-sha256"] = hashlib.sha256(body).hexdigest()
    names = sorted(all_headers)
    target = parts.path + ("?" + parts.query if parts.query else "")
    text = "\n".join(["LOS1-HMAC-SHA256", method, target, ";".join(names)] + [f"{n}:{all_headers[n].strip()}" for n in names])
    signature = hmac.new(secret.encode(), text.encode(), hashlib.sha256).hexdigest()
    all_headers["authorization"] = f"LOS1-HMAC-SHA256 Credential={key_id}, SignedHeaders={';'.join(names)}, Signature={signature}"
    return requests.request(method, url, data=body or None, headers=all_headers, timeout=300)

# signed_request("PUT", f"{base}/api/v1/objects/my-bucket/a.txt", key_id, secret, b"hello", {"Content-Type": "text/plain"})
```

### Node.js

```js
// signing.mjs
import crypto from 'node:crypto';

export function signedFetch(method, url, { keyId, secret, body, headers = {} }) {
  const target = new URL(url);
  const all = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  all['x-los-date'] = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  all['x-los-content-sha256'] = crypto.createHash('sha256').update(body ?? '').digest('hex');
  // fetch sets the Host header itself; it is signed here but not passed in.
  const signed = { ...all, host: target.host };
  const names = Object.keys(signed).sort();
  const text = ['LOS1-HMAC-SHA256', method, target.pathname + target.search, names.join(';'), ...names.map(n => `${n}:${signed[n].trim()}`)].join('\n');
  const signature = crypto.createHmac('sha256', secret).update(text).digest('hex');
  all.authorization = `LOS1-HMAC-SHA256 Credential=${keyId}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return fetch(target, { method, headers: all, body });
}

// await signedFetch('PUT', `${base}/api/v1/objects/my-bucket/a.txt`, { keyId, secret, body: Buffer.from('hello'), headers: { 'content-type': 'text/plain' } });
```

## Errors and retries

Errors are JSON. Branch on `code`; the text may change.

```json
{"error": "Bucket not found", "code": "NoSuchBucket"}
```

| Status | Codes | What to do |
|---|---|---|
| 400 | `InvalidRequest`, `InvalidBucketName`, `InvalidKey`, `KeyTooLong`, `ContentHashMismatch`, `IncompleteBody`, `InvalidPart`, `InvalidPartOrder`, `InvalidPartNumber`, `EntityTooSmall`, `MalformedJSON`, `MetadataTooLarge`, `NotSupported` | Fix the request |
| 401 | `Unauthorized`, `InvalidCredentials`, `AccessKeyRevoked`, `AccessKeyExpired`, `AuthMethodDisabled`, `UnsignedHeaders`, `InvalidDate`, `InvalidContentHash` | Check the key and signature; do not retry unchanged |
| 403 | `AccessDenied`, `ReadOnlyKey`, `Disabled`, `QuotaExceeded`, `HttpsRequired`, `SignedPayloadRequired`, `RequestTimeTooSkewed`, `InvalidUrl`, `ResponseEncryptionRequired`, `PublicLinksDisabled` | Check permissions, quota, clock or link |
| 404 | `NoSuchBucket`, `NoSuchKey`, `NoSuchUpload`, `NoSuchLink`, `NoSuchRoute` | Check names |
| 409 | `BucketAlreadyExists`, `BucketNotEmpty`, `Conflict` | Resolve the conflict |
| 412, 413, 416 | `PreconditionFailed`, `EntityTooLarge`, `InvalidRange` | The condition failed, or the size or range is not allowed |
| 429 | `SlowDown` | Wait the seconds in `Retry-After`, then retry |
| 500, 503, 507 | `InternalError`, `Maintenance`, `InsufficientStorage` | Retry 500 and 503 with increasing delays; report 507 to the administrator |

Repeated authentication failures from one address are rate limited, so do not retry bad credentials in a loop.

## Client libraries

Optional single-file clients are available from your administrator. Each supports both key types, switches to multipart for large uploads, decrypts encrypted responses and also works as a command line tool.

| File | Needs |
|---|---|
| `logiks_storage.py` | Python 3.9+; `cryptography` only to decrypt |
| `logiks-storage-fetch.mjs` | Node.js 20+ |
| `logiks-storage-axios.mjs` | Node.js 20+, `axios` |
| `LogiksStorage.php` | PHP 8.0+ with `curl` and `openssl` |

```python
from logiks_storage import Storage
store = Storage("https://storage.example.com", key_id="LOS…", secret="…")   # or bearer="<key id>.<secret>"
store.upload_file("my-bucket", "report.pdf", "report.pdf")
store.download_file("my-bucket", "report.pdf", "copy.pdf")
```

```js
import { Storage } from './logiks-storage-fetch.mjs';   // or ./logiks-storage-axios.mjs
const store = new Storage({ url: 'https://storage.example.com', keyId: 'LOS…', secret: '…' });
await store.uploadFile('my-bucket', 'report.pdf', 'report.pdf');
await store.downloadFile('my-bucket', 'report.pdf', 'copy.pdf');
```

```php
require 'LogiksStorage.php';
$store = new LogiksStorage('https://storage.example.com', ['key_id' => 'LOS…', 'secret' => '…']);
$store->uploadFile('my-bucket', 'report.pdf', 'report.pdf');
$store->downloadFile('my-bucket', 'report.pdf', 'copy.pdf');
```

The clients create presigned links; use the HTTP API for public links. Parts are held in memory one at a time (8 MiB by default), and the PHP client buffers a download in a temporary file. For a private certificate: Python `ca_file=` or `LOS_CA_FILE`; fetch `NODE_EXTRA_CA_CERTS`; axios `caFile` or `LOS_CA_FILE`; PHP `ca_file` or `LOS_CA_FILE`.

## Encrypted responses

Skip this section unless your administrator gave you a **response key**.

When an application has **Encrypt responses** on, `GET` of an object must carry `x-los-response-encryption: v1`, and the body comes back encrypted with your application's 32-byte response key (given as base64). Without the header the download fails with `403 ResponseEncryptionRequired`. Uploads, listings and `HEAD` are unchanged. This is a second layer on top of TLS, so that proxies and caches in between see only ciphertext.

The client libraries decrypt automatically when given the key:

```python
store = Storage(url, key_id=key_id, secret=secret, response_key=response_key)
data = store.get("my-bucket", "report.pdf")
```

```js
const store = new Storage({ url, keyId, secret, responseKey });
const data = await store.get('my-bucket', 'report.pdf');
```

```php
$data = (new LogiksStorage($url, ['key_id' => $id, 'secret' => $secret, 'response_key' => $responseKey]))->get('my-bucket', 'report.pdf');
```

To decrypt a response you fetched yourself, use `decrypt_response` (Python), `decryptResponse` (Node.js) or `LogiksStorage::decryptResponse` (PHP). With curl, save the headers and body, then run:

```bash
curl --fail-with-body -D headers.txt -o body.enc -H "$auth" -H 'x-los-response-encryption: v1' \
  "$STORAGE_URL/api/v1/objects/my-bucket/report.pdf"
LOS_RESPONSE_KEY='<base64 key>' python3 logiks_storage.py decrypt my-bucket report.pdf headers.txt body.enc report.pdf
```

### Format, for writing your own decryption

Response headers: `x-los-response-encryption: v1`, `x-los-range-start`, `x-los-plaintext-length`, `x-los-total-length`, `x-los-content-type` (the stored type) and `ETag`.

```
body  = "LOSRSP01" | salt (16 bytes) | chunk 0 | chunk 1 | …
chunk = AES-256-GCM(up to 65536 bytes of plaintext) | tag (16 bytes)
IV    = chunk number as 12 bytes, big-endian
AAD   = one byte: 1 for the last chunk, otherwise 0
key   = HKDF-SHA256(ikm = response key, salt = salt, info, 32 bytes)
info  = "los-response-v1\n<bucket>\n<key>\n<ETag>\n<range start>\n<plaintext length>\n<total length>"
```

`<bucket>` and `<key>` are the ones **you asked for**, not values taken from the response. A correct client also requires the encryption header to be present (otherwise a downgrade goes unnoticed), checks that the range matches the request (a full download has start 0 and plaintext length equal to total length), and discards everything if any chunk fails.

## Design notes

- **Browsers on other origins cannot call the API** (there is no CORS). Send uploads and API calls through your backend. Browsers can follow shared links.
- There is no object versioning: replaced and deleted files cannot be recovered through the API.
- Also not available: access rules per object, public buckets, automatic expiry of objects, form `POST` uploads, `Content-Range` uploads, several ranges in one request and event notifications.
