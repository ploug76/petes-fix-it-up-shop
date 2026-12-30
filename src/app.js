import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { bureauLetter, packet, roundLetter } from './letters.mjs';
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
  round2Letters: false,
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
  const round1 = scan.filter((item) => item.round === 1);
  const round2 = scan.filter((item) => item.round === 2);
  const checklist = scan.filter((item) => item.round !== 1 && item.round !== 2);
  const box = el('<section class="grid"></section>');
  box.append(el(`<div class="card"><h2>Findings</h2><p>Round 1 (Dispute now): ${round1.length}. Round 2 (Later, weaker — after Round 1): ${round2.length}. Each round is ranked strongest first. Every flag quotes the parsed fields.</p></div>`));
  box.append(el(`<h2>Round 1 — Dispute now</h2>`));
  if (!round1.length) box.append(el('<p class="muted">No Round 1 items.</p>'));
  for (const item of round1) box.append(findingCard(item, 'high'));
  box.append(el(`<h2>Round 2 — Later, weaker (after Round 1)</h2><p class="muted">Verification requests to use after the Round 1 disputes are handled.</p>`));
  if (!round2.length) box.append(el('<p class="muted">No Round 2 items.</p>'));
  for (const item of round2) box.append(findingCard(item, 'verify'));
  if (checklist.length) box.append(el('<h2>Confirm for yourself</h2>'));
  for (const item of checklist) box.append(findingCard(item, 'verify'));
  if (!scan.length) box.append(el('<p class="muted">No contradictions in the bay yet.</p>'));
  return box;
}

function findingCard(item, kind) {
  const rank = item.rankInRound ? `<p class="small"><strong>#${item.rankInRound} in Round ${item.round}</strong></p>` : '';
  const reason = item.reason ? `<p class="small">Why: ${escapeHtml(item.reason)}</p>` : '';
  const evidence = item.evidence ? `<p class="small">Evidence: ${escapeHtml(item.evidence)}</p>` : '';
  const demand = item.demand ? `<p class="small">Request: ${escapeHtml(item.demand)}</p>` : '';
  return el(`<article class="card finding ${kind}">${rank}<h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.plain)}</p>${reason}${evidence}${demand}<p class="small muted">${escapeHtml(item.facts || '')}</p><p class="small">${escapeHtml(item.law || '')}</p></article>`);
}

function lettersView(file, scan) {
  const box = el('<section class="grid"></section>');
  const round1 = scan.filter((item) => item.round === 1);
  const round2 = scan.filter((item) => item.round === 2);
  box.append(el(`<div class="card"><p>Round 1 letters list the ${round1.length} Round 1 item(s). Round 2 letters (${round2.length} verification item(s)) are written only if you choose Round 2.</p><div class="row" id="letter-actions"></div><div class="row" id="round2-actions"></div></div>`));
  const actions = box.querySelector('#letter-actions');
  const today = () => new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  for (const bureau of ['equifax', 'experian', 'transunion']) {
    const button = el(`<button type="button">Round 1 ${bureau} letter</button>`);
    button.onclick = () => {
      state.letter = roundLetter(file, bureau, scan, 1, today());
      state.letterTitle = `Round 1 ${bureau} dispute`;
      render();
    };
    actions.append(button);
  }
  const r2 = box.querySelector('#round2-actions');
  const toggle = el(`<button type="button" class="line">${state.round2Letters ? 'Hide Round 2 letters' : 'Choose Round 2 (after Round 1)'}</button>`);
  toggle.onclick = () => {
    state.round2Letters = !state.round2Letters;
    render();
  };
  r2.append(toggle);
  if (state.round2Letters) {
    for (const bureau of ['equifax', 'experian', 'transunion']) {
      const button = el(`<button type="button">Round 2 ${bureau} letter</button>`);
      button.onclick = () => {
        state.letter = roundLetter(file, bureau, scan, 2, today());
        state.letterTitle = `Round 2 ${bureau} verification`;
        render();
      };
      r2.append(button);
    }
  }
  if (state.letter) {
    const sheet = el(`<article class="card" id="letter-sheet">${escapeHtml(state.letter)}</article>`);
    box.append(sheet);
  }
  if (!round1.length) box.append(el('<p class="muted">No Round 1 items yet.</p>'));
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
