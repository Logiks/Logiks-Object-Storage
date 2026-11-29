export const state = { session: null };
// Relative, so that the console also works under CONSOLE_PATH.
export const BASE = 'api/admin/v1';

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export async function api(method, path, body) {
  const headers = {};
  if (method !== 'GET' && state.session) headers['x-csrf-token'] = state.session.csrfToken;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try { res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new ApiError(0, 'Network', 'The server could not be reached'); }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.code === 'NotSignedIn') dispatchEvent(new Event('signed-out'));
    throw new ApiError(res.status, data.code, data.error || `Request failed (${res.status})`);
  }
  if (data.csrfToken) state.session = data;
  return data;
}

export const query = params => {
  const search = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const text = search.toString();
  return text ? `?${text}` : '';
};

// Uploads with progress, which fetch cannot report.
export function upload(path, file, { onProgress, createOnly }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', BASE + path);
    xhr.setRequestHeader('x-csrf-token', state.session.csrfToken);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    if (createOnly) xhr.setRequestHeader('if-none-match', '*');
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* empty body */ }
      if (xhr.status < 300) resolve(data); else reject(new ApiError(xhr.status, data.code, data.error || 'Upload failed'));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network', 'The upload was interrupted'));
    xhr.send(file);
  });
}
