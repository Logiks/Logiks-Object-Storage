<?php
/**
 * Client for Logiks Object Storage. PHP 8.0+ with the curl and openssl extensions.
 *
 *   require 'LogiksStorage.php';
 *   $store = new LogiksStorage('https://storage.example.com', ['key_id' => 'LOS...', 'secret' => '...']);
 *   $store->uploadFile('media', 'videos/intro.mp4', 'intro.mp4');
 *   $store->downloadFile('media', 'videos/intro.mp4', 'copy.mp4');
 *
 * Command line (LOS_URL, LOS_KEY_ID and LOS_SECRET, or LOS_KEY for a bearer key;
 * LOS_RESPONSE_KEY, LOS_CA_FILE and LOS_PART_SIZE are optional):
 *   php LogiksStorage.php buckets | create-bucket B | delete-bucket B | ls B [prefix]
 *   php LogiksStorage.php put B KEY FILE|- [content-type]
 *   php LogiksStorage.php get B KEY FILE|- [first-last]
 *   php LogiksStorage.php head B KEY | rm B KEY | copy B KEY B2 KEY2 | presign B KEY [get|put] [seconds]
 */

class LogiksStorageException extends RuntimeException
{
    public function __construct(public int $status, public string $errorCode, string $message)
    {
        parent::__construct("$message ($status $errorCode)");
    }
}

class LogiksStorage
{
    private const SEALED = 65536 + 16;
    private string $url;

    /** Options: key_id and secret, or bearer; response_key, ca_file, part_size, timeout. */
    public function __construct(string $url, private array $options = [])
    {
        if (empty($options['bearer']) && (empty($options['key_id']) || empty($options['secret']))) {
            throw new InvalidArgumentException('Give key_id and secret, or a bearer token');
        }
        $this->url = rtrim($url, '/');
    }

    private static function keyPath(string $key): string
    {
        return implode('/', array_map('rawurlencode', explode('/', $key)));
    }

    private function objectPath(string $bucket, string $key): string
    {
        return '/api/v1/objects/' . rawurlencode($bucket) . '/' . self::keyPath($key);
    }

