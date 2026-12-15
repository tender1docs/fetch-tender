# God's Plan: tender monitor audit and production plan

Written 8 Dec 2026, after a full read of the code plus read-only measurements on the live database
(MongoDB Atlas, the one the running worker uses). **No code was changed for this audit.**

Priority order (as asked): **1. speed → 2. AI summaries → 3. token saving → 4. cost → 5. engineering and production.**

---

## 0. TL;DR (read only this if short on time)

1. **Most of the fetch time goes to the 12 NIC "GePNIC" portals.** They are read one department at a time at
   1 request per second, **one site after another**. The other 6 sites together take **under 2 minutes**.
2. **Today, 74 minutes after the run started, 9 of 18 sites still had nothing.** 7 portals (kl, la, pb, uk,
   wb, cppp, central) **have never been fetched even once**. The old plan called them "empty"; they are just
   never reached.
3. **About 24 minutes of crawling were thrown away today** because the worker was restarted mid-crawl (gem 9 min,
   UP 12 min, JK 2 min). A GePNIC crawl has no save points, so a restart starts it again from zero.
4. **Your dev machine runs against the production database.** Every code restart in development kills real crawls.
5. **Google Drive login is dead** (`invalid_grant`). Documents can't be saved, **and every backup today failed (4 of 4)**.
   The likely cause: Google sign-ins made by an app in "Testing" mode stop working after 7 days.
6. **The app does a lot of pointless re-work.** 1,252 of 1,431 recorded "changes" are only a deadline move, and 147 are
   Karnataka values wobbling by 1–2 paisa. Each one throws away the tender page and files and downloads them again.
7. **The biggest speed win is running sites side by side**, without adding any load to any portal.
   The full cycle then takes as long as the slowest portal (estimated 15–25 min) instead of all of them added up (65+ min).
8. **AI:** each tender reading costs about **₹4.7** (measured: 35k tokens in, 6k out). Each batch of passages is
   labelled **3 times with identical settings** (temperature 0, fixed seed). The 3 votes agree 97% of the time, so
   about two thirds of the labelling spend buys little. Section 4 has the fix and the quality check that comes first.
9. **What's healthy:** 238/238 tests pass, the type check is clean, and the code is careful: circuit breakers, idempotent
   notifications, a worker lock, backups with a restore test, and timestamps protected. This is a strong base; the
   problems are in operations and throughput, not in correctness.

**"Instant" fetching, honestly:** at 1 request/second per portal, Uttar Pradesh alone needs 428 department requests,
plus pages, roughly 10+ minutes. No code can make that instant without asking the government servers for more
(Phase 8, needs your OK). What we *can* make instant: the dashboard (it already reads from the database), and
**no wasted or lost work**. The whole day's cycle can drop from "never finishes" to roughly 20 minutes.

---

## 1. What I measured (live database, read-only)

| Fact | Value |
|---|---|
| Database round trip from this machine to Atlas | **~46 ms** per query |
| Tenders stored | 24,859 (ka 8,232 · tn 6,697 · tg 3,868 · ap 2,418 · br 1,523 · cg 794 · gem 630 · as 427 · goa 270) |
| Sites with **zero** successful list fetches ever | **7**: kl, la, pb, uk, wb, cppp, central (still queued). up, jk, gem: failed or interrupted |
| Listing time, fast sites | ap 12s · cg 11s · tg 11s · br 10s · ka 43s |
| Listing time, GePNIC | goa 128s · as 147s · tn 381s · up 743s before a restart killed it, then 32+ min on the retry with no progress shown |
| Today's job queue | 9 sites still waiting 74 min after the start; UP has been running alone for 32+ min |
| Crawl time lost to restarts today | ~1,421 s (**~24 min**): "interrupted by a restart" ×3 |
| Backups in the last 48 h | **4 of 4 failed** (Drive `invalid_grant`) |
| Drive circuit breaker | open (7 failures), so documents and backups are paused |
| Matched tenders whose files never arrived | gem 114 · ka 5 · tg 4 · ap 3 |
| Change records | 1,431 in total. **closingAt only: 1,252** · **ka estimatedValueRaw ±1–2 paisa: 147** |
| AI tender reading (Vertex, 17 runs) | avg **35,440 input + 6,245 output tokens** ≈ **₹4.7 per tender** at the configured prices |
| AI headline sorting | ~51 input tokens per tender (13,985 tokens / 272 tenders): very cheap |
| Passage labels saved | 217, of which **7 "unsure" (3.2%)**: the 3 votes disagreed only 3.2% of the time |
| Dashboard "all tenders" list query | 87 ms, **reads 18,645 records to show 25** |
| Dashboard text search | 56 ms, reads 15,446 records (grows with every tender added) |
| Tests / type check | **238/238 pass**, type check clean |
| Settings | AI budget ₹500/month; sorting OFF, reading OFF; `CAPTCHA_AUTO_SOLVE` off, so GePNIC files are not downloaded automatically |

