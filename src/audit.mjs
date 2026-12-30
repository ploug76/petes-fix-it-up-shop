import {
  bureauName,
  formatDate,
  last4,
  money,
  monthKeyOf,
  normalizeName,
  parseDate,
  reportingDeadline,
  scan as scanBase,
  severity,
  sortedHistory,
  uncuredChainStart,
} from './engine.mjs';
import { CHARGE_OFF_RE } from './parsers/common.mjs';
import { assignRounds } from './rounds.mjs';

const LAW_DOFD = '15 U.S.C. §1681s-2(a)(5) — the furnisher must report the date of first delinquency used for the obsolescence clock.';
const LAW_OBSOLETE = '15 U.S.C. §1681c(a)(4) and §1681c(c) — a collection or charge-off may not be reported for more than seven years after the 180-day period that starts on the date of first delinquency.';
const LAW_BK_OBSOLETE = '15 U.S.C. §1681c(a)(1) — a Chapter 7 bankruptcy may not be reported for more than 10 years from the filing date (and Chapter 13 is normally removed after 7 years).';
const LAW_ACCURACY = '15 U.S.C. §1681e(b) — a bureau must follow reasonable procedures to assure maximum possible accuracy.';
const LAW_REINVEST = '15 U.S.C. §1681i(a)(5)(A) — if disputed information is inaccurate or cannot be verified, the bureau must promptly delete or modify it.';
const LAW_REINSERT = '15 U.S.C. §1681i(a)(5)(B) — a deleted item may not be reinserted unless the furnisher certifies it is complete and accurate, and the consumer is notified.';
const LAW_FDCPA = '15 U.S.C. §1692e(8) — a collector may not communicate credit information known or which should be known to be false, including failing to communicate that a disputed debt is disputed.';
const LAW_FURNISH = '15 U.S.C. §1681s-2(a)(1)(A) — a furnisher may not report information it knows or should know is inaccurate.';
const LAW_INQUIRY = '15 U.S.C. §1681b — a consumer report may only be furnished for a permissible purpose.';

export function scanFile(file) {
  const findings = [];
  const seen = new Set();
  const add = (finding) => {
    if (!finding || seen.has(finding.id)) return;
    seen.add(finding.id);
    findings.push({
      confidence: finding.confidence || (finding.mail === false ? 'verify' : 'high'),
      mail: finding.mail ?? finding.severity !== 'watch',
      ...finding,
    });
  };

  const reports = file.reports?.length
    ? file.reports
    : [{ id: 'single', bureau: 'unknown', reportDate: file.reportDate }];

  for (const report of reports) {
    const tradelines = (file.tradelines || []).filter((item) => !item.reportId || item.reportId === report.id || reports.length === 1);
    const inquiries = (file.inquiries || []).filter((item) => !item.reportId || item.reportId === report.id || reports.length === 1);
    const slice = { ...file, reportDate: report.reportDate || file.reportDate, tradelines, inquiries };
    for (const finding of scanBase(slice)) add({ ...finding, reportDate: slice.reportDate });
    for (const tradeline of tradelines) scanMetroExtras(tradeline, slice, add);
    scanInquiryExtras(inquiries, slice.reportDate, add);
  }

  scanCrossBureau(file, add);
  scanMultiMonth(file, add);
  scanPersonal(file, add);
  scanPublicRecords(file, add);

  // assignRounds returns Round 1 (strongest first), then Round 2 (strongest first), then checklists.
  return assignRounds(findings, file);
}

function labelOf(tradeline) {
  const report = tradeline.reportDate ? ` on the ${tradeline.reportDate} report` : '';
  return `${tradeline.creditor || 'Unnamed account'} (${bureauName(tradeline.bureau)}${report})`;
}

function stampFacts(pairs) {
  return pairs.filter(([, value]) => value != null && value !== '').map(([key, value]) => `${key}: ${value}`).join('. ');
}

