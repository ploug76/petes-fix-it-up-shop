import {
  CHARGE_OFF_RE,
  blankToEmpty,
  clean,
  iso,
  makeInquiry,
  makeTradeline,
  normalizeHistoryCode,
  takeDate,
  takeMoney,
} from './common.mjs';

const EXP_LABELS = [
  'Account name',
  'Account number',
  'Original creditor',
  'Company sold',
  'Account type',
  'Date opened',
  'Open/closed',
  'Status updated',
  'Status',
  'Balance updated',
  'Balance',
  'Credit limit',
  'Credit usage',
  'Monthly payment',
  'Highest balance',
  'Original balance',
  'Past due amount',
  'Recent Payment',
  'Recent payment',
  'Terms',
  'Responsibility',
  'Your statement',
];

const EXP_LABEL_RE = new RegExp(`\\b(?:${EXP_LABELS.map((l) => l.replace(/[/]/g, '\\/')).join('|')})\\b`, 'i');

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

function fixOcrDate(str) {
  return String(str || '').replace(/,(\d{4})/g, ', $1').replace(/\s+/g, ' ').trim();
}

function detectExperianDate(text) {
  const generated = /Date generated:\s*([A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i.exec(text);
  if (generated) return iso(fixOcrDate(generated[1]));
  const data = /Experian data\s+(\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i.exec(text);
  return data ? iso(fixOcrDate(data[1])) : null;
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
  const employers = [];
  let dob = null;

  // Scan ALL "Personal information" sections (browser combines empty PDF text layer + OCR layer!)
  for (let s = 0; s < lines.length; s += 1) {
    if (!/^Personal information$/i.test(lines[s])) continue;
    const end = lines.findIndex((line, idx) => idx > s && /^(Personal statements|Open accounts|Closed accounts)/i.test(line));
    const slice = lines.slice(s + 1, end > s ? end : Math.min(lines.length, s + 30));
    for (let i = 0; i < slice.length; i += 1) {
      const line = slice[i];
      // Also known as (may share line with an address)
      if (/^Also known as$/i.test(line) && slice[i + 1] && !/Year of birth/i.test(slice[i + 1])) {
        const aka = clean(slice[i + 1].split(/\d/)[0] || '');
        if (aka.length > 3 && /^[A-Z][A-Z .'-]+$/i.test(aka)) names.push(aka);
      }
      // Year of birth
      if (/Year of birth/i.test(line)) {
        const yrSame = /Year of birth\s+(\d{4})/i.exec(line);
        const yrNext = /^(\d{4})$/.exec(slice[i + 1] || '');
        if (yrSame) dob = yrSame[1];
        else if (yrNext) dob = yrNext[1];
      }
      // Employer on the Name/Addresses/Employers row (e.g. "JANE DOE 100 MAIN ST ACME CORP")
      if (/\d+\s+[A-Z0-9 .#-]+?(?:AVE|ST|RD|BLVD|DR|LN|CT|WAY|PKWY|CIR|PL)\s+([A-Z][A-Z0-9 '&.-]{2,})$/i.test(line)) {
        const empMatch = /(?:AVE|ST|RD|BLVD|DR|LN|CT|WAY|PKWY|CIR|PL)\s+([A-Z][A-Z0-9 '&.-]{2,})$/i.exec(line);
        if (empMatch && !/^(APT|UNIT|STE|NORTH|SOUTH|EAST|WEST|LAS|NV|MO|TX|CA)\b/i.test(empMatch[1])) {
          employers.push(clean(empMatch[1]));
        }
      }
      // Extract street + city/state/zip across wrapped lines (handling "Year of birth" prefix bleed)
      const street = /\b(\d{2,6}\s+[A-Z0-9 .#-]+?(?:AVE|ST|RD|BLVD|DR|LN|CT|WAY|PKWY|CIR|PL)(?:\s+(?:APT|UNIT|STE)\s*[A-Z0-9-]+)?)\b/i.exec(line);
      if (street) {
        const next1 = (slice[i + 1] || '').replace(/^Year of birth\s*/i, '').trim();
        const next2 = (slice[i + 2] || '').replace(/^Year of birth\s*/i, '').trim();
        const combined = clean(`${next1} ${next2}`);
        const csz = /([A-Z][A-Z ]{2,25},\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?)/.exec(combined);
        addresses.push(clean(csz ? `${street[1]}, ${csz[1]}` : street[1]));
      }
    }
  }
  return {
    names: [...new Set(names.filter(Boolean))],
    addresses: [...new Set(addresses)],
    employers: [...new Set(employers.filter(Boolean))],
    dob,
    ssn: null,
  };
}

function extractExperianAccounts(lines, reportDate) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^Account name\b/i.test(lines[i])) starts.push(i);
  }
  const accounts = [];
  for (let s = 0; s < starts.length; s += 1) {
    // Strictly start at Account name (never include previous summary/Balance updated lines!)
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const block = lines.slice(from, to);
    const tradeline = tradelineFromExperianBlock(block, reportDate);
    if (tradeline) accounts.push(tradeline);
  }
  return accounts;
}

// Extract value for a label whether it appears in the left column OR the right column of a 2-column OCR line.
function fieldVal(block, label) {
  const escaped = label.replace(/[/]/g, '\\/');
  // Prevent "Balance" from matching "Balance updated", and "Status" from matching "Status updated"
  const suffixGuard = /^(?:Balance|Status)$/i.test(label) ? '(?!\\s+updated\\b)' : '';
  const re = new RegExp(`(?:^|\\s)${escaped}${suffixGuard}\\s+(.+)$`, 'i');
  for (const line of block) {
    const m = re.exec(line);
    if (!m) continue;
    let rest = m[1];
    // Preserve literal "NO STATUS" when reading Status!
    if (/^Status$/i.test(label) && /^NO\s+STATUS\b/i.test(rest)) {
      return 'NO STATUS';
    }
    // Trim at the next known column label on the same line (excluding the same label)
    const otherLabels = EXP_LABELS.filter((l) => l.toLowerCase() !== label.toLowerCase());
    const otherRe = new RegExp(`\\b(?:${otherLabels.map((l) => l.replace(/[/]/g, '\\/')).join('|')})\\b`, 'i');
    const nextLabel = otherRe.exec(rest);
    if (nextLabel && nextLabel.index > 0) rest = rest.slice(0, nextLabel.index);
    else if (nextLabel && nextLabel.index === 0) return '';
    return clean(rest);
  }
  return '';
}

function cleanOcrMoney(str) {
  const fixed = String(str || '').replace(/\bso\b/gi, '$0').replace(/\bS0\b/g, '$0');
  return takeMoney(fixed);
}

function tradelineFromExperianBlock(block, reportDate) {
  const text = block.join('\n');
  const creditor = clean(fieldVal(block, 'Account name').replace(/\s+\$[\d,]+.*$/, ''));
  if (!creditor || /^Balance$/i.test(creditor)) return null;

  const accountNumber = clean(fieldVal(block, 'Account number').replace(/\s+/g, ''));
  const originalCreditor = blankToEmpty(fieldVal(block, 'Original creditor'));
  const accountType = blankToEmpty(fieldVal(block, 'Account type'));
  const dateOpened = takeDate(fixOcrDate(fieldVal(block, 'Date opened')));
  const openClosed = fieldVal(block, 'Open/closed');
  const statusUpdated = takeDate(fixOcrDate(fieldVal(block, 'Status updated')));
  const dateReported = takeDate(fixOcrDate(fieldVal(block, 'Balance updated')));
  const recentPayRaw = fieldVal(block, 'Recent Payment') || fieldVal(block, 'Recent payment');
  const dateOfLastPayment = takeDate(fixOcrDate((recentPayRaw.match(/as of\s+(.+)$/i) || [])[1] || recentPayRaw));

  let status = fieldVal(block, 'Status');
  const statusIdx = block.findIndex((line) => /^Status\b/i.test(line) && !/^Status updated\b/i.test(line));
  if (statusIdx >= 0 && !/^NO STATUS$/i.test(status)) {
    for (let k = statusIdx + 1; k <= Math.min(block.length - 1, statusIdx + 2); k += 1) {
      const next = block[k];
      if (/^(Status updated|Your statement|\$ Payment|Payment history|Contact info)/i.test(next)) break;
      const leftPart = next.replace(/\s+(?:Responsibility|Your statement|Terms)\b.*$/i, '').trim();
      if (leftPart && /^(written off|past due|of [A-Z][a-z]{2} \d{4}|\$[\d,]+)/i.test(leftPart)) {
        status = clean(`${status} ${leftPart}`);
      }
    }
  }
  status = blankToEmpty(status.replace(/\s+(?:Responsibility|Your statement|Terms)\b.*$/i, ''));

  const balRaw = fieldVal(block, 'Balance');
  let balance = cleanOcrMoney(balRaw);
  if (balance == null && (!balRaw || /^[-—_~]$/.test(balRaw))) {
    if (/closed/i.test(openClosed) && /paid/i.test(status) && !/past due|charged off|collection|no status/i.test(status)) {
      balance = 0;
    }
  }

  const pastDue = cleanOcrMoney(fieldVal(block, 'Past due amount'))
    ?? cleanOcrMoney((status.match(/\$[\d,]+(?=\s+past due)/i) || [])[0] || '');
  const highBalance = cleanOcrMoney(fieldVal(block, 'Highest balance'))
    ?? cleanOcrMoney(fieldVal(block, 'Original balance'));
  const creditLimit = cleanOcrMoney(fieldVal(block, 'Credit limit'));
  const monthlyPayment = cleanOcrMoney(fieldVal(block, 'Monthly payment'));
  const originalAmount = cleanOcrMoney(fieldVal(block, 'Original balance'));
  const terms = blankToEmpty(fieldVal(block, 'Terms').replace(/^B$/, ''));
  const responsibility = blankToEmpty(fieldVal(block, 'Responsibility'));
  const removal = (text.match(/on record until\s+([A-Za-z]{3,9}\s+\d{4}|\d{1,2}\/\d{4})/i) || [])[1];

  const isClosed = /closed/i.test(openClosed) || /\bclosed\b/i.test(status);
  // Experian prints "Status updated" (month precision), NOT "Date closed" — keep them separate!
  const dateClosed = null;
  const isCollection = /\bcollection\b|debt buyer/i.test(`${status} ${accountType}`);
  const isChargeOff = CHARGE_OFF_RE.test(`${status} ${text.slice(0, 600)}`);

  const parsedHist = parseExperianHistory(block, {
    reportDate,
    dateOpened,
    statusUpdated,
    dateReported,
    isCollection,
    isChargeOff,
  });

  const commentsIdx = block.findIndex((line) => /^(?:[®©\[*•o@]\s*)?Comments$/i.test(line));
  const remarks = commentsIdx >= 0 ? clean(block[commentsIdx + 1] || '') : '';

  return makeTradeline({
    bureau: 'experian',
    reportDate,
    creditor,
    accountNumber,
    accountType,
    status: status || clean(openClosed),
    dateOpened,
    dateClosed,
    statusUpdated,
    dateReported,
    dateOfLastPayment,
    dateOfLastActivity: takeDate(fixOcrDate((text.match(/Date of Last Activity[:\s]+([A-Za-z0-9, /]+)/i) || [])[1])),
    dofd: takeDate(fixOcrDate((text.match(/first delinquency[:\s]+([A-Za-z0-9, /]+)/i) || [])[1])),
    scheduledRemoval: removal ? iso(removal) : null,
    balance,
    pastDue,
    highBalance,
    creditLimit,
    monthlyPayment,
    originalAmount,
    paymentHistory: parsedHist.history,
    historyUncertain: parsedHist.uncertain,
    remarks: remarks === '-' ? '' : remarks,
    originalCreditor: originalCreditor === '-' ? '' : originalCreditor,
    isCollection,
    isChargeOff,
    isClosed,
    terms,
    responsibility,
  });
}

function repairExperianYears(rawRows, meta) {
  if (!rawRows.length) return [];
  const reportYear = meta.reportDate ? Number(String(meta.reportDate).slice(0, 4)) : 2026;
  const maxYear = Math.max(
    reportYear,
    meta.dateReported ? Number(String(meta.dateReported).slice(0, 4)) : 0,
    meta.statusUpdated ? Number(String(meta.statusUpdated).slice(0, 4)) : 0,
  );
  const openYear = meta.dateOpened ? Number(String(meta.dateOpened).slice(0, 4)) : 1995;

  let bestTop = null;
  let bestScore = -1;
  const minCandidate = Math.max(openYear, maxYear - 15);
  for (let top = maxYear; top >= minCandidate; top -= 1) {
    let score = 0;
    for (let i = 0; i < rawRows.length; i += 1) {
      const expected = top - i;
      const obs = rawRows[i].rawYear;
      if (obs === String(expected)) score += 3;
      else if (obs.length === 4 && obs.slice(0, 2) === '20' && obs[3] === String(expected)[3]) score += 1.5;
      else if (obs.length === 3 && String(expected).startsWith(obs.slice(0, 2)) && String(expected).endsWith(obs[2])) score += 1.5;
    }
    if (score > bestScore) {
      bestScore = score;
      bestTop = top;
    }
  }
  return rawRows.map((row, i) => ({
    ...row,
    year: bestTop != null ? String(bestTop - i) : row.rawYear,
  }));
}

function mapExperianToken(token, meta) {
  const t = String(token || '').trim();
  if (!t) return null;
  if (/^(?:✓|✔|v|V|7|¥|√)$/.test(t)) return 'OK';
  if (/^(?:CO|C0|co|c0)$/.test(t)) return 'CO';
  if (/^(?:30|60|90|120|150|180)$/.test(t)) return t;
  if (/^(?:C|c)$/.test(t)) return 'CO';
  if (t === '©' || t === '®') return (meta.isCollection || meta.isChargeOff) ? 'CO' : 'ND';
  // OCR misreads of the "ND" (no data) glyph and of "90" inside Experian grids
  if (/^(?:ND|no|No|NO|wo|WO|CL|cL|as|Bi|p|h|ha|R|M|-|—|~|\.|\|)$/.test(t)) return 'ND';
  if (/^9[%&]$/.test(t)) return '90';
  const norm = normalizeHistoryCode(t, 'experian');
  if (/^(OK|ND|CO|VS|\d{2,3})$/.test(norm)) return norm;
  return null;
}

function parseExperianHistory(block, meta = {}) {
  const headerIndex = block.findIndex((line) => /Jan/.test(line) && /Dec/.test(line) && /Feb/.test(line));
  if (headerIndex < 0) return { history: [], uncertain: false };
  const rawRows = [];
  for (let i = headerIndex + 1; i < block.length; i += 1) {
    const line = block[i];
    if (/Current|Curtent|Terms met|Contact info|Comments|Account name|Data Unavailable/i.test(line)) break;
    const yearFirst = /^((?:19|20)\d{1,2})\b/.exec(line);
    const yearLast = !yearFirst ? /\b((?:19|20)\d{2})$/.exec(line) : null;
    const rawYear = yearFirst?.[1] || yearLast?.[1];
    if (!rawYear) continue;
    const rest = yearFirst ? line.slice(yearFirst[0].length) : line.slice(0, line.length - yearLast[0].length);
    const tokens = rest.trim().split(/\s+/).filter(Boolean);
    const mappedAll = tokens.map((tok) => mapExperianToken(tok, meta));
    const codes = mappedAll.filter(Boolean);
    if (!codes.length) continue;
    const rowUncertain = tokens.length !== 12 || codes.length !== 12;
    rawRows.push({ rawYear, codes, uncertain: rowUncertain });
  }
  const repaired = repairExperianYears(rawRows, meta);
  const history = [];
  let anyUncertain = false;
  for (const row of repaired) {
    const codes = row.codes.slice(0, 12);
    if (row.uncertain) anyUncertain = true;
    const isOpenYear = meta.dateOpened && row.year === String(meta.dateOpened).slice(0, 4);
    const startMonth = codes.length === 12 ? 0 : (isOpenYear ? Math.max(0, 12 - codes.length) : 0);
    codes.forEach((code, index) => {
      const month = startMonth + index;
      if (month >= 0 && month < 12) {
        const entry = { ym: `${row.year}-${String(month + 1).padStart(2, '0')}`, code };
        if (row.uncertain) entry.uncertain = true;
        history.push(entry);
      }
    });
  }
  return { history, uncertain: anyUncertain };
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
      date: iso(fixOcrDate(inquired[1])),
      kind: 'hard',
      onRecordUntil: until,
    }));
  }
  return inquiries;
}

function extractExperianPublicRecords(text) {
  const records = [];
  if (/Bankruptcy/i.test(text)) {
    const chapterMatch = /Chapter\s+(7|11|13)/i.exec(text);
    const filed = (text.match(/Filed on\s+([A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i) || [])[1];
    const ref = (text.match(/Reference number:\s*\n?\s*([A-Z0-9-]+)/i) || [])[1] || '';
    const court = (text.match(/Court:\s*\n?\s*([^\n]+)/i) || [])[1] || '';
    if (filed) {
      records.push({
        bureau: 'experian',
        type: 'bankruptcy',
        chapter: chapterMatch ? Number(chapterMatch[1]) : null,
        filed: iso(fixOcrDate(filed)),
        caseNumber: clean(ref),
        court: clean(court),
        status: /discharged/i.test(text) ? 'discharged' : '',
      });
    }
  }
  return records;
}
