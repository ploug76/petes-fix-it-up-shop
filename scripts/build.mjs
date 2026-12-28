import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });

const langGzBase64 = readFileSync(join(root, 'vendor/tesseract/lang/eng.traineddata.gz')).toString('base64');
const workerSource = `(() => {
  const LANG_B64 = ${JSON.stringify(langGzBase64)};
  const raw = atob(LANG_B64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  const originalFetch = self.fetch.bind(self);
  self.fetch = (input, init) => {
    const url = String(input && input.url ? input.url : input);
    if (url.includes('eng.traineddata')) return Promise.resolve(new Response(bytes));
    if (/^https?:/i.test(url)) return Promise.reject(new Error('Offline shop blocked a network request.'));
    return originalFetch(input, init);
  };
})();\n${readFileSync(join(root, 'vendor/tesseract/tesseract-core-simd-lstm.wasm.js'), 'utf8')}\n;\n${readFileSync(join(root, 'vendor/tesseract/worker.min.js'), 'utf8')}`;

const ocrAssets = {
  worker: workerSource,
  core: readFileSync(join(root, 'vendor/tesseract/tesseract-core-simd-lstm.wasm.js'), 'utf8'),
  langGzBase64,
};

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome110', 'edge110'],
  outdir: dist,
  loader: { '.css': 'css' },
  banner: {
    js: `globalThis.PETE_PDF_WORKER_B64 = ${JSON.stringify(readFileSync(join(root, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).toString('base64'))};\nglobalThis.PETE_OCR_ASSETS = ${JSON.stringify(ocrAssets)};`,
  },
  logLevel: 'info',
});

const js = readFileSync(join(dist, 'app.js'), 'utf8');
const css = readFileSync(join(dist, 'app.css'), 'utf8');
if (!js) throw new Error('Build produced no JavaScript.');

const html = readFileSync(join(root, 'src/index.template.html'), 'utf8')
  .replace('<!-- STYLES -->', () => `<style>${css}</style>`)
  .replace('<!-- SCRIPT -->', () => `<script>${js.replace(/<\/script>/gi, '<\\/script>')}</script>`);

writeFileSync(join(root, 'index.html'), html);
writeFileSync(join(root, 'Petes-Fix-It-Up-Shop.html'), html);
writeFileSync(join(dist, 'index.html'), html);
copyFileSync(join(root, 'manifest.webmanifest'), join(dist, 'manifest.webmanifest'));
copyFileSync(join(root, 'sw.js'), join(dist, 'sw.js'));
console.log('Wrote index.html and Petes-Fix-It-Up-Shop.html', html.length, 'chars');