function scanMetroExtras(tradeline, file, add) {
  const id = tradeline.id;
  const name = labelOf(tradeline);
  const reportDate = parseDate(tradeline.reportDate || file.reportDate);
  const opened = parseDate(tradeline.dateOpened);
  const closed = parseDate(tradeline.dateClosed);
  const dola = parseDate(tradeline.dateOfLastActivity);
  const dofd = parseDate(tradeline.dofd);
  const chargeOff = parseDate(tradeline.chargeOffDate);
  const removal = parseDate(tradeline.scheduledRemoval);
  const history = sortedHistory(tradeline.paymentHistory);
  const statusAndRemarks = `${tradeline.status || ''} ${tradeline.remarks || ''}`;
  const negative = tradeline.isChargeOff
    || tradeline.isCollection
    || CHARGE_OFF_RE.test(statusAndRemarks)
    || /\bcollect(?:ion)?\b|\bpast due\b|\bdelinq/i.test(statusAndRemarks.replace(/\$0(?:\.00)?\s*past\s+due/gi, ''));
  const paidOrClosed = tradeline.isClosed || /\bpaid\b|\bsettled\b|\bclosed\b|\bsold\b|\btransfer/i.test(statusAndRemarks) || Boolean(closed);

  if (dola) {
    addDateCheck(add, id, tradeline, 'dola', dola, opened, closed, reportDate, name);
  }
  if (opened && reportDate && opened.getTime() > reportDate.getTime()) {
    add({
      id: `${id}:open-future`,
      tradelineId: id,
      severity: 'delete',
      pressure: 5,
      category: 'dates',
      title: 'Open date is after the report date',
      plain: `${name} opened ${formatDate(tradeline.dateOpened)}, after this report dated ${formatDate(tradeline.reportDate || file.reportDate)}.`,
      facts: stampFacts([['Date opened', tradeline.dateOpened], ['Report date', tradeline.reportDate || file.reportDate]]),
      law: LAW_ACCURACY,
      demand: 'Delete or correct the open date so it is not later than the report.',
    });
  }
  if (chargeOff && opened && chargeOff.getTime() < opened.getTime()) {
    add({
      id: `${id}:co-before-open`,
      tradelineId: id,
      severity: 'delete',
      pressure: 5,
      category: 'dates',
      title: 'Charge-off date is before the account opened',
      plain: `${name} shows a charge-off on ${formatDate(tradeline.chargeOffDate)} and an open date of ${formatDate(tradeline.dateOpened)}.`,
      facts: stampFacts([['Charge-off', tradeline.chargeOffDate], ['Opened', tradeline.dateOpened]]),
      law: LAW_ACCURACY,
      demand: 'Delete the tradeline or correct the impossible date sequence.',
    });
  }
  if (dola && opened && dola.getTime() < opened.getTime()) {
    add({
      id: `${id}:dola-before-open`,
      tradelineId: id,
      severity: 'correct',
      pressure: 3,
      category: 'dates',
      title: 'Last activity is before the account opened',
      plain: `${name} lists last activity ${formatDate(tradeline.dateOfLastActivity)} before it opened ${formatDate(tradeline.dateOpened)}.`,
      facts: stampFacts([['DOLA', tradeline.dateOfLastActivity], ['Opened', tradeline.dateOpened]]),
      law: LAW_ACCURACY,
      demand: 'Correct the last-activity date or the open date.',
    });
  }

  if (paidOrClosed && ((tradeline.pastDue ?? 0) > 0 || /delinq|past due/i.test(tradeline.status.replace(/\$0(?:\.00)?\s*past\s+due/gi, ''))) && (tradeline.balance ?? 0) === 0) {
    add({
      id: `${id}:paid-but-pastdue`,
      tradelineId: id,
      severity: 'delete',
      pressure: 5,
      category: 'status',
      title: 'Paid or closed account still shows past due',
      plain: `${name} is marked paid, settled, closed, or sold, the balance is $0, and it still shows ${money(tradeline.pastDue)} past due or a delinquent status.`,
      facts: stampFacts([['Status', tradeline.status], ['Balance', tradeline.balance], ['Past due', tradeline.pastDue], ['Closed', tradeline.dateClosed]]),
      law: `${LAW_FURNISH} ${LAW_ACCURACY}`,
      demand: 'Correct the status and past-due amount to match a paid or closed account, or delete the tradeline.',
    });
  }

  // Contradictory disposition remarks: both sold/purchased by another lender AND paid in full
  const saysSold = /\bsold\b|purchased by another lender/i.test(statusAndRemarks);
  const saysPaidFull = /\bpaid in full\b/i.test(statusAndRemarks);
  if (saysSold && saysPaidFull) {
    add({
      id: `${id}:sold-and-paid-conflict`,
      tradelineId: id,
      severity: 'correct',
      pressure: 4,
      category: 'status',
      confidence: 'verify',
      mail: false,
      title: 'Account is described as both sold and paid in full',
      plain: `${name} says "${tradeline.status}" and remarks "${tradeline.remarks}". Confirm whether you paid this account in full or it was sold unpaid, then request one consistent disposition.`,
      facts: stampFacts([['Status', tradeline.status], ['Remarks', tradeline.remarks], ['Balance', tradeline.balance]]),
      law: `${LAW_ACCURACY} ${LAW_REINVEST}`,
      demand: 'Confirm whether the account was paid in full; then demand the bureau correct the status and remarks to one consistent disposition.',
    });
  }

  // Original creditor says sold/transferred but still reports a positive balance
  if (!tradeline.isCollection && /\bsold\b|purchased by another lender|\baccount transferred or sold\b/i.test(statusAndRemarks) && (tradeline.balance ?? 0) > 0) {
    add({
      id: `${id}:sold-with-balance`,
      tradelineId: id,
      severity: 'delete',
      pressure: 5,
      category: 'math',
      title: 'Sold or transferred account still reports a balance',
      plain: `${name} indicates the debt was sold or transferred, but still reports a balance of ${money(tradeline.balance)}. A sold debt should report a $0 balance at the original creditor.`,
      facts: stampFacts([['Status', tradeline.status], ['Remarks', tradeline.remarks], ['Balance', tradeline.balance]]),
      law: `${LAW_ACCURACY} ${LAW_FURNISH}`,
      demand: 'Correct the balance to $0 to reflect the sale/transfer, or delete the tradeline.',
    });
  }

  // Equifax internal chronology: major delinquency 1st reported much later than first CO code in grid
  if (chargeOff && tradeline.isChargeOff && history.length) {
    const firstCo = history.find((row) => !row.uncertain && row.code === 'CO');
    if (firstCo) {
      const firstCoDate = parseDate(`${firstCo.ym}-01`);
      if (firstCoDate && (chargeOff.getTime() - firstCoDate.getTime()) > 86400000 * 185) {
        add({
          id: `${id}:major-delinq-lag`,
          tradelineId: id,
          severity: 'watch',
          pressure: 2,
          category: 'dates',
          confidence: 'verify',
          mail: false,
          title: 'Major delinquency date is months after the first charge-off on the grid',
          plain: `${name} first shows CO in ${firstCo.ym}, but lists Date Major Delinquency 1st Reported as ${formatDate(tradeline.chargeOffDate)}. Verify that this later date is not being used for reporting or scoring.`,
          facts: stampFacts([['First CO on grid', firstCo.ym], ['Major delinquency date', tradeline.chargeOffDate], ['DOFD', tradeline.dofd]]),
          law: LAW_ACCURACY,
          demand: 'Use as a verification or correction item if needed; confirm DOFD governs the 7-year clock.',
        });
      }
    }
  }

  if ((tradeline.isChargeOff || tradeline.isCollection) && tradeline.balance != null) {
    const cap = Math.max(tradeline.highBalance ?? 0, tradeline.originalAmount ?? 0, tradeline.chargeOffAmount ?? 0);
    if (cap > 0 && tradeline.balance > cap + Math.max(25, cap * 0.05)) {
      add({
        id: `${id}:balance-over-original`,
        tradelineId: id,
        severity: 'correct',
        pressure: 4,
        category: 'math',
        confidence: 'verify',
        mail: false,
        title: 'Charge-off or collection balance is above the original or high balance',
        plain: `${name} shows a balance of ${money(tradeline.balance)} over a high/original amount of ${money(cap)}. Fees or interest may have been added. Check the contract before mailing.`,
        facts: stampFacts([['Balance', tradeline.balance], ['High balance', tradeline.highBalance], ['Original amount', tradeline.originalAmount], ['Charge-off amount', tradeline.chargeOffAmount]]),
        law: LAW_ACCURACY,
        demand: 'Do not mail this point alone. Pair it with a contract or statement if the added amount is not authorized.',
      });
    }
  }

  // Collection-specific checks (only genuinely actionable ones; standard factoring / 1-month terms are normal!)
  if (tradeline.isCollection) {
    if (/revolving/i.test(tradeline.accountType) && (tradeline.creditLimit ?? 0) > 0) {
      add({
        id: `${id}:collection-revolving-limit`,
        tradelineId: id,
        severity: 'correct',
        pressure: 4,
        category: 'status',
        confidence: 'verify',
        mail: false,
        title: 'Collection is reported as revolving credit with a credit limit',
        plain: `${name} is a collection, but shows account type "${tradeline.accountType}" and credit limit ${money(tradeline.creditLimit)}.`,
        facts: stampFacts([['Account type', tradeline.accountType], ['Credit limit', tradeline.creditLimit]]),
        law: `${LAW_ACCURACY} ${LAW_FDCPA}`,
        demand: 'Request correction so the collection is not reported as an active revolving credit line.',
      });
    }
    if (dofd && opened && monthKeyOf(dofd) >= monthKeyOf(opened) && !tradeline.originalCreditor) {
      add({
        id: `${id}:collector-clock-reset`,
        tradelineId: id,
        severity: 'delete',
        pressure: 5,
        category: 'reage',
        confidence: 'verify',
        mail: false,
        title: 'Collection delinquency date is on or after the collector open date',
        plain: `${name} starts the clock at ${formatDate(tradeline.dofd)}, on or after the collection opened ${formatDate(tradeline.dateOpened)}. A collector cannot restart the seven-year clock from its own open or assigned date.`,
        facts: stampFacts([['DOFD', tradeline.dofd], ['Collection opened', tradeline.dateOpened]]),
        law: `${LAW_DOFD} ${LAW_OBSOLETE}`,
        demand: 'Verify the original creditor delinquency date before mailing; dispute if the collector used its assignment date as DOFD.',
      });
    }

    // Medical debt consumer-protection checks (NCRA voluntary reporting rules)
    const isMedical = /\bmedical\b|\bhospital\b|\bhealth\b|\bclinic\b|\bphysician\b|\bambulance\b|\bdental\b|\bradiology\b|\banesthesia\b|\bemergency\b/i.test(`${tradeline.creditor} ${tradeline.originalCreditor} ${tradeline.accountType} ${tradeline.remarks}`);
    if (isMedical) {
      const bal = tradeline.balance ?? 0;
      if (bal === 0 || /\bpaid\b|\bsettled\b/i.test(statusAndRemarks)) {
        add({
          id: `${id}:medical-paid`,
          tradelineId: id,
          severity: 'delete',
          pressure: 5,
          category: 'status',
          title: 'Paid medical collection is still reporting',
          plain: `${name} appears to be a paid medical collection. The three nationwide bureaus voluntarily exclude paid medical collections.`,
          facts: stampFacts([['Original creditor', tradeline.originalCreditor], ['Balance', tradeline.balance], ['Status', tradeline.status]]),
          law: `${LAW_ACCURACY} Under the nationwide credit bureaus' medical-debt reporting policy, paid medical collections are removed.`,
          demand: 'Request immediate deletion of this paid medical collection.',
        });
      } else if (bal > 0 && bal < 500) {
        add({
          id: `${id}:medical-under-500`,
          tradelineId: id,
          severity: 'delete',
          pressure: 5,
          category: 'status',
          title: 'Medical collection under $500 is reporting',
          plain: `${name} appears to be a medical collection for ${money(bal)}. The three nationwide bureaus voluntarily exclude medical collections with an initial balance under $500.`,
          facts: stampFacts([['Original creditor', tradeline.originalCreditor], ['Balance', tradeline.balance], ['Original amount', tradeline.originalAmount]]),
          law: `${LAW_ACCURACY} Under the nationwide credit bureaus' medical-debt reporting policy, medical collections under $500 are excluded.`,
          demand: 'Request deletion of this medical collection under $500.',
        });
      } else if (reportDate && (dofd || opened)) {
        const refDate = dofd || opened;
        if ((reportDate.getTime() - refDate.getTime()) < 86400000 * 365) {
          add({
            id: `${id}:medical-under-1yr`,
            tradelineId: id,
            severity: 'correct',
            pressure: 4,
            category: 'dates',
            confidence: 'verify',
            mail: false,
            title: 'Medical collection appears less than one year old',
            plain: `${name} appears to be a medical collection less than one year after ${formatDate(dofd ? tradeline.dofd : tradeline.dateOpened)}. The nationwide bureaus observe a one-year waiting period before reporting unpaid medical debt.`,
            facts: stampFacts([['Original creditor', tradeline.originalCreditor], ['Reference date', dofd ? tradeline.dofd : tradeline.dateOpened], ['Report date', tradeline.reportDate || file.reportDate]]),
            law: LAW_ACCURACY,
            demand: 'Verify the date of service and insurance billing status; request removal if within the one-year waiting period.',
          });
        }
      }
    }
  }

  const newest = history.filter((row) => !row.uncertain && row.code && row.code !== 'ND').at(-1);
  if (/current|pays as agreed|paid as agreed/i.test(tradeline.status) && history.some((row) => !row.uncertain && (severity(row.code) ?? 0) >= 1) && newest && (severity(newest.code) ?? 0) >= 1) {
    add({
      id: `${id}:current-with-lates`,
      tradelineId: id,
      severity: 'correct',
      pressure: 4,
      category: 'status',
      title: 'Current status disagrees with late payment history',
      plain: `${name} is "${tradeline.status}", but the newest coded month ${newest.ym} is ${newest.code}.`,
      facts: stampFacts([['Status', tradeline.status], ['Newest history', `${newest.ym}:${newest.code}`]]),
      law: LAW_ACCURACY,
      demand: 'Correct the status or the payment history so they describe the same account.',
    });
  }
  if ((tradeline.isChargeOff || CHARGE_OFF_RE.test(tradeline.status)) && history.length >= 3 && history.every((row) => !row.uncertain && (row.code === 'OK' || row.code === 'ND'))) {
    add({
      id: `${id}:chargeoff-all-ok`,
      tradelineId: id,
      severity: 'delete',
      pressure: 4,
      category: 'status',
      title: 'Charge-off status with an all-current payment history',
      plain: `${name} is reported as a charge-off, but every coded history month is current or blank.`,
      facts: stampFacts([['Status', tradeline.status], ['History months', history.map((row) => `${row.ym}:${row.code}`).join(', ')]]),
      law: LAW_ACCURACY,
      demand: 'Delete or correct the tradeline unless the furnisher produces a history that actually shows the charge-off.',
    });
  }

  if (dofd && reportDate && negative) {
    const deadline = reportingDeadline(dofd);
    if (reportDate.getTime() > deadline.getTime()) {
      add({
        id: `${id}:obsolete-own-date`,
        tradelineId: id,
        severity: 'delete',
        pressure: 5,
        category: 'obsolete',
        title: 'Too old to report on this report’s date',
        plain: `${name} had a first delinquency on ${formatDate(tradeline.dofd)}. The reporting window closed ${formatDate(deadline)}. This copy is dated ${formatDate(tradeline.reportDate || file.reportDate)}.`,
        facts: stampFacts([['DOFD', tradeline.dofd], ['Deadline', deadline.toISOString().slice(0, 10)], ['Report date', tradeline.reportDate || file.reportDate]]),
        law: LAW_OBSOLETE,
        demand: 'Delete the tradeline under the obsolescence rule. Do not update it. Do not re-age it.',
      });
    }
    const chain = uncuredChainStart(tradeline.paymentHistory);
    if (chain && monthKeyOf(dofd) > chain) {
      const earlierDeadline = reportingDeadline(`${chain}-01`);
      if (reportDate.getTime() > earlierDeadline.getTime()) {
        add({
          id: `${id}:reage-masks-obsolete`,
          tradelineId: id,
          severity: 'delete',
          pressure: 5,
          category: 'obsolete',
          title: 'A later first-delinquency date hides an obsolete item',
          plain: `${name} reports DOFD ${formatDate(tradeline.dofd)}, but the uncured late chain starts ${chain}. Using that earlier start, the item was already obsolete on ${formatDate(tradeline.reportDate || file.reportDate)}.`,
          facts: stampFacts([['Reported DOFD', tradeline.dofd], ['History chain start', chain], ['Report date', tradeline.reportDate || file.reportDate]]),
          law: `${LAW_DOFD} ${LAW_OBSOLETE}`,
          demand: 'Delete the tradeline. Do not accept a later DOFD that keeps an obsolete item alive.',
        });
      }
    }
  }

  if (removal && dofd) {
    const deadline = reportingDeadline(dofd);
    if (removal.getTime() > deadline.getTime() + 86400000 * 31) {
      add({
        id: `${id}:removal-too-late`,
        tradelineId: id,
        severity: 'delete',
        pressure: 4,
        category: 'obsolete',
        title: 'Scheduled removal is later than DOFD plus seven years and 180 days',
        plain: `${name} is scheduled to remain until ${formatDate(tradeline.scheduledRemoval)}, but DOFD ${formatDate(tradeline.dofd)} only supports reporting through ${formatDate(deadline)}.`,
        facts: stampFacts([['Scheduled removal', tradeline.scheduledRemoval], ['DOFD', tradeline.dofd], ['Statutory deadline', deadline.toISOString().slice(0, 10)]]),
        law: LAW_OBSOLETE,
        demand: 'Correct the scheduled removal date or delete the item when the statutory window closes.',
      });
    }
  }
  if (removal && reportDate && negative && reportDate.getTime() > removal.getTime() + 86400000 * 31) {
    add({
      id: `${id}:past-scheduled-removal`,
      tradelineId: id,
      severity: 'delete',
      pressure: 5,
      category: 'obsolete',
      title: 'Item is still reporting past its own scheduled removal date',
      plain: `${name} lists an estimated removal date of ${formatDate(tradeline.scheduledRemoval)}, which has already passed as of ${formatDate(tradeline.reportDate || file.reportDate)}.`,
      facts: stampFacts([['Scheduled removal', tradeline.scheduledRemoval], ['Report date', tradeline.reportDate || file.reportDate]]),
      law: LAW_OBSOLETE,
      demand: 'Delete the obsolete tradeline immediately.',
    });
  }
}

