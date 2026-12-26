// Preview server: builds the single file, then serves it.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildApp } from './build.mjs';

const port = Number(process.env.PORT);
if (!port) throw new Error('PORT is required');
let page, packed;
async function rebuild() {
  await buildApp();
  page = await readFile(path.join(import.meta.dirname, 'dist', 'index.html'));
  packed = gzipSync(page);
}
await rebuild();
let timer;
watch(path.join(import.meta.dirname, 'src'), () => {
  clearTimeout(timer);
  timer = setTimeout(() => rebuild().then(() => console.log('rebuilt'), (e) => console.error(e.message)), 200);
});
createServer((req, res) => {
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding', ...(gzip && { 'content-encoding': 'gzip' }) });
  res.end(gzip ? packed : page);
}).listen(port, '0.0.0.0', () => console.log(`Codec Inspector on port ${port}`));
