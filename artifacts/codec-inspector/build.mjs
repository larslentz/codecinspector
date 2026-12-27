// Builds one self-contained dist/index.html that works from file://.
import { build } from 'esbuild';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = import.meta.dirname;
const at = (...p) => path.join(root, ...p);
const coreDir = path.dirname(require.resolve('@ffmpeg/core')); // .../dist/umd

const bundle = async (entry, define = {}) =>
  (await build({ define, entryPoints: [at('src', entry)], bundle: true, write: false, format: 'iife', target: 'chrome110', charset: 'utf8' })).outputFiles[0].text;
const inline = (s) => s.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const b64 = async (file) => (await readFile(file)).toString('base64');

async function fontCss() {
  const faces = [['Figtree', 'figtree', 400], ['Figtree', 'figtree', 600], ['Figtree', 'figtree', 700], ['Space Mono', 'space-mono', 400]];
  const out = [];
  for (const [family, pkg, weight] of faces) {
    const dir = path.dirname(require.resolve(`@fontsource/${pkg}/package.json`));
    out.push(`@font-face{font-family:'${family}';font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${await b64(path.join(dir, 'files', `${pkg}-latin-${weight}-normal.woff2`))}) format('woff2')}`);
  }
  return out.join('\n');
}

export async function buildApp() {
  const core = await readFile(path.join(coreDir, 'ffmpeg-core.js'), 'utf8');
  const stackRestore = core.match(/var stackRestore=function\(\)\{return\(stackRestore=Module\["asm"\]\["(\w+)"\]/)[1];
  const worker = `${core}\n${await bundle('worker.js', { __STACK_RESTORE__: JSON.stringify(stackRestore) })}`;
  const app = await bundle('ui.js');
  const css = `${await fontCss()}\n${await readFile(at('src', 'styles.css'), 'utf8')}`;
  const wasm = await b64(path.join(coreDir, 'ffmpeg-core.wasm'));
  let html = await readFile(at('src', 'index.html'), 'utf8');
  const parts = {
    '/*STYLES*/': css,
    '<!--LAST-UPDATED-->': `<small>Last updated: ${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }).format(new Date())}</small>`,
    '<!--WORKER-->': `<script type="text/plain" id="worker-source">${inline(worker)}</script>`,
    '<!--WASM-->': `<script type="application/octet-stream" id="ffmpeg-wasm">${wasm}</script>`,
    '<!--APP-->': `<script>${inline(app)}</script>`,
  };
  for (const [key, value] of Object.entries(parts)) html = html.replace(key, () => value);
  await mkdir(at('dist', 'public'), { recursive: true });
  // Write then rename, so a reader never sees a half-written page when two builds overlap.
  const publish = async (target) => { await writeFile(`${target}.${process.pid}`, html); await rename(`${target}.${process.pid}`, target); };
  await publish(at('dist', 'index.html'));
  await publish(at('dist', 'public', 'index.html')); // what publishing serves
  return html.length;
}

if (process.argv[1] === import.meta.filename) console.log(`dist/index.html: ${((await buildApp()) / 1e6).toFixed(1)} MB`);
