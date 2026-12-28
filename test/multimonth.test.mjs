import test from 'node:test';
import assert from 'node:assert/strict';
import { scanFile } from '../src/audit.mjs';

function card(overrides) {
  return {
    id: overrides.id,
    bureau: 'equifax',
    creditor: 'Northwind Card',
    accountNumber: '****4412',
    accountType: 'Credit card',
    status: 'Charge-off',
    dateOpened: '2018-04-02',
    dateClosed: '2023-09-15',
    dateReported: overrides.reportDate,
    dateOfLastPayment: '2022-10-20',
    dateOfLastActivity: '2023-09-15',
    dofd: '2022-11-01',
    chargeOffDate: '2023-09-15',
    balance: 3100,
    pastDue: 3100,
    highBalance: 3000,
    creditLimit: 2500,
    paymentHistory: [{ ym: '2022-10', code: 'OK' }, { ym: '2022-11', code: '30' }, { ym: '2023-09', code: 'CO' }],
    remarks: '',
    originalCreditor: '',
    isCollection: false,
    isChargeOff: true,
    dischargedBankruptcy: false,
    reportId: overrides.reportId,
    reportDate: overrides.reportDate,
    ...overrides,
  };
}

test('detects DOFD moving forward between older and newer reports', () => {
  const file = {
    reportDate: '2026-06-01',
    reports: [
      { id: 'old', bureau: 'equifax', reportDate: '2025-01-01' },
      { id: 'new', bureau: 'equifax', reportDate: '2026-06-01' },
    ],
    tradelines: [
      card({ id: 'old-card', reportId: 'old', reportDate: '2025-01-01', dofd: '2022-11-01' }),
      card({ id: 'new-card', reportId: 'new', reportDate: '2026-06-01', dofd: '2023-04-01' }),
    ],
    inquiries: [],
  };
  const findings = scanFile(file);
  const hit = findings.find((item) => /moved forward/i.test(item.title));
  assert.ok(hit);
  assert.match(hit.plain, /2025-01-01/);
  assert.match(hit.plain, /2026-06-01/);
  assert.match(hit.facts, /2022-11-01/);
  assert.match(hit.facts, /2023-04-01/);
});

test('detects payment-history back-fill from OK to late', () => {
  const file = {
    reportDate: '2026-06-01',
    reports: [
      { id: 'old', bureau: 'equifax', reportDate: '2025-01-01' },
      { id: 'new', bureau: 'equifax', reportDate: '2026-06-01' },
    ],
    tradelines: [
      card({ id: 'old-card', reportId: 'old', reportDate: '2025-01-01', paymentHistory: [{ ym: '2024-05', code: 'OK' }] }),
      card({ id: 'new-card', reportId: 'new', reportDate: '2026-06-01', paymentHistory: [{ ym: '2024-05', code: '60' }] }),
    ],
    inquiries: [],
  };
  const findings = scanFile(file);
  assert.ok(findings.some((item) => /back-filled/i.test(item.title)));
});

test('detects a zombie collection that reappears on a newer report', () => {
  const file = {
    reportDate: '2026-06-01',
    reports: [
      { id: 'old', bureau: 'equifax', reportDate: '2025-01-01' },
      { id: 'new', bureau: 'equifax', reportDate: '2026-06-01' },
    ],
    tradelines: [
      card({ id: 'old-card', reportId: 'old', reportDate: '2025-01-01' }),
      card({
        id: 'new-coll',
        reportId: 'new',
        reportDate: '2026-06-01',
        creditor: 'Sample Collect LLC',
        accountNumber: '****7781',
        isCollection: true,
        isChargeOff: false,
        status: 'Collection',
        originalCreditor: 'Northwind Card',
        dateOpened: '2026-02-01',
        dofd: '2026-02-01',
      }),
    ],
    inquiries: [],
  };
  const findings = scanFile(file);
  assert.ok(findings.some((item) => /reappeared/i.test(item.title)));
});

test('flags obsolete debt from DOFD plus 7 years and 180 days', () => {
  const file = {
    reportDate: '2026-11-01',
    reports: [{ id: 'one', bureau: 'experian', reportDate: '2026-11-01' }],
    tradelines: [
      card({
        id: 'old-med',
        bureau: 'experian',
        reportId: 'one',
        reportDate: '2026-11-01',
        creditor: 'Harbor Clinic',
        accountNumber: 'MED-1008',
        isCollection: true,
        isChargeOff: false,
        status: 'Collection',
        dofd: '2016-01-15',
        dateOpened: '2016-03-01',
      }),
    ],
    inquiries: [],
  };
  const findings = scanFile(file);
  assert.ok(findings.some((item) => item.category === 'obsolete'));
});