function addDateCheck(add, id, tradeline, kind, dola, opened, closed, reportDate, name) {
  if (reportDate && dola.getTime() > reportDate.getTime()) {
    add({
      id: `${id}:dola-future`,
      tradelineId: id,
      severity: 'delete',
      pressure: 4,
      category: 'dates',
      title: 'Last activity is after the report date',
      plain: `${name} lists last activity ${formatDate(tradeline.dateOfLastActivity)} on a report dated ${formatDate(tradeline.reportDate)}.`,
      facts: stampFacts([['DOLA', tradeline.dateOfLastActivity], ['Report date', tradeline.reportDate]]),
      law: LAW_ACCURACY,
      demand: 'Correct the last-activity date.',
    });
  }
}

function scanInquiryExtras(inquiries, reportDate, add) {
  const hard = inquiries.filter((item) => item.kind !== 'soft');
  for (let i = 0; i < hard.length; i += 1) {
    for (let j = i + 1; j < hard.length; j += 1) {
      if (normalizeName(hard[i].name) && normalizeName(hard[i].name) === normalizeName(hard[j].name) && hard[i].date && hard[i].date === hard[j].date && hard[i].bureau === hard[j].bureau) {
        add({
          id: `${hard[i].id}:dup-inq-${hard[j].id}`,
          inquiryId: hard[i].id,
          severity: 'correct',
          pressure: 3,
          category: 'inquiry',
          title: 'Duplicate hard inquiry',
          plain: `${hard[i].name} is listed twice as a hard inquiry on ${hard[i].date} at ${bureauName(hard[i].bureau)}.`,
          facts: stampFacts([['Inquiry', hard[i].name], ['Date', hard[i].date], ['Bureau', hard[i].bureau]]),
          law: LAW_ACCURACY,
          demand: 'Delete the duplicate inquiry.',
        });
      }
    }
  }
  if (hard.length > 0) {
    const bureau = hard[0].bureau || 'unknown';
    const summary = hard.map((h) => `${h.name} (${h.date || 'no date'})`).join(', ');
    add({
      id: `inquiry-checklist:${bureau}`,
      severity: 'watch',
      pressure: 1,
      category: 'inquiry',
      confidence: 'verify',
      mail: false,
      title: `Confirm hard inquiries at ${bureauName(bureau)}`,
      plain: `${bureauName(bureau)} lists ${hard.length} hard inquiry(ies): ${summary}. Confirm you authorized each application. Only dispute a hard inquiry if you did not apply or authorize it.`,
      facts: stampFacts([['Hard inquiries', summary]]),
      law: LAW_INQUIRY,
      demand: 'Do not dispute authorized inquiries. For any unrecognized inquiry, dispute under 15 U.S.C. §1681b and §1681i.',
    });
  }
}

