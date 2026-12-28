export function rowsFromItems(items) {
  const mapped = (items || [])
    .filter((item) => item && typeof item.str === 'string' && item.str.trim())
    .map((item) => ({ str: item.str, x: item.transform?.[4] ?? 0, y: item.transform?.[5] ?? 0 }));
  mapped.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const item of mapped) {
    const row = rows.find((candidate) => Math.abs(candidate.y - item.y) < 2);
    if (row) row.parts.push(item);
    else rows.push({ y: item.y, parts: [item] });
  }
  return rows.map((row) => {
    const parts = row.parts.sort((a, b) => a.x - b.x);
    return {
      y: row.y,
      parts,
      text: parts.map((part) => part.str).join(' ').replace(/\s+/g, ' ').trim(),
    };
  }).filter((row) => row.text);
}

export function textFromPages(pages) {
  return pages.map((page) => (page.rows || []).map((row) => row.text).join('\n')).join('\n\n');
}

export async function extractPdfDocument(pdfjs, data) {
  const loading = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
    disableWorker: typeof Worker === 'undefined',
  });
  const doc = await loading.promise;
  const pages = [];
  for (let index = 1; index <= doc.numPages; index += 1) {
    const page = await doc.getPage(index);
    const content = await page.getTextContent();
    pages.push({ pageNumber: index, rows: rowsFromItems(content.items), page });
  }
  return { doc, pages, text: textFromPages(pages) };
}
