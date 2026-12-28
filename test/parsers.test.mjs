import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAnyReport, mergeParsedReports, emptyBay } from '../src/parse.mjs';
import { parseReport } from '../src/engine.mjs';
import { scanFile } from '../src/audit.mjs';
import { practiceFile, LABELED_TEMPLATE } from '../src/practice.mjs';

const equifax = readFileSync(new URL('./fixtures/equifax-sample.txt', import.meta.url), 'utf8');
const transunion = readFileSync(new URL('./fixtures/transunion-sample.txt', import.meta.url), 'utf8');
const experian = readFileSync(new URL('./fixtures/experian-ocr-sample.txt', import.meta.url), 'utf8');

test('labeled CREDITOR blocks still parse', () => {
  const text = `REPORT DATE: 11/01/2026
CONSUMER: Practice
CREDITOR: Northwind Card
BUREAU: Equifax
ACCOUNT: ****4412
STATUS: Charge-off
OPENED: 04/02/2018
DOFD: 06/01/2024
DOLA: 08/12/2024
BALANCE: 4200
HISTORY: 2024-06:60, 2024-07:90, 2024-08:CO
`;
  const parsed = parseReport(text);
  assert.equal(parsed.tradelines.length, 1);
  assert.equal(parsed.tradelines[0].creditor, 'Northwind Card');
  assert.equal(parsed.tradelines[0].dofd, '2024-06-01');
  assert.equal(parsed.tradelines[0].dateOfLastActivity, '2024-08-12');
});

test('practice file and labeled template stay available', () => {
  const file = practiceFile();
  assert.ok(file.tradelines.length >= 5);
  assert.match(LABELED_TEMPLATE, /CREDITOR:/);
  const findings = scanFile(file);
  assert.ok(findings.length > 0);
});

test('Equifax disclosure fixture yields accounts, DOFD, DOLA, and collections', () => {
  const parsed = parseAnyReport(equifax);
  assert.equal(parsed.bureau, 'equifax');
  assert.equal(parsed.reportDate, '2026-03-15');
  assert.equal(parsed.tradelines.length, 2);
  const card = parsed.tradelines.find((item) => item.accountNumber.includes('4412'));
  const coll = parsed.tradelines.find((item) => item.isCollection);
  assert.equal(card.creditor, 'NORTHWIND CARD');
  assert.equal(card.dofd, '2024-06-01');
  assert.equal(card.dateOfLastActivity, '2024-08-12');
  assert.equal(card.balance, 4200);
  assert.ok(card.paymentHistory.some((row) => row.ym === '2024-08' && row.code === 'CO'));
  assert.equal(coll.originalCreditor, 'NORTHWIND CARD');
  assert.equal(coll.balance, 4500);
});

test('TransUnion disclosure fixture yields accounts and collections', () => {
  const parsed = parseAnyReport(transunion);
  assert.equal(parsed.bureau, 'transunion');
  assert.equal(parsed.reportDate, '2026-03-15');
  assert.equal(parsed.tradelines.length, 2);
  const card = parsed.tradelines.find((item) => /4412/.test(item.accountNumber));
  const coll = parsed.tradelines.find((item) => item.isCollection);
  assert.equal(card.creditor, 'NORTHWIND CARD');
  assert.equal(card.balance, 3100);
  assert.equal(card.dateOfLastPayment, '2022-10-20');
  assert.ok(coll);
  assert.equal(coll.originalCreditor, 'NORTHWIND CARD');
  assert.match(coll.accountType + coll.status, /factoring|collection/i);
});

test('Experian OCR-style fixture yields accounts, collections, and inquiry removal', () => {
  const parsed = parseAnyReport(experian);
  assert.equal(parsed.bureau, 'experian');
  assert.equal(parsed.reportDate, '2026-03-15');
  assert.equal(parsed.tradelines.length, 2);
  const card = parsed.tradelines[0];
  const coll = parsed.tradelines.find((item) => item.isCollection);
  assert.equal(card.creditor, 'NORTHWIND CARD');
  assert.equal(card.balance, 3100);
  assert.equal(card.dateOpened, '2018-04-02');
  assert.ok(coll);
  assert.equal(coll.originalCreditor, 'NORTHWIND CARD');
  assert.equal(parsed.inquiries[0].onRecordUntil, '2025-02-01');
});

test('multi-month merge keeps each report date', () => {
  const older = parseAnyReport(equifax.replace(/March 15, 2026/g, 'January 10, 2026').replace(/03\/15\/2026/g, '01/10/2026').replace(/03\/01\/2026/g, '01/01/2026'));
  const newer = parseAnyReport(equifax.replace('Date of 1st Delinquency: 06/01/2024', 'Date of 1st Delinquency: 09/01/2024'));
  let bay = mergeParsedReports(emptyBay(), older, 'add');
  bay = mergeParsedReports(bay, newer, 'add');
  assert.equal(bay.reports.length, 2);
  assert.notEqual(bay.reports[0].reportDate, bay.reports[1].reportDate);
  const findings = scanFile(bay);
  assert.ok(findings.some((item) => /moved forward|DOFD/i.test(item.title + item.plain)));
});

test('cross-bureau and four core checks run on combined synthetic reports', () => {
  let bay = emptyBay();
  for (const text of [equifax, transunion, experian]) {
    bay = mergeParsedReports(bay, parseAnyReport(text), 'add');
  }
  const findings = scanFile(bay);
  assert.ok(findings.some((item) => item.category === 'cross' || /Bureaus disagree/i.test(item.title)));
  assert.ok(findings.some((item) => item.category === 'obsolete' || item.category === 'reage' || item.category === 'duplicate'));
  assert.ok(findings.every((item) => item.facts));
});