export function canonicalCreditor(name) {
  const norm = normalizeName(name);
  if (!norm) return '';
  if (/cfna|bridgestone|credit first|bsro/.test(norm)) return 'cfna';
  if (/first premier|premier bankcard/.test(norm)) return 'first premier';
  if (/first savings/.test(norm)) return 'first savings';
  if (/child support|family support/.test(norm)) return 'family support';
  if (/self financial|self rent|renttrack/.test(norm)) return 'self renttrack';
  if (/esusu|ti communit/.test(norm)) return 'esusu';
  if (/comenity|gasbuddy/.test(norm)) return 'comenity gasbuddy';
  if (/navy federal/.test(norm)) return 'navy federal';
  if (/jefferson capital/.test(norm)) return 'jefferson capital';
  if (/capital one/.test(norm)) return 'capital one';
  if (/cb indigo|indigo/.test(norm)) return 'cb indigo';
  if (/merrick/.test(norm)) return 'merrick';
  if (/onemain/.test(norm)) return 'onemain';
  return norm;
}

function sameBureauAccount(left, right, bureauCounts) {
  if (!left || !right) return false;
  if (left.isCollection && right.isCollection) {
    const lo = normalizeName(left.originalCreditor);
    const ro = normalizeName(right.originalCreditor);
    if (lo && ro && (lo === ro || lo.includes(ro) || ro.includes(lo))) return true;
  }
  const lc = canonicalCreditor(left.creditor);
  const rc = canonicalCreditor(right.creditor);
  if (!lc || !rc) return false;
  const namesClose = lc === rc || (lc.length >= 5 && rc.length >= 5 && (lc.includes(rc) || rc.includes(lc)));
  if (!namesClose) return false;
  if (left.dateOpened && right.dateOpened) {
    if (left.dateOpened === right.dateOpened) return true;
    const leftCount = bureauCounts?.get(`${left.bureau}|${lc}`) ?? 2;
    const rightCount = bureauCounts?.get(`${right.bureau}|${rc}`) ?? 2;
    if (leftCount === 1 && rightCount === 1) return true;
    return false;
  }
  const leftTail = last4(left.accountNumber);
  const rightTail = last4(right.accountNumber);
  if (leftTail && rightTail && leftTail === rightTail) return true;
  const leftCount = bureauCounts?.get(`${left.bureau}|${lc}`) ?? 2;
  const rightCount = bureauCounts?.get(`${right.bureau}|${rc}`) ?? 2;
  return leftCount === 1 && rightCount === 1;
}

