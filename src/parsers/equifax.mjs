import { parseDate, toIso } from '../engine.mjs';
import {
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
  const personal = extractEquifaxPersonal(lines, consumerName);
  const tradelines = extractEquifaxAccounts(lines, layoutPages, reportDate);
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

function extractEquifaxPersonal(lines, consumerName) {
  const names = consumerName ? [consumerName] : [];
  const addresses = [];
  for (const line of lines) {
    if (/\d.+(AVE|ST|RD|BLVD|DR|LN|CT|WAY|BOX).+\b[A-Z]{2}\b\s+\d{5}/i.test(line) && !/Date Reported/i.test(line)) {
      addresses.push(clean(line.split('|')[0]));
    }
  }
  return { names: [...new Set(names)], addresses: [...new Set(addresses)].slice(0, 12) };
}

function extractEquifaxAccounts(lines, layoutPages, reportDate) {
  const start = lines.findIndex((line) => /^Credit Accounts$/i.test(line));
  const end = lines.findIndex((line, index) => index > start && /^Inquiries$/i.test(line));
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
    if (/^Account Number:/i.test(line)) {
      const creditor = findCreditorBefore(slice, i);
      if (!current || (creditor && current.creditor !== creditor) || current.lines.some((item) => /^Account Number:/i.test(item))) {
        push();
        current = { creditor: creditor || 'Unnamed account', lines: [] };
      }
      const reported = slice.slice(Math.max(0, i - 3), i).reverse().find((item) => /Date Reported:/i.test(item));
      if (reported) current.lines.push(reported);
      current.lines.push(line);
      continue;
    }
    if (current) current.lines.push(line);
  }
  push();

  return blocks.map((block) => tradelineFromEquifaxBlock(block, layoutPages, reportDate)).filter(Boolean);
}

function findCreditorBefore(lines, accountIndex) {
  for (let i = accountIndex - 1; i >= Math.max(0, accountIndex - 6); i -= 1) {
    const line = lines[i];
    if (!line || skipNoise(line) || /^Prepared for:?$/i.test(line)) continue;
    if (/Date Reported:/i.test(line) || /^(PO BOX|P\.?O\.?\s*BOX|\d)/i.test(line)) continue;
    if (/^(Account Number|Loan\/Account Type|Date Opened|Payment History|Year |Narrative|Credit Accounts)/i.test(line)) continue;
    return line.replace(/\s+-\s+Closed$/i, '').trim();
  }
  return '';
}

function fieldAfter(block, label) {
  const pattern = new RegExp(`${label}\\s*:\\s*([^|\\n]*?)(?=\\s{2,}[A-Z][A-Za-z /#]+\\s*:|\\s+[A-Z][A-Za-z /#]+\\s*:|$)`, 'i');
  const match = pattern.exec(block);
  return match ? clean(match[1]) : '';
}

function tradelineFromEquifaxBlock(block, layoutPages, reportDate) {
  const text = block.lines.join('\n');
  if (!/Account Number:/i.test(text)) return null;
  const accountNumber = ( /Account Number:\s*([^\s|]+)/i.exec(text) || [])[1] || '';
  const typeStatus = /Loan\/Account Type:\s*([^|\n]+?)(?:\s*\|\s*Status:\s*([^|\n]*?))?(?:\s+Original Creditor:\s*(.+))?$/im.exec(text);
  let status = blankToEmpty(typeStatus?.[2] || '');
  if (/^Original Creditor:/i.test(status)) status = '';
  const originalCreditor = blankToEmpty((text.match(/Original Creditor:\s*([^\n|]+)/i) || [])[1] || typeStatus?.[3] || '');
  if (!status && /debt buyer|collection/i.test(typeStatus?.[1] || '')) status = 'Collection';
  const reportedLine = block.lines.find((line) => /Date Reported:/i.test(line)) || '';
  const history = parseEquifaxHistory(block.lines, layoutPages);
  const narrative = block.lines
    .filter((line) => /^\d{3}\s+[A-Za-z]/.test(line) && !/Days Past Due|Charge Off|Collection Account\s*$/i.test(line) || /^\d{3}\s+(Charged Off|Collection Account|Account |Consumer |Credit Card|Amount )/i.test(line))
    .map((line) => line.replace(/^\d{3}\s+/, ''))
    .filter((line) => !/Days Past Due|Too New to Rate|No Data Available|Voluntary Surrender/i.test(line))
    .join('; ');
  const chargeOffAmount = moneyOrNull(fieldAfter(text, 'Charge Off Amount'));
  return makeTradeline({
    bureau: 'equifax',
    reportDate,
    creditor: block.creditor,
    accountNumber,
    accountType: blankToEmpty(typeStatus?.[1] || fieldAfter(text, 'Loan/Account Type')),
    status: status || (/collection/i.test(narrative) ? 'Collection' : ''),
    dateOpened: takeDate(fieldAfter(text, 'Date Opened') || text.match(/Date Opened:\s*([0-9/]+)/i)?.[1]),
    dateClosed: takeDate(fieldAfter(text, 'Date Closed')),
    dateReported: takeDate(reportedLine.match(/Date Reported:\s*([0-9/]+)/i)?.[1]),
    dateOfLastPayment: takeDate(fieldAfter(text, 'Date of Last Payment')),
    dateOfLastActivity: takeDate(fieldAfter(text, 'Date of Last Activity')),
    dofd: takeDate(fieldAfter(text, 'Date of 1st Delinquency') || fieldAfter(text, 'Date of First Delinquency')),
    chargeOffDate: takeDate(fieldAfter(text, 'Date Major Delinquency 1st Reported')) && /charge/i.test(`${status} ${narrative}`)
      ? takeDate(fieldAfter(text, 'Date Major Delinquency 1st Reported'))
      : null,
    balance: takeMoney(reportedLine.match(/Balance:\s*([^\n]+)/i)?.[1] || '') ?? takeMoney((text.match(/Balance:\s*(\$[0-9,]+)/i) || [])[1] || ''),
    pastDue: moneyOrNull(fieldAfter(text, 'Amount Past Due')),
    highBalance: takeMoney((/High Credit:\s*([^\n|]+)/i.exec(text) || [])[1] || ''),
    creditLimit: takeMoney((/Credit Limit:\s*([^\n|]+)/i.exec(text) || [])[1] || ''),
    monthlyPayment: moneyOrNull(fieldAfter(text, 'Scheduled Payment Amount')),
    chargeOffAmount,
    paymentHistory: history,
    remarks: narrative,
    originalCreditor,
    isCollection: /debt buyer|collection/i.test(`${typeStatus?.[1] || ''} ${status}`) || /(^|; )Collection Account(;|$)/i.test(narrative),
    isChargeOff: /charge/i.test(`${status} ${narrative}`),
  });
}

