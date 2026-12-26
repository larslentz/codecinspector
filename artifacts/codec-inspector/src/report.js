// CSV and printable HTML exports: start, end, codec, bitrate, description and ABX result only.
export const DISCLAIMER = 'This app estimates where encoding might be audible. It is not proof of audible distortion. Encoders may differ from those used by streaming services.';
const HEADERS = ['Start', 'End', 'Codec', 'Bitrate', 'Description', 'ABX result'];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function reportName(track, ext, date = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  const name = track.replace(/\.wav$/i, '').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'track';
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}_${name}_codec-report.${ext}`;
}

export function buildCsv(rows) {
  const cell = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return [HEADERS, ...rows, [DISCLAIMER]].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// fontCss carries the embedded @font-face rules, so the report looks the same on any computer.
export function buildHtml(title, rows, empty, fontCss = '') {
  const groups = new Map();
  for (const row of rows) {
    const label = `${row[2]} · ${row[3]}`;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  const table = (items) => `<table><thead><tr><th>Start</th><th>End</th><th>Description</th><th>ABX result</th></tr></thead><tbody>
${items.map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[4])}</td><td>${esc(r[5])}</td></tr>`).join('\n')}
</tbody></table>`;
  const sections = [...groups].map(([label, items]) => `<section class="codec-group"><h2>${esc(label)}</h2>${table(items)}</section>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
${fontCss}
body{font:14px/1.5 Figtree,system-ui,sans-serif;color:#1f2a2e;margin:32px}table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #ccd3d6}td:nth-child(-n+2){font-family:'Space Mono',monospace}
.codec-group{margin:24px 0 30px}.codec-group h2,.codec-empty h2{font-size:18px;padding-bottom:6px;border-bottom:2px solid #7182ad}.codec-group table{margin-top:8px}
@media print{.codec-group h2,.codec-empty h2{break-after:avoid}}</style></head><body>
<h1>${esc(title)}</h1><p>${esc(DISCLAIMER)}</p>
${sections}
${empty.length ? `<section class="codec-empty"><h2>No regions flagged</h2><ul>${empty.map((label) => `<li>${esc(label)}</li>`).join('\n')}</ul></section>` : ''}
</body></html>`;
}
