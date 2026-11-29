#!/usr/bin/env python3
"""Client for Logiks Object Storage. Python 3.9+, standard library only;
decrypting encrypted responses also needs:  pip install cryptography

    from logiks_storage import Storage
    store = Storage("https://storage.example.com", key_id="LOS...", secret="...")
    store.upload_file("media", "videos/intro.mp4", "intro.mp4")
    store.download_file("media", "videos/intro.mp4", "copy.mp4")

Command line (settings come from LOS_URL, LOS_KEY_ID and LOS_SECRET, or LOS_KEY
for a bearer key; LOS_RESPONSE_KEY, LOS_CA_FILE and LOS_PART_SIZE are optional):

    logiks_storage.py buckets | create-bucket B | delete-bucket B | ls B [prefix]
    logiks_storage.py put B KEY FILE|- [content-type]
    logiks_storage.py get B KEY FILE|- [first-last]
    logiks_storage.py head B KEY | rm B KEY | copy B KEY B2 KEY2
    logiks_storage.py presign B KEY [get|put] [seconds]
    logiks_storage.py decrypt B KEY HEADERS_FILE BODY_FILE OUT_FILE|-
"""
import base64
import datetime
import hashlib
import hmac
import http.client
import io
import json
import os
import ssl
import sys
import tempfile
from urllib.parse import quote, urlencode, urlsplit

BLOCK = 1024 * 1024


class StorageError(Exception):
    def __init__(self, status, code, message):
        super().__init__(f"{message} ({status} {code})")
        self.status, self.code = status, code


def _key_path(key):
    return "/".join(quote(part, safe="") for part in key.split("/"))


