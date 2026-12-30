import assert from 'node:assert/strict';
import { scanFile } from '../src/audit.mjs';
import { roundLetter } from '../src/letters.mjs';
import { parseEquifax } from '../src/parsers/equifax.mjs';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed += 1; }

const base = { accountType: 'Credit Card', responsibility: 'Individual', pastDue: 0, remarks: '', paymentHistory: [], isCollection: false, isChargeOff: false, isClosed: false };
function t(o) { return { ...base, reportDate: '2026-12-25', ...o }; }
function fileOf(tradelines, reports, personal = { names: [], addresses: [] }) {
  return { consumerName: 'JANE DOE', reportDate: '2026-12-25', reports, tradelines, inquiries: [], personal, publicRecords: [] };
}
const three = [
  { id: 'r1', bureau: 'equifax', reportDate: '2026-12-25' },
  { id: 'r2', bureau: 'transunion', reportDate: '2026-12-25' },
  { id: 'r3', bureau: 'experian', reportDate: '2026-12-25' },
];

// 1. Cross-bureau payment-history difference on a charge-off is Round 1.
const hist = fileOf([
  t({ id: 'h1', bureau: 'equifax', reportId: 'r1', creditor: 'MERRICK BANK', accountNumber: '*1111', status: 'Charge Off', dateOpened: '2020-08-09', balance: 900, isChargeOff: true, isClosed: true,
    paymentHistory: [{ ym: '2022-08', code: '30' }, { ym: '2022-09', code: '60' }, { ym: '2022-10', code: 'CO' }] }),
  t({ id: 'h2', bureau: 'experian', reportId: 'r3', creditor: 'MERRICK BANK CORP', accountNumber: '1111XXXX', status: 'Account charged off.', dateOpened: '2020-08-09', balance: 900, isChargeOff: true, isClosed: true,
    paymentHistory: [{ ym: '2022-08', code: 'OK' }, { ym: '2022-09', code: '30' }, { ym: '2022-10', code: 'CO' }] }),
], three);
const histScan = scanFile(hist);
const histR1 = histScan.filter((f) => f.round === 1);
ok(histR1.some((f) => /payment-history/.test(f.title)), 'history difference should be Round 1');
ok(!histScan.some((f) => f.round === 2 && /payment-history/.test(f.title)), 'history difference should not be Round 2');

// 2. Same-month closed-date and last-payment differences are Round 2, not Round 1.
const dates = fileOf([
  t({ id: 'd1', bureau: 'equifax', reportId: 'r1', creditor: 'NAVY FEDERAL CREDIT UNION', accountNumber: '*2222', status: 'Pays As Agreed', dateOpened: '2023-12-11', dateClosed: '2024-03-01', dateOfLastPayment: '2024-03-01', balance: 0, isClosed: true }),
  t({ id: 'd2', bureau: 'transunion', reportId: 'r2', creditor: 'NAVY FEDERAL CR UN', accountNumber: '2222****', status: 'Paid, Closed; was Paid as agreed', dateOpened: '2023-12-11', dateClosed: '2024-03-26', dateOfLastPayment: '2024-03-26', balance: 0, isClosed: true }),
], three);
const dateScan = scanFile(dates);
ok(!dateScan.some((f) => f.round === 1), 'same-month date differences must not be Round 1');
const dateR2 = dateScan.filter((f) => f.round === 2 && /date (closed|of last payment)/.test(f.title));
ok(dateR2.length >= 1, 'same-month date differences should be held in Round 2');
ok(dateR2.every((f) => /verify/i.test(f.demand || '')), 'Round 2 items are phrased as verification requests');

// 3. Closed dates in different months are Round 1.
const farClosed = fileOf([
  t({ id: 'c1', bureau: 'equifax', reportId: 'r1', creditor: 'NAVY FEDERAL CREDIT UNION', accountNumber: '*2222', status: 'Pays As Agreed', dateOpened: '2023-12-11', dateClosed: '2024-03-01', balance: 0, isClosed: true }),
  t({ id: 'c2', bureau: 'transunion', reportId: 'r2', creditor: 'NAVY FEDERAL CR UN', accountNumber: '2222****', status: 'Paid, Closed; was Paid as agreed', dateOpened: '2023-12-11', dateClosed: '2024-07-15', balance: 0, isClosed: true }),
], three);
ok(scanFile(farClosed).some((f) => f.round === 1 && /date closed/.test(f.title)), 'closed dates months apart should be Round 1');

// 4. Opening dates years apart are Round 1, and the closed-date clause is kept separate.
const opened = fileOf([
  t({ id: 'o1', bureau: 'equifax', reportId: 'r1', creditor: 'MO CHILD SUPPORT ENFORCEME', accountNumber: '*3333', accountType: 'Family Support', status: 'Pays As Agreed', dateOpened: '2013-06-07', dateClosed: '2024-02-29', balance: 0, isClosed: true }),
  t({ id: 'o2', bureau: 'transunion', reportId: 'r2', creditor: 'FAMILY SUPPORT DIVISION', accountNumber: '3333****', accountType: 'FAMILY SUPPORT', status: 'Paid, Closed; was Paid as agreed', dateOpened: '2007-08-17', dateClosed: '2024-02-05', balance: 0, isClosed: true }),
], three);
const openedScan = scanFile(opened);
const openedR1 = openedScan.find((f) => f.round === 1 && /date opened/.test(f.title));
ok(openedR1, 'opening dates years apart should be Round 1');
ok(!/closed/.test(openedR1.plain), 'Round 1 opened item should not carry the same-month closed-date difference');
ok(openedScan.some((f) => f.round === 2 && /date closed/.test(f.title)), 'same-month closed difference stays in Round 2');

