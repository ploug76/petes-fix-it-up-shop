import assert from 'node:assert/strict';
import { scanFile } from '../src/audit.mjs';
import { parseEquifax } from '../src/parsers/equifax.mjs';
import { parseTransunion } from '../src/parsers/transunion.mjs';
import { parseExperian } from '../src/parsers/experian.mjs';

// 1. Equifax "Charge Account" must NOT be flagged as a Charge-Off
const eqChargeAcct = `
Report Date December 25, 2026
Prepared for
JANE DOE
Summary
Personal Information
JANE DOE
100 MAIN ST, ANYTOWN, NV 89000
Credit Accounts
ACME STORE CARD
Date Reported: 12/01/2026   Balance: $120
Account Number: *1234
Loan/Account Type: Charge Account | Status: Pays As Agreed
Date Opened: 01/15/2020   High Credit: $500   Credit Limit: $500
Amount Past Due: $0
`;
const parsedEq = parseEquifax(eqChargeAcct);
assert.equal(parsedEq.tradelines.length, 1);
assert.equal(parsedEq.tradelines[0].isChargeOff, false, 'Charge Account must not be isChargeOff');
const eqFindings = scanFile({ reportDate: '2026-12-25', reports: [{ id: 'r1', bureau: 'equifax', reportDate: '2026-12-25', personal: parsedEq.personal }], tradelines: parsedEq.tradelines, inquiries: [], personal: parsedEq.personal, publicRecords: [] });
assert.equal(eqFindings.filter((f) => f.mail).length, 0, 'Current Charge Account should produce 0 mailable findings');

// 2. Deferred student loan with accrued interest > high credit must NOT produce a mailable dispute
const studentFindings = scanFile({
  reportDate: '2026-12-25',
  reports: [{ id: 'r1', bureau: 'equifax', reportDate: '2026-12-25' }],
  tradelines: [{
    id: 'sl1', bureau: 'equifax', reportId: 'r1', reportDate: '2026-12-25',
    creditor: 'DEPT OF ED/SERVICER', accountNumber: '*9999', accountType: 'Education',
    status: 'Pays As Agreed', dateOpened: '2019-05-01', balance: 5800, highBalance: 4500, pastDue: 0,
    paymentHistory: [], remarks: 'Student Loan - Payment Deferred', isCollection: false, isChargeOff: false,
  }],
  inquiries: [], personal: { names: [], addresses: [] }, publicRecords: [],
});
assert.equal(studentFindings.filter((f) => f.mail).length, 0, 'Deferred student loan should have 0 mailable findings');

// 3. Medical debt checks (paid medical & < $500 medical)
const medFindings = scanFile({
  reportDate: '2026-12-25',
  reports: [{ id: 'r1', bureau: 'equifax', reportDate: '2026-12-25' }],
  tradelines: [
    {
      id: 'm1', bureau: 'equifax', reportId: 'r1', reportDate: '2026-12-25',
      creditor: 'ABC COLLECTIONS', originalCreditor: 'CITY HOSPITAL MEDICAL',
      accountNumber: '*1111', accountType: 'Collection', status: 'Paid Collection',
      dateOpened: '2024-01-01', dofd: '2023-06-01', balance: 0, pastDue: 0,
      paymentHistory: [], remarks: '', isCollection: true, isChargeOff: false,
    },
    {
      id: 'm2', bureau: 'equifax', reportId: 'r1', reportDate: '2026-12-25',
      creditor: 'XYZ RECOVERY', originalCreditor: 'VALLEY DENTAL CLINIC',
      accountNumber: '*2222', accountType: 'Collection', status: 'Collection',
      dateOpened: '2024-01-01', dofd: '2023-06-01', balance: 320, pastDue: 320,
      paymentHistory: [], remarks: '', isCollection: true, isChargeOff: false,
    },
  ],
  inquiries: [], personal: { names: [], addresses: [] }, publicRecords: [],
});
assert.ok(medFindings.some((f) => f.id.includes('medical-paid')), 'Should flag paid medical collection');
assert.ok(medFindings.some((f) => f.id.includes('medical-under-500')), 'Should flag <$500 medical collection');

// 4. Obsolete Chapter 7 bankruptcy (> 10 years)
const bkFindings = scanFile({
  reportDate: '2026-12-25',
  reports: [{ id: 'r1', bureau: 'equifax', reportDate: '2026-12-25' }],
  tradelines: [], inquiries: [], personal: { names: [], addresses: [] },
  publicRecords: [{ bureau: 'equifax', type: 'bankruptcy', chapter: 7, filed: '2015-03-01', status: 'discharged' }],
});
assert.ok(bkFindings.some((f) => f.id.includes('bk-obsolete')), 'Should flag >10yr Chapter 7 bankruptcy');

