import {
  blankToEmpty,
  clean,
  iso,
  makeInquiry,
  makeTradeline,
  moneyOrNull,
  normalizeHistoryCode,
  takeDate,
  takeMoney,
} from './common.mjs';

const MONTH = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';

export function isTransunionReport(text) {
  const sample = String(text ?? '');
  return /transunion\.com|Your TransUnion Credit Report|TransUnion Credit Report/i.test(sample)
    && /Account Name\s+Account Number/i.test(sample);
}

export function parseTransunion(text) {
  const source = normalizeTuText(String(text ?? '').replace(/\r/g, ''));
  const lines = source.split('\n').map((line) => line.trim());
  const reportDate = detectTuDate(source, lines);
  const consumerName = detectTuName(lines);
  const personal = extractTuPersonal(lines, consumerName);
  const tradelines = extractTuAccounts(lines, reportDate);
  const inquiries = extractTuInquiries(lines, reportDate);
  const publicRecords = extractTuPublicRecords(source);
  const warnings = [];
  if (!tradelines.length) warnings.push('TransUnion report detected, but no account blocks were read.');
  return {
    bureau: 'transunion',
    consumerName,
    reportDate,
    tradelines,
    inquiries,
    publicRecords,
    personal,
    warnings,
  };
}

function normalizeTuText(text) {
  return text
    .replace(/Charge-of\s*f/gi, 'Charge-off')
    .replace(/Collectio\s*n/gi, 'Collection')
    .replace(/Installmen\s*t/gi, 'Installment')
    .replace(/Maximum Delinquenc\s*y/gi, 'Maximum Delinquency')
    .replace(/informatio\s*n/gi, 'information')
    .replace(/Transferre\s*d/gi, 'Transferred');
}

function detectTuDate(text, lines) {
  const created = /Date Created:\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(text);
  if (created) return iso(created[1]);
  const idx = lines.findIndex((line) => /^Date Created:?$/i.test(line));
  if (idx >= 0) return iso(lines[idx + 1]);
  return null;
}

function detectTuName(lines) {
  const idx = lines.findIndex((line) => /^Personal Credit Report for:?$/i.test(line));
  if (idx >= 0) return clean(lines[idx + 1]);
  const nameIdx = lines.findIndex((line) => /^Name$/i.test(line));
  if (nameIdx >= 0) return clean(lines[nameIdx + 1]);
  return '';
}

function extractTuPersonal(lines, consumerName) {
  const names = consumerName ? [consumerName] : [];
  const addresses = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^(Current Address|Other Address)$/i.test(lines[i]) && lines[i + 1]) addresses.push(clean(lines[i + 1]));
    if (/^Name$/i.test(lines[i]) && lines[i + 1] && !/Account/i.test(lines[i + 1])) names.push(clean(lines[i + 1]));
  }
  return { names: [...new Set(names.filter(Boolean))], addresses: [...new Set(addresses)] };
}

function extractTuAccounts(lines, reportDate) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Account Name\s+Account Number$/i.test(lines[i])) starts.push(i);
  }
  const accounts = [];
  for (let s = 0; s < starts.length; s += 1) {
    const from = starts[s] + 1;
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const block = lines.slice(from, to).filter((line) => line && !/^\d+\s*\/\s*\d+$/.test(line));
    const tradeline = tradelineFromTuBlock(block, reportDate);
    if (tradeline) accounts.push(tradeline);
  }
  return accounts;
}

function valueAfter(block, label) {
  const index = block.findIndex((line) => new RegExp(`^${label}$`, 'i').test(line) || new RegExp(`^${label}\\b`, 'i').test(line) && line.length < 90);
  if (index < 0) return '';
  const line = block[index];
  if (line.length > label.length + 2 && !/^Account Name/i.test(line)) {
    const rest = line.replace(new RegExp(`^${label}\\s*`, 'i'), '').trim();
    if (rest && rest !== line && /(\d{1,2}\/\d{1,2}\/\d{2,4}|\$[\d,]+)/.test(rest)) return rest;
  }
  return block[index + 1] || '';
}

