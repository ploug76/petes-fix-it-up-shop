export const LABELED_TEMPLATE = `REPORT DATE: 11/01/2026
CONSUMER:

CREDITOR:
BUREAU: Equifax
ACCOUNT:
TYPE:
STATUS:
OPENED:
CLOSED:
REPORTED:
LAST PAYMENT:
DOLA:
DOFD:
CHARGE OFF:
BALANCE:
PAST DUE:
HIGH:
LIMIT:
MONTHLY:
ORIGINAL CREDITOR:
COLLECTION: no
BANKRUPTCY: no
REMARKS:
HISTORY: 2024-09:CO, 2024-08:90, 2024-07:60, 2024-06:30

---

INQUIRY:
BUREAU: Equifax
DATE:
KIND: hard
`;

export function practiceFile() {
  return {
    consumerName: 'PRACTICE FILE — not a real report',
    reportDate: '2026-11-01',
    rawText: '',
    mailings: [],
    reports: [
      { id: 'rpt-practice', bureau: 'mixed', reportDate: '2026-11-01', kind: 'practice', fileName: 'practice', personal: { names: ['PRACTICE FILE'], addresses: [] }, publicRecords: [] },
    ],
    personal: { names: ['PRACTICE FILE'], addresses: [] },
    publicRecords: [],
    inquiries: [{ id: 'inq-practice-old', bureau: 'experian', name: 'Sample Auto Mall', date: '2023-02-01', kind: 'hard', reportDate: '2026-11-01' }],
    tradelines: [
      {
        id: 'tl-north-eq', bureau: 'equifax', reportId: 'rpt-practice', reportDate: '2026-11-01', creditor: 'Northwind Card', accountNumber: '****4412', accountType: 'Credit card', status: 'Charge-off',
        dateOpened: '2018-04-02', dateClosed: '2023-09-15', dateReported: '2026-10-01', dateOfLastPayment: '2024-08-12', dateOfLastActivity: '2024-08-12', dofd: '2024-06-01', chargeOffDate: '2023-09-15',
        balance: 4200, pastDue: 5000, highBalance: 3000, creditLimit: 2500, monthlyPayment: 0, chargeOffAmount: 3100,
        paymentHistory: [{ ym: '2022-10', code: 'OK' }, { ym: '2022-11', code: '30' }, { ym: '2022-12', code: '60' }, { ym: '2023-01', code: '90' }, { ym: '2023-08', code: 'CO' }, { ym: '2023-09', code: 'CO' }, { ym: '2024-06', code: '60' }, { ym: '2024-07', code: '90' }, { ym: '2024-08', code: 'CO' }],
        remarks: 'Charged off', originalCreditor: '', isCollection: false, isChargeOff: true, dischargedBankruptcy: false,
      },
      {
        id: 'tl-north-ex', bureau: 'experian', reportId: 'rpt-practice', reportDate: '2026-11-01', creditor: 'Northwind Card', accountNumber: 'XXXX-XXXX-XXXX-4412', accountType: 'Credit card', status: 'Charge-off',
        dateOpened: '2018-04-02', dateClosed: '2023-09-15', dateReported: '2026-09-15', dateOfLastPayment: '2022-10-20', dateOfLastActivity: '2023-09-15', dofd: '2022-11-01', chargeOffDate: '2023-09-15',
        balance: 3100, pastDue: 3100, highBalance: 3000, creditLimit: 2500, monthlyPayment: 0, chargeOffAmount: 3100,
        paymentHistory: [{ ym: '2022-10', code: 'OK' }, { ym: '2022-11', code: '30' }, { ym: '2022-12', code: '60' }, { ym: '2023-01', code: '90' }, { ym: '2023-09', code: 'CO' }],
        remarks: '', originalCreditor: '', isCollection: false, isChargeOff: true, dischargedBankruptcy: false,
      },
      {
        id: 'tl-north-tu', bureau: 'transunion', reportId: 'rpt-practice', reportDate: '2026-11-01', creditor: 'Northwind Card', accountNumber: '4412', accountType: 'Revolving', status: 'Pays as agreed',
        dateOpened: '2018-04-02', dateClosed: null, dateReported: '2026-10-20', dateOfLastPayment: '2026-09-01', dateOfLastActivity: '2026-10-20', dofd: null, chargeOffDate: null,
        balance: 4200, pastDue: 4200, highBalance: 4200, creditLimit: 2500, monthlyPayment: 0, chargeOffAmount: null,
        paymentHistory: [{ ym: '2026-07', code: '30' }, { ym: '2026-08', code: '90' }, { ym: '2026-09', code: 'OK' }],
        remarks: '', originalCreditor: '', isCollection: false, isChargeOff: false, dischargedBankruptcy: false,
      },
      {
        id: 'tl-collect', bureau: 'equifax', reportId: 'rpt-practice', reportDate: '2026-11-01', creditor: 'Sample Collection LLC', accountNumber: 'SC-7781', accountType: 'Collection', status: 'Collection',
        dateOpened: '2025-01-10', dateClosed: null, dateReported: '2026-10-01', dateOfLastPayment: null, dateOfLastActivity: '2026-10-01', dofd: '2025-01-10', chargeOffDate: null,
        balance: 4500, pastDue: 4500, highBalance: 4500, creditLimit: null, monthlyPayment: null, chargeOffAmount: null,
        paymentHistory: [{ ym: '2025-01', code: 'CO' }], remarks: 'Placed for collection', originalCreditor: 'Northwind Card', isCollection: true, isChargeOff: false, dischargedBankruptcy: false, terms: '1 Month',
      },
      {
        id: 'tl-old-med', bureau: 'experian', reportId: 'rpt-practice', reportDate: '2026-11-01', creditor: 'Harbor Clinic', accountNumber: 'MED-1008', accountType: 'Collection', status: 'Collection',
        dateOpened: '2016-03-01', dateClosed: null, dateReported: '2026-08-01', dateOfLastPayment: '2015-12-01', dateOfLastActivity: '2016-06-01', dofd: '2016-01-15', chargeOffDate: '2016-06-01',
        balance: 640, pastDue: 640, highBalance: 640, creditLimit: null, monthlyPayment: null, chargeOffAmount: 640,
        paymentHistory: [{ ym: '2016-01', code: '30' }, { ym: '2016-02', code: '60' }, { ym: '2016-06', code: 'CO' }],
        remarks: '', originalCreditor: 'Harbor Clinic', isCollection: true, isChargeOff: false, dischargedBankruptcy: false,
      },
    ],
  };
}