function sameDebt(left, right) {
  if (!left || !right) return false;
  const leftTail = last4(left.accountNumber);
  const rightTail = last4(right.accountNumber);
  const lc = canonicalCreditor(left.creditor);
  const rc = canonicalCreditor(right.creditor);
  if (leftTail && rightTail && leftTail === rightTail && lc && rc && lc === rc) return true;
  if (lc && rc && lc === rc && left.dateOpened && right.dateOpened && left.dateOpened === right.dateOpened) return true;
  const leftOrig = normalizeName(left.originalCreditor);
  const rightOrig = normalizeName(right.originalCreditor);
  if (left.isCollection && right.isCollection && leftOrig && leftOrig === rightOrig && leftOrig.length > 3) return true;
  return false;
}

function latestByBureau(tradelines) {
  const map = new Map();
  for (const tradeline of tradelines) {
    const canon = canonicalCreditor(tradeline.creditor);
    const orig = tradeline.isCollection ? normalizeName(tradeline.originalCreditor) : '';
    const key = `${tradeline.bureau}|${canon}|${orig}|${tradeline.dateOpened || ''}|${last4(tradeline.accountNumber) || tradeline.id}`;
    const current = map.get(key);
    if (!current || String(tradeline.reportDate || '') >= String(current.reportDate || '')) map.set(key, tradeline);
  }
  return [...map.values()];
}

function sameMonthPrecision(a, b) {
  if (!a || !b) return false;
  return String(a).slice(0, 7) === String(b).slice(0, 7) && (String(a).endsWith('-01') || String(b).endsWith('-01'));
}