class Storage:
    def __init__(self, url, key_id=None, secret=None, bearer=None, response_key=None, ca_file=None, part_size=8 * BLOCK, timeout=300):
        parts = urlsplit(url)
        if parts.scheme not in ("https", "http"):
            raise ValueError("The URL must start with https:// or http://")
        if not bearer and not (key_id and secret):
            raise ValueError("Give key_id and secret, or a bearer token")
        self.scheme, self.netloc, self.base = parts.scheme, parts.netloc, parts.path.rstrip("/")
        self.key_id, self.secret, self.bearer = key_id, secret, bearer
        self.response_key = base64.b64decode(response_key) if response_key else None
        self.context = ssl.create_default_context(cafile=ca_file) if parts.scheme == "https" else None
        self.part_size, self.timeout = part_size, timeout

    # ---- Requests ----
    def _headers(self, method, target, headers, content_sha):
        headers = {name.lower(): str(value) for name, value in headers.items()}
        headers["host"] = self.netloc
        if self.bearer:
            headers["authorization"] = f"Bearer {self.bearer}"
            headers["x-los-content-sha256"] = content_sha
            return headers
        headers["x-los-date"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        headers["x-los-content-sha256"] = content_sha
        names = sorted(headers)
        text = "\n".join(["LOS1-HMAC-SHA256", method, target, ";".join(names)] + [f"{n}:{headers[n].strip()}" for n in names])
        signature = hmac.new(self.secret.encode(), text.encode(), hashlib.sha256).hexdigest()
        headers["authorization"] = f"LOS1-HMAC-SHA256 Credential={self.key_id}, SignedHeaders={';'.join(names)}, Signature={signature}"
        return headers

    def request(self, method, path, query=None, headers=None, body=None, length=None, content_sha=None):
        """Returns the open response of a successful request; raises StorageError otherwise."""
        target = self.base + path
        query = {k: v for k, v in (query or {}).items() if v is not None}
        if query:
            target += "?" + urlencode(query, quote_via=quote)
        headers = dict(headers or {})
        if isinstance(body, (bytes, bytearray)):
            length, content_sha = len(body), hashlib.sha256(body).hexdigest()
        if method in ("PUT", "POST"):
            if "x-los-copy-source" not in headers:
                headers.setdefault("content-type", "application/octet-stream")
            headers["content-length"] = str(length or 0)
        signed = self._headers(method, target, headers, content_sha or hashlib.sha256(b"").hexdigest())
        if self.scheme == "https":
            connection = http.client.HTTPSConnection(self.netloc, context=self.context, timeout=self.timeout)
        else:
            connection = http.client.HTTPConnection(self.netloc, timeout=self.timeout)
        connection.request(method, target, body=body, headers=signed)
        response = connection.getresponse()
        if response.status >= 300 and response.status != 304:
            data = response.read()
            try:
                error = json.loads(data)
            except ValueError:
                error = {}
            connection.close()
            raise StorageError(response.status, error.get("code", "Error"), error.get("error", response.reason))
        return response

    def _json(self, method, path, query=None, headers=None, data=None):
        body = None
        headers = dict(headers or {})
        if data is not None:
            body = json.dumps(data).encode()
            headers["content-type"] = "application/json"
        with self.request(method, path, query, headers, body) as response:
            content = response.read()
        return json.loads(content) if content else None

    # ---- Buckets and objects ----
    def list_buckets(self):
        return self._json("GET", "/api/v1/buckets")["buckets"]

    def create_bucket(self, bucket):
        return self._json("PUT", f"/api/v1/buckets/{quote(bucket, safe='')}")

    def delete_bucket(self, bucket):
        self._json("DELETE", f"/api/v1/buckets/{quote(bucket, safe='')}")

    def list(self, bucket, prefix="", delimiter="", limit=100, cursor=None, start_after=None):
        return self._json("GET", f"/api/v1/objects/{quote(bucket, safe='')}",
                          {"prefix": prefix or None, "delimiter": delimiter or None, "limit": limit, "cursor": cursor, "startAfter": start_after})

    def list_all(self, bucket, prefix=""):
        cursor = None
        while True:
            page = self.list(bucket, prefix, limit=1000, cursor=cursor)
            yield from page["objects"]
            cursor = page["nextCursor"]
            if not cursor:
                return

    def _object(self, bucket, key):
        return f"/api/v1/objects/{quote(bucket, safe='')}/{_key_path(key)}"

    @staticmethod
    def _upload_headers(content_type, metadata, if_none_match=None, if_match=None):
        headers = {f"x-los-meta-{k}": v for k, v in (metadata or {}).items()}
        for name, value in (("content-type", content_type), ("if-none-match", if_none_match), ("if-match", if_match)):
            if value:
                headers[name] = value
        return headers

    def put(self, bucket, key, data, content_type=None, metadata=None, if_none_match=None, if_match=None):
        """Uploads bytes in one request."""
        headers = self._upload_headers(content_type, metadata, if_none_match, if_match)
        return self._json_upload("PUT", self._object(bucket, key), headers, bytes(data))

    def _json_upload(self, method, path, headers, body):
        with self.request(method, path, headers=headers, body=body) as response:
            return json.loads(response.read())

    def upload_file(self, bucket, key, source, content_type=None, metadata=None):
        """Uploads a path or a binary stream, switching to multipart when it is large."""
        stream = open(source, "rb") if isinstance(source, (str, os.PathLike)) else source
        try:
            first = self._read(stream, self.part_size)
            if len(first) < self.part_size:
                return self.put(bucket, key, first, content_type, metadata)
            headers = self._upload_headers(content_type, metadata)
            upload = self._json("POST", f"/api/v1/multipart/{quote(bucket, safe='')}/{_key_path(key)}", headers=headers)["uploadId"]
            try:
                parts, chunk = [], first
                while chunk:
                    number = len(parts) + 1
                    part = self.upload_part(upload, number, chunk)
                    parts.append({"partNumber": number, "etag": part["etag"]})
                    chunk = self._read(stream, self.part_size)
                return self.complete_upload(upload, parts)
            except BaseException:
                self.abort_upload(upload)
                raise
        finally:
            if stream is not source:
                stream.close()

    @staticmethod
    def _read(stream, size):
        buffer = io.BytesIO()
        while buffer.tell() < size:
            chunk = stream.read(size - buffer.tell())
            if not chunk:
                break
            buffer.write(chunk)
        return buffer.getvalue()

    def upload_part(self, upload_id, number, data):
        return self._json_upload("PUT", f"/api/v1/multipart/{upload_id}/{number}", {}, data)

    def complete_upload(self, upload_id, parts):
        return self._json("POST", f"/api/v1/multipart/{upload_id}/complete", data={"parts": parts})

    def abort_upload(self, upload_id):
        self._json("DELETE", f"/api/v1/multipart/{upload_id}")

    def head(self, bucket, key):
        with self.request("HEAD", self._object(bucket, key)) as response:
            return {k.lower(): v for k, v in response.getheaders()}

    def download(self, bucket, key, output, byte_range=None):
        """Writes the object (or an inclusive (first, last) range) to a binary stream.
        With a response key the body is decrypted and anything unencrypted is refused."""
        headers = {}
        if byte_range:
            headers["range"] = f"bytes={byte_range[0]}-{byte_range[1]}"
        if self.response_key:
            headers["x-los-response-encryption"] = "v1"
        with self.request("GET", self._object(bucket, key), headers=headers) as response:
            received = {k.lower(): v for k, v in response.getheaders()}
            if byte_range and response.status != 206:
                raise StorageError(response.status, "RangeIgnored", "The server did not return the requested range")
            if self.response_key:
                decrypt_response(self.response_key, bucket, key, received, response, output,
                                 first=byte_range[0] if byte_range else None)
                return received
            digest, size = hashlib.sha256(), 0
            while True:
                chunk = response.read(BLOCK)
                if not chunk:
                    break
                digest.update(chunk)
                size += len(chunk)
                output.write(chunk)
            if size != int(received.get("content-length", size)):
                raise StorageError(0, "IncompleteBody", "The download was cut short")
            if not byte_range and received.get("x-los-sha256") not in (None, digest.hexdigest()):
                raise StorageError(0, "ChecksumMismatch", "The downloaded data does not match its checksum")
            return received

    def get(self, bucket, key, byte_range=None):
        output = io.BytesIO()
        self.download(bucket, key, output, byte_range)
        return output.getvalue()

    def download_file(self, bucket, key, path, byte_range=None):
        """The file appears only once the whole download has been verified."""
        return _write_atomically(path, lambda out: self.download(bucket, key, out, byte_range))

    def delete(self, bucket, key):
        self._json("DELETE", self._object(bucket, key))

    def delete_many(self, bucket, keys):
        return self._json("POST", f"/api/v1/delete/{quote(bucket, safe='')}", data={"keys": list(keys)})

    def copy(self, source_bucket, source_key, bucket, key):
        headers = {"x-los-copy-source": f"{quote(source_bucket, safe='')}/{_key_path(source_key)}"}
        with self.request("PUT", self._object(bucket, key), headers=headers, body=b"") as response:
            return json.loads(response.read())

    def presign(self, bucket, key, method="GET", ttl=3600):
        return self._json("GET", f"/api/v1/url/{quote(bucket, safe='')}/{_key_path(key)}", {"method": method.upper(), "ttl": ttl})


# ---- Encrypted responses ----
def decrypt_response(response_key, bucket, key, headers, source, output, first=None):
    """Decrypts a response body read from source. headers must have lowercase names.
    first is the start of the requested range, or None for the whole object."""
    try:
        from cryptography.exceptions import InvalidTag
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        raise SystemExit("Decrypting needs the cryptography package: pip install cryptography")

    def fail(message):
        raise StorageError(0, "DecryptionFailed", message)

    if headers.get("x-los-response-encryption") != "v1":
        fail("The response is not encrypted, but a response key is configured")
    start, length, total = (int(headers[f"x-los-{n}"]) for n in ("range-start", "plaintext-length", "total-length"))
    if (first is None and (start != 0 or length != total)) or (first is not None and start != first):
        fail("The response is not the part of the object that was asked for")
    magic, salt = Storage._read(source, 8), Storage._read(source, 16)
    if magic != b"LOSRSP01" or len(salt) != 16:
        fail("Not an encrypted response")
    info = f"los-response-v1\n{bucket}\n{key}\n{headers['etag']}\n{start}\n{length}\n{total}".encode()
    # HKDF-SHA256 for a single 32-byte block.
    prk = hmac.new(salt, response_key, hashlib.sha256).digest()
    cipher = AESGCM(hmac.new(prk, info + b"\x01", hashlib.sha256).digest())
    sealed = 65536 + 16
    chunk, index, written = Storage._read(source, sealed), 0, 0
    while True:
        following = Storage._read(source, sealed)
        try:
            plain = cipher.decrypt(index.to_bytes(12, "big"), chunk, b"\x00" if following else b"\x01")
        except InvalidTag:
            fail("The data is damaged, truncated or altered, or the response key is wrong")
        output.write(plain)
        written += len(plain)
        if not following:
            break
        chunk, index = following, index + 1
    if written != length:
        fail("The decrypted length is wrong")


def _write_atomically(path, write):
    handle, temporary = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), suffix=".part")
    try:
        with os.fdopen(handle, "wb") as output:
            result = write(output)
        os.replace(temporary, path)
        return result
    except BaseException:
        os.unlink(temporary)
        raise