function parseEquifaxHistory(blockLines, layoutPages) {
  const fromLayout = historyFromLayout(blockLines, layoutPages);
  if (fromLayout.length) return fromLayout;
  return historyFromPaddedText(blockLines);
}

function historyFromLayout(blockLines, layoutPages) {
  if (!layoutPages?.length) return [];
  const marker = blockLines.find((line) => /Account Number:/i.test(line));
  if (!marker) return [];
  const flat = layoutPages.flatMap((page) => page.rows || []);
  const hit = flat.findIndex((row) => row.text.includes(marker.slice(0, 24)));
  if (hit < 0) return [];
  const window = flat.slice(hit, hit + 50);
  const header = window.find((row) => /^Year\b/.test(row.text) && /Jan/.test(row.text) && /Dec/.test(row.text));
  if (!header) return [];
  {
    const monthXs = MONTHS.map((month) => {
      const part = header.parts.find((item) => item.str === month);
      return part ? part.x : null;
    });
    if (monthXs.some((x) => x == null)) return [];
    const history = [];
    for (const row of window) {
      if (/Paid on Time|Month History|Narrative Code/i.test(row.text)) break;
      const yearPart = row.parts.find((item) => /^(19|20)\d{2}$/.test(item.str));
      if (!yearPart) continue;
      for (const part of row.parts) {
        if (part === yearPart) continue;
        const code = normalizeHistoryCode(part.str, 'equifax');
        if (!code || code === yearPart.str) continue;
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
        if (bestGap <= 22) {
          history.push({ ym: `${yearPart.str}-${String(best + 1).padStart(2, '0')}`, code });
        }
      }
    }
    if (history.length) return history;
  }
  return [];
}

function historyFromPaddedText(blockLines) {
  const headerIndex = blockLines.findIndex((line) => /^Year\b/.test(line) && /Jan/.test(line) && /Dec/.test(line));
  if (headerIndex < 0) return [];
  const header = blockLines[headerIndex];
  const monthAt = MONTHS.map((month) => header.indexOf(month));
  if (monthAt.some((index) => index < 0)) return [];
  const history = [];
  for (let i = headerIndex + 1; i < blockLines.length; i += 1) {
    const line = blockLines[i];
    if (/Paid on Time|Month History|Narrative Code/i.test(line)) break;
    const year = /^(19|20)\d{2}/.exec(line)?.[0];
    if (!year) continue;
    for (let m = 0; m < 12; m += 1) {
      const start = monthAt[m];
      const end = m < 11 ? monthAt[m + 1] : line.length;
      const token = line.slice(start, end).trim().split(/\s+/)[0];
      const code = normalizeHistoryCode(token, 'equifax');
      if (code && code !== year) history.push({ ym: `${year}-${String(m + 1).padStart(2, '0')}`, code });
    }
  }
  return history;
}

function extractEquifaxInquiries(lines, reportDate) {
  const start = lines.findIndex((line) => /^Company Information\s+Inquiry Type/i.test(line) || /^Inquiries$/i.test(line));
  if (start < 0) return [];
  const inquiries = [];
  for (let i = start; i < lines.length; i += 1) {
    const match = /^(.+?)\s+(Hard|Soft)\s+(\d{1,2}\/\d{1,2}\/\d{2,4})$/i.exec(lines[i]);
    if (!match) continue;
    inquiries.push(makeInquiry({
      bureau: 'equifax',
      reportDate,
      name: match[1],
      date: iso(match[3]),
      kind: match[2].toLowerCase(),
    }));
  }
  return inquiries;
}

function extractEquifaxPublicRecords(text) {
  const records = [];
  const filed = /Bankruptcy Filed:\s*([0-9/]+)/i.exec(text);
  if (filed) {
    records.push({
      type: 'bankruptcy',
      filed: iso(filed[1]),
      status: /Discharged/i.test(text) ? 'discharged' : '',
    });
  }
  return records;
}

export function equifaxReportDateFromText(text) {
  return detectEquifaxDate(text) || toIso(parseDate(text));
}
