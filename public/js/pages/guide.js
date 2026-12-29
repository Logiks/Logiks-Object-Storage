import { h } from '../dom.js';
import { api } from '../api.js';
import { page, card, copyable, facts } from '../ui.js';
import { bytes, number } from '../format.js';

export async function guide() {
  const g = await api('GET', '/integration');
  const url = g.apiUrl;
  const bearer = g.authMethods.includes('bearer') && card('Bearer keys',
    h('p', {}, 'Send the token in a header. Only over HTTPS.'),
    copyable(`export LOS_KEY='<key id>.<secret>'\ncurl -H "Authorization: Bearer $LOS_KEY" '${url}/api/v1/buckets'\ncurl -H "Authorization: Bearer $LOS_KEY" -T report.pdf '${url}/api/v1/objects/my-bucket/reports/report.pdf'\ncurl -H "Authorization: Bearer $LOS_KEY" -o report.pdf '${url}/api/v1/objects/my-bucket/reports/report.pdf'`));
  const signed = g.authMethods.includes('hmac') && card('Signed requests (HMAC)',
    h('p', {}, 'Send x-los-date (UTC, like 2026-01-31T12:00:00Z) and x-los-content-sha256 (the body’s SHA-256, or UNSIGNED-PAYLOAD), then sign these lines with HMAC-SHA256 and the secret:'),
    copyable('LOS1-HMAC-SHA256\n<METHOD>\n<path and query exactly as sent>\n<signed header names, sorted, joined with ;>\n<name>:<value>        (one line per signed header)'),
    h('p', {}, 'Then add:'), copyable('Authorization: LOS1-HMAC-SHA256 Credential=<key id>, SignedHeaders=<names>, Signature=<hex>'),
    h('p', {}, `Sign host, every x-los- header and, when present, content-type, range and the if- headers. Clocks may differ by ${g.clockSkewSeconds} seconds.`));
  return page('Integration guide', null,
    card('Service', facts([['API address', url], ['Plain-HTTP address', g.httpUrl || 'Switched off'], ['Authentication', g.authMethods.join(', ')], ['Largest object', bytes(g.maxObjectSize)], ['Smallest part', `${bytes(g.minPartSize)} (except the last)`], ['Longest link lifetime', `${number(g.presignMaxSeconds)} seconds`]])),
    h('div', { class: 'columns' }, bearer, signed),
    card('Operations', copyable([
      'GET    /api/v1/buckets', 'PUT|GET|DELETE /api/v1/buckets/{bucket}',
      'GET    /api/v1/objects/{bucket}?prefix=&delimiter=&limit=&cursor=', 'PUT|GET|HEAD|DELETE /api/v1/objects/{bucket}/{key}',
      'PUT    /api/v1/objects/{bucket}/{key}   with x-los-copy-source: bucket/key', 'POST   /api/v1/delete/{bucket}          {"keys":[...]}',
      'GET    /api/v1/url/{bucket}/{key}?method=GET|PUT&ttl=seconds', 'POST   /api/v1/links/{bucket}/{key}      {"expiresIn":seconds}', 'GET    /api/v1/links/{bucket}?key=', 'DELETE /api/v1/links/_/{linkId}', 'POST   /api/v1/multipart/{bucket}/{key}', 'PUT    /api/v1/multipart/{uploadId}/{partNumber}',
      'POST   /api/v1/multipart/{uploadId}/complete', 'GET|DELETE /api/v1/multipart/{uploadId}', 'GET    /api/v1/multipart/{bucket}'
    ].join('\n')), h('p', {}, 'Range, If-Match, If-None-Match, If-Modified-Since and If-Unmodified-Since are supported. Errors are JSON: {"error": "...", "code": "..."}.')),
    card('Sharing files', h('p', {}, 'A presigned link works for a limited time:'),
      copyable(`curl -H "Authorization: Bearer $LOS_KEY" '${url}/api/v1/url/my-bucket/reports/report.pdf?ttl=3600'`),
      g.publicLinks
        ? [h('p', {}, 'A public link lasts until it expires or is revoked. Leave out expiresIn for one that never expires:'),
          copyable(`curl -H "Authorization: Bearer $LOS_KEY" -H 'Content-Type: application/json' -d '{"expiresIn":86400}' '${url}/api/v1/links/my-bucket/reports/report.pdf'`)]
        : h('p', { class: 'muted' }, 'Public links, which can last until revoked, are switched off on this server (ALLOW_PUBLIC_LINKS).')),
    card('Encrypted responses', h('p', {}, 'For applications with “Encrypt responses” on, send x-los-response-encryption: v1 and decrypt with the response key. The client libraries do both:'),
      copyable(`export LOS_URL='${url}' LOS_KEY_ID='<key id>' LOS_SECRET='<secret>' LOS_RESPONSE_KEY='<response key>'\n\npython3 docs/clients/logiks_storage.py get my-bucket file.bin out.bin\nnode docs/clients/logiks-storage-fetch.mjs get my-bucket file.bin out.bin\nnode docs/clients/logiks-storage-axios.mjs get my-bucket file.bin out.bin\nphp docs/clients/LogiksStorage.php get my-bucket file.bin out.bin`),
      h('p', {}, 'With curl, download the encrypted body and headers, then decrypt:'),
      copyable(`curl -D headers.txt -o body.enc -H "Authorization: Bearer $LOS_KEY" -H 'x-los-response-encryption: v1' '${url}/api/v1/objects/my-bucket/file.bin'\npython3 docs/clients/logiks_storage.py decrypt my-bucket file.bin headers.txt body.enc out.bin`),
      h('p', { class: 'muted' }, 'The full developer guide, including this format, is docs/integration.md.')));
}