---

## 2. Corrections to the old plan (`~/.opencode/plan/tender-speed-plan.md`)

| Old plan said | Reality now | What to do |
|---|---|---|
| Phase 2: "8 of 12 GePNIC portals hold zero tenders, skip them" | **Wrong premise.** 7 were never fetched at all; Assam (427) and Goa (270) have tenders as soon as they're fetched. | **Drop Phase 2.** Skipping them would hide real tenders. |
| Phase 0: fix Drive | Still true and **worse**: backups now fail too. | Do it first (Phase 0 below). |
| Phase 1: parallel sites | Still the biggest win. | Keep; I add save points first so parallel crawls aren't lost on restart. |
| Phase 3: deadline-only changes shouldn't re-download | Still true: 1,252 records. **Plus** 147 paisa-noise records on Karnataka. | Keep, and add the paisa fix. |
| Phase 4: parallel AI reading | Still valid, after the token fixes. | Keep, in the AI phase. |
| Phase 5: higher rate / bigger pages | Unchanged. Needs your approval. | Phase 8. |
| "Empty departments" | `get-org-list-active` already returns only departments with open tenders (TN: 247 departments, 381 requests), so there are no empty departments to skip. | Nothing to gain here. |

---

## 3. Findings: SPEED (priority 1)

**S1. Sites run strictly one after another.** `apps/worker/src/main.ts` loop → `runNextJob` (`jobs.ts`) takes one job,
awaits the whole pipeline, then takes the next. All 18 sites share the cron `0 6 * * *`, so they queue.
One slow portal (UP, gem) blocks everything behind it, which is why 7 portals have never been reached.

**S2. GePNIC crawl = 1 request per department plus 1 per extra page, at 1/s, per portal.** `packages/connectors/src/gepnic/index.ts`
`list()` loops departments, then `departmentTenders()` pages 50 at a time. Requests ≈ departments + tenders/50.
That's the floor at 1 req/s. Different portals are different servers, so running *portals* side by side
adds zero load on any one server.

**S3. No save points.** The GePNIC list is kept in memory until every department is read
(`found` map), then saved once. A restart, crash or one failed department loses everything (UP: 12 min gone,
then started over). By design, one failed department fails the whole list, which is correct for "removed" detection
but means a 900-department portal (cppp) has many chances to fail and retry from zero.