// 5. Experian NO STATUS / blank balance vs charge-off is Round 1 and ranked first.
const noStatus = fileOf([
  t({ id: 'n1', bureau: 'equifax', reportId: 'r1', creditor: 'FIRST SAVINGS BANK', accountNumber: '*5555', status: 'Charge Off', dateOpened: '2021-08-03', balance: 700, isChargeOff: true, isClosed: true }),
  t({ id: 'n2', bureau: 'experian', reportId: 'r3', creditor: 'CCS/FIRST SAVINGS BANK', accountNumber: '5555XXXX', accountType: '', status: 'NO STATUS', dateOpened: '2021-08-03', balance: null, isClosed: true }),
], three);
const nsScan = scanFile(noStatus);
ok(nsScan.some((f) => f.round === 1 && /no status/i.test(f.title)), 'NO STATUS vs charge-off should be Round 1');

// 6. Deferred student loan balance above high credit is Round 2 only.
const student = fileOf([
  t({ id: 's1', bureau: 'equifax', reportId: 'r1', creditor: 'DEPT OF ED/SERVICER', accountNumber: '*9999', accountType: 'Education Loan', status: 'Pays As Agreed', dateOpened: '2019-05-01', balance: 5800, highBalance: 4500, remarks: 'Student Loan - Payment Deferred' }),
], [three[0]]);
const stScan = scanFile(student);
ok(!stScan.some((f) => f.round === 1), 'deferred student loan must not be Round 1');
ok(stScan.some((f) => f.round === 2 && /deferred student loan/.test(f.title)), 'deferred student loan is held in Round 2');

// 7. Misreads stay out of both rounds: Charge Account is not a charge-off; "Never late" is not late.
const misread = fileOf([
  t({ id: 'x1', bureau: 'equifax', reportId: 'r1', creditor: 'ACME STORE CARD', accountNumber: '*4444', accountType: 'Charge Account', status: 'Pays As Agreed', dateOpened: '2020-01-15', balance: 120 }),
  t({ id: 'x2', bureau: 'experian', reportId: 'r3', creditor: 'ACME STORE CARD', accountNumber: '4444XXXX', accountType: 'Charge card', status: 'Open/Never late.', dateOpened: '2020-01-15', balance: 120 }),
], three);
const mrScan = scanFile(misread);
ok(!mrScan.some((f) => (f.round === 1 || f.round === 2) && /charge.?off|late/i.test(`${f.title} ${f.plain}`)), 'Charge Account / Never late misreads must not appear in either round');

// 8. Uncertain OCR history cells never create a Round 1 history dispute.
const uncertain = fileOf([
  t({ id: 'u1', bureau: 'equifax', reportId: 'r1', creditor: 'CAPITAL ONE', accountNumber: '*6666', status: 'Pays As Agreed', dateOpened: '2024-06-30', balance: 100,
    paymentHistory: [{ ym: '2026-06', code: '30' }, { ym: '2026-07', code: '30' }] }),
  t({ id: 'u2', bureau: 'experian', reportId: 'r3', creditor: 'CAPITAL ONE', accountNumber: '6666XXXX', status: 'Open.', dateOpened: '2024-06-30', balance: 100, historyUncertain: true,
    paymentHistory: [{ ym: '2026-06', code: 'OK', uncertain: true }, { ym: '2026-07', code: '30', uncertain: true }] }),
], three);
ok(!scanFile(uncertain).some((f) => f.round === 1 && /payment-history/.test(f.title)), 'uncertain OCR history must not be a Round 1 dispute');

// 10. Equifax page header is not read as a creditor name.
const eqHeader = `
Report Date December 25, 2026
Prepared for
JANE DOE
Credit Accounts
SAMPLE BANK
Confirmation # 1234567890
Date: 12/25/2026
Account Number: *7777
Loan/Account Type: Credit Card | Status: Pays As Agreed
Date Opened: 01/15/2020   High Credit: $500   Credit Limit: $500
`;
const eqParsed = parseEquifax(eqHeader);
ok(eqParsed.tradelines.every((x) => !/Confirmation/i.test(x.creditor)), 'page header must not become the creditor name');

// 11. Letters: Round 1 asks to correct or delete; Round 2 asks to verify; each lists only its round.
const mixedFile = fileOf([...dates.tradelines, ...noStatus.tradelines], three);
const mixed = scanFile(mixedFile);
const r1Letter = roundLetter(mixedFile, 'experian', mixed, 1, 'December 30, 2026');
const r2Letter = roundLetter(mixedFile, 'transunion', mixed, 2, 'December 30, 2026');
ok(/correct/i.test(r1Letter) && /delete/i.test(r1Letter), 'Round 1 letter asks to correct or delete');
ok(!/date closed differs/i.test(r1Letter), 'Round 1 letter excludes Round 2 items');
ok(/verify/i.test(r2Letter) && /Round 2/.test(r2Letter), 'Round 2 letter is a verification request');
ok(!/NO STATUS/.test(r2Letter), 'Round 2 letter excludes Round 1 items');

// 12. Ranking: rounds are ordered strongest first and numbered within the round.
const ranked = mixed.filter((f) => f.round === 1);
ok(ranked.every((f, i) => f.rankInRound === i + 1), 'Round 1 items are numbered in rank order');
ok(mixed.findIndex((f) => f.round === 2) === -1 || mixed.findIndex((f) => f.round === 2) >= ranked.length, 'Round 2 follows Round 1');

console.log(`ALL ROUND-TIERING TESTS PASSED (${passed} checks)`);
