// The client libraries against a real server: the same scenarios for each.
// PHP runs from PATH, or else in the php:8.3-cli Docker image; Python decryption
// needs the cryptography package (set PYTHON to a virtualenv's interpreter).
// Anything unavailable is reported as skipped.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { testServer, client } from './http.js';
import { ROOT, cleanEnv } from './project.js';
import { createKey } from '../src/services/accesskeys.js';
import { responseKey } from '../src/services/applications.js';

const PYTHON = process.env.PYTHON || 'python3';
const PHP_IMAGE = process.env.PHP_IMAGE || 'php:8.3-cli';
const works = (file, args) => spawnSync(file, args, { stdio: 'ignore', timeout: 20_000 }).status === 0;
const hasPython = works(PYTHON, ['--version']);
const hasCryptography = hasPython && works(PYTHON, ['-c', 'import cryptography']);
const php = works('php', ['--version']) ? 'local' : works('docker', ['image', 'inspect', PHP_IMAGE]) ? 'docker' : null;

let t, plain, secret, bearer, responseSecret, work, container, proxy, tamper = null;

before(async () => {
  t = await testServer({ MIN_PART_SIZE: '1024' }, { certNames: ['localhost', '127.0.0.1', 'host.docker.internal'] });
  plain = await client(t, { name: 'plain' });
  secret = await client(t, { name: 'secret', app: { encrypt_responses: true } });
  bearer = await createKey(t.ctx, plain.app, { name: 'bearer', auth_type: 'bearer' }, 'test');
  responseSecret = (await responseKey(t.ctx, secret.tenant, secret.app)).toString('base64');
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'los-clients-'));
  fs.chmodSync(work, 0o755);
  fs.copyFileSync(t.cert.ca, path.join(work, 'ca.pem'));
  fs.chmodSync(path.join(work, 'ca.pem'), 0o644);
  if (php === 'docker') {
    container = execFileSync('docker', ['run', '-d', '--rm', '--add-host', 'host.docker.internal:host-gateway', '-v', `${path.join(ROOT, 'docs/clients')}:/clients:ro`, '-v', `${work}:${work}`, PHP_IMAGE, 'sleep', '600'], { encoding: 'utf8' }).trim();
  }
  // A proxy that can alter responses, as an attacker in the middle would.
  proxy = https.createServer({ cert: fs.readFileSync(t.cert.cert), key: fs.readFileSync(t.cert.key) }, (req, res) => {
    const upstream = https.request({ host: '127.0.0.1', port: t.server.ports.api, path: req.url, method: req.method, headers: req.headers, ca: t.ca, servername: 'localhost' }, answer => {
      const parts = [];
      answer.on('data', d => parts.push(d));
      answer.on('end', () => {
        let body = Buffer.concat(parts);
        const headers = { ...answer.headers };
        if (tamper && req.method === 'GET' && answer.statusCode < 300) { body = tamper(body, headers); headers['content-length'] = String(body.length); }
        res.writeHead(answer.statusCode, headers).end(body);
      });
    });
    req.pipe(upstream);
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
});
after(async () => {
  if (container) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
  proxy?.closeAllConnections(); proxy?.close();
  await t.destroy();
  fs.rmSync(work, { recursive: true, force: true });
});

const CLIENTS = {
  'Node (fetch)': { available: true, command: () => [process.execPath, [path.join(ROOT, 'docs/clients/logiks-storage-fetch.mjs')]] },
  'Node (axios)': { available: true, command: () => [process.execPath, [path.join(ROOT, 'docs/clients/logiks-storage-axios.mjs')]] },
  Python: { available: hasPython, reason: 'python3 is not installed', decrypts: hasCryptography, command: () => [PYTHON, [path.join(ROOT, 'docs/clients/logiks_storage.py')]] },
  PHP: { available: Boolean(php), reason: 'neither php nor its Docker image is available', host: () => php === 'docker' ? 'host.docker.internal' : 'localhost',
    command: env => php === 'local' ? ['php', [path.join(ROOT, 'docs/clients/LogiksStorage.php')]] : ['docker', ['exec', '-i', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), container, 'php', '/clients/LogiksStorage.php']] }
};

