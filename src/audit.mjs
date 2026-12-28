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

const LAW_DOFD = '15 U.S.C. §1681s-2(a)(5) — the furnisher must report the date of first delinquency used for the obsolescence clock.';
const LAW_OBSOLETE = '15 U.S.C. §1681c(a)(4) and §1681c(c) — a collection or charge-off may not be reported for more than seven years after the 180-day period that starts on the date of first delinquency.';
const LAW_ACCURACY = '15 U.S.C. §1681e(b) — a bureau must follow reasonable procedures to assure maximum possible accuracy.';
const LAW_REINSERT = '15 U.S.C. §1681i(a)(5)(B) — a deleted item may not be reinserted unless the furnisher certifies it is complete and accurate, and the consumer is notified.';
const LAW_FDCPA = '15 U.S.C. §1692e(8) — a collector may not communicate credit information known or which should be known to be false, including failing to communicate that a disputed debt is disputed.';
const LAW_FURNISH = '15 U.S.C. §1681s-2(a)(1)(A) — a furnisher may not report information it knows or should know is inaccurate.';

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

  return findings.sort((a, b) => b.pressure - a.pressure || String(a.severity).localeCompare(String(b.severity)));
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
  const lastPayment = parseDate(tradeline.dateOfLastPayment);
  const dola = parseDate(tradeline.dateOfLastActivity);
  const dofd = parseDate(tradeline.dofd);
  const chargeOff = parseDate(tradeline.chargeOffDate);
  const removal = parseDate(tradeline.scheduledRemoval);
  const history = sortedHistory(tradeline.paymentHistory);
  const negative = tradeline.isChargeOff || tradeline.isCollection || /charge|collect|past due|delinq/i.test(`${tradeline.status} ${tradeline.accountType}`);
  const paidOrClosed = /paid|settled|closed|sold|transfer/i.test(`${tradeline.status} ${tradeline.remarks}`) || Boolean(closed);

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

  if (paidOrClosed && ((tradeline.pastDue ?? 0) > 0 || /delinq|past due/i.test(tradeline.status)) && (tradeline.balance ?? 0) === 0) {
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

  if (tradeline.isCollection) {
    if (/^(open|revolving)$/i.test(tradeline.status) || /revolving|factoring/i.test(tradeline.accountType) || /^1\s*month$/i.test(tradeline.terms)) {
      add({
        id: `${id}:collection-metro2`,
        tradelineId: id,
        severity: 'correct',
        pressure: 4,
        category: 'status',
        title: 'Collection is coded like an open revolving or factoring account',
        plain: `${name} is a collection, but the file shows status “${tradeline.status || 'blank'}”, type “${tradeline.accountType || 'blank'}”, terms “${tradeline.terms || 'blank'}”.`,
        facts: stampFacts([['Status', tradeline.status], ['Account type', tradeline.accountType], ['Terms', tradeline.terms], ['Original creditor', tradeline.originalCreditor]]),
        law: `${LAW_FDCPA} Metro 2 collection accounts are not open revolving credit.`,
        demand: 'Correct the Metro 2 status, portfolio type, and terms to a collection, or delete the tradeline.',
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
        title: 'Collection delinquency date is on or after the collector open date',
        plain: `${name} starts the clock at ${formatDate(tradeline.dofd)}, on or after the collection opened ${formatDate(tradeline.dateOpened)}. A collector cannot restart the seven-year clock from its own open or assigned date.`,
        facts: stampFacts([['DOFD', tradeline.dofd], ['Collection opened', tradeline.dateOpened]]),
        law: `${LAW_DOFD} ${LAW_OBSOLETE}`,
        demand: 'Delete the collection unless the original creditor’s first-delinquency date is reported.',
      });
    }
  }

  const newest = history.filter((row) => row.code && row.code !== 'ND').at(-1);
  if (/current|pays as agreed|paid as agreed/i.test(tradeline.status) && history.some((row) => (severity(row.code) ?? 0) >= 1) && newest && (severity(newest.code) ?? 0) >= 1) {
    add({
      id: `${id}:current-with-lates`,
      tradelineId: id,
      severity: 'delete',
      pressure: 4,
      category: 'status',
      title: 'Current status disagrees with late payment history',
      plain: `${name} is “${tradeline.status}”, but the newest coded month ${newest.ym} is ${newest.code}.`,
      facts: stampFacts([['Status', tradeline.status], ['Newest history', `${newest.ym}:${newest.code}`]]),
      law: LAW_ACCURACY,
      demand: 'Correct the status or the payment history so they describe the same account.',
    });
  }
  if ((tradeline.isChargeOff || /charge/i.test(tradeline.status)) && history.length >= 3 && history.every((row) => row.code === 'OK' || row.code === 'ND')) {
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
      demand: 'Delete the tradeline unless the furnisher produces a history that actually shows the charge-off.',
    });
  }

  if (chargeOff || tradeline.isChargeOff) {
    const after = history.filter((row) => chargeOff && row.ym > monthKeyOf(chargeOff) && ((severity(row.code) ?? 0) >= 1));
    const freshCo = history.filter((row, index) => row.code === 'CO' && index > 0 && history[index - 1].code === 'CO');
    if (after.length) {
      add({
        id: `${id}:lates-after-co-extra`,
        tradelineId: id,
        severity: 'delete',
        pressure: 4,
        category: 'reage',
        title: 'New lates appear after charge-off',
        plain: `${name} was charged off ${formatDate(tradeline.chargeOffDate)} and later months still show ${after.map((row) => `${row.ym}:${row.code}`).join(', ')}.`,
        facts: stampFacts([['Charge-off', tradeline.chargeOffDate], ['Later codes', after.map((row) => `${row.ym}:${row.code}`).join(', ')]]),
        law: `${LAW_DOFD} Repeated post-charge-off delinquency codes can keep a score suppressed after the account should stop aging.`,
        demand: 'Delete the post-charge-off late codes. If the furnisher cannot, delete the tradeline.',
      });
    } else if (freshCo.length >= 6 && !chargeOff) {
      add({
        id: `${id}:repeated-co`,
        tradelineId: id,
        severity: 'correct',
        pressure: 3,
        category: 'reage',
        confidence: 'verify',
        mail: false,
        title: 'Charge-off is repeated month after month',
        plain: `${name} repeats CO for ${freshCo.length + 1} months. Confirm whether each month is a true Metro 2 update or a recycled charge-off used to keep the score down.`,
        facts: stampFacts([['CO months', history.filter((row) => row.code === 'CO').map((row) => row.ym).join(', ')]]),
        law: LAW_ACCURACY,
        demand: 'Do not mail this alone. Use it with a date or status contradiction.',
      });
    }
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
  } else if (removal && !dofd && negative) {
    add({
      id: `${id}:removal-without-dofd`,
      tradelineId: id,
      severity: 'watch',
      pressure: 2,
      category: 'obsolete',
      confidence: 'verify',
      mail: false,
      title: 'Scheduled removal is printed without a first-delinquency date',
      plain: `${name} shows a scheduled removal of ${formatDate(tradeline.scheduledRemoval)} and no DOFD. Check the original delinquency date before treating the removal month as proof.`,
      facts: stampFacts([['Scheduled removal', tradeline.scheduledRemoval], ['DOFD', 'not reported']]),
      law: LAW_DOFD,
      demand: 'Do not mail this alone.',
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
}

function sameBureauAccount(left, right) {
  if (!left || !right) return false;
  const leftName = normalizeName(left.creditor);
  const rightName = normalizeName(right.creditor);
  if (!leftName || !rightName) return false;
  const namesClose = leftName === rightName || leftName.includes(rightName) || rightName.includes(leftName);
  if (!namesClose) return false;
  const leftTail = last4(left.accountNumber);
  const rightTail = last4(right.accountNumber);
  if (leftTail && rightTail && leftTail === rightTail) return true;
  return Boolean(left.dateOpened && right.dateOpened && left.dateOpened === right.dateOpened);
}

function sameDebt(left, right) {
  if (!left || !right) return false;
  const leftTail = last4(left.accountNumber);
  const rightTail = last4(right.accountNumber);
  const leftName = normalizeName(left.creditor);
  const rightName = normalizeName(right.creditor);
  if (leftTail && rightTail && leftTail === rightTail && leftName && rightName && (leftName === rightName || leftName.includes(rightName) || rightName.includes(leftName))) {
    return true;
  }
  if (leftName && rightName && (leftName === rightName || leftName.includes(rightName) || rightName.includes(leftName))) {
    if (left.dateOpened && right.dateOpened && left.dateOpened === right.dateOpened) return true;
    if (!leftTail || !rightTail) return Boolean(left.dateOpened && left.dateOpened === right.dateOpened);
  }
  const leftOrig = normalizeName(left.originalCreditor);
  const rightOrig = normalizeName(right.originalCreditor);
  if (left.isCollection && right.isCollection && leftOrig && leftOrig === rightOrig && leftOrig.length > 3) return true;
  if (left.isCollection && rightOrig && normalizeName(left.originalCreditor) === rightName) return true;
  if (right.isCollection && leftOrig && normalizeName(right.originalCreditor) === leftName) return true;
  return false;
}

function latestByBureau(tradelines) {
  const map = new Map();
  for (const tradeline of tradelines) {
    const key = `${tradeline.bureau}|${normalizeName(tradeline.creditor)}|${last4(tradeline.accountNumber) || tradeline.dateOpened || tradeline.id}`;
    const current = map.get(key);
    if (!current || String(tradeline.reportDate || '') >= String(current.reportDate || '')) map.set(key, tradeline);
  }
  return [...map.values()];
}

function scanCrossBureau(file, add) {
  const latest = latestByBureau(file.tradelines || []);
  for (let i = 0; i < latest.length; i += 1) {
    for (let j = i + 1; j < latest.length; j += 1) {
      const left = latest[i];
      const right = latest[j];
      if (left.bureau === right.bureau) continue;
      if (!sameBureauAccount(left, right)) continue;
      const clashes = [];
      const compare = (label, a, b, moneyField = false) => {
        if (a == null || b == null || a === '' || b === '') return;
        if (moneyField) {
          const gap = Math.abs(a - b);
          const scale = Math.max(Math.abs(a), Math.abs(b), 1);
          if (gap > Math.max(50, scale * 0.05)) clashes.push(`${label} ${money(a)} versus ${money(b)}`);
        } else if (String(a) !== String(b)) {
          clashes.push(`${label} ${a} versus ${b}`);
        }
      };
      compare('balance', left.balance, right.balance, true);
      compare('past due', left.pastDue, right.pastDue, true);
      compare('limit', left.creditLimit, right.creditLimit, true);
      compare('high balance', left.highBalance, right.highBalance, true);
      compare('opened', left.dateOpened, right.dateOpened);
      compare('closed', left.dateClosed, right.dateClosed);
      compare('DOFD', left.dofd, right.dofd);
      if (left.bureau === 'equifax' && right.bureau === 'equifax') {
        compare('DOLA', left.dateOfLastActivity, right.dateOfLastActivity);
      }
      compare('last payment', left.dateOfLastPayment, right.dateOfLastPayment);
      compare('scheduled removal', left.scheduledRemoval, right.scheduledRemoval);
      if (left.status && right.status && normalizeName(left.status) !== normalizeName(right.status)
        && statusBucket(left.status) !== 'unknown' && statusBucket(right.status) !== 'unknown'
        && statusBucket(left.status) !== statusBucket(right.status)) {
        clashes.push(`status “${left.status}” versus “${right.status}”`);
      }
      const historyClash = historyConflicts(left.paymentHistory, right.paymentHistory);
      if (historyClash.length) clashes.push(`payment history ${historyClash.slice(0, 6).join(', ')}`);
      if (!clashes.length) continue;
      for (const side of [left, right]) {
        const other = side.id === left.id ? right : left;
        add({
          id: `${side.id}:cross3-${left.id}-${right.id}`,
          tradelineId: side.id,
          severity: 'delete',
          pressure: 5,
          category: 'cross',
          title: 'Bureaus disagree on the same account',
          plain: `${bureauName(side.bureau)} and ${bureauName(other.bureau)} do not match on ${side.creditor}: ${clashes.join('; ')}.`,
          facts: `Matched ${left.creditor} / ${right.creditor}. ${clashes.join('; ')}.`,
          law: `${LAW_ACCURACY} 15 U.S.C. §1681i(a)(5)(A)`,
          demand: "Delete this bureau's tradeline unless it is corrected to one set of facts that also matches the payment grid.",
        });
      }
    }
  }
}

function statusBucket(status) {
  const text = String(status ?? '').toLowerCase();
  if (/charge/.test(text)) return 'chargeoff';
  if (/collect/.test(text)) return 'collection';
  if (/current|agreed|open/.test(text) && !/closed/.test(text)) return 'current';
  if (/paid|closed|settled/.test(text)) return 'closed';
  if (/late|past due|delinq/.test(text)) return 'late';
  return 'unknown';
}

function historyConflicts(left = [], right = []) {
  const a = new Map(sortedHistory(left).map((row) => [row.ym, row.code]));
  const b = new Map(sortedHistory(right).map((row) => [row.ym, row.code]));
  const clashes = [];
  for (const [ym, code] of a) {
    if (!b.has(ym)) continue;
    const other = b.get(ym);
    if (!code || !other || code === 'ND' || other === 'ND') continue;
    if (code !== other) clashes.push(`${ym} ${code} vs ${other}`);
  }
  return clashes;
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
      for (const field of [
        ['dofd', 'DOFD'],
        ['dateOfLastActivity', 'DOLA'],
        ['dateOpened', 'Date opened'],
        ['dateOfLastPayment', 'Date of last payment'],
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
            demand: 'Delete or correct the newer date. A later delinquency or activity date can re-age the item.',
          });
        }
      }
      const flips = [];
      const oldHist = new Map(sortedHistory(older.paymentHistory).map((row) => [row.ym, row.code]));
      for (const row of sortedHistory(newer.paymentHistory)) {
        const previous = oldHist.get(row.ym);
        if (!previous || previous === 'ND' || row.code === 'ND') continue;
        if ((previous === 'OK' || previous === 'PP') && (severity(row.code) ?? 0) >= 1) {
          flips.push(`${row.ym} ${previous}→${row.code}`);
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
            severity: 'delete',
            pressure: 5,
            category: 'duplicate',
            title: 'Collection reappeared on a newer report',
            plain: `${labelOf(item)} is on the ${newerDate} report and was not on the ${olderDate} report from the same bureau.`,
            facts: stampFacts([['Older report', olderDate], ['Newer report', newerDate], ['Collector', item.creditor], ['Original creditor', item.originalCreditor], ['Opened', item.dateOpened]]),
            law: LAW_REINSERT,
            demand: 'Delete the reinserted collection unless the bureau can show the required reinsertion notice and certification.',
          });
        }
      }
    }
  }
}

