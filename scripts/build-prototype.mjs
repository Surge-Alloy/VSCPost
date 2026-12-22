import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const htmlPath = new URL('../prototype/vscpost-workbench.html', import.meta.url);
const result = await build({ entryPoints: ['prototype/workbench.ts'], bundle: true, write: false,
  platform: 'browser', target: 'es2022', minify: true, legalComments: 'none' });
const start = '<!-- BEGIN GENERATED SCRIPT -->';
const end = '<!-- END GENERATED SCRIPT -->';
const html = await readFile(htmlPath, 'utf8');
const startAt = html.indexOf(start);
const endAt = html.indexOf(end);
if (startAt < 0 || endAt < startAt || !result.outputFiles[0]) throw new Error('Missing prototype build region');
const script = result.outputFiles[0].text.trim().replace(/<\/script/gi, '<\\/script');
await writeFile(htmlPath, `${html.slice(0, startAt + start.length)}\n<script>${script}</script>\n${html.slice(endAt)}`, 'utf8');