function tradelineFromTuBlock(block, reportDate) {
  if (!block.length) return null;
  const nameLine = block.find((line) => !/^(Address|Date Opened|Loan Type|Account Name)/i.test(line)) || block[0];
  const parsedName = splitNameAndAccount(nameLine);
  if (!parsedName.creditor) return null;
  const text = block.join('\n');
  const openedLine = valueAfter(block, 'Date Opened\\s+Responsibility\\s+Account Type') || valueAfter(block, 'Date Opened');
  const loanLine = valueAfter(block, 'Loan Type\\s+Balance\\s+Date Updated') || valueAfter(block, 'Loan Type');
  const payLine = valueAfter(block, 'Last Payment Made\\s+Pay Status\\s+Terms')
    || valueAfter(block, 'Payment Received\\s+Last Payment Made\\s+Pay Status')
    || valueAfter(block, 'Payment Received\\s+Last Payment Made\\s+High Balance')
    || valueAfter(block, 'Last Payment Made');
  const statusLine = findStatusLine(block);
  const closedLine = findClosedLine(block);
  const collectionLine = block.find((line) => /Original Creditor/i.test(line) && /Past Due|High Balance/i.test(line));
  const collectionValues = collectionLine ? valueAfter(block, collectionLine) : '';
  const originalCreditor = collectionValues
    ? clean(collectionValues.replace(/^\$[\d,.]+\s*/, '').replace(/\s+\$[\d,.]+\s*$/, ''))
    : '';
  const removal = (text.match(/Estimated month and year this item will be removed[\s\S]{0,80}?(\d{1,2}\/\d{4})/i) || [])[1]
    || (closedLine.match(/(\d{1,2}\/\d{4})/) || [])[1]
    || null;
  const history = parseTuHistory(block);
  const remarks = block.slice(block.findIndex((line) => /^Remarks$/i.test(line)) + 1).filter((line) => !/^Payment History$/i.test(line) && !new RegExp(`^${MONTH}`).test(line)).slice(0, 3).join(' ');
  const balance = takeMoney(loanLine) ?? takeMoney(text.match(/Balance\s+Date Updated\n([^\n]+)/i)?.[1] || '');
  const pastDue = collectionValues ? takeMoney(collectionValues.split(/\s+/).slice(-1)[0] === collectionValues ? collectionValues : collectionValues) : takeMoney((text.match(/Past Due\s*\n?\s*(\$[\d,]+)/i) || [])[1] || '');
  const highBalance = takeMoney((text.match(/High Balance(?: \(Hist\.\))?\s*\n?\s*(\$[\d,]+)/i) || [])[1] || '')
    || takeMoney((text.match(/High balance of (\$[\d,]+)/i) || [])[1] || '');
  const creditLimit = takeMoney((text.match(/Credit Limit(?: \(Hist\.\))?\s*\n?\s*(\$[\d,]+)/i) || [])[1] || '')
    || takeMoney((text.match(/Credit limit of (\$[\d,]+)/i) || [])[1] || '');
  const status = blankToEmpty(statusLine.replace(/[<>]/g, ''));
  return makeTradeline({
    bureau: 'transunion',
    reportDate,
    creditor: parsedName.creditor,
    accountNumber: parsedName.accountNumber,
    accountType: clean((loanLine.match(/^[A-Za-z][A-Za-z /]+/) || [])[0] || openedLine.replace(/^\d{1,2}\/\d{1,2}\/\d{2,4}\s+/, '')),
    status,
    dateOpened: takeDate(openedLine),
    dateClosed: takeDate(closedLine),
    dateReported: takeDate((loanLine.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*$/) || [])[1] || loanLine),
    dateOfLastPayment: takeDate(payLine),
    dateOfLastActivity: null,
    dofd: takeDate((text.match(/Date of First Delinquency[:\s]+([0-9/]+)/i) || [])[1]),
    scheduledRemoval: removal ? iso(`01/${removal}`) || iso(removal) : null,
    balance,
    pastDue: pastDue ?? ( /past due/i.test(status) ? balance : null),
    highBalance,
    creditLimit,
    monthlyPayment: takeMoney(block[2] || ''),
    paymentHistory: history,
    remarks: clean(remarks),
    originalCreditor: originalCreditor && !/^\$/.test(originalCreditor) ? originalCreditor : '',
    isCollection: /collection|factoring|debt buyer/i.test(`${status} ${loanLine} ${remarks}`),
    isChargeOff: /charge-?off|charged off/i.test(`${status} ${remarks}`),
    terms: /1 Month|Paid Monthly|per month/i.test(text) ? clean((text.match(/(\$[\d,]+ per month[^\n]*|Paid Monthly|1 Month)/i) || [])[1] || '') : '',
  });
}