**S4. Retries are short and identical.** `packages/connectors/src/http.ts`: 2 retries at 2s then 4s, **no jitter, ignores
`Retry-After`**. A government server that's slow for 30 seconds fails the department, which fails the whole portal list,
and the job retries in 5 min **from scratch**. (Gemini and Drive retries already use jitter; websites don't.)

**S5. Dev and production share one database.** `.env` `MONGO_URL` points at Atlas `tender`, the same one the
worker uses. Restarting the worker to load new code is what interrupted 3 crawls today. Also, every query from this machine
pays ~46 ms (Atlas is remote).

**S6. Pointless re-downloads.** `apps/worker/src/discover.ts` `saveListings`: any change to a tracked field un-sets
`detailsFetchedAt` and `documentsFetchedAt`.
- Deadline-only moves: 1,252 records.
- Karnataka `estimatedValueRaw` 847004.07 → 847004.08 style noise: 147 records (string comparison of a float the portal
  rounds differently each time).

Today that's mostly harmless because few of these tenders are matches. Every matched one, though, means a new tender
page, a new file download (a captcha on GePNIC) and possibly a **new paid AI reading**, because the input hash changes
when the page text changes.

**S7. Keyword matching re-checks every tender of the site on every run.** `match.ts` `matchSite` walks all 8k (KA) / 6.7k (TN)
tenders, and `matcher.ts` re-tokenises each field once per keyword and once per exclude term. Today 8–12 s per site,
run 2–3 times per pipeline. With 40k+ tenders and more keyword sets this grows linearly. The pipeline only needs
new or changed tenders; the "rematch" job already exists for keyword changes.

**S8. Sequential database writes over a 46 ms link.** `matchSite` does one `updateOne` per changed tender;
`fetchDocuments` one `updateOne` per file; `announce` one per tender. 1,000 changes ≈ 46 s of pure waiting.
Use `bulkWrite` (as `saveListings` already does).

**S9. Captcha solver starts a new Python process for every picture** (`apps/worker/src/captcha.ts`, and again in
`apps/api/src/tenders.ts`). It loads OpenCV and the 27 MB ONNX model each time: roughly 0.5–1 s of startup per picture,
up to 11 pictures per file. A long-lived solver process (or the ONNX model in Node via `onnxruntime-node`) removes that.
It only matters once `CAPTCHA_AUTO_SOLVE=true`.

**S10. Document text extraction runs inside the worker's single thread.** PDF.js and XLSX parsing are CPU-heavy and block
everything else in the worker (heartbeat timers included) while a 350k-character PDF is parsed. Move it to a worker thread
pool when sites run in parallel.

**S11. GeM:** 62 keywords searched one by one, 10 bids per page, at 1.5 s per request; 7 failed lists (socket drops,
HTTP errors). It's the second-slowest site and the flakiest. Same fixes as S3/S4 (save each keyword's results as it
finishes, which `onBatch` already half-does), plus parallel sites.

**S12. No progress visibility.** A running crawl shows nothing until it ends. Right now UP has been "running" for 32+
minutes and there's no way to tell whether it's at department 20 or 400, or stuck retrying.

### Dashboard speed (already OK, will not stay OK)
**D1.** "Every tender" view, grouped by state: reads 18,645 records to show 25 (87 ms). It's missing an index matching
`siteKey + closingAt + _id` together with the `isMatch` filter. Grows with data.
**D2.** Search box: case-insensitive regex over 4 fields, a full scan (15k reads now). Needs a text index (or Atlas Search).
**D3.** `GET /admin/sites`: 5 queries **per site** (90 queries), refreshed every 10 s while the page is open. One aggregate
does it.
**D4.** `GET /notifications`: runs `Notification.distinct('tenderId')` over all notifications, every 60 s, per open tab.
**D5.** No response compression; the JS bundle is one 371 KB file (no page splitting). Minor.

---

## 4. Findings: AI SUMMARIES, TOKENS AND COST (priorities 2–4)

How a tender is read now (`apps/worker/src/extract.ts` → `packages/llm`):
1. **Facts call** (`extractTender`): sends the website text plus **all document text** (up to 600k characters per request,
   up to 6 requests) to get ~13 facts, required documents, conflicts and a summary. Eligibility and terms are told
   to come back empty unless a scan is attached.
2. **Passage labelling** (`classifyPassages`): every passage, in 12k-character batches, **3 times**, then an optional
   stronger model on the ones where the votes disagreed.
3. **Scan transcription** (`transcribeScan`): one call per scanned PDF (46 of 213 PDFs need it).

**A1. The 3 votes are nearly identical requests.** Same prompt, same passages, same order, `temperature: 0`,
`seed: 7`. Repeating a deterministic request mostly repeats the answer, which matches the measured 3.2% disagreement.
You pay 3× for labelling and get little independent checking. Two honest options:
   - **Cheaper:** 1 vote, with the review model only where the passage looks like a requirement but has no clear
     label (saves ~2/3 of labelling).
   - **Better quality, same price:** keep 3 votes but make them independent (shuffle passage order and change the seed
     per vote), so agreement actually means something.
   - Either way, **measure first** on the hand-checked tenders already in the database: 35 readings marked
     manual/combined are a ready-made answer key (section 7, decision 3).

**A2. Cost is tracked as one lump.** `Extraction.usage` adds the facts call, labelling and OCR together, so we can't
see which part costs what. Also, Gemini reports `cachedContentTokenCount` (input it bills at a discount when the
start of a request repeats). The code ignores it and prices every token at the full rate, so the budget gate
**over-counts spend** whenever caching kicks in, and the votes in A1 are exactly where it would.
→ Record usage per call type, including cached tokens, before changing anything else.

