// Builds ascii-portrait-standalone.html: one file with CSS, the demo portrait
// and the script inlined. Run from the project folder:  node tools/build-standalone.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const safe = (js) => js.replace(/<\/script/gi, '<\/script');

let html = read('index.html');
html = html.replace('<link rel="stylesheet" href="style.css">', () => `<style>\n${read('style.css')}\n</style>`);
html = html.replace('<script src="assets/default-portrait.js"></script>', () => `<script>${safe(read('assets/default-portrait.js'))}</script>`);
html = html.replace('<script src="script.js"></script>', () => `<script>\n${safe(read('script.js'))}\n</script>`);
if (/(href="style\.css"|src="(assets\/default-portrait|script)\.js")/.test(html)) throw new Error('inlining failed');
fs.writeFileSync(path.join(root, 'ascii-portrait-standalone.html'), html);
console.log('wrote ascii-portrait-standalone.html', (html.length / 1024).toFixed(0), 'KB');