# ---- Command line ----
def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    command, args = argv[0], argv[1:]
    env = os.environ
    if command == "decrypt":
        bucket, key, headers_file, body_file, out = args
        headers = {}
        with open(headers_file, encoding="latin-1") as lines:
            for line in lines:
                name, colon, value = line.partition(":")
                if colon:
                    headers[name.strip().lower()] = value.strip()
        content_range = headers.get("content-range", "")
        first = int(content_range.split()[1].split("-")[0]) if content_range.startswith("bytes ") else None
        secret = base64.b64decode(env["LOS_RESPONSE_KEY"])
        with open(body_file, "rb") as body:
            run = lambda output: decrypt_response(secret, bucket, key, headers, body, output, first)
            run(sys.stdout.buffer) if out == "-" else _write_atomically(out, run)
        return 0
    store = Storage(env.get("LOS_URL", "https://localhost:8080"), key_id=env.get("LOS_KEY_ID"), secret=env.get("LOS_SECRET"), bearer=env.get("LOS_KEY"),
                    response_key=env.get("LOS_RESPONSE_KEY"), ca_file=env.get("LOS_CA_FILE"), part_size=int(env.get("LOS_PART_SIZE", 8 * BLOCK)))
    show = lambda value: print(json.dumps(value, ensure_ascii=False))
    if command == "buckets":
        show(store.list_buckets())
    elif command == "create-bucket":
        show(store.create_bucket(args[0]))
    elif command == "delete-bucket":
        store.delete_bucket(args[0])
    elif command == "ls":
        show(list(store.list_all(args[0], args[1] if len(args) > 1 else "")))
    elif command == "put":
        source = sys.stdin.buffer if args[2] == "-" else args[2]
        show(store.upload_file(args[0], args[1], source, args[3] if len(args) > 3 else None))
    elif command == "get":
        span = tuple(int(n) for n in args[3].split("-")) if len(args) > 3 else None
        if args[2] == "-":
            store.download(args[0], args[1], sys.stdout.buffer, span)
        else:
            store.download_file(args[0], args[1], args[2], span)
    elif command == "head":
        show(store.head(args[0], args[1]))
    elif command == "rm":
        store.delete(args[0], args[1])
    elif command == "copy":
        show(store.copy(*args[:4]))
    elif command == "presign":
        show(store.presign(args[0], args[1], args[2] if len(args) > 2 else "GET", int(args[3]) if len(args) > 3 else 3600))
    else:
        print(f"Unknown command: {command}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (StorageError, OSError, ValueError, KeyError, IndexError) as error:
        print(f"Error: {error!r}" if isinstance(error, (KeyError, IndexError)) else f"Error: {error}", file=sys.stderr)
        sys.exit(1)
