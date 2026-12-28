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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isExperianReport(text) {
  const sample = String(text ?? '');
  return /experian\.com|Experian data|usa\.experian\.com\/mfe\/credit/i.test(sample)
    && (/Account name/i.test(sample) || /Date generated:/i.test(sample));
}

export function experianNeedsOcr(text) {
  const sample = String(text ?? '');
  if (!isExperianReport(sample)) return false;
  const labels = (sample.match(/Account name/gi) || []).length;
  if (!labels) return false;
  const valued = (sample.match(/Account name\s+(?!Balance\b)[A-Za-z0-9]/gi) || []).length;
  return valued < Math.max(1, Math.floor(labels * 0.5));
}

export function parseExperian(text) {
  const source = String(text ?? '').replace(/\r/g, '');
  const lines = source.split('\n').map((line) => line.trim()).filter(Boolean);
  const reportDate = detectExperianDate(source);
  const consumerName = detectExperianName(lines, source);
  const personal = extractExperianPersonal(lines, consumerName);
  const tradelines = extractExperianAccounts(lines, reportDate);
  const inquiries = extractExperianInquiries(lines, reportDate);
  const publicRecords = extractExperianPublicRecords(source);
  const warnings = [];
  if (experianNeedsOcr(source)) {
    warnings.push('This Experian printable PDF hides account values from the text layer. The shop reads those pages with on-device OCR.');
  }
  if (!tradelines.length) warnings.push('Experian report detected, but no account blocks were read.');
  return {
    bureau: 'experian',
    consumerName,
    reportDate,
    tradelines,
    inquiries,
    publicRecords,
    personal,
    warnings,
  };
}

function detectExperianDate(text) {
  const generated = /Date generated:\s*([A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})/i.exec(text);
  if (generated) return iso(generated[1]);
  const data = /Experian data\s+(\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})/i.exec(text);
  return data ? iso(data[1]) : null;
}

function detectExperianName(lines, text) {
  const prepared = /Prepared For\s+([A-Z][A-Z .'-]{2,})/i.exec(text);
  if (prepared) return clean(prepared[1].replace(/Date generated:.*/i, ''));
  const idx = lines.findIndex((line) => /^Prepared For$/i.test(line));
  if (idx >= 0) return clean(lines[idx + 1]);
  return '';
}

function extractExperianPersonal(lines, consumerName) {
  const names = consumerName ? [consumerName] : [];
  const addresses = [];
  const aka = lines.findIndex((line) => /^Also known as$/i.test(line));
  if (aka >= 0 && lines[aka + 1] && !/Year of birth|Personal/i.test(lines[aka + 1])) names.push(clean(lines[aka + 1]));
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Addresses$/i.test(lines[i])) {
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j += 1) {
        if (/Employers|Personal statements|Year of birth/i.test(lines[j])) break;
        if (/\d/.test(lines[j]) || /[A-Z]{2}\s+\d{5}/.test(lines[j])) addresses.push(clean(lines[j]));
      }
    }
  }
  return { names: [...new Set(names.filter(Boolean))], addresses: [...new Set(addresses)] };
}

function extractExperianAccounts(lines, reportDate) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Account name\b/i.test(lines[i])) starts.push(i);
  }
  const accounts = [];
  for (let s = 0; s < starts.length; s += 1) {
    const from = Math.max(0, starts[s] - 4);
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const block = lines.slice(from, to);
    const tradeline = tradelineFromExperianBlock(block, reportDate);
    if (tradeline) accounts.push(tradeline);
  }
  return accounts;
}

function grab(block, label) {
  const line = block.find((item) => new RegExp(`^${label}\\b`, 'i').test(item));
  if (!line) return '';
  return clean(line.replace(new RegExp(`^${label}\\s*`, 'i'), ''));
}

