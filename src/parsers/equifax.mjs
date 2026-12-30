import { parseDate, toIso } from '../engine.mjs';
import {
  CHARGE_OFF_RE,
  blankToEmpty,
  clean,
  iso,
  makeInquiry,
  makeTradeline,
  moneyOrNull,
  normalizeHistoryCode,
  skipNoise,
  takeDate,
  takeMoney,
} from './common.mjs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isEquifaxReport(text) {
  const sample = String(text ?? '');
  return /equifax\.com|EFX-ACR|Date of 1st Delinquency|myEquifax/i.test(sample)
    && /Account Number:\s*\*/i.test(sample);
}

export function parseEquifax(text, layoutPages = []) {
  const source = String(text ?? '').replace(/\r/g, '');
  const lines = source.split('\n').map((line) => line.trim()).filter((line, index, all) => line || all[index - 1]);
  const reportDate = detectEquifaxDate(source);
  const consumerName = detectEquifaxName(lines);
  const personal = extractEquifaxPersonal(source, lines, consumerName);
  const tradelines = extractEquifaxAccounts(lines, layoutPages, reportDate, consumerName);
  const inquiries = extractEquifaxInquiries(lines, reportDate);
  const publicRecords = extractEquifaxPublicRecords(source);
  const warnings = [];
  if (!tradelines.length) warnings.push('Equifax report detected, but no account blocks were read.');
  return {
    bureau: 'equifax',
    consumerName,
    reportDate,
    tradelines,
    inquiries,
    publicRecords,
    personal,
    warnings,
  };
}

function detectEquifaxDate(text) {
  const labeled = /Report Date\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/i.exec(text);
  if (labeled) return iso(labeled[1]);
  const header = /^Date:\s*([A-Za-z]+\s+\d{1,2},\s+\d{4})/im.exec(text);
  return header ? iso(header[1]) : null;
}

function detectEquifaxName(lines) {
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (/^Prepared for:?$/i.test(lines[i]) && lines[i + 1] && !/^Date:/i.test(lines[i + 1])) {
      return clean(lines[i + 1]);
    }
  }
  return '';
}

