import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { bureauLetter, packet } from './letters.mjs';
import { scanFile } from './audit.mjs';
import { emptyBay, mergeParsedReports, parseAnyReport, experianNeedsOcr } from './parse.mjs';
import { extractPdfDocument } from './pdf-extract.mjs';
import { LABELED_TEMPLATE, practiceFile } from './practice.mjs';
import { ocrPdfPages } from './ocr-browser.mjs';
import './styles.css';

const pdfWorkerSource = globalThis.PETE_PDF_WORKER
  || (globalThis.PETE_PDF_WORKER_B64 ? new TextDecoder().decode(Uint8Array.from(atob(globalThis.PETE_PDF_WORKER_B64), (c) => c.charCodeAt(0))) : '');
pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([pdfWorkerSource], { type: 'text/javascript' }));

const STORE = 'petes-fix-it-up-bay';
const state = {
  tab: 'intake',
  file: loadBay(),
  draft: null,
  status: '',
  letter: '',
  letterTitle: '',
};

function loadBay() {
  try {
    return JSON.parse(localStorage.getItem(STORE) || 'null') || emptyBay();
  } catch {
    return emptyBay();
  }
}

function saveBay() {
  localStorage.setItem(STORE, JSON.stringify(state.file));
}

function findings() {
  return scanFile(state.file);
}

async function readPdf(file) {
  state.status = 'Reading the PDF on this device…';
  render();
  const data = new Uint8Array(await file.arrayBuffer());
  const extracted = await extractPdfDocument(pdfjs, data);
  let text = extracted.text;
  if (experianNeedsOcr(text)) {
    state.status = 'Experian printable pages need on-device OCR. Nothing is uploaded.';
    render();
    const pages = extracted.pages
      .filter((page) => /Personal information|Account name|Collection accounts|Open accounts|Closed accounts|Public records|Bankruptcy/i.test(page.rows.map((row) => row.text).join('\n')))
      .map((page) => page.pageNumber);
    const ocrText = await ocrPdfPages(extracted.doc, pages.length ? pages : extracted.pages.map((page) => page.pageNumber), (message) => {
      state.status = message;
      render();
    });
    text = `${text}\n\n${ocrText}`;
  }
  const parsed = parseAnyReport(text, extracted.pages);
  parsed.fileName = file.name;
  return parsed;
}

async function ingestFiles(fileList, mode = 'add') {
  const files = [...fileList];
  if (!files.length) return;
  let bay = mode === 'replace' ? emptyBay() : state.file;
  for (const file of files) {
    try {
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        const parsed = await readPdf(file);
        bay = mergeParsedReports(bay, parsed, 'add');
        state.status = `Read ${parsed.tradelines.length} accounts from ${parsed.bureau} dated ${parsed.reportDate || 'unknown'}.`;
      } else {
        const text = await file.text();
        const parsed = parseAnyReport(text);
        parsed.fileName = file.name;
        bay = mergeParsedReports(bay, parsed, 'add');
        state.status = `Read ${parsed.tradelines.length} accounts from the text file.`;
      }
    } catch (error) {
      state.status = error?.message || 'Could not read that file on this device.';
    }
  }
  state.file = bay;
  saveBay();
  render();
}

function el(html) {
  const wrap = document.createElement('div');
  wrap.innerHTML = html.trim();
  return wrap.firstElementChild;
}

function render() {
  const root = document.getElementById('root');
  const file = state.file;
  const scan = findings();
  root.innerHTML = '';
  root.append(
    el(`<header class="row" style="justify-content:space-between"><div><p class="muted">Pete's</p><h1>Fix It Up Shop</h1></div><p class="muted">Credit reports stay in this browser. No uploads.</p></header>`),
    nav(),
  );
  if (state.tab === 'intake') root.append(intakeView(file));
  if (state.tab === 'findings') root.append(findingsView(scan));
  if (state.tab === 'letters') root.append(lettersView(file, scan));
  if (state.tab === 'clock') root.append(clockView(file));
  if (state.tab === 'shield') root.append(shieldView());
  if (state.status) root.append(el(`<p class="small" style="color:var(--brass)">${escapeHtml(state.status)}</p>`));
}

function nav() {
  const bar = el('<nav class="row" aria-label="Shop sections"></nav>');
  for (const [id, label] of [['intake', 'Intake'], ['findings', 'Findings'], ['letters', 'Letters'], ['clock', 'Clock'], ['shield', 'Shield']]) {
    const button = el(`<button type="button" class="${state.tab === id ? 'active' : ''}">${label}</button>`);
    button.onclick = () => { state.tab = id; render(); };
    bar.append(button);
  }
  return bar;
}

