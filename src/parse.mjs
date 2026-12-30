import { parseReport as parseLabeled } from './engine.mjs';
import { isEquifaxReport, parseEquifax } from './parsers/equifax.mjs';
import { isTransunionReport, parseTransunion } from './parsers/transunion.mjs';
import { experianNeedsOcr, isExperianReport, parseExperian } from './parsers/experian.mjs';

export { experianNeedsOcr, isEquifaxReport, isTransunionReport, isExperianReport };

export function detectReportKind(text) {
  if (isEquifaxReport(text)) return 'equifax';
  if (isTransunionReport(text)) return 'transunion';
  if (isExperianReport(text)) return 'experian';
  if (/CREDITOR\s*:/i.test(text) || /REPORT\s*DATE\s*:/i.test(text)) return 'labeled';
  return 'unknown';
}

export function parseAnyReport(text, layoutPages = []) {
  const kind = detectReportKind(text);
  let parsed;
  if (kind === 'equifax') parsed = parseEquifax(text, layoutPages);
  else if (kind === 'transunion') parsed = parseTransunion(text);
  else if (kind === 'experian') parsed = parseExperian(text);
  else parsed = { ...parseLabeled(text), bureau: parseLabeled(text).tradelines[0]?.bureau || 'unknown', personal: { names: [], addresses: [] }, publicRecords: [] };

  const reportId = `rpt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const reportDate = parsed.reportDate || null;
  const tradelines = (parsed.tradelines || []).map((tradeline) => ({
    ...tradeline,
    reportId,
    reportDate: tradeline.reportDate || reportDate,
    dateOfLastActivity: tradeline.dateOfLastActivity || null,
    scheduledRemoval: tradeline.scheduledRemoval || null,
  }));
  const inquiries = (parsed.inquiries || []).map((inquiry) => ({
    ...inquiry,
    reportId,
    reportDate: inquiry.reportDate || reportDate,
  }));
  return {
    kind,
    reportId,
    bureau: parsed.bureau || kind,
    consumerName: parsed.consumerName || '',
    reportDate,
    tradelines,
    inquiries,
    publicRecords: parsed.publicRecords || [],
    personal: parsed.personal || { names: [], addresses: [] },
    warnings: parsed.warnings || [],
    rawText: text,
  };
}

export function mergeParsedReports(existing, incoming, mode = 'add') {
  const base = mode === 'replace' || !existing
    ? emptyBay()
    : existing;
  const reports = [...(base.reports || []), {
    id: incoming.reportId,
    bureau: incoming.bureau,
    reportDate: incoming.reportDate,
    kind: incoming.kind,
    fileName: incoming.fileName || '',
    personal: incoming.personal || { names: [], addresses: [] },
    publicRecords: incoming.publicRecords || [],
    sourceText: incoming.rawText || '',
  }];
  const reportDates = reports.map((report) => report.reportDate).filter(Boolean).sort();
  return {
    ...base,
    consumerName: incoming.consumerName || base.consumerName,
    reportDate: reportDates[reportDates.length - 1] || incoming.reportDate || base.reportDate,
    reports,
    tradelines: [...(mode === 'replace' ? [] : base.tradelines || []), ...incoming.tradelines],
    inquiries: [...(mode === 'replace' ? [] : base.inquiries || []), ...incoming.inquiries],
    personal: mergePersonal(base.personal, incoming.personal),
    publicRecords: [...(base.publicRecords || []), ...(incoming.publicRecords || [])],
    rawText: incoming.rawText || base.rawText || '',
  };
}

export function emptyBay() {
  return {
    consumerName: '',
    reportDate: '',
    rawText: '',
    mailings: [],
    reports: [],
    tradelines: [],
    inquiries: [],
    personal: { names: [], addresses: [] },
    publicRecords: [],
  };
}

function mergePersonal(left = { names: [], addresses: [], employers: [] }, right = { names: [], addresses: [], employers: [] }) {
  return {
    names: [...new Set([...(left.names || []), ...(right.names || [])])],
    addresses: [...new Set([...(left.addresses || []), ...(right.addresses || [])])],
    employers: [...new Set([...(left.employers || []), ...(right.employers || [])])],
    dob: right.dob || left.dob || null,
    ssn: right.ssn || left.ssn || null,
  };
}
