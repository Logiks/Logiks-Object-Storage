// CSV that spreadsheet programs will not execute: text beginning with a formula
// character (also after spaces, or in full-width form) gets a leading apostrophe.
const FORMULA = /^[\s﻿]*[=+\-@＝＋－＠|]|^[\t\r\n]/;

export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (typeof value !== 'number' && FORMULA.test(text)) text = "'" + text;
  return `"${text.replaceAll('"', '""')}"`;
}

export function toCsv(columns, rows) {
  const line = values => values.map(csvCell).join(',') + '\r\n';
  return line(columns.map(c => c.label)) + rows.map(row => line(columns.map(c => row[c.key]))).join('');
}

export function sendCsv(res, name, columns, rows) {
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send('﻿' + toCsv(columns, rows));
}
