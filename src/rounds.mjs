/**
 * Two-round dispute tiering.
 *
 * Round 1 ("Dispute now"): real differences printed on the reports that a bureau
 * or furnisher is reasonably likely to accept and correct or delete.
 * Round 2 ("Later, weaker"): real but weaker items, phrased as verification
 * requests, held for after Round 1.
 * Items that exist only because the app misread a report are dropped.
 * Checklist prompts (confirm inquiries, confirm addresses) are neither round.
 */

import { bureauName, monthKeyOf, sortedHistory, severity } from './engine.mjs';
import { canonicalCreditor } from './audit.mjs';

const LAW_611 = '15 U.S.C. §1681i(a)(5)(A) — information that is inaccurate, incomplete, or cannot be verified must be deleted or modified.';

const BUREAUS = ['equifax', 'transunion', 'experian'];

function tl(file, id) {
  return (file.tradelines || []).find((item) => item.id === id) || null;
}

function bn(bureau) {
  return bureauName(bureau);
}

function moneyText(value) {
  if (value == null) return 'blank';
  return `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
}

// ---------- source lookup (page / line evidence) ----------

function pageStarts(text, bureau) {
  const starts = [];
  const lines = text.split('\n');
  if (bureau === 'experian') {
    // OCR text carries printed footers such as "13 of 31".
    lines.forEach((line, index) => {
      const m = /^\s*(\d{1,2})\s*of\s*\d{1,2}\b/.exec(line);
      if (m) starts.push({ line: index, page: Number(m[1]) });
    });
    return { lines, starts, footerAfter: true };
  }
  if (bureau === 'equifax') {
    // Equifax text carries printed footers such as "Page 6 of 24".
    lines.forEach((line, index) => {
      const m = /\bPage (\d{1,2}) of \d{1,2}\b/.exec(line);
      if (m) starts.push({ line: index, page: Number(m[1]) });
    });
    return { lines, starts, footerAfter: true };
  }
  lines.forEach((line, index) => {
    if (line.includes('')) starts.push({ line: index, page: starts.length + 2 });
  });
  return { lines, starts, footerAfter: false };
}

function pageForLine(info, lineIndex) {
  if (!info.starts.length) return null;
  if (info.footerAfter) {
    const next = info.starts.find((s) => s.line >= lineIndex);
    return next ? next.page : null;
  }
  let page = 1;
  for (const s of info.starts) {
    if (s.line <= lineIndex) page = s.page;
    else break;
  }
  return page;
}

function nameNeedles(tradeline) {
  const names = [tradeline.creditor, tradeline.originalCreditor].filter(Boolean).map((n) => String(n).toUpperCase().replace(/\s+/g, ' ').trim());
  const canon = canonicalCreditor(tradeline.creditor);
  const alias = {
    cfna: ['CFNA', 'CREDIT FIRST', 'BSRO'],
    'first premier': ['FIRST PREMIER', 'PREMIER BANKCARD'],
    'first savings': ['FIRST SAVINGS'],
    'family support': ['CHILD SUPPORT', 'FAMILY SUPPORT'],
    'self renttrack': ['SELF'],
    esusu: ['ESUSU'],
    'comenity gasbuddy': ['COMENITY'],
    'navy federal': ['NAVY FEDERAL'],
    'jefferson capital': ['JEFFERSON'],
    'capital one': ['CAPITAL ONE'],
    'cb indigo': ['INDIGO'],
    merrick: ['MERRICK'],
    onemain: ['ONEMAIN'],
  }[canon] || [];
  return [...new Set([...names, ...alias])].filter((n) => n.length >= 4);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function openedForms(opened) {
  if (!opened) return [];
  const [y, m, d] = opened.split('-');
  return [`${m}/${d}/${y}`, opened, `${MONTHS[Number(m) - 1]} ${d}, ${y}`, `${MONTHS[Number(m) - 1]} ${Number(d)}, ${y}`];
}

function moneyForms(value) {
  if (value == null) return [];
  const n = Number(value);
  return [`$${n.toLocaleString('en-US')}`, `$${n.toLocaleString('en-US', { minimumFractionDigits: 2 })}`];
}

function isAddressLine(line) {
  return /^\s*(address|contact info)\b/i.test(line) || /\b(PO BOX|P\.O\. BOX)\b/i.test(line) && !/account/i.test(line);
}

export function locateEvidence(file, tradeline) {
  if (!tradeline) return '';
  const report = (file.reports || []).find((r) => r.id === tradeline.reportId);
  const text = report?.sourceText;
  if (!text) return `${bn(tradeline.bureau)}`;
  const info = pageStarts(text, tradeline.bureau);
  const needles = nameNeedles(tradeline);
  const opened = openedForms(tradeline.dateOpened);
  const amounts = [...moneyForms(tradeline.balance), ...moneyForms(tradeline.highBalance)];
  const candidates = [];
  info.lines.forEach((line, index) => {
    const upper = line.toUpperCase().replace(/\s+/g, ' ');
    if (isAddressLine(line)) return;
    if (needles.some((n) => upper.includes(n))) candidates.push(index);
  });
  if (!candidates.length) return `${bn(tradeline.bureau)}`;
  // Score each candidate by what follows it: the opened date and a balance identify the right copy
  // when one creditor has several accounts (for example two Navy Federal loans).
  let chosen = candidates[0];
  let best = -1;
  for (const index of candidates) {
    const window = info.lines.slice(index, index + 16).join('\n');
    let score = 0;
    if (opened.length && opened.some((o) => window.includes(o))) score += 4;
    if (amounts.length && amounts.some((a) => window.includes(a))) score += 2;
    if (/account name|account number|^\s*[A-Z0-9\/&.,' -]+ - (Closed|Open)/i.test(info.lines[index]) || / - (Closed|Open)\s*$/.test(info.lines[index])) score += 1;
    if (score > best) {
      best = score;
      chosen = index;
    }
  }
  const page = pageForLine(info, chosen);
  return `${bn(tradeline.bureau)}${page ? ` p.${page}` : ''} line ${chosen + 1}`;
}

function evidenceFor(file, ids) {
  const parts = [];
  for (const id of ids || []) {
    const t = tl(file, id);
    if (!t) continue;
    const loc = locateEvidence(file, t);
    if (loc && !parts.includes(loc)) parts.push(loc);
  }
  return parts.join('; ');
}

// ---------- cross-bureau groups ----------

function groupKey(t) {
  const canon = canonicalCreditor(t.creditor);
  const orig = t.isCollection ? String(t.originalCreditor || '').toLowerCase() : '';
  return `${canon}|${orig}|${t.dateOpened || ''}`;
}

function matchedGroup(file, tradeline) {
  if (!tradeline) return [];
  const canon = canonicalCreditor(tradeline.creditor);
  return (file.tradelines || []).filter((t) => {
    if (canonicalCreditor(t.creditor) !== canon) return false;
    if (tradeline.isCollection && t.isCollection) {
      return String(t.originalCreditor || '').toLowerCase() === String(tradeline.originalCreditor || '').toLowerCase();
    }
    if (tradeline.dateOpened && t.dateOpened && tradeline.dateOpened !== t.dateOpened) {
      // child support open dates differ across bureaus; allow when account numbers share a tail or names are aliases
      return canon === 'family support';
    }
    return true;
  });
}

function sameMonth(a, b) {
  return a && b && String(a).slice(0, 7) === String(b).slice(0, 7);
}

function monthsApart(a, b) {
  const [ay, am] = String(a).split('-').map(Number);
  const [by, bm] = String(b).split('-').map(Number);
  return Math.abs((ay * 12 + am) - (by * 12 + bm));
}

function splitClauses(text) {
  return String(text || '').split(/;\s+(?=(?:possible payment history|payment history|balance|past due|closed limit|limit|high balance|opened|closed|DOFD|last payment|status|scheduled removal)\b)/).map((s) => s.trim().replace(/\.$/, '')).filter(Boolean);
}

function clauseField(clause) {
  const m = /^(possible payment history|payment history|balance|past due|closed limit|limit|high balance|opened|closed|DOFD|last payment|status|scheduled removal)\b/.exec(clause);
  return m ? m[1] : 'other';
}

// ---------- helpers for round 2 detectors ----------

function isDeferredStudent(t) {
  return /education|student/i.test(`${t.accountType || ''} ${t.remarks || ''}`) && /defer/i.test(`${t.remarks || ''} ${t.status || ''}`);
}

function negativeAccount(t) {
  return Boolean(t.isChargeOff || t.isCollection);
}

function latestReports(file) {
  const map = new Map();
  for (const t of file.tradelines || []) {
    const key = `${t.bureau}|${canonicalCreditor(t.creditor)}|${t.isCollection ? String(t.originalCreditor || '').toLowerCase() : ''}|${t.dateOpened || ''}|${t.accountNumber || ''}|${t.highBalance ?? ''}`;
    const cur = map.get(key);
    if (!cur || String(t.reportDate || '') >= String(cur.reportDate || '')) map.set(key, t);
  }
  return [...map.values()];
}

function mk(base) {
  return {
    confidence: base.round === 1 ? 'high' : 'verify',
    mail: base.round === 1,
    severity: base.severity || (base.round === 1 ? 'correct' : 'watch'),
    pressure: base.pressure ?? (base.round === 1 ? 4 : 2),
    ...base,
  };
}

export function assignRounds(findings, file) {
  const out = [];
  const push = (item) => {
    if (!item) return;
    if (out.some((existing) => existing.id === item.id)) return;
    out.push(item);
  };
  const coveredTradelines = new Set();

  for (const finding of findings) {
    const id = String(finding.id);

    // Checklists: not dispute items.
    if (id.startsWith('inquiry-checklist:')) {
      push({ ...finding, round: null, checklist: true, mail: false });
      continue;
    }

    // Cross-bureau groups: split into per-field items and tier them.
    if (/:cross-group-/.test(id) || /:cross-minor-/.test(id)) {
      const primary = tl(file, finding.tradelineId);
      const group = matchedGroup(file, primary);
      const ids = group.map((t) => t.id);
      const bureaus = [...new Set(group.map((t) => t.bureau))];
      const body = String(finding.plain || '').replace(/^[^:]*? do not match on [^:]*?: /, '').replace(/^[^:]*? show minor differences on [^:]*?: /, '');
      const clauses = splitClauses(body);
      const byField = new Map();
      for (const clause of clauses) {
        const field = clauseField(clause);
        if (!byField.has(field)) byField.set(field, []);
        byField.get(field).push(clause);
      }
      const name = primary?.creditor || 'this account';
      const derog = group.some(negativeAccount);
      for (const [field, list] of byField) {
        const detail = list.join('; ');
        const base = {
          tradelineId: finding.tradelineId,
          tradelineIds: ids,
          bureaus,
          category: 'cross',
          facts: `${finding.facts || ''}`,
          law: LAW_611,
        };
        if (field === 'possible payment history') {
          // OCR rows the parser could not align. Not reliable evidence; leave out.
          continue;
        }
        if (field === 'payment history') {
          push(mk({
            ...base,
            id: `${id}:r-history`,
            round: 1,
            severity: derog ? 'delete' : 'correct',
            rank: derog ? 90 : 60,
            title: `${name}: bureaus report different payment-history codes`,
            plain: `${detail}.`,
            reason: 'The same months are printed with different delinquency codes at different bureaus. At least one copy is wrong.',
            demand: derog
              ? 'Correct the payment history to the verified codes, or delete the account if it cannot be verified.'
              : 'Correct the payment history to the verified codes.',
          }));
          continue;
        }
        if (field === 'status' || field === 'balance') {
          // handled together below
          continue;
        }
        if (field === 'opened') {
          const dates = list.flatMap((c) => (c.match(/\d{4}-\d{2}-\d{2}/g) || []));
          const far = dates.length >= 2 && Math.max(...dates.map((d) => monthsApart(d, dates[0]))) >= 2;
          push(mk({
            ...base,
            id: `${id}:r-opened`,
            round: far ? 1 : 2,
            rank: far ? 55 : 30,
            title: `${name}: date opened differs across bureaus`,
            plain: `${detail}.`,
            reason: far
              ? 'The opening dates are months or years apart, so one bureau has the wrong date.'
              : 'The opening dates are close together; ask the bureau to verify the date.',
            demand: 'Correct the date opened to the verified date.',
          }));
          continue;
        }
        if (field === 'closed' || field === 'last payment') {
          const dates = list.flatMap((c) => (c.match(/\d{4}-\d{2}-\d{2}/g) || []));
          const crossMonth = dates.some((d) => dates.some((e) => !sameMonth(d, e)));
          push(mk({
            ...base,
            id: `${id}:r-${field.replace(' ', '-')}`,
            round: crossMonth ? 1 : 2,
            rank: crossMonth ? 50 : 25,
            title: `${name}: ${field === 'closed' ? 'date closed' : 'date of last payment'} differs across bureaus`,
            plain: `${detail}. Please verify which date is correct.`,
            reason: crossMonth
              ? 'The dates fall in different months.'
              : 'The dates are in the same month, often because one bureau reports month-level dates. Ask for verification.',
            demand: `Please verify and correct the ${field === 'closed' ? 'date closed' : 'date of last payment'}.`,
          }));
          continue;
        }
        if (field === 'closed limit') {
          push(mk({
            ...base,
            id: `${id}:r-closed-limit`,
            round: 2,
            rank: 20,
            title: `${name}: credit limit differs on a closed charge-off`,
            plain: `${detail}. Please verify the credit limit.`,
            reason: 'A closed, charged-off account may show a revoked limit as $0. Ask for verification only.',
            demand: 'Please verify the credit limit reported for this account.',
          }));
          continue;
        }
        // Other material fields: balance differences already covered by status/balance, limits, high balance, DOFD
        push(mk({
          ...base,
          id: `${id}:r-${field.replace(/s+/g, '-')}`,
          round: 1,
          rank: 70,
          title: `${name}: ${field} differs across bureaus`,
          plain: `${detail}.`,
          reason: 'The same account shows different values at different bureaus.',
          demand: 'Correct the field to the verified value, or delete the account if it cannot be verified.',
        }));
      }
      const statusBalance = [...(byField.get('status') || []), ...(byField.get('balance') || [])];
      if (statusBalance.length) {
        const detail = statusBalance.join('; ');
        const noStatus = /no status/i.test(detail);
        const esusu = group.some((t) => canonicalCreditor(t.creditor) === 'esusu');
        push(mk({
          id: `${id}:r-status`,
          tradelineId: finding.tradelineId,
          tradelineIds: ids,
          bureaus,
          category: 'cross',
          round: 1,
          rank: noStatus ? 100 : 65,
          severity: derog && !esusu ? 'delete' : 'correct',
          title: noStatus
            ? `${name}: one bureau shows no status and no balance while others report a charge-off`
            : esusu
              ? `${name}: Experian shows the account open while the other bureaus show it closed/transferred`
              : `${name}: status or balance differs across bureaus`,
          plain: esusu
            ? `${detail}. Equifax heads the account Closed with Activity Designator Transfer/Sold; TransUnion says Transferred and closed; Experian says Open.`
            : `${detail}.`,
          reason: noStatus
            ? 'Experian prints no status, no balance, and no payment history for an account the other two bureaus report as a charge-off with a balance owed.'
            : esusu
              ? 'The account was transferred and closed, but one bureau still shows it open and has not updated it since.'
              : 'The same account shows a different status or balance at different bureaus.',
          demand: noStatus
            ? 'Verify this account and report its correct status and balance, or delete it if it cannot be verified.'
            : esusu
              ? 'Correct the account to show it closed/transferred, consistent with the other bureaus. Do not delete the positive history.'
              : 'Correct the status or balance to the verified value, or delete the account if it cannot be verified.',
          facts: finding.facts || '',
          law: LAW_611,
        }));
      }
      continue;
    }

    // CFNA DOFD vs grid: other bureaus show the August 2022 late was followed by current months.
    if (/:dofd-reage$/.test(id)) {
      const t = tl(file, finding.tradelineId);
      push(mk({
        ...finding,
        round: 2,
        rank: 35,
        mail: false,
        confidence: 'verify',
        tradelineIds: [finding.tradelineId],
        bureaus: t ? [t.bureau] : [],
        title: `${t?.creditor || 'Account'}: first-delinquency date vs earlier late month`,
        plain: `${finding.plain} Other bureaus show current months after that earlier late, so the earlier late may have been cured. Please verify the date of first delinquency.`,
        reason: 'Possible, but the other bureaus show the earlier late followed by current months. Ask for verification.',
        demand: 'Please verify the date of first delinquency against the payment history.',
      }));
      continue;
    }

    if (/:sold-and-paid-conflict$/.test(id)) {
      const t = tl(file, finding.tradelineId);
      const group = matchedGroup(file, t);
      push(mk({
        ...finding,
        round: 2,
        rank: 40,
        tradelineIds: group.map((g) => g.id),
        bureaus: [...new Set(group.map((g) => g.bureau))],
        reason: 'The same account is described as sold/purchased by another lender and as paid in full. Confirm which is true, then ask for one consistent description.',
        demand: 'Please verify whether this account was paid in full and report one consistent status.',
      }));
      continue;
    }

    if (/:ladder-/.test(id)) {
      const t = tl(file, finding.tradelineId);
      push(mk({
        ...finding,
        round: 2,
        rank: 15,
        tradelineIds: [finding.tradelineId],
        bureaus: t ? [t.bureau] : [],
        plain: `${finding.plain} Please verify the payment history for these months.`,
        reason: 'A skipped delinquency step can be legitimate. Use only as support for a stronger item.',
        demand: 'Please verify the payment history for these months.',
      }));
      continue;
    }

    if (/:last-pay-late$|:last-pay-nd$|:last-pay-missing-cell$/.test(id)) {
      if (/:last-pay-nd$|:last-pay-missing-cell$/.test(id)) continue; // blank/unknown cells prove nothing
      const t = tl(file, finding.tradelineId);
      push(mk({
        ...finding,
        round: 2,
        rank: 18,
        tradelineIds: [finding.tradelineId],
        bureaus: t ? [t.bureau] : [],
        reason: 'A partial or late payment can post in a late month. Dispute only if your records show the payment brought the account current.',
        demand: 'Please verify the payment history for the month of the last payment.',
      }));
      continue;
    }

    if (/:major-delinq-lag$/.test(id)) {
      const t = tl(file, finding.tradelineId);
      push(mk({
        ...finding,
        round: 2,
        rank: 22,
        tradelineIds: [finding.tradelineId],
        bureaus: t ? [t.bureau] : [],
        reason: 'The major-delinquency date is much later than the first charge-off month on the grid. The DOFD itself is consistent, so ask for verification.',
        demand: 'Please verify the Date Major Delinquency 1st Reported.',
      }));
      continue;
    }

    if (/:stale-report$/.test(id)) {
      // Folded into the Esusu status item when that exists; otherwise a weak Round 2 item.
      const t = tl(file, finding.tradelineId);
      const group = matchedGroup(file, t);
      const conflict = group.some((g) => g.bureau !== t?.bureau && (g.isClosed || /transfer|sold|closed/i.test(`${g.status || ''} ${g.remarks || ''}`)));
      if (conflict) continue;
      push(mk({ ...finding, round: 2, rank: 10, tradelineIds: [finding.tradelineId], bureaus: t ? [t.bureau] : [], reason: 'A stale update date alone is weak.' }));
      continue;
    }

    if (/^personal:/.test(id)) {
      push(mk({
        ...finding,
        round: 2,
        rank: id === 'personal:names' ? 12 : 14,
        tradelineIds: [],
        bureaus: [...new Set((file.reports || []).map((r) => r.bureau))],
        reason: 'Confirm which names and addresses are yours. Ask to remove only the ones that are not yours.',
        demand: 'Please verify each name and address, and remove any that is not mine.',
      }));
      continue;
    }

    // Misreading-driven or noise findings never go into a round.
    if (/double-balance|lates-after-co-extra|repeated-co|collection-metro2|dofd-missing|removal-without-dofd|unknown-code/.test(id)) {
      continue;
    }

    // Everything else the existing scan produced: keep strong mailable items in Round 1, weak ones in Round 2.
    const t = tl(file, finding.tradelineId);
    const strong = finding.mail && finding.confidence !== 'verify';
    push(mk({
      ...finding,
      round: strong ? 1 : 2,
      rank: strong ? (finding.pressure || 4) * 15 : 20,
      mail: strong,
      tradelineIds: finding.tradelineId ? [finding.tradelineId] : [],
      bureaus: t ? [t.bureau] : [],
      reason: finding.lawPlain || finding.title,
    }));
  }

  addRoundTwoExtras(file, out, push, coveredTradelines);

  // Label repeated creditors with the account suffix or original creditor so items can be told apart.
  for (const item of out) {
    if (item.round !== 1 && item.round !== 2) continue;
    const ids = item.tradelineIds && item.tradelineIds.length ? item.tradelineIds : (item.tradelineId ? [item.tradelineId] : []);
    const accts = ids.map((id) => tl(file, id)).filter(Boolean);
    if (!accts.length) continue;
    const canon = canonicalCreditor(accts[0].creditor);
    const sameName = latestReports(file).filter((t) => canonicalCreditor(t.creditor) === canon);
    const distinct = new Set(sameName.map((t) => `${t.dateOpened || ''}|${t.isCollection ? t.originalCreditor || '' : ''}|${t.highBalance ?? ''}`));
    if (distinct.size < 2) continue;
    const a = accts[0];
    const label = a.isCollection && a.originalCreditor
      ? `original creditor ${a.originalCreditor}`
      : [a.accountNumber && !/^X+$/i.test(a.accountNumber) ? `account ${a.accountNumber}` : '', a.dateOpened ? `opened ${a.dateOpened}` : ''].filter(Boolean).join(', ');
    if (!label || item.title.includes(label)) continue;
    const name = a.creditor;
    item.title = item.title.startsWith(name) ? `${name} (${label})${item.title.slice(name.length)}` : `${item.title} (${name}, ${label})`;
  }

  // Evidence and ranking
  for (const item of out) {
    if (!item.facts) item.facts = item.plain || item.title;
    if (!item.evidence) item.evidence = evidenceFor(file, item.tradelineIds || (item.tradelineId ? [item.tradelineId] : []));
    if (item.round === 2 && item.law && item.law !== LAW_611) item.law = LAW_611;
    if (item.round === 2 && item.demand && !/verify|confirm/i.test(item.demand)) {
      item.demand = `Please verify: ${item.demand}`;
    }
  }
  const rounds = out.filter((f) => f.round === 1 || f.round === 2)
    .sort((a, b) => a.round - b.round || (b.rank || 0) - (a.rank || 0));
  let r1 = 0;
  let r2 = 0;
  for (const item of rounds) {
    if (item.round === 1) item.rankInRound = ++r1;
    else item.rankInRound = ++r2;
  }
  return [...rounds, ...out.filter((f) => f.round !== 1 && f.round !== 2)];
}

function addRoundTwoExtras(file, out, push) {
  const latest = latestReports(file);

  // Closed charge-off credit limit $0 vs a printed limit elsewhere (when not already listed)
  const groups = new Map();
  for (const t of latest) {
    const key = groupKey(t) + (canonicalCreditor(t.creditor) === 'family support' ? '' : '');
    if (!groups.has(canonicalCreditor(t.creditor) + '|' + (t.isCollection ? t.originalCreditor : '') + '|' + (canonicalCreditor(t.creditor) === 'family support' ? '' : t.dateOpened || ''))) {
      groups.set(canonicalCreditor(t.creditor) + '|' + (t.isCollection ? t.originalCreditor : '') + '|' + (canonicalCreditor(t.creditor) === 'family support' ? '' : t.dateOpened || ''), []);
    }
    groups.get(canonicalCreditor(t.creditor) + '|' + (t.isCollection ? t.originalCreditor : '') + '|' + (canonicalCreditor(t.creditor) === 'family support' ? '' : t.dateOpened || '')).push(t);
  }
  for (const group of groups.values()) {
    if (new Set(group.map((t) => t.bureau)).size < 2) continue;
    const withLimit = group.filter((t) => t.creditLimit != null);
    const zero = withLimit.find((t) => t.creditLimit === 0);
    const nonzero = withLimit.find((t) => t.creditLimit > 0);
    if (zero && nonzero && group.some((t) => t.isChargeOff || t.isClosed)) {
      const already = out.some((f) => /closed-limit/.test(f.id) && group.some((g) => g.id === f.tradelineId));
      if (!already) {
        push(mk({
          id: `${group[0].id}:r2-closed-limit`,
          tradelineId: group[0].id,
          tradelineIds: group.map((g) => g.id),
          bureaus: [...new Set(group.map((g) => g.bureau))],
          category: 'cross',
          round: 2,
          rank: 20,
          title: `${group[0].creditor}: credit limit differs on a closed charge-off`,
          plain: group.map((g) => `${bn(g.bureau)} limit ${g.creditLimit == null ? 'not printed' : moneyText(g.creditLimit)}`).join('; ') + '. Please verify the credit limit.',
          reason: 'A closed, charged-off account may show a revoked limit as $0. Ask for verification only.',
          demand: 'Please verify the credit limit reported for this account.',
          law: LAW_611,
        }));
      }
    }
    // Closed dates across bureaus in the same month, not already listed
    const closed = group.filter((t) => t.dateClosed && t.bureau !== 'experian');
    if (closed.length >= 2) {
      const diff = closed.some((a) => closed.some((b) => a.dateClosed !== b.dateClosed));
      const already = out.some((f) => /r-closed$/.test(f.id) && group.some((g) => g.id === f.tradelineId));
      if (diff && !already) {
        const crossMonth = closed.some((a) => closed.some((b) => !sameMonth(a.dateClosed, b.dateClosed)));
        push(mk({
          id: `${group[0].id}:r2-closed-date`,
          tradelineId: group[0].id,
          tradelineIds: group.map((g) => g.id),
          bureaus: [...new Set(group.map((g) => g.bureau))],
          category: 'cross',
          round: crossMonth ? 1 : 2,
          rank: crossMonth ? 50 : 24,
          title: `${group[0].creditor}: date closed differs across bureaus`,
          plain: closed.map((g) => `${bn(g.bureau)} closed ${g.dateClosed}`).join('; ') + '. Please verify which date is correct.',
          reason: crossMonth ? 'The closed dates fall in different months.' : 'The closed dates are in the same month. Ask for verification.',
          demand: 'Please verify and correct the date closed.',
          law: LAW_611,
        }));
      }
    }
  }

  // Debt-buyer / factoring coding: one item per collection debt, listing every bureau copy
  const debtBuyerSeen = new Set();
  for (const t of latest) {
    if (!t.isCollection) continue;
    const group = matchedGroup(file, t).filter((g) => g.isCollection);
    const coded = group.filter((g) => /factoring|debt buyer/i.test(`${g.status || ''} ${g.remarks || ''} ${g.accountType || ''}`));
    if (!coded.length) continue;
    const key = `${canonicalCreditor(t.creditor)}|${String(t.originalCreditor || '').toLowerCase()}`;
    if (debtBuyerSeen.has(key)) continue;
    debtBuyerSeen.add(key);
    const labels = coded.map((g) => `${bn(g.bureau)} "${g.accountType}"`).join('; ');
    push(mk({
      id: `${t.id}:r2-debt-buyer-coding`,
      tradelineId: t.id,
      tradelineIds: coded.map((g) => g.id),
      bureaus: [...new Set(coded.map((g) => g.bureau))],
      category: 'status',
      round: 2,
      rank: 8,
      title: `${t.creditor}${t.originalCreditor ? ` (original creditor ${t.originalCreditor})` : ''}: collection coded as debt buyer / factoring account`,
      plain: `${t.creditor} collection${t.originalCreditor ? ` for ${t.originalCreditor}` : ''} is coded: ${labels}. These are normal labels for purchased debt. Please verify the account type and original creditor are reported correctly.`,
      reason: 'Standard coding for purchased debt. Weak on its own; verification only.',
      demand: 'Please verify the account type and original creditor for this collection.',
      law: LAW_611,
    }));
  }

  for (const t of latest) {
    // Deferred student loan balance above high credit
    if (isDeferredStudent(t) && t.balance != null && t.highBalance != null && t.balance > t.highBalance) {
      push(mk({
        id: `${t.id}:r2-deferred-student`,
        tradelineId: t.id,
        tradelineIds: [t.id],
        bureaus: [t.bureau],
        category: 'math',
        round: 2,
        rank: 6,
        title: `${t.creditor}: deferred student loan balance is above high credit`,
        plain: `${t.creditor} (${bn(t.bureau)}, opened ${t.dateOpened || 'unknown'}) shows balance ${moneyText(t.balance)} and high credit ${moneyText(t.highBalance)} while payment is deferred. Interest during deferment can raise the balance. Please verify the balance against the servicer's statement.`,
        reason: 'Deferred student loans commonly grow with interest. Verification only.',
        demand: 'Please verify the balance reported for this deferred student loan.',
        law: LAW_611,
      }));
    }

    // Payment after closure on a closed account being paid down
    if (t.dateClosed && t.dateOfLastPayment && t.dateOfLastPayment > t.dateClosed && !negativeAccount(t)) {
      push(mk({
        id: `${t.id}:r2-paid-after-close`,
        tradelineId: t.id,
        tradelineIds: [t.id],
        bureaus: [t.bureau],
        category: 'dates',
        round: 2,
        rank: 5,
        title: `${t.creditor}: payment recorded after the closed date`,
        plain: `${t.creditor} (${bn(t.bureau)}) closed ${t.dateClosed} and lists a last payment on ${t.dateOfLastPayment}. Paying down a closed account is normal. Please verify the closed date and last payment date.`,
        reason: 'Payments after closure are normal on closed accounts being paid down. Verification only.',
        demand: 'Please verify the date closed and date of last payment.',
        law: LAW_611,
      }));
    }
  }

  // Repeated CO: one Round 2 item per derogatory account group
  const seenGroups = new Set();
  for (const t of latest) {
    if (!negativeAccount(t)) continue;
    const history = sortedHistory(t.paymentHistory).filter((row) => !row.uncertain);
    const coCount = history.filter((row) => row.code === 'CO').length;
    if (coCount < 6) continue;
    const key = canonicalCreditor(t.creditor) + '|' + (t.isCollection ? (t.originalCreditor || '') : '');
    if (seenGroups.has(key)) continue;
    seenGroups.add(key);
    const group = matchedGroup(file, t).filter((g) => negativeAccount(g));
    push(mk({
      id: `${t.id}:r2-repeated-co`,
      tradelineId: t.id,
      tradelineIds: group.map((g) => g.id),
      bureaus: [...new Set(group.map((g) => g.bureau))],
      category: 'reage',
      round: 2,
      rank: 9,
      title: `${t.creditor}: charge-off or collection repeated month after month`,
      plain: `${t.creditor} (${bn(t.bureau)}) shows the charge-off/collection code in ${coCount} months. Continuing to report an unpaid charge-off is normal. Please verify the date of first delinquency and the scheduled removal date have not moved later.`,
      reason: 'Repeated codes alone do not show re-aging. Verification only.',
      demand: 'Please verify the date of first delinquency and removal date for this account.',
      law: LAW_611,
    }));
  }
}
