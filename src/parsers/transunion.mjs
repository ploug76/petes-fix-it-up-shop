import {
  CHARGE_OFF_RE,
  blankToEmpty,
  clean,
  iso,
  makeInquiry,
  makeTradeline,
  normalizeHistoryCode,
  takeAllMoney,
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
  const personal = extractTuPersonal(lines, consumerName, source);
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
    .replace(/Transferre\s*d/gi, 'Transferred')
    .replace(/COMENITYCA\s+PITALBANK\/\s*GASBUDDY/gi, 'COMENITYCAPITALBANK/GASBUDDY')
    .replace(/COMMUNITIE\s+S\b/gi, 'COMMUNITIES');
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
  const nameIdx = lines.findIndex((line) => /^Name\b/i.test(line));
  if (nameIdx >= 0) {
    const same = clean(lines[nameIdx].replace(/^Name\s*/i, ''));
    return same || clean(lines[nameIdx + 1]);
  }
  return '';
}

function extractTuPersonal(lines, consumerName, source = '') {
  const names = consumerName ? [consumerName] : [];
  const addresses = [];
  const employers = [];
  const end = lines.findIndex((line) => /^(Public Records|Accounts)$/i.test(line));
  const slice = lines.slice(0, end > 0 ? end : Math.min(lines.length, 140));
  const sliceText = slice.join('\n');
  const dob = iso((sliceText.match(/Date of Birth\s+(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1] || '');
  const ssn = ((sliceText.match(/SSN\s+([X*\d-]{7,11})/i) || [])[1] || '').trim();
  for (let i = 0; i < slice.length; i += 1) {
    const line = slice[i];
    const addrSame = /^(?:Current Address|Other Address)\s+(.+)$/i.exec(line);
    if (addrSame && /\d/.test(addrSame[1])) {
      addresses.push(clean(addrSame[1]));
      continue;
    }
    if (/^(Current Address|Other Address)$/i.test(line) && slice[i + 1]) {
      addresses.push(clean(slice[i + 1]));
      continue;
    }
    const nameSame = /^Name\s+([A-Z][A-Z .'-]{3,})$/i.exec(line);
    if (nameSame && !/Account|Requested/i.test(nameSame[1])) {
      names.push(clean(nameSame[1]));
      continue;
    }
    if (/^Name$/i.test(line) && slice[i + 1] && !/Account|Requested/i.test(slice[i + 1])) {
      names.push(clean(slice[i + 1]));
      continue;
    }
    if (/^Employer\b/i.test(line)) {
      const same = clean(line.replace(/^Employer\s*/i, ''));
      const cand = same && !/Position|Date Verified/i.test(same) ? same : clean(slice[i + 1] || '');
      if (cand && !/^(None|Position|Date Verified|Occupation)$/i.test(cand) && cand.length > 2) employers.push(cand);
    }
  }
  return {
    names: [...new Set(names.filter(Boolean))],
    addresses: [...new Set(addresses)],
    employers: [...new Set(employers)],
    dob: dob || null,
    ssn: ssn || null,
  };
}

function extractTuAccounts(lines, reportDate) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Account Name\s+Account Number$/i.test(lines[i])) starts.push(i);
  }
  const endInq = lines.findIndex((line) => /^Inquiries$/i.test(line));
  const accounts = [];
  for (let s = 0; s < starts.length; s += 1) {
    const from = starts[s] + 1;
    const nextStart = s + 1 < starts.length ? starts[s + 1] : (endInq > from ? endInq : lines.length);
    const block = lines.slice(from, nextStart).filter((line) => line && !/^\d+\s*\/\s*\d+$/.test(line));
    const tradeline = tradelineFromTuBlock(block, reportDate);
    if (tradeline) accounts.push(tradeline);
  }
  return accounts;
}

function valueAfter(block, label) {
  const index = block.findIndex((line) => new RegExp(`^${label}$`, 'i').test(line) || (new RegExp(`^${label}\\b`, 'i').test(line) && line.length < 110));
  if (index < 0) return '';
  const line = block[index];
  if (line.length > label.length + 2 && !/^Account Name/i.test(line)) {
    const rest = line.replace(new RegExp(`^${label}\\s*`, 'i'), '').trim();
    if (rest && rest !== line && /(\d{1,2}\/\d{1,2}\/\d{2,4}|\$[\d,]+)/.test(rest)) return rest;
  }
  return block[index + 1] || '';
}

function parseMmYyyy(value) {
  const m = /^(\d{1,2})\/(\d{4})$/.exec(String(value || '').trim());
  if (!m) return null;
  const month = Number(m[1]);
  const year = Number(m[2]);
  if (month < 1 || month > 12 || year < 1990 || year > 2100) return null;
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

function cleanTuStatus(raw) {
  let s = clean(String(raw || '').replace(/[<>]/g, ''));
  s = s.replace(/^(?:\$[\d,]+(?:\.\d{2})?\s+|\d{1,2}\/\d{1,2}\/\d{2,4}\s+)+/g, '');
  s = s.replace(/\s+\$[\d,]+\s+per month.*$/i, '');
  s = s.replace(/\s+Paid Monthly.*$/i, '');
  s = s.replace(/\s+\d{1,2}\/\d{4}\b.*$/i, '');
  s = s.replace(/\s+\d{1,2}\/\d{1,2}\/\d{2,4}.*$/i, '');
  s = s.replace(/\s+Account information disputed.*$/i, '');
  return blankToEmpty(s);
}

// Extract the MOST RECENT dollar amount from TransUnion historical prose like:
// "High balance of $281 from 06/2026 to 06/2026; $296 from 07/2026 to 07/2026; $333 from 08/2026 to 12/2026"
function latestHistoricalAmount(text, phrase) {
  const chainPattern = /\$[\d,]+(?:\.\d{2})?\s+from\s+\d{2}\/\d{4}\s+to\s+\d{2}\/\d{4}(?:\s*;\s*\$[\d,]+(?:\.\d{2})?\s+from\s+\d{2}\/\d{4}\s+to\s+\d{2}\/\d{4})*/i;
  if (/Credit limit/i.test(phrase)) {
    const m = new RegExp(`${phrase}\\s+(${chainPattern.source})`, 'i').exec(String(text || ''));
    if (m) {
      const entries = [...m[1].matchAll(/(\$[\d,]+(?:\.\d{2})?)\s+from\s+\d{2}\/\d{4}/gi)].map((hit) => takeMoney(hit[1])).filter((v) => v != null);
      if (entries.length) return entries[entries.length - 1];
    }
    const fallback = new RegExp(`${phrase}\\s+(\\$[\\d,]+(?:\\.\\d{2})?)`, 'i').exec(String(text || ''));
    return fallback ? takeMoney(fallback[1]) : null;
  }
  const creditClause = new RegExp(`Credit limit of\\s+${chainPattern.source}`, 'gi');
  const cleaned = String(text || '').replace(creditClause, ' ');
  const re = new RegExp(`${phrase}\\s+([\\s\\S]{0,360}?)(?=\\b(?:Credit limit of|High balance of|Maximum Delinquency|Remarks|Payment History|Account Name)\\b|$)`, 'i');
  const m = re.exec(cleaned);
  if (!m) return null;
  const histEntries = [...m[1].matchAll(/(\$[\d,]+(?:\.\d{2})?)\s+from\s+\d{2}\/\d{4}/gi)].map((hit) => takeMoney(hit[1])).filter((v) => v != null);
  if (histEntries.length) return histEntries[histEntries.length - 1];
  return takeMoney(m[1]);
}

function tradelineFromTuBlock(block, reportDate) {
  if (!block.length) return null;
  const nameLine = block.find((line) => !/^(Address|Date Opened|Loan Type|Account Name|\d+\s*\/\s*\d+|Your TransUnion)/i.test(line)) || block[0];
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
  const collectionValues = collectionLine ? valueAfter(block, collectionLine.replace(/[.*+?^$()|[\]\\]/g, '\\$&')) : '';
  const originalCreditor = collectionValues
    ? clean(collectionValues.replace(/^\$[\d,.]+\s*/, '').replace(/\s+\$[\d,.]+\s*$/, ''))
    : '';

  let removalIso = null;
  const remIdx = block.findIndex((line) => /Estimated month and year this item will be removed/i.test(line));
  if (remIdx >= 0) {
    const remWindow = `${block[remIdx]} ${block[remIdx + 1] || ''}`;
    const remMatch = /(?:^|\s)(\d{2}\/\d{4})(?=\s|$)/.exec(remWindow);
    if (remMatch) removalIso = parseMmYyyy(remMatch[1]);
  }
  const history = parseTuHistory(block);
  const remarksIdx = block.findIndex((line) => /^Remarks$/i.test(line));
  const remarks = remarksIdx >= 0
    ? block.slice(remarksIdx + 1).filter((line) => !/^Payment History$/i.test(line) && !new RegExp(`^${MONTH}`).test(line) && !/^(?:[X<>\d]{1,3}|OK|CO|ND|N\/R)(?:\s+(?:[X<>\d]{1,3}|OK|CO|ND|N\/R))*$/i.test(line)).slice(0, 2).join(' ')
    : '';
  const balance = takeMoney(loanLine) ?? takeMoney(text.match(/Balance\s+Date Updated\n([^\n]+)/i)?.[1] || '');
  const pastDue = collectionValues
    ? takeMoney(collectionValues)
    : takeMoney((text.match(/Past Due\s*\n\s*(\$[\d,]+)/i) || [])[1] || '');

  let highBalance = latestHistoricalAmount(text, 'High balance of');
  if (highBalance == null) {
    const hbIdx = block.findIndex((line) => /\bHigh Balance\b/i.test(line) && !/\(Hist\.\)/i.test(line));
    if (hbIdx >= 0 && block[hbIdx + 1]) {
      const hdr = block[hbIdx];
      const val = block[hbIdx + 1];
      if (/^Payment Received\s+Last Payment Made\s+High Balance/i.test(hdr)) {
        const afterDate = val.replace(/^.*?\d{1,2}\/\d{1,2}\/\d{2,4}\s*/, '');
        if (afterDate !== val) highBalance = takeMoney(afterDate);
      } else if (/^High Balance\b/i.test(hdr)) {
        highBalance = takeMoney(val);
      }
    }
  }

  let creditLimit = latestHistoricalAmount(text, 'Credit limit of');
  if (creditLimit == null) {
    const clIdx = block.findIndex((line) => /^Credit Limit\b/i.test(line) && !/\(Hist\.\)/i.test(line));
    if (clIdx >= 0 && block[clIdx + 1]) {
      const m = /^(\$[\d,]+)/.exec(block[clIdx + 1].trim());
      if (m) creditLimit = takeMoney(m[1]);
    }
  }

  const status = cleanTuStatus(statusLine);
  const respMatch = /(Individual Account|Joint Account|Authorized User|Co-?Maker|Participant on Account)/i.exec(openedLine);
  const responsibility = respMatch ? clean(respMatch[1]) : '';
  const accountTypeFromOpened = openedLine
    .replace(/^\d{1,2}\/\d{1,2}\/\d{2,4}\s+/, '')
    .replace(/^(Individual Account|Joint Account|Authorized User|Co-?Maker|Participant on Account)\s+/i, '');
  const accountType = clean((loanLine.match(/^[A-Za-z][A-Za-z /]+/) || [])[0] || accountTypeFromOpened);
  const isCollection = /\bcollection\b|factoring|debt buyer/i.test(`${status} ${loanLine} ${openedLine} ${remarks}`);
  const isChargeOff = CHARGE_OFF_RE.test(`${status} ${remarks}`);
  const dateClosed = takeDate(closedLine);
  const isClosed = Boolean(dateClosed) || /\bclosed\b|\bsold\b|\btransfer(?:red)?\b|\bpaid\b/i.test(`${status} ${remarks}`);

  return makeTradeline({
    bureau: 'transunion',
    reportDate,
    creditor: parsedName.creditor,
    accountNumber: parsedName.accountNumber,
    accountType,
    status,
    dateOpened: takeDate(openedLine),
    dateClosed,
    dateReported: takeDate((loanLine.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*$/) || [])[1] || loanLine),
    dateOfLastPayment: takeDate(payLine),
    dateOfLastActivity: null,
    dofd: takeDate((text.match(/Date of First Delinquency[:\s]+([0-9/]+)/i) || [])[1]),
    scheduledRemoval: removalIso,
    balance,
    pastDue: pastDue ?? (/past due/i.test(status) ? balance : null),
    highBalance,
    creditLimit,
    monthlyPayment: takeMoney((text.match(/(\$[\d,]+)\s+per month/i) || [])[1] || ''),
    paymentHistory: history,
    remarks: clean(remarks),
    originalCreditor: originalCreditor && !/^\$/.test(originalCreditor) ? originalCreditor : '',
    isCollection,
    isChargeOff,
    isClosed,
    responsibility,
    terms: /1 Month|Paid Monthly|per month/i.test(text) ? clean((text.match(/(\$[\d,]+ per month[^\n]*|Paid Monthly|1 Month)/i) || [])[1] || '') : '',
  });
}

function splitNameAndAccount(line) {
  const text = clean(line);
  // Account number at end of line: starts with a digit (so it NEVER eats English words like ONE/FIRST/DIVISION)
  // and may contain internal PDF-extracted spaces before masked asterisks (e.g. "5178058580 86****", "15 CTCC0*** *", "369611838* ***")
  const masked = /^(.*?\S)\s+(\d[0-9A-Z*X\s-]*\*[0-9A-Z*X\s-]*)$/i.exec(text);
  if (masked) {
    return { creditor: clean(masked[1]), accountNumber: clean(masked[2]).replace(/\s+/g, '') };
  }
  const digits = /^(.*?\S)\s+(\d[0-9*X\s-]{5,})$/i.exec(text);
  if (digits) {
    return { creditor: clean(digits[1]), accountNumber: clean(digits[2]).replace(/\s+/g, '') };
  }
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
    if (headers.length < 1) continue;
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
  const start = lines.findIndex((line) => /^Inquiries$/i.test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, idx) => idx > start && /^(Promotional opt-out|SUMMARY OF RIGHTS)/i.test(line));
  const slice = lines.slice(start, end > start ? end : lines.length);
  const inquiries = [];
  let kind = 'hard';
  let lastName = '';
  for (let i = 0; i < slice.length; i += 1) {
    const line = slice[i];
    if (/^Regular Inquiries$/i.test(line)) { kind = 'hard'; lastName = ''; continue; }
    if (/^Promotional Inquiries$/i.test(line) || /^Account Review Inquiries$/i.test(line)) { kind = 'soft'; lastName = ''; continue; }
    // Continuation line with only dates (e.g. "09/15/2026 08/15/2026")
    if (lastName && /^(?:\d{1,2}\/\d{1,2}\/\d{2,4}(?:[,\s]+|$))+$/.test(line)) {
      const dates = line.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/g) || [];
      for (const d of dates) {
        inquiries.push(makeInquiry({ bureau: 'transunion', reportDate, name: lastName, date: iso(d), kind }));
      }
      continue;
    }
    const match = /^(.+?)\s+(\d{1,2}\/\d{1,2}\/\d{2,4}(?:[,\s]+\d{1,2}\/\d{1,2}\/\d{2,4})*)$/.exec(line);
    if (!match) continue;
    if (/^(Date|Phone|File|Page|Location|Permissible|Requested|Estimated)/i.test(match[1])) continue;
    if (match[1].length < 3 || match[1].length > 55) continue;
    lastName = clean(match[1]);
    const dates = match[2].match(/\d{1,2}\/\d{1,2}\/\d{2,4}/g) || [];
    for (const d of dates) {
      inquiries.push(makeInquiry({
        bureau: 'transunion',
        reportDate,
        name: lastName,
        date: iso(d),
        kind,
      }));
    }
  }
  return inquiries;
}

