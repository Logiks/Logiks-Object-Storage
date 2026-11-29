// Requests per day as stacked bars (successful and failed), with a table view.
import { h, s } from './dom.js';
import { number, bytes } from './format.js';
import { table } from './ui.js';

export function activityChart(days) {
  const W = 640, H = 200, left = 44, bottom = 22, top = 8;
  const max = Math.max(...days.map(d => d.requests), 1);
  const step = 10 ** Math.floor(Math.log10(max));
  const ceiling = Math.max(Math.ceil(max / step) * step, 4);
  const plot = H - bottom - top, slot = (W - left) / days.length, width = Math.min(slot - 6, 28);
  const y = v => top + plot * (1 - v / ceiling);
  const readout = h('p', { class: 'muted readout', 'aria-live': 'polite' }, 'Point at a day for details.');
  const describe = d => `${d.day}: ${number(d.requests)} requests, ${number(d.errors)} failed, ${bytes(d.bytesIn)} received, ${bytes(d.bytesOut)} sent`;
  // A bar with a rounded top and a square base.
  const bar = (x, from, to, round, cls) => {
    const high = y(to), low = y(from);
    if (low - high < 0.5) return null;
    const r = round ? Math.min(4, (low - high), width / 2) : 0;
    return s('path', { class: cls, d: `M${x} ${low}V${high + r}Q${x} ${high} ${x + r} ${high}H${x + width - r}Q${x + width} ${high} ${x + width} ${high + r}V${low}Z` });
  };
  const svg = s('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Requests per day over the last ${days.length} days` },
    [0, 0.5, 1].map(f => [s('line', { class: 'grid', x1: left, x2: W, y1: y(ceiling * f), y2: y(ceiling * f) }), s('text', { x: left - 6, y: y(ceiling * f) + 4, 'text-anchor': 'end' }, number(ceiling * f))]),
    days.map((d, i) => {
      const x = left + i * slot + (slot - width) / 2, ok = d.requests - d.errors;
      // A 2px gap separates the two segments.
      const gap = ok && d.errors ? ceiling * 2 / plot : 0;
      return s('g', {},
        bar(x, 0, ok, !d.errors, 'ok'), bar(x, ok + gap, d.requests, true, 'bad'),
        (days.length - 1 - i) % 3 === 0 && s('text', { x: x + width / 2, y: H - 6, 'text-anchor': 'middle' }, d.day.slice(5)),
        s('rect', { class: 'hit', x: left + i * slot, y: top, width: slot, height: plot, tabindex: 0, onmouseenter: () => { readout.textContent = describe(d); }, onfocus: () => { readout.textContent = describe(d); } }, s('title', {}, describe(d))));
    }));
  const columns = [{ label: 'Day', value: d => d.day }, { label: 'Requests', value: d => d.requests, num: true }, { label: 'Failed', value: d => d.errors, num: true }, { label: 'Received', value: d => d.bytesIn, render: d => bytes(d.bytesIn), num: true }, { label: 'Sent', value: d => d.bytesOut, render: d => bytes(d.bytesOut), num: true }];
  return h('div', {},
    h('div', { class: 'legend' }, h('span', {}, h('span', { class: 'swatch ok' }), 'Successful'), h('span', {}, h('span', { class: 'swatch bad' }), 'Failed')),
    svg, readout, h('details', {}, h('summary', {}, 'Show as a table'), table(columns, days)));
}