// 5. Sold + Paid in Full contradiction
const soldPaidFindings = scanFile({
  reportDate: '2026-12-25',
  reports: [{ id: 'r1', bureau: 'transunion', reportDate: '2026-12-25' }],
  tradelines: [{
    id: 'sp1', bureau: 'transunion', reportId: 'r1', reportDate: '2026-12-25',
    creditor: 'SAMPLE CARD', accountNumber: '1234****', accountType: 'Credit Card',
    status: 'Sold; was Charged-off', balance: 0, pastDue: 0, paymentHistory: [],
    remarks: 'PURCHASED BY ANOTHER LENDER; PAID IN FULL/WAS A CHARGE OFF',
    isCollection: false, isChargeOff: true, isClosed: true,
  }],
  inquiries: [], personal: { names: [], addresses: [] }, publicRecords: [],
});
assert.ok(soldPaidFindings.some((f) => f.id.includes('sold-and-paid-conflict')), 'Should flag sold + paid in full conflict');

// 6. Cross-bureau NO STATUS + blank balance vs Charge-Off $700
const noStatusFindings = scanFile({
  reportDate: '2026-12-25',
  reports: [
    { id: 'r1', bureau: 'equifax', reportDate: '2026-12-25' },
    { id: 'r2', bureau: 'experian', reportDate: '2026-12-25' },
  ],
  tradelines: [
    {
      id: 'ns1', bureau: 'equifax', reportId: 'r1', reportDate: '2026-12-25',
      creditor: 'FIRST SAVINGS BANK', accountNumber: '*5555', accountType: 'Credit Card',
      status: 'Charge Off', dateOpened: '2021-08-03', dofd: '2022-09-01', balance: 700, pastDue: 700,
      paymentHistory: [], remarks: '', isCollection: false, isChargeOff: true, isClosed: true,
    },
    {
      id: 'ns2', bureau: 'experian', reportId: 'r2', reportDate: '2026-12-25',
      creditor: 'CCS/FIRST SAVINGS BANK', accountNumber: '5555XXXX', accountType: '',
      status: 'NO STATUS', dateOpened: '2021-08-03', balance: null, pastDue: null,
      paymentHistory: [], remarks: '', isCollection: false, isChargeOff: false, isClosed: true,
    },
  ],
  inquiries: [], personal: { names: [], addresses: [] }, publicRecords: [],
});
assert.ok(noStatusFindings.some((f) => f.category === 'cross' && f.mail && /NO STATUS/.test(f.plain)), 'Should flag NO STATUS vs Charge Off');

// 7. TransUnion splitNameAndAccount & latest historical high balance with interleaved credit limit
const tuSample = `
Your TransUnion Credit Report
Date Created: 12/25/2026
Personal Credit Report for:
JANE DOE
Accounts
Account Name Account Number
CREDIT FIRST 23171****
Date Opened Responsibility Account Type
06/10/2022 Individual Account Revolving Account
Loan Type Balance Date Updated
Credit Card $500 12/20/2026
High balance of $281 from 06/2026 to 06/2026; $296 Credit limit of $300 from 06/2026 to 12/2026 from 07/2026 to 07/2026; $333 from 08/2026 to 12/2026
Pay Status
Paid or Paying as Agreed
`;
const parsedTu = parseTransunion(tuSample);
assert.equal(parsedTu.tradelines[0].creditor, 'CREDIT FIRST');
assert.equal(parsedTu.tradelines[0].accountNumber, '23171****');
assert.equal(parsedTu.tradelines[0].highBalance, 333);
assert.equal(parsedTu.tradelines[0].creditLimit, 300);

// 8. Experian NO STATUS preservation & open balance extraction
const exSample = `
Experian data 12/25/2026
Prepared For JANE DOE Date generated: Dec 25, 2026
Open accounts
SAMPLE BANK $450
potentially negative Balance updated Dec 19, 2026
Account name SAMPLE BANK Balance $450
Account number 1234XXXXXX Balance updated Dec 19, 2026
Account type Credit card Credit limit $500
Date opened Jan 01, 2024
Open/closed Open
Status Open/Never late.
Status updated Dec 2026
Account name CCS/FIRST SAVINGS BANK Balance -
Account number 543360XXXXXX Balance updated -
Date opened Aug 03, 2021
Open/closed Closed
Status NO STATUS Your statement -
`;
const parsedEx = parseExperian(exSample);
assert.equal(parsedEx.tradelines.length, 2);
assert.equal(parsedEx.tradelines[0].balance, 450);
assert.equal(parsedEx.tradelines[1].status, 'NO STATUS');
assert.equal(parsedEx.tradelines[1].balance, null);

console.log('ALL 8 SYNTHETIC REGRESSION TESTS PASSED');