function extractEquifaxPersonal(rawSource, lines, consumerName) {
  const names = consumerName ? [consumerName] : [];
  const addresses = [];
  const employers = [];
  const rawLines = rawSource.split('\n');
  const summaryIdx = rawLines.findIndex((line) => /^\s*Summary\s*$/i.test(line));
  const start = rawLines.findIndex((line, idx) => idx > Math.max(0, summaryIdx) && /^\s*Personal Information\s*$/i.test(line));
  const end = rawLines.findIndex((line, idx) => idx > Math.max(0, start) && /^\s*(Credit Accounts|Consumer Statement:?)\s*$/i.test(line));
  if (start < 0) return { names, addresses, employers, dob: null, ssn: null };
  const section = rawLines.slice(start + 1, end > start ? end : Math.min(rawLines.length, start + 50));
  const sectionText = section.join('\n');
  const dob = iso((sectionText.match(/Date of Birth:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1] || '');
  const ssn = ((sectionText.match(/Social Security Number:\s*([X*\d-]{7,11})/i) || [])[1] || '').trim();

  for (let i = 0; i < section.length; i += 1) {
    const rawLine = section[i];
    const line = rawLine.trim();
    if (!line || skipNoise(line) || /^Prepared for:?$/i.test(line)) continue;
    // Strip adjacent right-column "None" (from Former Phone Number(s) or Consumer File Notices)
    const leftCol = clean(rawLine.split(/\s{3,}/)[0] || '').replace(/,?\s+None\s*$/i, '');

    // Current address line (often followed by | (phone))
    if (/\d.+(AVE|ST|RD|BLVD|DR|LN|CT|WAY|PKWY|CIR|PL|TER|TRL|APT|UNIT).+\b[A-Z]{2}\b\s+\d{5}/i.test(leftCol)) {
      addresses.push(clean(leftCol.split('|')[0]));
      continue;
    }
    // Wrapped former addresses: 2-line (street, then city/state/zip) OR street+city/state then zip on next line
    if (/^\d+\s+[A-Z0-9 .#-]+(AVE|ST|RD|BLVD|DR|LN|CT|WAY|PKWY|CIR|PL|TER|TRL|UNIT|APT)\b/i.test(leftCol)) {
      const nextRaw = section[i + 1] || '';
      const nextLeft = clean(nextRaw.split(/\s{3,}/)[0] || '').replace(/,?\s+None\s*$/i, '');
      const next2Raw = section[i + 2] || '';
      const next2Left = clean(next2Raw.split(/\s{3,}/)[0] || '').replace(/,?\s+None\s*$/i, '');
      if (/\b[A-Z]{2}\s+\d{5}/.test(nextLeft)) {
        addresses.push(clean(`${leftCol.replace(/,\s*$/, '')}, ${nextLeft}`));
        i += 1;
        continue;
      }
      if (/\b[A-Z]{2}$/.test(leftCol) && /^\d{5}(?:-\d{4})?$/.test(nextLeft)) {
        addresses.push(clean(`${leftCol} ${nextLeft}`));
        i += 1;
        continue;
      }
      if (/\b[A-Z]{2}$/.test(nextLeft) && /^\d{5}(?:-\d{4})?$/.test(next2Left)) {
        addresses.push(clean(`${leftCol.replace(/,\s*$/, '')}, ${nextLeft} ${next2Left}`));
        i += 2;
        continue;
      }
    }
    // Former name & Employment columns
    if (/^Former Name\(s\):/i.test(line)) {
      for (let k = i + 1; k < Math.min(section.length, i + 6); k += 1) {
        const row = section[k];
        if (!row.trim() || /^Former Address/i.test(row.trim())) break;
        const cols = row.trim().split(/\s{3,}/).map((c) => clean(c)).filter(Boolean);
        if (k === i + 1 && cols[0] && !/^None$/i.test(cols[0]) && /^[A-Z][A-Z .'-]{3,}$/.test(cols[0])) {
          names.push(cols[0]);
        }
        // Employment column (middle column or standalone line like "CLARK COUNTY SCHOOL - Former")
        const empCand = cols.length >= 2 ? cols[1] : (/-\s*(Current|Former)$/i.test(cols[0] || '') ? cols[0] : '');
        if (empCand && !/^(None|Current|Former)$/i.test(empCand) && empCand.length > 3) {
          employers.push(empCand.replace(/\s*-\s*(Current|Former)?\s*$/i, '').trim());
        }
      }
    }
  }
  return {
    names: [...new Set(names.filter(Boolean))],
    addresses: [...new Set(addresses)].slice(0, 12),
    employers: [...new Set(employers.filter(Boolean))],
    dob: dob || null,
    ssn: ssn || null,
  };
}

function extractEquifaxAccounts(lines, layoutPages, reportDate, consumerName = '') {
  const start = lines.findIndex((line) => /^Credit Accounts$/i.test(line));
  const end = lines.findIndex((line, index) => index > start && /^(Bankruptcy|Inquiries)$/i.test(line));
  const slice = lines.slice(start >= 0 ? start + 1 : 0, end >= 0 ? end : lines.length);
  const blocks = [];
  let current = null;
  const push = () => {
    if (current && current.lines.length) blocks.push(current);
    current = null;
  };

  for (let i = 0; i < slice.length; i += 1) {
    const line = slice[i];
    if (!line || skipNoise(line) || /^Prepared for:?$/i.test(line) || /^Credit Accounts$/i.test(line)) continue;
    if (consumerName && clean(line).toUpperCase() === clean(consumerName).toUpperCase()) continue;
    if (/^Account Number:/i.test(line)) {
      const heading = findCreditorBefore(slice, i, consumerName);
      if (!current || (heading.creditor && current.creditor !== heading.creditor) || current.lines.some((item) => /^Account Number:/i.test(item))) {
        push();
        current = { creditor: heading.creditor || 'Unnamed account', headingClosed: heading.headingClosed, lines: [] };
      }
      const reported = slice.slice(Math.max(0, i - 4), i).reverse().find((item) => /Date Reported:/i.test(item));
      if (reported) current.lines.push(reported);
      current.lines.push(line);
      continue;
    }
    if (current) current.lines.push(line);
  }
  push();

  return blocks.map((block, blockIdx) => tradelineFromEquifaxBlock(block, layoutPages, reportDate, blockIdx)).filter(Boolean);
}

function findCreditorBefore(lines, accountIndex, consumerName = '') {
  const normConsumer = clean(consumerName).toUpperCase();
  for (let i = accountIndex - 1; i >= Math.max(0, accountIndex - 10); i -= 1) {
    const line = lines[i];
    if (!line || skipNoise(line) || /^Prepared for:?$/i.test(line)) continue;
    // Page headers/footers can sit between an account heading and its Account Number line
    if (/^Confirmation\s*#/i.test(line) || /^Date:\s/i.test(line) || /Page \d+ of \d+/i.test(line)) continue;
    if (normConsumer && clean(line).toUpperCase() === normConsumer) continue;
    if (/Date Reported:/i.test(line) || /^(PO BOX|P\.?O\.?\s*BOX|\d|\(\d{3}\)|\d{3}-\d{4})/i.test(line)) continue;
    if (/^(Account Number|Loan\/Account Type|Date Opened|Payment History|Year |Narrative|Credit Accounts|This includes|installment loans|make sure accounts)/i.test(line)) continue;
    if (/^[0-9 ()-]+$/.test(line)) continue;
    const headingClosed = /\s+-\s+Closed$/i.test(line);
    return { creditor: line.replace(/\s+-\s+(Closed|Open)$/i, '').trim(), headingClosed };
  }
  return { creditor: '', headingClosed: false };
}

function fieldAfter(block, label) {
  const pattern = new RegExp(`${label}\\s*:\\s*([^|\\n]*?)(?=\\s{2,}[A-Z][A-Za-z /#]+\\s*:|\\s+[A-Z][A-Za-z /#]+\\s*:|$)`, 'i');
  const match = pattern.exec(block);
  return match ? clean(match[1]) : '';
}

function tradelineFromEquifaxBlock(block, layoutPages, reportDate, blockIdx = 0) {
  const text = block.lines.join('\n');
  if (!/Account Number:/i.test(text)) return null;
  const accountNumber = (/Account Number:\s*([^\s|]+)/i.exec(text) || [])[1] || '';
  const typeStatus = /Loan\/Account Type:\s*([^|\n]+?)(?:\s*\|\s*Status:\s*([^|\n]*?))?(?:\s+Original Creditor:\s*(.+))?$/im.exec(text);
  let status = blankToEmpty(typeStatus?.[2] || '');
  if (/^Original Creditor:/i.test(status)) status = '';
  const originalCreditor = blankToEmpty((text.match(/Original Creditor:\s*([^\n|]+)/i) || [])[1] || typeStatus?.[3] || '');
  if (!status && /debt buyer|collection/i.test(typeStatus?.[1] || '')) status = 'Collection';
  const reportedLine = block.lines.find((line) => /Date Reported:/i.test(line)) || '';
  const dateReported = takeDate(reportedLine.match(/Date Reported:\s*([0-9/]+)/i)?.[1]);
  const dateOpened = takeDate(fieldAfter(text, 'Date Opened') || text.match(/Date Opened:\s*([0-9/]+)/i)?.[1]);
  const dateClosed = takeDate(fieldAfter(text, 'Date Closed'));
  const activityDesignator = blankToEmpty(fieldAfter(text, 'Activity Designator'));
  const responsibility = blankToEmpty(fieldAfter(text, 'Owner'));
  const narrative = block.lines
    .filter((line) => /^\d{3}\s+[A-Za-z]/.test(line) && !/Days Past Due|Charge Off|Collection Account\s*$/i.test(line) || /^\d{3}\s+(Charged Off|Collection Account|Account |Consumer |Credit Card|Amount |Student Loan|Payment Managed)/i.test(line))
    .map((line) => line.replace(/^\d{3}\s+/, ''))
    .filter((line) => !/Days Past Due|Too New to Rate|No Data Available|Voluntary Surrender/i.test(line))
    .join('; ');
  const isCollection = /debt buyer|\bcollection\b/i.test(`${typeStatus?.[1] || ''} ${status}`) || /(^|; )Collection Account(;|$)/i.test(narrative);
  const isChargeOff = CHARGE_OFF_RE.test(`${status} ${narrative}`);
  const isClosed = Boolean(block.headingClosed)
    || Boolean(dateClosed)
    || /closed|transfer|sold|paid/i.test(activityDesignator)
    || /\bclosed\b|\baccount transferred or sold\b/i.test(`${status} ${narrative}`);
  const history = parseEquifaxHistory(block.lines, layoutPages, blockIdx, {
    dateReported,
    dateOpened,
    dateClosed,
    status,
    isCollection,
    isChargeOff,
    pastDue: moneyOrNull(fieldAfter(text, 'Amount Past Due')),
  });
  const chargeOffAmount = moneyOrNull(fieldAfter(text, 'Charge Off Amount'));
  const majorDelinqDate = takeDate(fieldAfter(text, 'Date Major Delinquency 1st Reported'));
  return makeTradeline({
    bureau: 'equifax',
    reportDate,
    creditor: block.creditor,
    accountNumber,
    accountType: blankToEmpty(typeStatus?.[1] || fieldAfter(text, 'Loan/Account Type')),
    status: status || (/collection/i.test(narrative) ? 'Collection' : ''),
    dateOpened,
    dateClosed,
    dateReported,
    dateOfLastPayment: takeDate(fieldAfter(text, 'Date of Last Payment')),
    dateOfLastActivity: takeDate(fieldAfter(text, 'Date of Last Activity')),
    dofd: takeDate(fieldAfter(text, 'Date of 1st Delinquency') || fieldAfter(text, 'Date of First Delinquency')),
    chargeOffDate: majorDelinqDate && isChargeOff ? majorDelinqDate : null,
    balance: takeMoney(reportedLine.match(/Balance:\s*([^\n]+)/i)?.[1] || '') ?? takeMoney((text.match(/Balance:\s*(\$[0-9,]+)/i) || [])[1] || ''),
    pastDue: moneyOrNull(fieldAfter(text, 'Amount Past Due')),
    highBalance: takeMoney((/High Credit:\s*([^\n|]+)/i.exec(text) || [])[1] || ''),
    creditLimit: takeMoney((/Credit Limit:\s*([^\n|]+)/i.exec(text) || [])[1] || ''),
    monthlyPayment: moneyOrNull(fieldAfter(text, 'Scheduled Payment Amount')),
    chargeOffAmount,
    paymentHistory: history,
    remarks: [activityDesignator, narrative].filter(Boolean).join('; '),
    originalCreditor,
    isCollection,
    isChargeOff,
    isClosed,
    responsibility,
  });
}

function parseEquifaxHistory(blockLines, layoutPages, blockIdx = 0, meta = {}) {
  const fromLayout = historyFromLayout(blockLines, layoutPages, blockIdx);
  const base = fromLayout.length ? fromLayout : historyFromPaddedText(blockLines);
  const byYm = new Map(base.map((row) => [row.ym, row.code]));
  const month24Start = blockLines.findIndex((line) => /^24 Month History$/i.test(line));
  if (month24Start >= 0 && !meta.isCollection && !meta.isChargeOff) {
    const flat = layoutPages?.length ? layoutPages.flatMap((p) => p.rows || []) : [];
    const marker = blockLines.find((line) => /Account Number:/i.test(line)) || '';
    const acctMatch = /Account Number:\s*(\*\d+)/i.exec(marker);
    let pastDueX = null;
    if (flat.length && acctMatch) {
      const hits = [];
      flat.forEach((r, idx) => { if (r.text.includes(acctMatch[0])) hits.push(idx); });
      const hit = hits[Math.min(blockIdx, hits.length - 1)] ?? hits[0] ?? -1;
      if (hit >= 0) {
        const win = flat.slice(hit, hit + 60);
        const hIdx = win.findIndex((r) => /Past Due/i.test(r.text) && /High Credit/i.test(r.text));
        if (hIdx >= 0) {
          const pdPart = win[hIdx].parts.find((p) => /Past Due/i.test(p.str));
          if (pdPart) pastDueX = pdPart.x;
          for (const row of win.slice(hIdx + 1)) {
            if (/^Narrative Code|^Account Number:/i.test(row.text)) break;
            const m = /^(\d{2})\/(\d{2})\b/.exec(row.text);
            if (!m) continue;
            const ym = `20${m[2]}-${m[1]}`;
            if (byYm.has(ym)) continue;
            const hasPastDue = pastDueX != null && row.parts.some((p) => /^\$[1-9]/.test(p.str) && Math.abs(p.x - pastDueX) < 35);
            if (!hasPastDue) byYm.set(ym, 'OK');
          }
        }
      }
    }
  }
  if (meta.dateReported && /pays as agreed/i.test(meta.status || '') && !meta.isCollection && !meta.isChargeOff && !(meta.pastDue > 0)) {
    const repYm = String(meta.dateReported).slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(repYm) && !byYm.has(repYm) && byYm.size > 0) {
      byYm.set(repYm, 'OK');
    }
  }
  return [...byYm.entries()].map(([ym, code]) => ({ ym, code })).sort((a, b) => a.ym.localeCompare(b.ym));
}

function historyFromLayout(blockLines, layoutPages, blockIdx = 0) {
  if (!layoutPages?.length) return [];
  const marker = blockLines.find((line) => /Account Number:/i.test(line));
  if (!marker) return [];
  const acctToken = (/Account Number:\s*\*\d+/i.exec(marker) || [marker.slice(0, 24)])[0];
  const flat = layoutPages.flatMap((page) => page.rows || []);
  const hits = [];
  for (let i = 0; i < flat.length; i += 1) {
    if (flat[i].text.includes(acctToken)) hits.push(i);
  }
  if (!hits.length) return [];
  const openedVal = (blockLines.join('\n').match(/Date Opened:\s*(\d{2}\/\d{2}\/\d{4})/i) || [])[1];
  let hit = hits[0];
  if (hits.length > 1 && openedVal) {
    const exact = hits.find((idx) => flat.slice(idx, idx + 8).some((r) => r.text.includes(openedVal)));
    if (exact != null) hit = exact;
  }
  const window = flat.slice(hit, hit + 50);
  const headerIndex = window.findIndex((row) => /^Year\b/.test(row.text) && /Jan/.test(row.text) && /Dec/.test(row.text));
  if (headerIndex < 0) return [];
  const header = window[headerIndex];
  const monthXs = MONTHS.map((month) => {
    const part = header.parts.find((item) => item.str.trim() === month);
    return part ? part.x : null;
  });
  if (monthXs.some((x) => x == null)) return [];
  const history = [];
  for (const row of window.slice(headerIndex + 1)) {
    if (/Paid on Time|Month History|Narrative Code|^Account Number:/i.test(row.text)) break;
    const yearPart = row.parts.find((item) => /^(19|20)\d{2}$/.test(item.str.trim()));
    if (!yearPart) continue;
    const yr = yearPart.str.trim();
    for (const part of row.parts) {
      if (part === yearPart) continue;
      const code = normalizeHistoryCode(part.str, 'equifax');
      if (!code || code === yr) continue;
      if (!/^(OK|ND|CO|VS|PP|RF|\d{2,3})$/.test(code)) continue;
      let best = 0;
      let bestGap = Infinity;
      monthXs.forEach((x, index) => {
        const gap = Math.abs(part.x - x);
        if (gap < bestGap) {
          bestGap = gap;
          best = index;
        }
      });
      if (bestGap <= 25) {
        history.push({ ym: `${yr}-${String(best + 1).padStart(2, '0')}`, code });
      }
    }
  }
  return history;
}

function historyFromPaddedText(blockLines) {
  const headerIndex = blockLines.findIndex((line) => /^Year\b/.test(line) && /Jan/.test(line) && /Dec/.test(line));
  if (headerIndex < 0) return [];
  const header = blockLines[headerIndex];
  if (!/Year\s{2,}Jan|Jan\s{2,}Feb/.test(header)) return [];
  const monthAt = MONTHS.map((month) => header.indexOf(month));
  if (monthAt.some((index) => index < 0)) return [];
  const history = [];
  for (let i = headerIndex + 1; i < blockLines.length; i += 1) {
    const line = blockLines[i];
    if (/Paid on Time|Month History|Narrative Code/i.test(line)) break;
    const year = /^(19|20)\d{2}/.exec(line)?.[0];
    if (!year) continue;
    for (let m = 0; m < 12; m += 1) {
      const start = Math.max(0, monthAt[m] - 1);
      const end = m < 11 ? Math.max(start, monthAt[m + 1] - 1) : line.length;
      const token = line.slice(start, end).trim().split(/\s+/)[0];
      const code = normalizeHistoryCode(token, 'equifax');
      if (code && code !== year && /^(OK|ND|CO|VS|PP|RF|\d{2,3})$/.test(code)) {
        history.push({ ym: `${year}-${String(m + 1).padStart(2, '0')}`, code });
      }
    }
  }
  return history;
}

function extractEquifaxInquiries(lines, reportDate) {
  const start = lines.findIndex((line) => /^Company Information\s+Inquiry Type/i.test(line) || /^Inquiries$/i.test(line));
  if (start < 0) return [];
  const inquiries = [];
  let lastName = '';
  let lastKind = 'soft';
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^(.+?)\s+(Hard|Soft)\s+(\d{1,2}\/\d{1,2}\/\d{2,4}(?:[,\s]+\d{1,2}\/\d{1,2}\/\d{2,4})*,?)$/i.exec(line);
    if (match) {
      lastName = clean(match[1]);
      lastKind = match[2].toLowerCase();
      const dates = match[3].match(/\d{1,2}\/\d{1,2}\/\d{2,4}/g) || [];
      for (const d of dates) {
        inquiries.push(makeInquiry({
          bureau: 'equifax',
          reportDate,
          name: lastName,
          date: iso(d),
          kind: lastKind,
        }));
      }
      continue;
    }
    // Continuation dates wrapped onto the next line (alongside address on the left)
    if (lastName && /\d{1,2}\/\d{1,2}\/\d{4}/.test(line) && !/^Phone:/i.test(line) && !/Report Date|Date:/i.test(line)) {
      const dates = line.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || [];
      for (const d of dates) {
        inquiries.push(makeInquiry({
          bureau: 'equifax',
          reportDate,
          name: lastName,
          date: iso(d),
          kind: lastKind,
        }));
      }
    }
  }
  return inquiries;
}

function extractEquifaxPublicRecords(text) {
  const records = [];
  const filed = /Bankruptcy Filed:\s*([0-9/]+)/i.exec(text);
  if (filed) {
    const chapterMatch = /Chapter\s+(7|11|13)/i.exec(text);
    const caseNum = (/Case or ID Number:\s*([A-Z0-9-]+)/i.exec(text) || [])[1] || '';
    const court = clean((/Bankruptcy Courthouse:\s*([^\n]+)/i.exec(text) || [])[1] || '');
    const discharged = (/Current Disposition Date:\s*([0-9/]+)/i.exec(text) || [])[1] || '';
    records.push({
      bureau: 'equifax',
      type: 'bankruptcy',
      chapter: chapterMatch ? Number(chapterMatch[1]) : null,
      filed: iso(filed[1]),
      discharged: discharged ? iso(discharged) : null,
      caseNumber: caseNum,
      court,
      status: /Discharged/i.test(text) ? 'discharged' : '',
    });
  }
  return records;
}

export function equifaxReportDateFromText(text) {
  return detectEquifaxDate(text) || toIso(parseDate(text));
}