    /**
     * Sends a request. $body is a string; $sink, if given, receives a successful
     * response body. Returns [status, headers, body].
     */
    public function request(string $method, string $path, array $query = [], array $headers = [], ?string $body = null, $sink = null): array
    {
        $query = array_filter($query, fn($v) => $v !== null && $v !== '');
        $url = $this->url . $path . ($query ? '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986) : '');
        $parts = parse_url($url);
        $host = $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
        $target = $parts['path'] . (isset($parts['query']) ? '?' . $parts['query'] : '');
        $headers = array_change_key_case($headers, CASE_LOWER);
        $writes = $method === 'PUT' || $method === 'POST';
        if ($writes && !isset($headers['x-los-copy-source'])) {
            $headers['content-type'] ??= 'application/octet-stream';
        }
        $headers['host'] = $host;
        $headers['x-los-content-sha256'] = hash('sha256', $body ?? '');
        if (!empty($this->options['bearer'])) {
            $headers['authorization'] = 'Bearer ' . $this->options['bearer'];
        } else {
            $headers['x-los-date'] = gmdate('Y-m-d\TH:i:s\Z');
            ksort($headers, SORT_STRING);
            $names = implode(';', array_keys($headers));
            $lines = ['LOS1-HMAC-SHA256', $method, $target, $names];
            foreach ($headers as $name => $value) {
                $lines[] = $name . ':' . trim($value);
            }
            $signature = hash_hmac('sha256', implode("\n", $lines), $this->options['secret']);
            $headers['authorization'] = "LOS1-HMAC-SHA256 Credential={$this->options['key_id']}, SignedHeaders=$names, Signature=$signature";
        }
        $send = ['Expect:'];
        foreach ($headers as $name => $value) {
            $send[] = "$name: $value";
        }
        // Stop curl adding a content type of its own, which would not be signed.
        if (!isset($headers['content-type'])) {
            $send[] = 'Content-Type:';
        }

        $received = [];
        $status = 0;
        $content = '';
        $curl = curl_init($url);
        $settings = [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $send,
            CURLOPT_PATH_AS_IS => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => 20,
            CURLOPT_TIMEOUT => $this->options['timeout'] ?? 0,
            CURLOPT_HEADERFUNCTION => function ($handle, $line) use (&$received, &$status) {
                if (preg_match('#^HTTP/\S+ (\d{3})#', $line, $m)) {
                    $status = (int) $m[1];
                    $received = [];
                } elseif (str_contains($line, ':')) {
                    [$name, $value] = explode(':', $line, 2);
                    $received[strtolower(trim($name))] = trim($value);
                }
                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION => function ($handle, $data) use (&$content, &$status, $sink) {
                if ($sink !== null && $status < 300) {
                    $sink($data);
                } else {
                    $content .= $data;
                }
                return strlen($data);
            },
        ];
        if ($method === 'HEAD') {
            $settings[CURLOPT_NOBODY] = true;
        } elseif ($writes) {
            $settings[CURLOPT_POSTFIELDS] = $body ?? '';
        }
        if (!empty($this->options['ca_file'])) {
            $settings[CURLOPT_CAINFO] = $this->options['ca_file'];
        }
        curl_setopt_array($curl, $settings);
        $ok = curl_exec($curl);
        $failure = curl_error($curl);
        if ($ok === false) {
            throw new LogiksStorageException(0, 'Network', $failure ?: 'The request failed');
        }
        if ($status >= 300 && $status !== 304) {
            $error = json_decode($content, true) ?: [];
            throw new LogiksStorageException($status, $error['code'] ?? 'Error', $error['error'] ?? 'Request failed');
        }
        return [$status, $received, $content];
    }

    private function json(string $method, string $path, array $query = [], array $headers = [], ?array $data = null, ?string $body = null): ?array
    {
        if ($data !== null) {
            $body = json_encode($data, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            $headers['content-type'] = 'application/json';
        }
        [, , $content] = $this->request($method, $path, $query, $headers, $body);
        return $content === '' ? null : json_decode($content, true, 64, JSON_THROW_ON_ERROR);
    }

    public function listBuckets(): array { return $this->json('GET', '/api/v1/buckets')['buckets']; }
    public function createBucket(string $bucket): array { return $this->json('PUT', '/api/v1/buckets/' . rawurlencode($bucket)); }
    public function deleteBucket(string $bucket): void { $this->json('DELETE', '/api/v1/buckets/' . rawurlencode($bucket)); }

    /** Query options: prefix, delimiter, limit, cursor, startAfter. */
    public function list(string $bucket, array $query = []): array
    {
        return $this->json('GET', '/api/v1/objects/' . rawurlencode($bucket), $query);
    }

    public function listAll(string $bucket, string $prefix = ''): Generator
    {
        $cursor = null;
        do {
            $page = $this->list($bucket, ['prefix' => $prefix, 'limit' => 1000, 'cursor' => $cursor]);
            foreach ($page['objects'] as $object) {
                yield $object;
            }
            $cursor = $page['nextCursor'];
        } while ($cursor);
    }

    /** Options: content_type, metadata, if_none_match, if_match. */
    private static function uploadHeaders(array $options): array
    {
        $headers = [];
        foreach ($options['metadata'] ?? [] as $name => $value) {
            $headers["x-los-meta-$name"] = $value;
        }
        foreach (['content_type' => 'content-type', 'if_none_match' => 'if-none-match', 'if_match' => 'if-match'] as $option => $header) {
            if (!empty($options[$option])) {
                $headers[$header] = $options[$option];
            }
        }
        return $headers;
    }

    public function put(string $bucket, string $key, string $data, array $options = []): array
    {
        return $this->json('PUT', $this->objectPath($bucket, $key), [], self::uploadHeaders($options), null, $data);
    }

    /** Uploads a file path or an open stream, using multipart when it is large. */
    public function uploadFile(string $bucket, string $key, $source, array $options = []): array
    {
        $stream = is_string($source) ? fopen($source, 'rb') : $source;
        if (!$stream) {
            throw new RuntimeException('Cannot read the source file');
        }
        $size = (int) ($this->options['part_size'] ?? 8 * 1024 * 1024);
        $read = function () use ($stream, $size): string {
            $data = '';
            while (strlen($data) < $size && !feof($stream)) {
                $chunk = fread($stream, $size - strlen($data));
                if ($chunk === false) {
                    throw new RuntimeException('Reading the source failed');
                }
                $data .= $chunk;
            }
            return $data;
        };
        try {
            $chunk = $read();
            if (strlen($chunk) < $size) {
                return $this->put($bucket, $key, $chunk, $options);
            }
            $upload = $this->json('POST', '/api/v1/multipart/' . rawurlencode($bucket) . '/' . self::keyPath($key), [], self::uploadHeaders($options))['uploadId'];
            try {
                $parts = [];
                while ($chunk !== '') {
                    $part = $this->uploadPart($upload, count($parts) + 1, $chunk);
                    $parts[] = ['partNumber' => $part['partNumber'], 'etag' => $part['etag']];
                    $chunk = $read();
                }
                return $this->completeUpload($upload, $parts);
            } catch (Throwable $e) {
                $this->abortUpload($upload);
                throw $e;
            }
        } finally {
            if (is_string($source)) {
                fclose($stream);
            }
        }
    }

    public function uploadPart(string $uploadId, int $number, string $data): array { return $this->json('PUT', "/api/v1/multipart/$uploadId/$number", [], [], null, $data); }
    public function completeUpload(string $uploadId, array $parts): array { return $this->json('POST', "/api/v1/multipart/$uploadId/complete", [], [], ['parts' => $parts]); }
    public function abortUpload(string $uploadId): void { $this->json('DELETE', "/api/v1/multipart/$uploadId"); }

    public function head(string $bucket, string $key): array
    {
        return $this->request('HEAD', $this->objectPath($bucket, $key))[1];
    }

    /**
     * Writes the object, or the inclusive range [first, last], to an open stream.
     * With a response key the body is decrypted and anything unencrypted is refused.
     */
    public function download(string $bucket, string $key, $output, ?array $range = null): array
    {
        $headers = [];
        if ($range) {
            $headers['range'] = "bytes={$range[0]}-{$range[1]}";
        }
        $encrypted = !empty($this->options['response_key']);
        if ($encrypted) {
            $headers['x-los-response-encryption'] = 'v1';
        }
        // The body is collected on disk (or in memory when small) and verified before use.
        $buffer = fopen('php://temp/maxmemory:8388608', 'w+b');
        [$status, $received] = $this->request('GET', $this->objectPath($bucket, $key), [], $headers, null, fn($data) => fwrite($buffer, $data));
        if ($range && $status !== 206) {
            throw new LogiksStorageException($status, 'RangeIgnored', 'The server did not return the requested range');
        }
        $length = ftell($buffer);
        rewind($buffer);
        if (isset($received['content-length']) && $length !== (int) $received['content-length']) {
            throw new LogiksStorageException(0, 'IncompleteBody', 'The download was cut short');
        }
        if ($encrypted) {
            self::decryptResponse(base64_decode($this->options['response_key']), $bucket, $key, $received, $buffer, $output, $range[0] ?? null);
        } else {
            if (!$range && isset($received['x-los-sha256'])) {
                $hash = hash_init('sha256');
                hash_update_stream($hash, $buffer);
                if (!hash_equals($received['x-los-sha256'], hash_final($hash))) {
                    throw new LogiksStorageException(0, 'ChecksumMismatch', 'The downloaded data does not match its checksum');
                }
                rewind($buffer);
            }
            stream_copy_to_stream($buffer, $output);
        }
        fclose($buffer);
        return $received;
    }

    public function get(string $bucket, string $key, ?array $range = null): string
    {
        $out = fopen('php://temp', 'w+b');
        $this->download($bucket, $key, $out, $range);
        rewind($out);
        return stream_get_contents($out);
    }

    /** The file appears only once the whole download has been verified. */
    public function downloadFile(string $bucket, string $key, string $path, ?array $range = null): void
    {
        $temporary = $path . '.' . bin2hex(random_bytes(6)) . '.part';
        $out = fopen($temporary, 'xb');
        try {
            $this->download($bucket, $key, $out, $range);
            fclose($out);
            rename($temporary, $path);
        } catch (Throwable $e) {
            fclose($out);
            unlink($temporary);
            throw $e;
        }
    }

    /** Decrypts an encrypted response. $headers must have lowercase names. */
    public static function decryptResponse(string $responseKey, string $bucket, string $key, array $headers, $source, $output, ?int $first = null): void
    {
        $fail = function (string $message): never {
            throw new LogiksStorageException(0, 'DecryptionFailed', $message);
        };
        if (($headers['x-los-response-encryption'] ?? '') !== 'v1') {
            $fail('The response is not encrypted, but a response key is configured');
        }
        $start = (int) $headers['x-los-range-start'];
        $length = (int) $headers['x-los-plaintext-length'];
        $total = (int) $headers['x-los-total-length'];
        if ($first === null ? ($start !== 0 || $length !== $total) : $start !== $first) {
            $fail('The response is not the part of the object that was asked for');
        }
        $read = function (int $n) use ($source): string {
            $data = '';
            while (strlen($data) < $n && !feof($source)) {
                $data .= fread($source, $n - strlen($data));
            }
            return $data;
        };
        $magic = $read(8);
        $salt = $read(16);
        if ($magic !== 'LOSRSP01' || strlen($salt) !== 16) {
            $fail('Not an encrypted response');
        }
        $info = "los-response-v1\n$bucket\n$key\n{$headers['etag']}\n$start\n$length\n$total";
        $derived = hash_hkdf('sha256', $responseKey, 32, $info, $salt);
        $chunk = $read(self::SEALED);
        $written = 0;
        for ($index = 0; ; $index++) {
            $next = $read(self::SEALED);
            $iv = str_repeat("\0", 4) . pack('J', $index);
            $plain = strlen($chunk) < 16 ? false : openssl_decrypt(substr($chunk, 0, -16), 'aes-256-gcm', $derived, OPENSSL_RAW_DATA, $iv, substr($chunk, -16), $next === '' ? "\x01" : "\x00");
            if ($plain === false) {
                $fail('The data is damaged, truncated or altered, or the response key is wrong');
            }
            fwrite($output, $plain);
            $written += strlen($plain);
            if ($next === '') {
                break;
            }
            $chunk = $next;
        }
        if ($written !== $length) {
            $fail('The decrypted length is wrong');
        }
    }

    public function delete(string $bucket, string $key): void { $this->json('DELETE', $this->objectPath($bucket, $key)); }
    public function deleteMany(string $bucket, array $keys): array { return $this->json('POST', '/api/v1/delete/' . rawurlencode($bucket), [], [], ['keys' => array_values($keys)]); }

    public function copy(string $sourceBucket, string $sourceKey, string $bucket, string $key): array
    {
        return $this->json('PUT', $this->objectPath($bucket, $key), [], ['x-los-copy-source' => rawurlencode($sourceBucket) . '/' . self::keyPath($sourceKey)], null, '');
    }

    public function presign(string $bucket, string $key, string $method = 'GET', int $ttl = 3600): array
    {
        return $this->json('GET', '/api/v1/url/' . rawurlencode($bucket) . '/' . self::keyPath($key), ['method' => strtoupper($method), 'ttl' => $ttl]);
    }
}

if (PHP_SAPI === 'cli' && isset($argv[0]) && realpath($argv[0]) === __FILE__) {
    $env = fn(string $name) => getenv($name) ?: null;
    $args = array_slice($argv, 2);
    $show = function ($value): void { echo json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n"; };
    $range = fn(?string $text) => $text ? array_map('intval', explode('-', $text)) : null;
    try {
        $store = new LogiksStorage($env('LOS_URL') ?? 'https://localhost:8080', array_filter([
            'key_id' => $env('LOS_KEY_ID'), 'secret' => $env('LOS_SECRET'), 'bearer' => $env('LOS_KEY'),
            'response_key' => $env('LOS_RESPONSE_KEY'), 'ca_file' => $env('LOS_CA_FILE'), 'part_size' => $env('LOS_PART_SIZE'),
        ]));
        switch ($argv[1] ?? '') {
            case 'buckets': $show($store->listBuckets()); break;
            case 'create-bucket': $show($store->createBucket($args[0])); break;
            case 'delete-bucket': $store->deleteBucket($args[0]); break;
            case 'ls': $show(iterator_to_array($store->listAll($args[0], $args[1] ?? ''), false)); break;
            case 'put': $show($store->uploadFile($args[0], $args[1], $args[2] === '-' ? STDIN : $args[2], ['content_type' => $args[3] ?? null])); break;
            case 'get':
                if ($args[2] === '-') { $store->download($args[0], $args[1], STDOUT, $range($args[3] ?? null)); }
                else { $store->downloadFile($args[0], $args[1], $args[2], $range($args[3] ?? null)); }
                break;
            case 'head': $show($store->head($args[0], $args[1])); break;
            case 'rm': $store->delete($args[0], $args[1]); break;
            case 'copy': $show($store->copy($args[0], $args[1], $args[2], $args[3])); break;
            case 'presign': $show($store->presign($args[0], $args[1], $args[2] ?? 'GET', (int) ($args[3] ?? 3600))); break;
            default:
                fwrite(STDERR, "Commands: buckets, create-bucket, delete-bucket, ls, put, get, head, rm, copy, presign\n");
                exit(2);
        }
    } catch (Throwable $e) {
        fwrite(STDERR, 'Error: ' . $e->getMessage() . "\n");
        exit(1);
    }
}