**A3. The facts call re-reads all the text for a handful of facts.** Documents are already ranked
(`select.ts` `packText`: NIT/eligibility/corrigendum first). Most facts sit in the NIT and the website text.
Option: send only the top-ranked files for facts, and take `requiredDocuments` from the passages already labelled
"eligibility". Must be proven on the answer key first; no quality drop is acceptable.

**A4. The summary is the one AI-written text a person reads unchecked.** Everything else is quoted and verified
(`verifyQuotes`, `claimChecks`); `summary` is free text shown on the tender page (`TenderPage.tsx:193`). Either:
- build the summary from the verified facts with a template (0 tokens, never wrong), or
- keep the AI summary but tell it to use only the verified facts, and label it "AI summary, not checked".
Recommended: the template, which also saves output tokens.

**A5. A deadline move costs a new paid reading.** `inputHash` includes the website text, which includes the closing date.
With S6 fixed and the closing date left out of the hash (it's shown from the website anyway), an extension costs ₹0
instead of ~₹4.7.

**A6. Batch mode: half price for work that isn't urgent.** Google's Batch API is 50% cheaper and returns within hours (often
minutes). Good for backlog, re-reads after an instruction change, and the sorting backlog; not for
"new tender, read it now". Use it as a second lane, not as a replacement.

**A7. The budget is checked per tender, not per call.** One big tender (6 text groups × 2 tries, plus 3 votes per batch,
plus OCR) can go well past the remaining budget before the next check. Estimate a tender's cost from its character count
**before** sending (your paid-test rule asks exactly this) and skip it if it could cross the cap.

**A8. Daily AI sorting would look at *every* open tender**, not just word-matched ones. `jobs.ts:51` calls `sortSite` without
`onlyMatched`; only the CLI uses `--matched-only`. At ~51 tokens per tender this is cheap: roughly ₹150 once for ~40k open
tenders, then about ₹10–20/day for new ones (sorting is per keyword set, so a second set doubles it). Sorting everything
is what finds tenders the words miss (16/17 in the relevance test), so this is a product decision, not a bug.
See decision 2.

**A9. Reading is sequential** (old plan Phase 4). 50 matched tenders take about 40–100 min. A small pool of 4 does the
same work in a quarter of the time. Do it after A1–A7, so we parallelise cheap calls, not wasteful ones.

**Prices:** settings use $0.75 / $3.75 per million tokens and ₹95 per $. Google's pricing page shows different Flash
prices by date and model; one listing has Flash at $0.375/$1.875 until 31 Dec 2026, then $0.75/$3.75. **Confirm on the
official page before trusting the ₹ figures** ([Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)).

**Rules kept:** no local LLM (rejected 1 Dec). TeleCRM Vertex stays off unless you say so. Any paid test gets a cap you
confirm first, enforced in the script.

---

## 5. Findings: ENGINEERING AND PRODUCTION (priority 5)

**Good, keep it:** TypeScript strict mode, 238 tests, CI with a real Mongo plus a Docker smoke test, circuit breakers
stored in the DB, a single-worker lock with heartbeat, idempotent notifications (`dedupeKey`), retries with a limit plus
an alert, backups with a restore check, careful "don't touch timestamps" updates, plain-language errors, file size and
zip-bomb limits.

| # | Finding | Risk |
|---|---|---|
| E1 | Dev uses the **production** database (S5). Development restarts and experiments write to real data. | High |
| E2 | Tests run `dropDatabase()` on whatever `TEST_MONGO_URL` says. Point it at Atlas by mistake and production is wiped. No guard. | High |
| E3 | Drive login dead → no document storage **and no backups**. Backups don't fall back to the local disk when Drive is down. Old-tender deletion is correctly blocked without a backup, but nobody gets told loudly enough. | High |
| E4 | Likely root cause of E3: the `authorized_user` sign-in from `drive-login` comes from an OAuth app in "Testing" mode, whose sign-ins expire after 7 days. Fix: a service account in a Shared Drive, publish the OAuth app, or local storage plus a separate backup target. | High |
| E5 | No progress or duration trend per site. "Is it slow or stuck?" can't be answered (S12). | Medium |
| E6 | A long crawl can't stop cleanly: stop is checked only between steps, so a 15-min crawl either finishes or is killed. | Medium |
| E7 | Runtime runs TypeScript through `tsx` in production (Dockerfile `node --import tsx`): slower start, more memory. Build once instead. | Low |
| E8 | No linter in CI; `any` is used for tenders across the worker. A typed `TenderDoc` would catch field typos. | Low |
| E9 | Repo hygiene: empty files named `tsx` and `tender@0.1.0` (from a mistyped command), loose `cleanup.py` `label.py` `train_ocr.py` `eng.traineddata` (5 MB) in the root, `experiments/` 3.5 GB on disk, a 27 MB model in git (move to Git LFS or a release download). Nothing here is to be deleted without your OK. | Low |
| E10 | The worker writes JSON logs to the terminal only; nothing outside the dashboard alerts when the worker itself is dead (the dashboard shows it, but only if someone opens it). | Medium for production |
| E11 | One worker process does everything; parallel sites plus PDF parsing on one thread will compete (S10). | Medium after Phase 3 |
| E12 | `.env` still names the Vertex credentials file. The settings switches keep AI off, but one click turns paid calls back on. | Medium (cost) |

**Security** (you asked earlier to hold this until going live; listed only so it isn't forgotten): the login limiter is
in memory, there's no HTTPS in front yet, and the dependencies haven't been audited. All of this belongs at go-live (Phase 7), not now.

---

## 6. THE PHASED PLAN

One commit per phase, plain-English message, tests and type check green before each commit.
Every phase has a "done when" check. **Nothing gets deployed without your explicit "deploy".**

### Phase 0: Unblock (no code, about 30 min, your decisions needed)
1. **Drive:** pick one: (a) service account plus Shared Drive (doesn't expire), (b) publish the OAuth app and run
   `drive-login` again, or (c) remove `DRIVE_CREDENTIALS_FILE`/`DRIVE_FOLDER_ID` and keep files locally for now.
   Then `npm run cli -- drive-check`.
2. **Separate dev from production:** dev `.env` points at local Mongo (`mongodb://127.0.0.1:27017/tender`, which
   already exists), and Atlas is used only by the always-on worker. Stop restarting the production worker while coding.
3. **Let today's queue drain** without restarts, so we get the first real timing for all 12 GePNIC portals.

**Done when:** a documents run shows 0 `invalid_grant`, a backup succeeds, and every site has ≥1 successful list fetch.

### Phase 1: Safety net and visibility (small, about half a day)
- Running crawls write progress every ~30 s: departments done/total, requests, retries, tenders found
  (`withRun` counts saved while running). The Activity page shows "UP: 212/428 departments, 9 min".
- Test guard: tests refuse any database that isn't local **and** named `*test*`.
- Backup falls back to the local folder when Drive fails, and says so.
- AI usage recorded per call type (facts / labels / review / OCR) with cached tokens, and priced correctly (A2).

**Done when:** you can see a crawl's progress live; pointing a test at Atlas fails immediately; a backup succeeds with Drive off.

### Phase 2: Never lose a crawl again (about 1 day)
- GePNIC: save each department's tenders as it finishes (`onBatch`, as GeM already does), and keep a checkpoint
  (run id plus departments done). A restart the same day **continues from the checkpoint**.
  "Removed from website" detection still runs only after a full, clean list (unchanged rule).
- Per-department retry: 3 tries with growing, jittered waits (10s/30s/90s), honouring `Retry-After`. One flaky
  department no longer restarts 900 others.
- Clean stop: the worker stops between departments within seconds, not minutes.
- Same treatment for GeM keywords.

**Done when:** killing the worker halfway through TN and starting it again finishes TN with only the remaining departments
fetched, and the list count matches a full run.

### Phase 3: Run sites side by side (biggest win, about 1 day)
- N jobs at once in the one worker (start with **4**, a setting). Still 1 request/second per portal, never two jobs on the
  same site.
- PDF/sheet text extraction moves to a worker thread so parallel jobs don't block each other (S10).
- Retry and requeue logic unchanged; one failing job doesn't affect the others.

**Done when:** a full cycle shows overlapping job starts, and wall time ≈ the slowest single portal (target: **under
25 min** for all 18, from "doesn't finish" today). Before/after per-site times recorded in this file.

### Phase 4: Stop pointless re-work (about half a day)
- Deadline-only change: store the new date, record the change, **don't** re-download (old plan Phase 3). One test for exactly this.
- Estimated value compared as a number; changes under ₹1 are ignored (fixes the 147 Karnataka paisa records).
- Pipeline keyword matching only for new or changed tenders; the full re-match stays for keyword edits (the "rematch" job).
  Tokenise each tender once, not once per keyword.
- Bulk database writes in match/announce/documents.
- AI reading hash leaves out the closing date (A5).

**Done when:** a re-run of Karnataka produces 0 value "changes"; a deadline extension leaves `documentsFetchedAt` as it was;
TN match time drops from ~12 s to ~1 s on an unchanged re-run.

### Phase 5: Dashboard stays instant at 10× data (about half a day)
- Indexes for the grouped-by-state list (with and without `isMatch`), plus a text index for search. Prove with `explain`:
  records read ≈ records shown.
- `/admin/sites` as one aggregate; notifications without the full-table `distinct`; response compression; split the JS
  bundle by page.

**Done when:** every list and search query reads under 200 records for a 25-row page, and the Sites page makes 1–3 queries, not 90.

### Phase 6: AI that's better and cheaper (about 2 days; paid tests need your capped OK)
1. Baseline: replay the hand-checked tenders (the answer key) with today's pipeline. Measure tokens per call type,
   accuracy against the key, and ₹ per tender. **Paid, needs your cap.**
2. Votes: test "1 vote plus review" against "3 independent votes" against today. Pick by accuracy first, cost second (A1).
3. Slimmer facts call (A3), only if accuracy holds on the key.
4. Summary from verified facts (A4).
5. Cost estimate before each tender; skip it if it could cross the cap (A7).
6. A Batch-API lane for backlog and re-reads (A6).
7. Then a reading pool of 4 (A9).

**Done when:** ₹ per tender and accuracy are measured before and after, and accuracy is equal or better.
Target, to be confirmed by the test: **≥40% cheaper per tender**.

### Phase 7: Production grade (about 2–3 days, when you decide to go live)
- **Environments:** prod worker plus dashboard in Docker (compose already exists) on a server **in the same region as
  Atlas** (Mumbai), so each query costs ~1 ms instead of 46. Dev machine on local Mongo only.
- **Build:** compile TypeScript once in the image instead of `tsx` at runtime; a long-lived captcha solver (S9).
- **Backups:** Atlas backups (check the tier) **plus** the app's own daily backup to a second place; monthly restore test
  (the code already exists).
- **Monitoring:** an outside uptime check on `/api/health` that pings you if the worker heartbeat stops; per-site duration
  trend on the Activity page; alert when a site hasn't succeeded in 36 h (exists) and when a backup fails (exists, but
  needs Drive or the fallback fixed).
- **CI:** add a linter and a typed tender model; keep the Docker smoke test.
- **Repo:** model weights to Git LFS or a release, junk files removed (with your OK), experiments out of the repo folder.
- **Security at go-live:** HTTPS in front, login limits that survive restarts, dependency audit. Only then, not now.
- **Runbook** (one page): restart, restore, rotate keys, "a site keeps failing", "AI is paused".

**Done when:** a fresh server comes up from compose with one command, survives a worker kill and a DB blip without losing
a crawl, and alerts you within 5 min if the worker stops.

### Phase 8: Only with your explicit approval (asks more of government servers)
1. 2 requests/second per portal instead of 1 (about halves GePNIC time).
2. Probe whether `limit=200` per page is accepted (fewer page requests; departments still dominate, so ~30% gain on TN).
Neither is needed to hit the Phase 3 target.

---

## 6b. Progress (branch `optimization`, 8 Dec 2026)

Done, each with tests (275 pass) and a type check:
- **Phase 0:** Google Drive on/off switch (`DRIVE_ENABLED`, off = files and backups stay on this computer).
- **Phase 1:**
  - Tests refuse any database that isn't a local test one.
  - Live progress while a website is fetched (departments or keywords done out of the total, requests retried).
  - A backup falls back to this computer when Drive fails, with an alert.
  - AI cost split by part of the reading (facts, labelling, second opinions, scans), plus input served from the AI's cache.
- **Phase 2:**
  - Each department or keyword is saved as soon as it's read. A restart continues from a save point (same day, under 18 h old).
  - One slow department is retried on its own (10 s / 30 s / 90 s, with spread) instead of failing the whole website.
  - Website "try again after" answers are followed, up to 2 minutes.
  - The worker stops cleanly between departments.
  - "Removed from website" is only judged after a full list.
- **Phase 4:**
  - A deadline-only change no longer re-downloads anything or pays for a new AI reading.
  - Budget changes under ₹1 are ignored.
  - The daily keyword check looks only at new or changed tenders. Keyword or site edits still recheck everything.
  - Batched saves.
  - The AI input fingerprint needed no change: with no re-download, the page text doesn't change.
- **Phase 3:**
  - `WORKER_PARALLEL_JOBS` (default 1, try 3 on 2 CPU / 8 GB). Never two jobs for one website.
  - AI steps take turns, so AI cost and pace are unchanged.
  - Each job records peak memory and CPU seconds.
  - PDFs and spreadsheets are read in background threads, with a 3-minute limit per file.
- **Phase 5:**
  - The state-grouped lists read at most 200 records per page of 25 (proved by a test with 4,000 tenders).
  - The Sites page takes 4 queries instead of 5 per site.
  - The alerts bell no longer scans every alert.
  - Responses are compressed, and pages load only when opened (main bundle 380 → 330 KB).

- **Found while testing on real websites (9 Dec):** the state portals hand out big departments in pages that shift order, so one read missed about 20% of them.
  - Now fixed: a department is re-read until all tenders are found. A real J&K fetch found 3,817 of the 3,818 the website reports (before: 3,100).
  - "Removed from website" is judged only after full reads.
  - A clean stop shows as "stopped".
  - The tender page's old type error is fixed, and the dashboard is now type-checked in CI.
  - Not yet checked: whether GeM, KPPP, Bihar and APeProc have the same shifting pages.

Not done yet:
- The search box text index changes how search behaves. See decision 8.
- Phase 6 needs a paid-test cap (decision 3).
- Phase 7 is not started.
- Phase 8 needs approval.

Notes for go-live:
- New indexes build automatically when the API or worker starts.
- The old `{siteKey, closingAt}` index stays in place, unused. It's harmless and can be dropped later.

## 7. Decisions I need from you

1. **Drive:** service account, re-login a published app, or local files for now? (Phase 0)
2. **AI sorting scope:** check *every* open tender daily (finds what words miss, about ₹10–20/day after a ~₹150 first pass),
   or only tenders the words already flagged (near ₹0)? (A8)
3. **Paid quality test for Phase 6:** OK to spend up to ₹__ (you set the cap) replaying the hand-checked tenders?
4. **Parallel sites:** start at 4? (2 is safer, 6 is faster)
5. **Karnataka value changes under ₹1:** OK to ignore them as noise?
6. **Dev on local database:** OK to switch your dev `.env` to local Mongo so coding stops interrupting real crawls?
7. **Phase 8:** on the table at all?

---

8. **Search box.** A text index makes search instant at any size, but it finds whole words: "pum" would no longer find
   "pump", and part of a tender ID would no longer match. Today's search still takes under 0.1 s at 15k tenders.
   Keep it as it is for now, or switch?

## 8. What I did, and didn't do, in this audit
- Read all worker, connector, AI, API, dashboard, Docker and CI code; ran the test suite locally (238/238) and the type check.
- Ran **read-only** queries on the live Atlas database (counts, timings, explain plans). Nothing was written.
- Did **not** touch the running worker or dashboard, call any portal, or make any paid AI call.
- Installed the `system-design-skills` pack (22 skills, guides plus one small calculator script, checked before
  installing) into `~/.claude/skills/`; used `resilience-failure`, `task-scheduling`, `observability` and the
  failure-mode checklist for this plan.

**Weakest area today:** operations (shared dev/prod database, dead Drive login, no backups, lost crawls), not the code.
**Next bottleneck after Phase 3:** the slowest single portal (likely cppp, ~875 departments). Past that, only Phase 8 helps.
