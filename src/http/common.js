// Helpers shared by the object API and the admin API.
import { AppError, badRequest } from '../errors.js';
import { sha256, safeEqual } from '../util.js';

// Starts reading a request body, sending "100 Continue" first if the client waits for it.
export function body(req, res) {
  if (req.awaitingContinue) { req.awaitingContinue = false; res.writeContinue(); }
  return req;
}

export async function readJson(req, res, { limit = 2 * 1024 * 1024, expectedHash } = {}) {
  const parts = [];
  let size = 0;
  if (Number(req.headers['content-length']) > limit) throw new AppError(413, 'EntityTooLarge', 'The request body is too large');
  for await (const chunk of body(req, res)) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, 'EntityTooLarge', 'The request body is too large');
    parts.push(chunk);
  }
  const data = Buffer.concat(parts);
  if (expectedHash && !safeEqual(sha256(data), expectedHash)) throw badRequest('The body does not match x-los-content-sha256', 'ContentHashMismatch');
  if (!data.length) return {};
  let value;
  try { value = JSON.parse(data.toString('utf8')); } catch { throw badRequest('The body is not valid JSON', 'MalformedJSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('The body must be a JSON object', 'MalformedJSON');
  return value;
}

// Turns any error into a response. Details of unexpected errors stay in the log.
export function errorHandler(ctx) {
  // Express recognises error handlers by their four parameters.
  return (error, req, res, _next) => {
    let known = error instanceof AppError ? error : null;
    if (!known && error.duplicate) known = new AppError(409, 'Conflict', 'That already exists');
    if (!known && error.code === 'ENOSPC') known = new AppError(507, 'InsufficientStorage', 'The server is out of disk space');
    if (!known && error instanceof URIError) known = new AppError(400, 'InvalidRequest', 'The URL is not correctly encoded');
    if (!known && (error.status === 400 || error.statusCode === 400)) known = new AppError(400, 'InvalidRequest', 'The request is not valid');
    const aborted = req.aborted || res.destroyed || error.code === 'ERR_STREAM_PREMATURE_CLOSE';
    if (!known && !aborted) ctx.log.error('Request failed', { method: req.method, path: req.path.startsWith('/p/') ? '/p/[token]' : req.path, error });
    if (res.headersSent) return res.destroy();
    if (aborted) return res.destroy();
    // Drop anything already prepared for a successful response.
    for (const name of res.getHeaderNames()) {
      if (/^(content-(type|length|range|disposition)|etag|last-modified|accept-ranges|x-los-.*)$/.test(name)) res.removeHeader(name);
    }
    const status = known?.status || 500;
    res.status(status);
    if (known?.extra?.retryAfter) res.set('Retry-After', String(known.extra.retryAfter));
    // Whatever is left of the request body is discarded and the connection closed.
    if (!req.complete) { res.set('Connection', 'close'); req.resume(); }
    res.json({ error: known?.message || 'Internal server error', code: known?.code || 'InternalError' });
  };
}