function scanPersonal(file, add) {
  const names = [...new Set((file.personal?.names || []).map((name) => name.trim()).filter(Boolean))];
  const addresses = [...new Set((file.personal?.addresses || []).map((item) => item.trim()).filter(Boolean))];
  if (names.length > 1) {
    add({
      id: 'personal:names',
      severity: 'watch',
      pressure: 1,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Name variations across the loaded reports',
      plain: `The loaded reports show more than one name form: ${names.join(' | ')}. Clean mixed-file risk before a bureau auto-verifies the wrong person.`,
      facts: stampFacts([['Names', names.join(' | ')]]),
      law: LAW_ACCURACY,
      demand: 'Do not mail this alone. Use it as a mixed-file checklist.',
    });
  }
  if (addresses.length > 3) {
    add({
      id: 'personal:addresses',
      severity: 'watch',
      pressure: 1,
      category: 'personal',
      confidence: 'verify',
      mail: false,
      title: 'Several addresses are on the loaded reports',
      plain: `${addresses.length} address lines were read. Confirm which ones are yours before disputing accounts.`,
      facts: stampFacts([['Address count', addresses.length]]),
      law: LAW_ACCURACY,
      demand: 'Do not mail this alone.',
    });
  }
}

function scanPublicRecords(file, add) {
  const discharged = (file.publicRecords || []).some((record) => record.type === 'bankruptcy' && /discharged/i.test(record.status || ''));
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
