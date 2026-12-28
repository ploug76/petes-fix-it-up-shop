import {
  last4,
  parseDate,
  parseMoney,
  toIso,
} from '../engine.mjs';

let serial = 0;

export function nextId(prefix) {
  serial += 1;
  return `${prefix}-${serial}-${Math.random().toString(36).slice(2, 8)}`;
}

export function iso(value) {
  return toIso(parseDate(value));
}

export function moneyOrNull(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text || /^[-—–.]+$/.test(text) || /^(n\/?a|none|null)$/i.test(text)) return null;
  return parseMoney(text);
}

export function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function blankToEmpty(value) {
  const text = clean(value);
  if (!text || /^[-—–.]+$/.test(text)) return '';
  return text;
}

export function takeDate(text) {
  const source = String(text ?? '');
  const patterns = [
    /\d{1,2}[/.]\d{1,2}[/.]\d{2,4}/g,
    /[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}/g,
    /[A-Za-z]{3,9}\s+\d{4}/g,
    /\d{1,2}\/\d{4}/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const parsed = iso(match[0]);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function takeMoney(text) {
  const match = String(text ?? '').match(/-?\$[\d,]+(?:\.\d{2})?|\([\d$,.]+\)/);
  return match ? moneyOrNull(match[0]) : null;
}

export function takeAllMoney(text) {
  return [...String(text ?? '').matchAll(/-?\$[\d,]+(?:\.\d{2})?/g)].map((match) => moneyOrNull(match[0]));
}

export function normalizeHistoryCode(code, bureau) {
  const raw = String(code ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return '';
  if (['OK', 'CUR', 'CURRENT', 'E', '✓', '✔', 'V'].includes(raw) && raw !== 'VS') {
    if (raw === 'V' && bureau === 'equifax') return 'VS';
    if (raw === 'V') return 'OK';
    return 'OK';
  }
  if (raw === 'C/O' || raw === 'CO' || raw === 'CHG') return 'CO';
  if (raw === 'COL' || (raw === 'C' && bureau !== 'labeled')) return 'CO';
  if (raw === 'ND' || raw === 'X' || raw === '-' || raw === '—') return 'ND';
  if (/^\d{2,3}$/.test(raw)) return raw;
  return raw;
}

export function makeTradeline(fields) {
  const status = clean(fields.status);
  const accountType = clean(fields.accountType);
  const remarks = clean(fields.remarks);
  const creditor = clean(fields.creditor) || 'Unnamed account';
  const collection = Boolean(fields.isCollection)
    || /collect|debt buyer|factoring/i.test(`${status} ${accountType}`);
  const chargeOff = Boolean(fields.isChargeOff)
    || /charge[\s-]?off|charged off|written off/i.test(`${status} ${accountType} ${remarks}`);
  return {
    id: fields.id || nextId('tl'),
    bureau: fields.bureau || 'unknown',
    reportId: fields.reportId || null,
    reportDate: fields.reportDate || null,
    creditor,
    accountNumber: clean(fields.accountNumber),
    accountType,
    status,
    dateOpened: fields.dateOpened || null,
    dateClosed: fields.dateClosed || null,
    dateReported: fields.dateReported || null,
    dateOfLastPayment: fields.dateOfLastPayment || null,
    dateOfLastActivity: fields.dateOfLastActivity || null,
    dofd: fields.dofd || null,
    chargeOffDate: fields.chargeOffDate || null,
    scheduledRemoval: fields.scheduledRemoval || null,
    balance: fields.balance ?? null,
    pastDue: fields.pastDue ?? null,
    highBalance: fields.highBalance ?? null,
    creditLimit: fields.creditLimit ?? null,
    monthlyPayment: fields.monthlyPayment ?? null,
    chargeOffAmount: fields.chargeOffAmount ?? null,
    originalAmount: fields.originalAmount ?? null,
    paymentHistory: fields.paymentHistory || [],
    remarks,
    originalCreditor: clean(fields.originalCreditor),
    isCollection: collection,
    isChargeOff: chargeOff,
    dischargedBankruptcy: Boolean(fields.dischargedBankruptcy) || /discharged|bankrupt/i.test(remarks),
    terms: clean(fields.terms),
    responsibility: clean(fields.responsibility),
  };
}

export function makeInquiry(fields) {
  return {
    id: fields.id || nextId('inq'),
    bureau: fields.bureau || 'unknown',
    reportId: fields.reportId || null,
    reportDate: fields.reportDate || null,
    name: clean(fields.name) || 'Inquiry',
    date: fields.date || null,
    kind: fields.kind || 'unknown',
    onRecordUntil: fields.onRecordUntil || null,
  };
}

export function accountTail(accountNumber) {
  return last4(accountNumber);
}

export function skipNoise(line) {
  return /^(prepared for|confirmation|page \d|https?:|personal &|confidential|\d+ of \d+|date:|report date|credit report$)/i.test(line)
    || /EFX-ACR|DISC\s+Page/i.test(line);
}
