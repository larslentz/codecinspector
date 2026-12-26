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
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
${fontCss}
body{font:14px/1.5 Figtree,system-ui,sans-serif;color:#1f2a2e;margin:32px}table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #ccd3d6}td:nth-child(-n+2){font-family:'Space Mono',monospace}</style></head><body>
<h1>${esc(title)}</h1><p>${esc(DISCLAIMER)}</p>
<table><thead><tr>${HEADERS.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>
${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('\n')}
</tbody></table>
${empty.map((label) => `<p>${esc(label)}: No regions flagged for this codec</p>`).join('\n')}
</body></html>`;
}