function scanCrossBureau(file, add) {
  const latest = latestByBureau(file.tradelines || []);
  const bureauCounts = new Map();
  for (const item of latest) {
    const k = `${item.bureau}|${canonicalCreditor(item.creditor)}`;
    bureauCounts.set(k, (bureauCounts.get(k) || 0) + 1);
  }

  // Group matched accounts across bureaus so each account emits ONE deduplicated finding instead of 2x per pair!
  const groups = [];
  for (const item of latest) {
    const group = groups.find((g) => g.every((existing) => existing.bureau !== item.bureau) && g.some((existing) => sameBureauAccount(existing, item, bureauCounts)));
    if (group) group.push(item);
    else groups.push([item]);
  }

  for (const group of groups) {
    if (group.length < 2) continue;
    // Sort consistently: equifax, transunion, experian
    const order = { equifax: 0, transunion: 1, experian: 2 };
    group.sort((a, b) => (order[a.bureau] ?? 9) - (order[b.bureau] ?? 9));

    const materialClashes = [];
    const minorClashes = [];
    const clashMeta = new Map();
    let anyUncertainHistory = false;

    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const left = group[i];
        const right = group[j];
        const pairTag = `${bureauName(left.bureau)} vs ${bureauName(right.bureau)}`;

        // Balance: flag $0/blank-on-nostatus vs nonzero, OR > max($50, 5%)
        const leftNoStatus = /\bno status\b/i.test(left.status || '');
        const rightNoStatus = /\bno status\b/i.test(right.status || '');
        if (left.balance != null && right.balance != null) {
          const gap = Math.abs(left.balance - right.balance);
          const scale = Math.max(Math.abs(left.balance), Math.abs(right.balance), 1);
          const zeroVsNonZero = (left.balance === 0) !== (right.balance === 0);
          if (zeroVsNonZero || gap > Math.max(50, scale * 0.05)) {
            materialClashes.push(`balance (${pairTag}): ${money(left.balance)} vs ${money(right.balance)}`);
          }
        } else if ((left.balance == null && leftNoStatus && (right.balance ?? 0) > 0) || (right.balance == null && rightNoStatus && (left.balance ?? 0) > 0)) {
          materialClashes.push(`balance (${pairTag}): ${left.balance == null ? 'blank' : money(left.balance)} vs ${right.balance == null ? 'blank' : money(right.balance)}`);
        }

        // Past due
        if (left.pastDue != null && right.pastDue != null) {
          const gap = Math.abs(left.pastDue - right.pastDue);
          const scale = Math.max(Math.abs(left.pastDue), Math.abs(right.pastDue), 1);
          if (((left.pastDue === 0) !== (right.pastDue === 0)) || gap > Math.max(50, scale * 0.05)) {
            materialClashes.push(`past due (${pairTag}): ${money(left.pastDue)} vs ${money(right.pastDue)}`);
          }
        }

        // Credit limit: closed charge-off $0 vs non-zero is informational (minor), not a deletion demand
        if (left.creditLimit != null && right.creditLimit != null) {
          const gap = Math.abs(left.creditLimit - right.creditLimit);
          const scale = Math.max(Math.abs(left.creditLimit), Math.abs(right.creditLimit), 1);
          if (gap > Math.max(50, scale * 0.05)) {
            const closedZeroLimit = (left.isClosed || right.isClosed) && (left.isChargeOff || right.isChargeOff) && (left.creditLimit === 0 || right.creditLimit === 0);
            if (closedZeroLimit) minorClashes.push(`closed limit (${pairTag}): ${money(left.creditLimit)} vs ${money(right.creditLimit)}`);
            else materialClashes.push(`limit (${pairTag}): ${money(left.creditLimit)} vs ${money(right.creditLimit)}`);
          }
        }

        // High balance
        if (left.highBalance != null && right.highBalance != null) {
          const gap = Math.abs(left.highBalance - right.highBalance);
          const scale = Math.max(Math.abs(left.highBalance), Math.abs(right.highBalance), 1);
          if (gap > Math.max(50, scale * 0.05)) {
            materialClashes.push(`high balance (${pairTag}): ${money(left.highBalance)} vs ${money(right.highBalance)}`);
          }
        }

        // Date opened
        if (left.dateOpened && right.dateOpened && left.dateOpened !== right.dateOpened) {
          if (sameMonthPrecision(left.dateOpened, right.dateOpened)) {
            minorClashes.push(`opened (${pairTag}): ${left.dateOpened} vs ${right.dateOpened}`);
          } else {
            materialClashes.push(`opened (${pairTag}): ${left.dateOpened} vs ${right.dateOpened}`);
          }
        }

        // Date closed (only compare actual dateClosed, NEVER Experian statusUpdated)
        if (left.dateClosed && right.dateClosed) {
          if (sameMonthPrecision(left.dateClosed, right.dateClosed)) {
            // Same month with day-01 precision is normal
          } else if (left.dateClosed !== right.dateClosed) {
            materialClashes.push(`closed (${pairTag}): ${left.dateClosed} vs ${right.dateClosed}`);
          }
        }

        // DOFD
        if (left.dofd && right.dofd && left.dofd !== right.dofd) {
          materialClashes.push(`DOFD (${pairTag}): ${left.dofd} vs ${right.dofd}`);
        }

        // Cross-bureau DOFD vs scheduledRemoval check!
        const checkRemovalVsDofd = (dofdSide, remSide) => {
          if (!dofdSide.dofd || !remSide.scheduledRemoval) return;
          const deadline = reportingDeadline(dofdSide.dofd);
          const remDate = parseDate(remSide.scheduledRemoval);
          if (deadline && remDate && remDate.getTime() > deadline.getTime() + 86400000 * 31) {
            materialClashes.push(`scheduled removal (${bureauName(remSide.bureau)} ${remSide.scheduledRemoval}) exceeds 7yr+180d from ${bureauName(dofdSide.bureau)} DOFD (${dofdSide.dofd})`);
          }
        };
        checkRemovalVsDofd(left, right);
        checkRemovalVsDofd(right, left);

        // Date of last payment (ignore same-month day-01 precision)
        if (left.dateOfLastPayment && right.dateOfLastPayment && left.dateOfLastPayment !== right.dateOfLastPayment) {
          if (sameMonthPrecision(left.dateOfLastPayment, right.dateOfLastPayment)) {
            minorClashes.push(`last payment (${pairTag}): ${left.dateOfLastPayment} vs ${right.dateOfLastPayment}`);
          } else {
            materialClashes.push(`last payment (${pairTag}): ${left.dateOfLastPayment} vs ${right.dateOfLastPayment}`);
          }
        }

        // Status bucket (incorporates remarks so EQ "Pays As Agreed" + "Account Transferred or Sold" matches TU "Transferred")
        const lb = statusBucket(left.status, left);
        const rb = statusBucket(right.status, right);
        if (lb !== 'unknown' && rb !== 'unknown' && lb !== rb) {
          materialClashes.push(`status (${pairTag}): "${left.status || 'blank'}" vs "${right.status || 'blank'}"`);
        }

        // Payment history conflicts (ignore uncertain OCR cells and TU 120 vs 150/180 since TU caps at 120+)
        const histRes = historyConflicts(left, right);
        if (histRes.confirmed.length) {
          materialClashes.push(`payment history (${pairTag}): ${histRes.confirmed.slice(0, 6).join(', ')}`);
        } else if (histRes.uncertain.length) {
          anyUncertainHistory = true;
          minorClashes.push(`possible payment history (${pairTag}, verify OCR): ${histRes.uncertain.slice(0, 4).join(', ')}`);
        }
      }
    }

    const primary = group[0];
    const anyDerogatory = group.some((t) => t.isChargeOff || t.isCollection || statusBucket(t.status, t) === 'chargeoff' || statusBucket(t.status, t) === 'collection' || statusBucket(t.status, t) === 'late');
    const asOfList = group.map((t) => `${bureauName(t.bureau)} as of ${t.dateReported || t.reportDate || 'unknown'}`).join('; ');
    const bureausList = group.map((t) => bureauName(t.bureau)).join(' / ');

    if (materialClashes.length) {
      add({
        id: `${primary.id}:cross-group-${group.map((g) => g.bureau).join('-')}`,
        tradelineId: primary.id,
        severity: anyDerogatory ? 'delete' : 'correct',
        pressure: anyDerogatory ? 5 : 3,
        category: 'cross',
        confidence: 'high',
        mail: true,
        title: anyDerogatory
          ? 'Bureaus disagree on the same derogatory account'
          : 'Bureaus disagree on a positive account (request correction)',
        plain: `${bureausList} do not match on ${primary.creditor}: ${materialClashes.join('; ')}.`,
        facts: `Matched ${group.map((g) => `${bureauName(g.bureau)} "${g.creditor}"`).join(' | ')}. Reporting dates: ${asOfList}. ${materialClashes.join('; ')}.`,
        law: `${LAW_ACCURACY} ${LAW_REINVEST}`,
        demand: anyDerogatory
          ? 'Correct this tradeline to one verified set of facts matching the payment grid, or delete it if it cannot be verified.'
          : 'Correct the inaccurate field(s) so all bureaus match; do NOT delete a positive account in good standing.',
      });
    } else if (minorClashes.length) {
      add({
        id: `${primary.id}:cross-minor-${group.map((g) => g.bureau).join('-')}`,
        tradelineId: primary.id,
        severity: 'watch',
        pressure: 2,
        category: 'cross',
        confidence: 'verify',
        mail: false,
        title: anyUncertainHistory
          ? 'Possible cross-bureau history difference (verify against PDF)'
          : 'Minor cross-bureau formatting difference (verify)',
        plain: `${bureausList} show minor differences on ${primary.creditor}: ${minorClashes.join('; ')}.`,
        facts: `Reporting dates: ${asOfList}. ${minorClashes.join('; ')}.`,
        law: LAW_ACCURACY,
        demand: 'Verify against your original report PDF before mailing; do not dispute minor formatting or month-precision differences alone.',
      });
    }
  }
}

function statusBucket(status, tradeline) {
  const text = String(status ?? '').toLowerCase();
  const remarks = String(tradeline?.remarks ?? '').toLowerCase();
  const combined = `${text} ${remarks}`;
  if (/\bno status\b/.test(text)) return 'nostatus';
  if (CHARGE_OFF_RE.test(text) || tradeline?.isChargeOff) return 'chargeoff';
  if (/\bcollect(?:ion)?\b/.test(text) || tradeline?.isCollection) return 'collection';
  if (/\btransfer(?:red)?\b|\bsold\b|purchased by/.test(combined)) return 'closed';
  if (/\bpaid\b|\bclosed\b|\bsettled\b/.test(text) || tradeline?.isClosed) return 'closed';
  if (/\b(30|60|90|120|150|180)\s*(?:days?|dpd|past due|late)\b|\bpast due\b|\bdelinq/.test(text.replace(/\$0(?:\.00)?\s*past\s+due/gi, ''))) return 'late';
  if (/never late|current|agreed|open/.test(text)) return 'current';
  return 'unknown';
}