function splitNameAndAccount(line) {
  const text = clean(line);
  const match = /^(.*\S)\s+([0-9X*][0-9X*\s]{3,})$/i.exec(text);
  if (match) return { creditor: clean(match[1]), accountNumber: clean(match[2]).replace(/\s+/g, '') };
  return { creditor: text, accountNumber: '' };
}

function findStatusLine(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (/Pay Status/i.test(block[i])) {
      const same = block[i].replace(/.*Pay Status\s*/i, '').trim();
      if (same && !/^Terms|^Date Closed|^Estimated/i.test(same)) return same;
      return block[i + 1] || '';
    }
  }
  return '';
}

function findClosedLine(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (/Date Closed/i.test(block[i])) return `${block[i]} ${block[i + 1] || ''}`;
  }
  return '';
}

function parseTuHistory(block) {
  const history = [];
  for (let i = 0; i < block.length; i += 1) {
    const headers = [...block[i].matchAll(new RegExp(`${MONTH}\\s+(\\d{4})`, 'g'))];
    if (headers.length < 2) continue;
    const months = headers.map((match) => ({ month: match[1], year: match[2] }));
    const codes = [];
    for (let j = i + 1; j < block.length && codes.length < months.length; j += 1) {
      if (new RegExp(`${MONTH}\\s+\\d{4}`).test(block[j])) break;
      if (/^Account Name|^Payment History|^Bal:|^High:|^Past Due:|^Due:|^Paid:/i.test(block[j])) continue;
      const tokens = block[j].split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      const mapped = tokens.map((token) => normalizeHistoryCode(token.replace(/[<>]/g, ''), 'transunion'));
      if (mapped.every((code) => /^(OK|ND|CO|VS|PP|RF|\d{2,3})$/.test(code))) codes.push(...mapped);
    }
    const aligned = codes.length === months.length ? codes : codes.slice(-months.length);
    aligned.forEach((code, index) => {
      const month = months[index];
      if (!month || !code) return;
      const monthNum = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(month.month) + 1;
      history.push({ ym: `${month.year}-${String(monthNum).padStart(2, '0')}`, code });
    });
  }
  return history;
}

function extractTuInquiries(lines, reportDate) {
  const inquiries = [];
  let kind = 'hard';
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Regular Inquiries$/i.test(lines[i])) kind = 'hard';
    if (/^Promotional Inquiries$/i.test(lines[i]) || /^Account Review Inquiries$/i.test(lines[i])) kind = 'soft';
    const match = /^(.+?)\s+(\d{1,2}\/\d{1,2}\/\d{2,4})$/.exec(lines[i]);
    if (!match) continue;
    if (/^(Date|Phone|File|Page)/i.test(match[1])) continue;
    if (match[1].length < 3 || match[1].length > 40) continue;
    if (!lines.slice(Math.max(0, i - 30), i).some((line) => /Inquir/i.test(line))) continue;
    inquiries.push(makeInquiry({
      bureau: 'transunion',
      reportDate,
      name: match[1],
      date: iso(match[2]),
      kind,
    }));
  }
  return inquiries;
}

function extractTuPublicRecords(text) {
  if (!/Public Records/i.test(text)) return [];
  if (/no public records/i.test(text)) return [];
  return [];
}