function intakeView(file) {
  const box = el('<section class="grid"></section>');
  const drop = el(`<div class="card drop" id="drop">Drop Equifax, TransUnion, or Experian PDFs here. Older and newer reports can go in together. Files stay on this device.</div>`);
  drop.ondragover = (event) => event.preventDefault();
  drop.ondrop = (event) => { event.preventDefault(); ingestFiles(event.dataTransfer.files, 'add'); };
  const tools = el(`<div class="card grid">
    <div class="row">
      <label class="file-btn">PDF or text file<input id="picker" type="file" accept="application/pdf,.pdf,text/plain,.txt" multiple hidden></label>
      <button type="button" class="line" id="labels">Insert field labels</button>
      <button type="button" class="ghost" id="practice">Open practice file</button>
    </div>
    <textarea id="paste" placeholder="Paste a report, or use CREDITOR: blocks."></textarea>
    <button type="button" class="line" id="scan-text">Scan this text</button>
  </div>`);
  tools.querySelector('#picker').onchange = (event) => ingestFiles(event.target.files, 'add');
  tools.querySelector('#labels').onclick = () => { tools.querySelector('#paste').value = LABELED_TEMPLATE; };
  tools.querySelector('#practice').onclick = () => {
    if (file.tradelines.length && !confirm('Replace the accounts in this bay with the practice file?')) return;
    state.file = practiceFile();
    saveBay();
    render();
  };
  tools.querySelector('#scan-text').onclick = () => {
    const parsed = parseAnyReport(tools.querySelector('#paste').value);
    state.file = mergeParsedReports(state.file, parsed, 'add');
    saveBay();
    state.status = `Read ${parsed.tradelines.length} accounts.`;
    render();
  };
  const summary = el(`<div class="card">
    <h2>Bay</h2>
    <p>${file.tradelines.length} accounts across ${(file.reports || []).length} reports.</p>
    <label>Name on the letters<input id="name" value="${escapeAttr(file.consumerName || '')}"></label>
    <ul>${(file.reports || []).map((report) => `<li>${escapeHtml(report.bureau)} · ${escapeHtml(report.reportDate || 'no date')} · ${escapeHtml(report.fileName || report.kind || '')}</li>`).join('')}</ul>
    <ul>${file.tradelines.map((item) => `<li>${escapeHtml(item.creditor)} · ${escapeHtml(item.bureau)} · ${escapeHtml(item.reportDate || '')} · ${escapeHtml(item.status || 'no status')} · DOLA ${escapeHtml(item.dateOfLastActivity || '—')} · DOFD ${escapeHtml(item.dofd || '—')}</li>`).join('')}</ul>
  </div>`);
  summary.querySelector('#name').onchange = (event) => { state.file.consumerName = event.target.value; saveBay(); };
  box.append(drop, tools, summary);
  return box;
}

function findingsView(scan) {
  const high = scan.filter((item) => item.confidence !== 'verify');
  const verify = scan.filter((item) => item.confidence === 'verify');
  const box = el('<section class="grid"></section>');
  box.append(el(`<div class="card"><h2>Findings</h2><p>${high.length} high-confidence flags. ${verify.length} verify-with-your-records items. Every flag quotes the parsed fields.</p></div>`));
  for (const item of high) box.append(findingCard(item, 'high'));
  if (verify.length) box.append(el('<h2>Verify with your records</h2>'));
  for (const item of verify) box.append(findingCard(item, 'verify'));
  if (!scan.length) box.append(el('<p class="muted">No contradictions in the bay yet.</p>'));
  return box;
}

function findingCard(item, kind) {
  return el(`<article class="card finding ${kind}"><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.plain)}</p><p class="small muted">${escapeHtml(item.facts || '')}</p><p class="small">${escapeHtml(item.law || '')}</p></article>`);
}

function lettersView(file, scan) {
  const box = el('<section class="grid"></section>');
  const mail = scan.filter((item) => item.mail && item.confidence !== 'verify');
  box.append(el(`<div class="card"><p>Letters quote only high-confidence contradictions. Holds and verify-first items stay out.</p><div class="row" id="letter-actions"></div></div>`));
  const actions = box.querySelector('#letter-actions');
  for (const bureau of ['equifax', 'experian', 'transunion']) {
    const button = el(`<button type="button">${bureau} letter</button>`);
    button.onclick = () => {
      state.letter = bureauLetter(file, bureau, scan, file.tradelines, new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }));
      state.letterTitle = `${bureau} dispute`;
      render();
    };
    actions.append(button);
  }
  const packetBtn = el('<button type="button" class="line">Write the packet</button>');
  packetBtn.onclick = () => {
    state.letter = packet(file, scan, new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }));
    state.letterTitle = 'packet';
    render();
  };
  actions.append(packetBtn);
  if (state.letter) {
    const sheet = el(`<article class="card" id="letter-sheet">${escapeHtml(state.letter)}</article>`);
    box.append(sheet);
  }
  if (!mail.length) box.append(el('<p class="muted">No mailable high-confidence points yet.</p>'));
  return box;
}

function clockView(file) {
  const box = el('<section class="card"><h2>Clock</h2><p class="muted">Log the mail date after you send a letter. The 30-day clock is yours to keep.</p></section>');
  const list = file.mailings || [];
  for (const item of list) box.append(el(`<p>${escapeHtml(item.label || 'Letter')} · ${escapeHtml(item.mailedOn || 'not mailed')}</p>`));
  const button = el('<button type="button">Log today as mailed</button>');
  button.onclick = () => {
    state.file.mailings = [...list, { id: crypto.randomUUID(), label: state.letterTitle || 'Dispute', mailedOn: new Date().toISOString().slice(0, 10) }];
    saveBay();
    render();
  };
  box.append(button);
  return box;
}

function shieldView() {
  const box = el(`<section class="card grid"><h2>On this device</h2><p>Accounts live in this browser’s storage. Nothing in the bay is sent to a server. Open the shop from disk or from the installed app. PDF reading and Experian OCR run locally.</p><button type="button" id="wipe">Wipe this device</button></section>`);
  box.querySelector('#wipe').onclick = () => {
    localStorage.removeItem(STORE);
    state.file = emptyBay();
    render();
  };
  return box;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function escapeAttr(value) {
  return escapeHtml(value);
}

render();
window.PeteShop = { parseAnyReport, scanFile, state };
