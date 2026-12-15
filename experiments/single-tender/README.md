# Full AI reading of one tender (28 Nov 2026)

Tender `ap:1010509` (vegetables for a temple). One ZIP with 7 files, 24 pages (Word page counts are as
LibreOffice lays them out), plus the website details. All text was sent, nothing cut. The app's own
extraction code, `gemini-3.8-flash` on Vertex, one call. The database was not changed.

## Cost
20,580 tokens in, 4,480 answer, 7,696 thinking (billed as output): about **₹5.80** (about 24 paise a page,
website text included). About double from 1 Jan 2027. Based on third-party price listings and ₹95 per dollar.
At the app's 32,768 output limit one call would be about ₹13; the app may try twice.

Relevance check, for comparison: about 0.45 to 0.48 paise per tender (see `../relevance/`).

## Checked by hand against the pages
The ten eligibility conditions it listed match the documents. The automatic quote check failed 3 quotes,
all from Telugu pages whose copied text is garbled; they matched the page pictures.

It **left out** important terms:
- Sealed-tender route: the form had to be obtained by **28 Nov 2026, 5 PM**; box open 30 Nov 11 AM to 2 PM
  (file `e procurement & sealed tender Veg remodify.doc`, an undated notice).
- Samples required; original EMD proof to be handed in before the technical bid opens.
- Second deposit of ₹2 lakh after approval, ₹5 lakh in total, returned after the contract with no interest.
  The answer showed only the ₹2 lakh, in Telugu, copying the source's odd `2,00,000,00`.
- ₹5 lakh forfeited for leaving mid-term; no transfer of the contract.
- Delivery daily by 5 AM with free transport; supplies for festivals; possible 3-month extension.
- Bad produce: bill cuts, cancellation, loss of deposit; if food poisoning follows, 5-year blacklist and a criminal case.

Cause of the omissions is not established. The answer has no field for contract terms or penalties, and the
Telugu text it received from the conditions file was garbled. One tender, one run.

`fetch.ts ap:1010509` downloads the files (not stored here); `run.ts` counts tokens, `--send` pays once.
