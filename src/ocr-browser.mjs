let workerPromise = null;

function blobUrl(bytes, type) {
  return URL.createObjectURL(new Blob([bytes], { type }));
}

export async function ocrCanvas(canvas) {
  const assets = globalThis.PETE_OCR_ASSETS;
  if (!assets) throw new Error('OCR assets are not bundled.');
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('../vendor/tesseract/tesseract.esm.min.js');
      const workerPath = blobUrl(assets.worker, 'text/javascript');
      const corePath = blobUrl(assets.core, 'text/javascript');
      const worker = await createWorker('eng', 1, {
        workerPath,
        corePath,
        langPath: 'https://pete.local/lang',
        workerBlobURL: true,
        gzip: true,
        cacheMethod: 'none',
      });
      return worker;
    })();
  }
  const worker = await workerPromise;
  const result = await worker.recognize(canvas);
  return result?.data?.text || '';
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