function tradelineFromExperianBlock(block, reportDate) {
  const text = block.join('\n');
  const nameLine = grab(block, 'Account name');
  const creditor = clean(nameLine.replace(/\s+Balance\b.*$/i, '').replace(/\s+\$[\d,]+.*$/, ''));
  if (!creditor || /^Balance$/i.test(creditor)) return null;
  const accountLine = grab(block, 'Account number');
  const accountNumber = clean(accountLine.replace(/\s+Balance updated\b.*$/i, '').split(/\s{2,}/)[0]);
  const originalLine = grab(block, 'Original creditor');
  const originalCreditor = blankToEmpty(originalLine.replace(/^:\s*/, '').replace(/\s+(Credit limit|Original balance)\b.*$/i, ''));
  const typeLine = grab(block, 'Account type');
  const openedLine = grab(block, 'Date opened');
  const statusLine = grab(block, 'Status');
  const openClosed = grab(block, 'Open/closed');
  const terms = grab(block, 'Terms') || ( /Terms/i.test(text) ? grab(block, 'Open/closed').replace(/^Open|^Closed/i, '') : '');
  const balance = takeMoney(nameLine) ?? takeMoney(block.find((line) => /\$[\d,]+/.test(line) && /CAPITAL|Balance/i.test(line)) || '');
  const pastDue = takeMoney(grab(block, 'Past due amount') || (statusLine.match(/\$[\d,]+ past due/i) || [])[0] || '');
  const highBalance = takeMoney(grab(block, 'Highest balance') || grab(block, 'Original balance'));
  const creditLimit = takeMoney(grab(block, 'Credit limit'));
  const monthlyPayment = takeMoney(grab(block, 'Monthly payment'));
  const originalAmount = takeMoney(grab(block, 'Original balance'));
  const removal = (text.match(/on record until\s+([A-Za-z]{3,9}\s+\d{4}|\d{1,2}\/\d{4})/i) || [])[1];
  const history = parseExperianHistory(block);
  const commentsIdx = block.findIndex((line) => /^Comments$/i.test(line));
  const remarks = commentsIdx >= 0 ? clean(block[commentsIdx + 1] || '') : '';
  const status = blankToEmpty(statusLine.replace(/\s+Responsibility\b.*$/i, '').replace(/\s+Individual$/i, ''));
  return makeTradeline({
    bureau: 'experian',
    reportDate,
    creditor,
    accountNumber: accountNumber.replace(/\s+Balance updated.*$/i, ''),
    accountType: blankToEmpty(typeLine.replace(/\s+(Monthly payment|Past due amount|Highest balance|Terms)\b.*$/i, '')),
    status: status || clean(openClosed),
    dateOpened: takeDate(openedLine),
    dateClosed: /closed/i.test(openClosed) ? takeDate(grab(block, 'Status updated')) : null,
    dateReported: takeDate(accountLine.match(/Balance updated\s+(.+)$/i)?.[1] || ''),
    dateOfLastPayment: takeDate(grab(block, 'Recent Payment') || grab(block, 'Recent payment')),
    dateOfLastActivity: takeDate((text.match(/Date of Last Activity[:\s]+([A-Za-z0-9, /]+)/i) || [])[1]),
    dofd: takeDate((text.match(/first delinquency[:\s]+([A-Za-z0-9, /]+)/i) || [])[1]),
    scheduledRemoval: removal ? iso(removal) : null,
    balance: balance ?? takeMoney(block[0] || ''),
    pastDue,
    highBalance,
    creditLimit,
    monthlyPayment,
    originalAmount,
    paymentHistory: history,
    remarks: remarks === '-' ? '' : remarks,
    originalCreditor: originalCreditor === '-' ? '' : originalCreditor,
    isCollection: /collection|debt buyer/i.test(`${status} ${typeLine} ${text.slice(0, 200)}`),
    isChargeOff: /charge[\s-]?off|charged off|written off/i.test(`${status} ${text}`),
    terms: blankToEmpty(terms.replace(/\s+Responsibility\b.*$/i, '')),
  });
}

function parseExperianHistory(block) {
  const headerIndex = block.findIndex((line) => /Jan/.test(line) && /Dec/.test(line) && /Feb/.test(line));
  if (headerIndex < 0) return [];
  const history = [];
  for (let i = headerIndex + 1; i < block.length; i += 1) {
    const line = block[i];
    if (/Current \/ Terms met|Contact info|Comments|Account name/i.test(line)) break;
    const yearFirst = /^(19|20)\d{2}\b/.exec(line);
    const yearLast = /\b(19|20)\d{2}$/.exec(line);
    const year = yearFirst?.[0] || yearLast?.[0];
    if (!year) continue;
    const tokens = line.replace(year, ' ').trim().split(/\s+/).filter(Boolean);
    const codes = tokens.map((token) => {
      if (/^[✓✔vV\.]$/.test(token) || token === '✓') return 'OK';
      if (/^ND$/i.test(token) || token === '-' || token === '—' || token === '~') return 'ND';
      return normalizeHistoryCode(token, 'experian');
    }).filter((code) => /^(OK|ND|CO|VS|\d{2,3})$/.test(code));
    if (!codes.length) continue;
    const startMonth = Math.max(0, 12 - codes.length);
    codes.forEach((code, index) => {
      const month = codes.length === 12 ? index : startMonth + index;
      if (month >= 0 && month < 12) history.push({ ym: `${year}-${String(month + 1).padStart(2, '0')}`, code });
    });
  }
  return history;
}

function extractExperianInquiries(lines, reportDate) {
  const inquiries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const inquired = /^Inquired on\s+(.+)$/i.exec(lines[i]);
    if (!inquired) continue;
    const name = clean(lines[i - 1] || 'Inquiry');
    let until = null;
    for (let j = i; j < Math.min(lines.length, i + 8); j += 1) {
      const match = /on record until\s+([A-Za-z]{3,9}\s+\d{4})/i.exec(`${lines[j]} ${lines[j + 1] || ''}`);
      if (match) {
        until = iso(match[1]);
        break;
      }
    }
    inquiries.push(makeInquiry({
      bureau: 'experian',
      reportDate,
      name,
      date: iso(inquired[1]),
      kind: 'hard',
      onRecordUntil: until,
    }));
  }
  return inquiries;
}

function extractExperianPublicRecords(text) {
  const records = [];
  if (/Bankruptcy/i.test(text)) {
    records.push({
      type: 'bankruptcy',
      filed: iso((text.match(/Filed on\s+([A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})/i) || [])[1]),
      status: /discharged/i.test(text) ? 'discharged' : '',
    });
  }
  return records;
}
