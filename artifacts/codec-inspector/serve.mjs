// Preview server: builds the single file, then serves it.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import { buildApp } from './build.mjs';

const port = Number(process.env.PORT);
if (!port) throw new Error('PORT is required');
await buildApp();
let timer;
watch(path.join(import.meta.dirname, 'src'), () => {
  clearTimeout(timer);
  timer = setTimeout(() => buildApp().then(() => console.log('rebuilt'), (e) => console.error(e.message)), 200);
});
createServer(async (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(await readFile(path.join(import.meta.dirname, 'dist', 'index.html')));
}).listen(port, '0.0.0.0', () => console.log(`Codec Inspector on port ${port}`));