function extractTuPublicRecords(text) {
  const start = text.search(/^\s*Public Records\s*$/im);
  if (start < 0) return [];
  const end = text.slice(start + 14).search(/^\s*Accounts\s*$/im);
  const section = end > 0 ? text.slice(start, start + 14 + end) : text.slice(start, start + 1500);
  if (/no public records/i.test(section)) return [];
  const records = [];
  const bkMatch = /CHAPTER\s+(7|11|13)\s+BANKRUPTCY|BANKRUPTCY/i.exec(section);
  if (bkMatch) {
    const chapter = bkMatch[1] ? Number(bkMatch[1]) : null;
    const filed = (section.match(/Date Filed[\s\S]{0,80}?(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1];
    const paid = (section.match(/Date Paid[\s\S]{0,80}?(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1];
    const docket = (section.match(/Docket Number[\s\S]{0,120}?\b(\d{5,12}[A-Z0-9]*)\b/i) || [])[1] || '';
    const court = (section.match(/Court Name[\s\S]{0,120}?\n\s*([A-Z][A-Z .'-]{4,40})\s+\d{5,}/i) || [])[1] || '';
    const removal = (section.match(/Estimated month and year this item will be removed[\s\S]{0,200}?(\d{2}\/\d{4})/i) || [])[1] || '';
    if (filed) {
      records.push({
        bureau: 'transunion',
        type: 'bankruptcy',
        chapter,
        filed: iso(filed),
        discharged: paid ? iso(paid) : null,
        scheduledRemoval: parseMmYyyy(removal),
        caseNumber: clean(docket),
        court: clean(court),
        status: /discharged/i.test(section) ? 'discharged' : '',
      });
    }
  }
  return records;
}
