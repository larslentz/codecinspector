// Opens dist/index.html from file:// in Chromium, presses Self-test and prints the table.
import { chromium } from 'playwright-core';
import path from 'node:path';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/repl/tools/bin/chromium' });
const page = await browser.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
page.on('request', (r) => { if (!/^(file|blob|data):/.test(r.url())) problems.push(`network request: ${r.url()}`); });
await page.goto(`file://${path.resolve(import.meta.dirname, '../dist/index.html')}`);
await page.click('#dev-toggle');
await page.click('#selftest');
await page.waitForFunction(() => !document.getElementById('selftest').disabled, null, { timeout: 600000, polling: 1000 });
const rows = await page.$$eval('#tests tr', (trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent).join(' | ')));
console.log(rows.join('\n'));
if (problems.length) console.log(problems.join('\n'));
await browser.close();
process.exit(problems.length || rows.some((r) => r.startsWith('FAIL')) ? 1 : 0);