function run(spec, settings, args, { input, port = t.server.ports.api } = {}) {
  const env = { LOS_URL: `https://${spec.host?.() || 'localhost'}:${port}`, LOS_CA_FILE: path.join(work, 'ca.pem'), NODE_EXTRA_CA_CERTS: path.join(work, 'ca.pem'), ...settings };
  const [file, base] = spec.command(env);
  return new Promise(resolve => {
    const child = execFile(file, [...base, ...args], { env: cleanEnv(env), encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, timeout: 60_000 }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code ?? 1 : 0, stdout, text: stdout.toString(), error: stderr.toString() }));
    child.stdin.end(input);
  });
}
async function ok(...args) {
  const result = await run(...args);
  assert.equal(result.status, 0, `${args[2].join(' ')}: ${result.error}`);
  return result;
}
const json = async (...args) => JSON.parse((await ok(...args)).text);

for (const [name, spec] of Object.entries(CLIENTS)) {
  describe(name, { skip: spec.available ? false : spec.reason, concurrency: false }, () => {
    const slug = name.replace(/\W+/g, '').toLowerCase();
    const auth = {
      hmac: () => ({ LOS_KEY_ID: plain.key.id, LOS_SECRET: plain.secret }),
      bearer: () => ({ LOS_KEY: `${bearer.key.id}.${bearer.secret}` })
    };
    for (const method of ['hmac', 'bearer']) {
      test(`buckets, objects, multipart, ranges and links with a ${method} key`, async () => {
        const as = { ...auth[method](), LOS_PART_SIZE: '100000' }, bucket = `${slug}-${method}`;
        await ok(spec, as, ['create-bucket', bucket]);
        assert.ok((await json(spec, as, ['buckets'])).some(b => b.name === bucket));
        const small = path.join(work, `${bucket}-small`), big = path.join(work, `${bucket}-big`), out = path.join(work, `${bucket}-out`);
        const data = crypto.randomBytes(350_000);
        fs.writeFileSync(small, 'small file'); fs.writeFileSync(big, data);
        fs.chmodSync(small, 0o644); fs.chmodSync(big, 0o644);
        const key = "folder name/ünï (1)'s ~*!+&=?#%.bin";
        assert.equal((await json(spec, as, ['put', bucket, key, small, 'text/x-test'])).size, 10);
        assert.equal((await ok(spec, as, ['get', bucket, key, '-'])).text, 'small file');
        assert.equal((await json(spec, as, ['head', bucket, key]))['content-type'], 'text/x-test');
        const large = await json(spec, as, ['put', bucket, 'big.bin', big]);
        assert.match(large.etag, /-4"$/, 'sent in four parts');
        await ok(spec, as, ['get', bucket, 'big.bin', out]);
        assert.deepEqual(fs.readFileSync(out), data);
        assert.deepEqual((await ok(spec, as, ['get', bucket, 'big.bin', '-', '99990-200010'])).stdout, data.subarray(99990, 200011));
        assert.equal((await json(spec, as, ['put', bucket, 'piped', '-'], { input: 'from stdin' })).size, 10);
        await ok(spec, as, ['copy', bucket, key, bucket, 'copy of it']);
        assert.deepEqual((await json(spec, as, ['ls', bucket])).map(o => o.key), ['big.bin', 'copy of it', key, 'piped']);
        assert.equal((await json(spec, as, ['ls', bucket, 'folder name/'])).length, 1);
        const link = new URL((await json(spec, as, ['presign', bucket, key, 'get', '60'])).url);
        assert.equal((await t.request('GET', link.pathname + link.search)).text, 'small file');
        const refused = await run(spec, as, ['delete-bucket', bucket]);
        assert.equal(refused.status, 1);
        assert.match(refused.error, /BucketNotEmpty/);
        for (const each of ['big.bin', 'copy of it', key, 'piped']) await ok(spec, as, ['rm', bucket, each]);
        await ok(spec, as, ['delete-bucket', bucket]);
        const missing = await run(spec, as, ['get', 'media', 'absent', out + '-missing']);
        assert.deepEqual([missing.status, fs.existsSync(out + '-missing')], [1, false]);
        const wrong = await run(spec, { ...as, ...(method === 'hmac' ? { LOS_SECRET: 'wrong' } : { LOS_KEY: `${bearer.key.id}.wrong` }) }, ['buckets']);
        assert.match(wrong.error, /InvalidCredentials/);
        assert.equal((wrong.error + wrong.text).includes('wrong.'), false);
      });
    }

    test('encrypted responses', { skip: spec.decrypts === false ? 'the Python cryptography package is not installed' : false }, async () => {
      const as = { LOS_KEY_ID: secret.key.id, LOS_SECRET: secret.secret, LOS_PART_SIZE: '100000' };
      const keyed = { ...as, LOS_RESPONSE_KEY: responseSecret };
      const source = path.join(work, `${slug}-enc`), out = `${source}-out`, data = crypto.randomBytes(200_000);
      fs.writeFileSync(source, data); fs.chmodSync(source, 0o644);
      const key = `${slug}/secret ü.bin`;
      await ok(spec, keyed, ['put', 'media', key, source]);
      const refused = await run(spec, as, ['get', 'media', key, out]);
      assert.match(refused.error, /ResponseEncryptionRequired/);
      await ok(spec, keyed, ['get', 'media', key, out]);
      assert.deepEqual(fs.readFileSync(out), data);
      assert.deepEqual((await ok(spec, keyed, ['get', 'media', key, '-', '65000-140000'])).stdout, data.subarray(65000, 140001));
      await ok(spec, keyed, ['put', 'media', `${slug}/empty`, '-'], { input: '' });
      assert.equal((await ok(spec, keyed, ['get', 'media', `${slug}/empty`, '-'])).stdout.length, 0);
      fs.rmSync(out);
      const attack = async (why, settings = keyed) => {
        const result = await run(spec, settings, ['get', 'media', key, out], { port: proxy.address().port });
        assert.equal(result.status, 1, why);
        assert.match(result.error, /DecryptionFailed|IncompleteBody|ChecksumMismatch/, why);
        assert.equal(fs.existsSync(out), false, `${why}: no output may be left`);
        assert.deepEqual(fs.readdirSync(work).filter(f => f.endsWith('.part')), [], why);
      };
      tamper = null;
      await run(spec, keyed, ['get', 'media', key, out], { port: proxy.address().port }).then(r => assert.equal(r.status, 0, r.error));
      assert.deepEqual(fs.readFileSync(out), data); fs.rmSync(out);
      await attack('a wrong response key', { ...as, LOS_RESPONSE_KEY: crypto.randomBytes(32).toString('base64') });
      tamper = body => { body[70_000] ^= 1; return body; }; await attack('a flipped bit');
      tamper = body => body.subarray(0, 24 + 65552); await attack('truncation at a chunk boundary');
      tamper = body => Buffer.concat([body.subarray(0, 24), body.subarray(24 + 65552, 24 + 131104), body.subarray(24, 24 + 65552), body.subarray(24 + 131104)]); await attack('reordered chunks');
      tamper = (body, headers) => { delete headers['x-los-response-encryption']; return Buffer.from('attacker text'); }; await attack('a downgrade to plaintext');
      tamper = (body, headers) => { headers['x-los-plaintext-length'] = '100'; headers['x-los-total-length'] = '100'; return body; }; await attack('altered lengths');
      tamper = null;
    });
  });
}

test('the Python decrypt command works on a curl download', { skip: hasCryptography ? false : 'the Python cryptography package is not installed' }, async () => {
  const data = crypto.randomBytes(150_000), headers = path.join(work, 'headers.txt'), body = path.join(work, 'body.enc'), out = path.join(work, 'decrypted');
  const token = await createKey(t.ctx, secret.app, { name: 'curl', auth_type: 'bearer' }, 'test');
  await t.request('PUT', '/api/v1/objects/media/curled.bin', { as: token, body: data });
  for (const range of [[], ['-r', '1000-140000']]) {
    await new Promise((resolve, reject) => execFile('curl', ['-sS', '--fail', '--cacert', t.cert.ca, ...range, '-D', headers, '-o', body, '-H', `Authorization: Bearer ${token.key.id}.${token.secret}`, '-H', 'x-los-response-encryption: v1', `${t.url}/api/v1/objects/media/curled.bin`], e => e ? reject(e) : resolve()));
    await ok(CLIENTS.Python, { LOS_RESPONSE_KEY: responseSecret }, ['decrypt', 'media', 'curled.bin', headers, body, out]);
    assert.deepEqual(fs.readFileSync(out), range.length ? data.subarray(1000, 140001) : data);
  }
});

test('keys that URL parsers would rewrite are refused by the Node clients', async () => {
  for (const file of ['fetch', 'axios']) {
    const { Storage } = await import(`../docs/clients/logiks-storage-${file}.mjs`);
    const store = new Storage({ url: t.url, keyId: 'x', secret: 'y' });
    await assert.rejects(async () => store.get('media', 'a/../b'), /cannot send keys/);
  }
});
