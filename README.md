# Pete's Fix It Up Shop

Offline credit-report accuracy checker. Drop AnnualCreditReport Equifax or TransUnion PDFs, or an Experian printable PDF, into the local app. The shop reads the file in the browser, compares older and newer reports, and drafts dispute letters. Everything stays on this device. No uploads. No analytics.

## Use it

- Live app: https://ploug76.github.io/petes-fix-it-up-shop/
- Or open `index.html` / `Petes-Fix-It-Up-Shop.html` in a desktop browser.

## Develop

```
npm install
npm test
npm run build
```

`npm run build` writes the standalone offline HTML files. PDF.js and the Experian OCR engine are bundled so a disk copy does not fetch a CDN.

## Practice data

Use **Open practice file** on the Intake tab first. That file is made-up. Letters are drafts — check every date against your report. Not legal advice.

Built for Peter.
