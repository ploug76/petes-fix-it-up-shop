/**
 * Local-only verification against real PDFs in uploads/.
 * Prints bureau, report date, and counts. Never prints names, SSNs, addresses,
 * account numbers, or creditor/balance combinations.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPdfDocument } from '../src/pdf-extract.mjs';
import { parseAnyReport, mergeParsedReports, emptyBay, experianNeedsOcr } from '../src/parse.mjs';
import { scanFile } from '../src/audit.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const uploadDir = process.argv[2] || '/home/ubuntu/.cursor/projects/agent-repos-petes-fix-it-up-shop/uploads';

function ocrPdf(path) {
  const dir = mkdtempSync(join(tmpdir(), 'pete-ocr-'));
  execFileSync('pdftoppm', ['-png', '-r', '180', path, join(dir, 'page')]);
  const pages = readdirSync(dir).filter((name) => name.endsWith('.png')).sort();
  const chunks = [];
  for (const page of pages) {
    const out = join(dir, page.replace(/\.png$/, ''));
    execFileSync('tesseract', [join(dir, page), out, '--psm', '6'], { stdio: 'ignore' });
    chunks.push(readFileSync(`${out}.txt`, 'utf8'));
  }
  return chunks.join('\n\n');
}

const files = readdirSync(uploadDir).filter((name) => name.endsWith('.pdf')).sort();
let peterBay = emptyBay();

for (const name of files) {
  const path = join(uploadDir, name);
  const data = new Uint8Array(readFileSync(path));
  const extracted = await extractPdfDocument({ getDocument }, data);
  let text = extracted.text;
  let ocrUsed = false;
  if (experianNeedsOcr(text)) {
    text = `${text}\n\n${ocrPdf(path)}`;
    ocrUsed = true;
  }
  const parsed = parseAnyReport(text, extracted.pages);
  const collections = parsed.tradelines.filter((item) => item.isCollection).length;
  const withDofd = parsed.tradelines.filter((item) => item.dofd).length;
  const withDola = parsed.tradelines.filter((item) => item.dateOfLastActivity).length;
  const withHistory = parsed.tradelines.filter((item) => item.paymentHistory.length).length;
  const withBalance = parsed.tradelines.filter((item) => item.balance != null).length;
  console.log(JSON.stringify({
    file: name.replace(/^(peter|kelly)-/, '$1-'),
    bureau: parsed.bureau,
    reportDate: parsed.reportDate,
    accounts: parsed.tradelines.length,
    collections,
    inquiries: parsed.inquiries.length,
    publicRecords: parsed.publicRecords.length,
    withBalance,
    withDofd,
    withDola,
    withHistory,
    ocrUsed,
    warnings: parsed.warnings.length,
  }));
  if (name.startsWith('peter-')) {
    parsed.fileName = name;
    peterBay = mergeParsedReports(peterBay, parsed, 'add');
  }
}

const findings = scanFile(peterBay);
const byCategory = {};
for (const finding of findings) {
  byCategory[finding.category] = (byCategory[finding.category] || 0) + 1;
}
console.log(JSON.stringify({
  peterReports: peterBay.reports.length,
  peterAccounts: peterBay.tradelines.length,
  findings: findings.length,
  high: findings.filter((item) => item.confidence !== 'verify').length,
  verify: findings.filter((item) => item.confidence === 'verify').length,
  byCategory,
  cross: findings.filter((item) => item.category === 'cross').length,
}));