function historyConflicts(leftTl, rightTl) {
  const a = new Map(sortedHistory(leftTl.paymentHistory).map((row) => [row.ym, row]));
  const b = new Map(sortedHistory(rightTl.paymentHistory).map((row) => [row.ym, row]));
  const confirmed = [];
  const uncertain = [];
  for (const [ym, rowA] of a) {
    if (!b.has(ym)) continue;
    const rowB = b.get(ym);
    const codeA = rowA.code;
    const codeB = rowB.code;
    if (!codeA || !codeB || codeA === 'ND' || codeB === 'ND') continue;
    if (codeA === codeB) continue;
    // TransUnion caps delinquency codes at "120" (meaning 120+ days late), so TU 120 vs EQ/EX 150 or 180 is not a contradiction
    if ((leftTl.bureau === 'transunion' && codeA === '120' && (codeB === '150' || codeB === '180'))
      || (rightTl.bureau === 'transunion' && codeB === '120' && (codeA === '150' || codeA === '180'))) {
      continue;
    }
    const label = `${ym} ${codeA} vs ${codeB}`;
    if (rowA.uncertain || rowB.uncertain) uncertain.push(label);
    else confirmed.push(label);
  }
  return { confirmed, uncertain };
}

function scanMultiMonth(file, add) {
  const groups = [];
  for (const tradeline of file.tradelines || []) {
    const group = groups.find((items) => items[0].bureau === tradeline.bureau && (sameDebt(items[0], tradeline) || sameDebt(tradeline, items[0])));
    if (group) group.push(tradeline);
    else groups.push([tradeline]);
  }
  for (const group of groups) {
    const ordered = [...group].sort((a, b) => String(a.reportDate || '').localeCompare(String(b.reportDate || '')));
    for (let i = 1; i < ordered.length; i += 1) {
      const older = ordered[i - 1];
      const newer = ordered[i];
      if (!older.reportDate || !newer.reportDate || older.reportDate === newer.reportDate) continue;
      // Limit multi-month re-aging checks to DOFD and scheduledRemoval (dateOfLastPayment moving forward is normal!)
      for (const field of [
        ['dofd', 'DOFD'],
        ['scheduledRemoval', 'Scheduled removal'],
        ['dateOpened', 'Date opened'],
      ]) {
        const oldValue = older[field[0]];
        const newValue = newer[field[0]];
        if (oldValue && newValue && newValue > oldValue) {
          add({
            id: `${newer.id}:shift-${field[0]}-${older.id}`,
            tradelineId: newer.id,
            severity: 'delete',
            pressure: 5,
            category: 'reage',
            title: `${field[1]} moved forward between reports`,
            plain: `${labelOf(newer)} moved ${field[1]} from ${oldValue} on the ${older.reportDate} report to ${newValue} on the ${newer.reportDate} report.`,
            facts: stampFacts([['Older report', older.reportDate], [`Older ${field[1]}`, oldValue], ['Newer report', newer.reportDate], [`Newer ${field[1]}`, newValue]]),
            law: `${LAW_DOFD} ${LAW_ACCURACY}`,
            demand: 'Delete or correct the newer date. A later delinquency or removal date can illegally re-age the item.',
          });
        }
      }
      const flips = [];
      const oldHist = new Map(sortedHistory(older.paymentHistory).map((row) => [row.ym, row]));
      for (const row of sortedHistory(newer.paymentHistory)) {
        if (row.uncertain) continue;
        const previous = oldHist.get(row.ym);
        if (!previous || previous.uncertain || previous.code === 'ND' || row.code === 'ND') continue;
        if ((previous.code === 'OK' || previous.code === 'PP') && (severity(row.code) ?? 0) >= 1) {
          flips.push(`${row.ym} ${previous.code}→${row.code}`);
        }
      }
      if (flips.length) {
        add({
          id: `${newer.id}:history-backfill-${older.id}`,
          tradelineId: newer.id,
          severity: 'delete',
          pressure: 5,
          category: 'reage',
          title: 'Payment history was back-filled from current to late',
          plain: `${labelOf(newer)} changed previously current months to late or charge-off: ${flips.join(', ')}.`,
          facts: stampFacts([['Older report', older.reportDate], ['Newer report', newer.reportDate], ['Flipped months', flips.join(', ')]]),
          law: LAW_ACCURACY,
          demand: 'Restore the earlier current codes or delete the rewritten months.',
        });
      }
    }
  }

  const collections = (file.tradelines || []).filter((item) => item.isCollection);
  const byBureau = new Map();
  for (const item of collections) {
    const key = item.bureau;
    if (!byBureau.has(key)) byBureau.set(key, []);
    byBureau.get(key).push(item);
  }
  for (const [bureau, items] of byBureau) {
    const dates = [...new Set((file.reports || []).filter((report) => report.bureau === bureau || report.bureau === 'mixed').map((report) => report.reportDate).concat(items.map((item) => item.reportDate)).filter(Boolean))].sort();
    if (dates.length < 2) continue;
    for (let i = 1; i < dates.length; i += 1) {
      const olderDate = dates[i - 1];
      const newerDate = dates[i];
      const older = items.filter((item) => item.reportDate === olderDate);
      const newer = items.filter((item) => item.reportDate === newerDate);
      for (const item of newer) {
        const existed = older.some((prior) => sameDebt(prior, item) || sameDebt(item, prior));
        if (!existed) {
          add({
            id: `${item.id}:zombie-${olderDate}-${newerDate}`,
            tradelineId: item.id,
            severity: 'watch',
            pressure: 3,
            category: 'duplicate',
            confidence: 'verify',
            mail: false,
            title: 'Collection appeared on a newer report (check for reinsertion)',
            plain: `${labelOf(item)} is on the ${newerDate} report and was not on the ${olderDate} report. If it was previously deleted after a dispute, reinsertion without written notice violates §1681i(a)(5)(B).`,
            facts: stampFacts([['Older report', olderDate], ['Newer report', newerDate], ['Collector', item.creditor], ['Original creditor', item.originalCreditor], ['Opened', item.dateOpened]]),
            law: LAW_REINSERT,
            demand: 'Only cite reinsertion if this item was previously deleted after a dispute; otherwise verify the debt and DOFD.',
          });
        }
      }
    }
  }
}

function normalizeNameTokens(name) {
  return String(name || '').toUpperCase().replace(/[^A-Z\s]/g, '').trim().split(/\s+/).filter(Boolean);
}

// Compatible if same first + last name and any extra token is a middle name or initial
function namesCompatible(a, b) {
  const ta = normalizeNameTokens(a);
  const tb = normalizeNameTokens(b);
  if (ta.length < 2 || tb.length < 2) return ta.join(' ') === tb.join(' ');
  if (ta[0] !== tb[0] || ta[ta.length - 1] !== tb[tb.length - 1]) return false;
  if (ta.length === 2 || tb.length === 2) return true;
  // Compare middle tokens (initial matches full middle name)
  return ta[1][0] === tb[1][0];
}

