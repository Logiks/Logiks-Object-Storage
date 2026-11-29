// Form pieces used on several pages.
import { api } from '../api.js';
import { field } from '../ui.js';
import { bytesInput, parseBytes } from '../format.js';

export const quotaFields = (row = {}) => [
  field({ name: 'quota_bytes', label: 'Storage quota', value: bytesInput(row.quota_bytes), placeholder: 'No limit', hint: 'For example 500 MB or 20 GB' }),
  field({ name: 'quota_objects', label: 'Object count quota', type: 'number', min: 0, value: row.quota_objects ?? '', placeholder: 'No limit' }),
  field({ name: 'quota_object_size', label: 'Largest object', value: bytesInput(row.quota_object_size), placeholder: 'Server limit' }),
  field({ name: 'quota_buckets', label: 'Bucket quota', type: 'number', min: 0, value: row.quota_buckets ?? '', placeholder: 'No limit' }),
  field({ name: 'rate_limit_rpm', label: 'Requests per minute', type: 'number', min: 0, value: row.rate_limit_rpm ?? '', placeholder: 'Default', hint: '0 means unlimited' })
];

export function quotaValues(data) {
  const count = value => value === '' ? null : Number(value);
  return { quota_bytes: parseBytes(data.quota_bytes), quota_objects: count(data.quota_objects), quota_object_size: parseBytes(data.quota_object_size), quota_buckets: count(data.quota_buckets), rate_limit_rpm: count(data.rate_limit_rpm) };
}

export async function applicationOptions() {
  const { applications } = await api('GET', '/applications');
  return { all: applications, writable: applications.filter(a => a.canWrite).map(a => [a.id, `${a.tenantName} / ${a.name}`]) };
}
