let workerPromise = null;

function blobUrl(bytes, type) {
  return URL.createObjectURL(new Blob([bytes], { type }));
}

const GRID_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Use Tesseract word bounding boxes to align Experian Jan..Dec payment-history grids to exact month columns.
function formatAlignedOcrText(data) {
  const rawText = data?.text || '';
  const lines = data?.lines;
  if (!Array.isArray(lines) || !lines.length) return rawText;
  let monthXs = null;
  const out = [];
  for (const line of lines) {
    const text = String(line?.text || '').replace(/\r/g, '').trim();
    if (!text) continue;
    const words = Array.isArray(line?.words) ? line.words.filter((w) => w && String(w.text || '').trim() && w.bbox) : [];
    // Detect the Jan..Dec header row and record the 12 column X-centers
    if (/\bJan\b/.test(text) && /\bFeb\b/.test(text) && /\bDec\b/.test(text)) {
      const xs = GRID_MONTHS.map((m) => {
        const w = words.find((item) => String(item.text).trim().toLowerCase() === m.toLowerCase());
        return w ? (w.bbox.x0 + w.bbox.x1) / 2 : null;
      });
      if (xs.every((x) => x != null)) {
        monthXs = xs;
      }
      out.push(text);
      continue;
    }
    if (monthXs) {
      if (/Current|Curtent|Terms met|Contact info|Comments|Account name|Data Unavailable/i.test(text)) {
        monthXs = null;
        out.push(text);
        continue;
      }
      const yearWord = words.find((w) => /^(?:19|20)\d{1,2}$/.test(String(w.text).trim()));
      if (yearWord) {
        const colStep = (monthXs[11] - monthXs[0]) / 11;
        const maxGap = Math.max(18, colStep * 0.58);
        const cells = Array(12).fill('-');
        for (const w of words) {
          if (w === yearWord) continue;
          const cx = (w.bbox.x0 + w.bbox.x1) / 2;
          let best = -1;
          let bestGap = Infinity;
          for (let m = 0; m < 12; m += 1) {
            const gap = Math.abs(cx - monthXs[m]);
            if (gap < bestGap) {
              bestGap = gap;
              best = m;
            }
          }
          if (best >= 0 && bestGap <= maxGap) {
            cells[best] = String(w.text).trim();
          }
        }
        out.push(`${String(yearWord.text).trim()} ${cells.join(' ')}`);
        continue;
      }
    }
    out.push(text);
  }
  return out.join('\n');
}

export async function ocrCanvas(canvas) {
  const assets = globalThis.PETE_OCR_ASSETS;
  if (!assets) throw new Error('OCR assets are not bundled.');
  if (!workerPromise) {
    workerPromise = (async () => {
      const tesseractModule = await import('../vendor/tesseract/tesseract.esm.min.js');
      const createWorker = tesseractModule.createWorker || tesseractModule.default?.createWorker || globalThis.Tesseract?.createWorker;
      if (typeof createWorker !== 'function') throw new Error('The on-device OCR engine did not load.');
      const workerPath = blobUrl(assets.worker, 'text/javascript');
      const corePath = `${blobUrl(assets.core, 'text/javascript')}#.js`;
      const worker = await createWorker('eng', 1, {
        workerPath,
        corePath,
        langPath: 'https://pete.local/lang',
        workerBlobURL: location.protocol !== 'file:',
        gzip: true,
        cacheMethod: 'none',
      });
      return worker;
    })();
  }
  const worker = await workerPromise;
  const result = await worker.recognize(canvas);
  return formatAlignedOcrText(result?.data);
}

export async function ocrPdfPages(pdfDoc, pageNumbers, onStatus) {
  const chunks = [];
  for (const pageNumber of pageNumbers) {
    onStatus?.(`Reading page ${pageNumber} of ${pdfDoc.numPages} on this device…`);
    const page = await pdfDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    chunks.push(await ocrCanvas(canvas));
  }
  return chunks.join('\n\n');
}