function normalizeAddressKey(addr) {
  return String(addr || '')
    .toUpperCase()
    .replace(/(\d{5})-\d{4}\b/g, '$1')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scanPersonal(file, add) {
  const rawNames = [...new Set((file.personal?.names || []).map((name) => name.trim()).filter(Boolean))];
  const distinctNames = [];
  for (const n of rawNames) {
    if (!distinctNames.some((existing) => namesCompatible(existing, n))) distinctNames.push(n);
  }
  if (distinctNames.length > 1) {
    add({
      id: 'personal:names',
      severity: 'watch',
      pressure: 1,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Distinct name or alias variations on the loaded reports',
      plain: `The loaded reports list distinct name forms: ${rawNames.join(' | ')}. Confirm each alias is yours so a bureau does not mix another person's file with yours.`,
      facts: stampFacts([['Names', rawNames.join(' | ')]]),
      law: LAW_ACCURACY,
      demand: 'Review this checklist and ask bureaus to remove any name or alias that is not yours.',
    });
  }

  // Deduplicate addresses by street/city/state/5-digit ZIP (ignoring ZIP+4 differences)
  const rawAddresses = [...new Set((file.personal?.addresses || []).map((item) => item.trim()).filter(Boolean))];
  const dedupMap = new Map();
  for (const addr of rawAddresses) {
    const key = normalizeAddressKey(addr);
    if (!dedupMap.has(key)) dedupMap.set(key, addr);
  }
  const uniqueAddresses = [...dedupMap.values()];
  if (uniqueAddresses.length > 3) {
    add({
      id: 'personal:addresses',
      severity: 'watch',
      pressure: 1,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Multiple addresses listed on the loaded reports',
      plain: `${uniqueAddresses.length} distinct addresses were read: ${uniqueAddresses.join(' | ')}. Confirm each one is yours before disputing accounts.`,
      facts: stampFacts([['Distinct addresses', uniqueAddresses.length], ['List', uniqueAddresses.join(' | ')]]),
      law: LAW_ACCURACY,
      demand: 'Confirm which addresses are yours; request removal of any unfamiliar or incorrect address.',
    });
  }

  // Cross-bureau identifier checks (DOB, masked SSN, employers)
  const reports = (file.reports || []).filter((r) => r.personal);
  const dobs = [...new Set(reports.map((r) => r.personal.dob).filter(Boolean))];
  const fullDobs = dobs.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const dobYears = [...new Set(dobs.map((d) => String(d).slice(0, 4)))];
  if (fullDobs.length > 1 || dobYears.length > 1) {
    add({
      id: 'personal:dob-mismatch',
      severity: 'correct',
      pressure: 4,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Date of birth differs across loaded reports',
      plain: `Loaded reports show different dates or years of birth: ${dobs.join(' | ')}. A wrong DOB is a strong mixed-file indicator.`,
      facts: stampFacts([['DOBs', dobs.join(' | ')]]),
      law: LAW_ACCURACY,
      demand: 'Verify your date of birth at each bureau and demand immediate correction of any mismatch.',
    });
  }
  const ssnLast4s = [...new Set(reports.map((r) => r.personal.ssn).filter(Boolean).map((s) => String(s).replace(/\D/g, '').slice(-4)).filter((s) => s.length === 4))];
  if (ssnLast4s.length > 1) {
    add({
      id: 'personal:ssn-mismatch',
      severity: 'correct',
      pressure: 5,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Masked SSN last 4 digits differ across loaded reports',
      plain: `Loaded reports show different SSN last-4 digits: ${ssnLast4s.join(' | ')}. Confirm immediately for mixed-file or identity-theft risk.`,
      facts: stampFacts([['SSN last 4', ssnLast4s.join(' | ')]]),
      law: LAW_ACCURACY,
      demand: 'Contact the bureau reporting the wrong SSN immediately to correct your identifier.',
    });
  }
}

function scanPublicRecords(file, add) {
  const reportDate = parseDate(file.reportDate);
  const records = file.publicRecords || [];
  const discharged = records.some((record) => record.type === 'bankruptcy' && /discharged/i.test(record.status || ''));

  // Check bankruptcy obsolescence (Ch 7 = 10 yrs, Ch 13 = 7 yrs, or past scheduledRemoval)
  for (const record of records) {
    if (record.type !== 'bankruptcy') continue;
    const filed = parseDate(record.filed);
    const removal = parseDate(record.scheduledRemoval);
    const maxYears = record.chapter === 13 ? 7 : 10;
    if (filed && reportDate) {
      const deadline = new Date(Date.UTC(filed.getUTCFullYear() + maxYears, filed.getUTCMonth(), filed.getUTCDate()));
      if (reportDate.getTime() > deadline.getTime()) {
        add({
          id: `bk-obsolete-${record.bureau}-${record.filed}`,
          severity: 'delete',
          pressure: 5,
          category: 'obsolete',
          title: 'Bankruptcy is past its reporting limit',
          plain: `${bureauName(record.bureau)} lists a${record.chapter ? ` Chapter ${record.chapter}` : ''} bankruptcy filed ${formatDate(record.filed)}, past the ${maxYears}-year limit (${formatDate(deadline.toISOString().slice(0, 10))}).`,
          facts: stampFacts([['Bureau', record.bureau], ['Chapter', record.chapter], ['Filed', record.filed], ['Report date', file.reportDate]]),
          law: LAW_BK_OBSOLETE,
          demand: 'Delete the obsolete bankruptcy public record immediately.',
        });
      }
    }
    if (removal && reportDate && reportDate.getTime() > removal.getTime() + 86400000 * 31) {
      add({
        id: `bk-past-removal-${record.bureau}-${record.scheduledRemoval}`,
        severity: 'delete',
        pressure: 5,
        category: 'obsolete',
        title: 'Bankruptcy is reporting past its scheduled removal date',
        plain: `${bureauName(record.bureau)} lists a bankruptcy scheduled for removal ${formatDate(record.scheduledRemoval)}, which has already passed.`,
        facts: stampFacts([['Bureau', record.bureau], ['Scheduled removal', record.scheduledRemoval], ['Report date', file.reportDate]]),
        law: LAW_BK_OBSOLETE,
        demand: 'Delete the obsolete bankruptcy public record immediately.',
      });
    }
  }

  if (!discharged) return;
  for (const tradeline of file.tradelines || []) {
    if ((tradeline.balance ?? 0) > 0 && tradeline.dischargedBankruptcy) {
      add({
        id: `${tradeline.id}:bk-balance`,
        tradelineId: tradeline.id,
        severity: 'delete',
        pressure: 5,
        category: 'status',
        title: 'Discharged bankruptcy still shows a balance',
        plain: `${labelOf(tradeline)} still shows ${money(tradeline.balance)} after a discharged bankruptcy on the file.`,
        facts: stampFacts([['Balance', tradeline.balance], ['Public record', 'bankruptcy discharged']]),
        law: LAW_ACCURACY,
        demand: 'Correct the balance to zero with the bankruptcy remark, or delete the tradeline.',
      });
    }
  }
}
