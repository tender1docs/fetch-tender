# Tender monitor

Collects tenders from government portals, matches them against keywords,
reads the documents of matching tenders and shows them in a dashboard.

## Setup
    npm install
    cp .env.example .env
    npm test && npm run typecheck

LibreOffice is required on the server to read old `.doc` files (`soffice` on the PATH,
or set `SOFFICE_PATH`). Downloaded files go to `STORAGE_DIR` (default `storage/`).

MongoDB: for development use a local install.

## Commands
    npm run cli -- seed              # add the verified sites (AP, Telangana)
    npm run cli -- scrape            # fetch tender lists from all enabled sites
    npm run cli -- scrape --site ap  # just one site
    npm run cli -- try --include "solar,CCTV" --exclude "civil"   # preview, saves nothing
    npm run cli -- keywords --name my-set --include "solar,CCTV"  # save a keyword set
    npm run cli -- match             # apply saved keywords to stored tenders
    npm run cli -- enrich --limit 5  # details and documents for matched tenders
    npm run cli -- sort --limit 100  # AI decides which open tenders are related (paid)
    npm run cli -- extract --limit 5 # AI reads them (needs LLM_API_KEY in .env)
    npm run cli -- track             # re-check tracked tenders for changes

## Running it
    npm run worker                              # daily fetch (each site's schedule) and job queue
    npm run api                                 # dashboard and API on http://127.0.0.1:4000
    npm run user -- you@company.com admin       # create a login (prints a password once)

`.env` needs `JWT_SECRET` for the dashboard. Run only one worker.

## NIC portals (one connector, `gepnic`)
Goa, Tamil Nadu, Uttar Pradesh, Assam, Jammu & Kashmir, Kerala, Ladakh, Punjab, Uttarakhand, West Bengal, Himachal Pradesh, Haryana, Chandigarh and the
two central portals run the same website. They start switched off: turn each on from the Sites page.

Open tenders (read department by department) and tender pages are fetched. **Files are not fetched
automatically**, because the website asks for a CAPTCHA. A person can type the code on the tender's page to
download the BOQ.

## Google Drive
Drive is off unless `DRIVE_ENABLED=true` is set in `.env`; while off, new files and backups stay on this machine
(files saved to Drive earlier can still be opened as long as the key is set). To use it, set `DRIVE_ENABLED=true`,
`DRIVE_CREDENTIALS_FILE` and `DRIVE_FOLDER_ID` in `.env`, using one of these two ways. Keep key files outside
this project.

**My Drive (no Google Workspace needed).** In Google Cloud, enable the Drive API, set up the consent screen as
External and **publish** it (in testing mode the sign-in stops after 7 days), then create a **Desktop app** OAuth
client and save its file as `~/.config/tender/google-oauth.json`. Run `npm run cli -- drive-login` on a computer
with a browser. It creates a "Tender files" folder and prints the two lines for `.env`. The app can only see
files it created itself.

**Shared Drive (Google Workspace).** Use a service account key file. The folder must be inside a **Shared Drive**,
with the service account's `client_email` added as Content manager: a service account has no storage of its own.

Then run `npm run cli -- drive-check`, and `npm run cli -- drive-move` to move the files already on this machine.
Restart the worker and dashboard afterwards. Clearing a file moves it to the Drive bin.

## When something is down
Each website, the AI and Google Drive has a circuit breaker. After 5 failures in a row, calls to it pause for
5 minutes. Then one test call goes through: success resumes work, another failure doubles the pause, up to
6 hours. A page that answers but looks wrong does not count. The Activity page shows what is paused.

## Recovery
A failed job is retried after 5, 30 and 120 minutes, then waits for the next daily run. Asked to stop, the
scheduler finishes the step it is on and queues the rest again. After a crash, the next scheduler waits up to
about two and a half minutes for the old lock to expire, then takes over. A scheduler that loses its lock stops.

## Backups
The worker backs up the database every day at 2:30 AM, and at start if the last backup is over a day old.
The file goes to Google Drive when it is set up, otherwise to `backups/` (`BACKUP_DIR`). Old backups are not
deleted. Downloaded files are not inside it: with Drive set up they are already stored there.

    npm run cli -- backup                          # make one now
    npm run cli -- backup-test --from <file>       # restore into a temporary database, count, remove it
    npm run cli -- restore --from <file> --into mongodb://127.0.0.1:27017/<empty database>

## AI sorting
With AI sorting switched on in Settings (and a budget above zero), the AI decides which open tenders relate to each keyword, from the
headline and department. Each tender is asked about once per keyword, and again only if its headline
changes. Exclude words are applied first. Until the AI has answered, plain word matching is used.
It is off by default because every call is paid.

AI reading (its own switch in Settings) summarises relevant tenders. A tender is read again only when its
page or files change. After two unusable answers for the same material it is left alone.

## Tracking
After each site's daily fetch, the worker reopens every relevant tender, compares the tender page and
files with the saved copy, and records what changed (old and new). Removed files are kept. A failed
download changes nothing and shows on the Activity page. A check that finds nothing does not move the
tender's "last updated" time.

Tracking continues after closing, until someone records the result in the dashboard. The AP and
Telangana portals show awarded tenders only behind a captcha, so results are not fetched automatically.
An open tender missing from two fetches in a row is flagged as removed.

New relevant tenders, changes, removals and results appear under the bell in the dashboard. A browser
can also show desktop alerts while the dashboard is open. There are no email or message alerts.

Each site has its own `matchDepth` (`list`, `details` or `documents`) and `matchFields`.

Tests need a local MongoDB; they use (and wipe) the `tender_test` database.

## Switching the AI
`LLM_PROVIDER` is `gemini` (API key) or `vertex` (Google Cloud service account file).
Set `LLM_PROVIDER`, `LLM_MODEL` and `LLM_API_KEY` in `.env`. Another model from the same vendor
needs only a settings change. A new vendor needs one adapter file in `packages/llm/src`
implementing `LlmProvider`, registered in `packages/llm/src/index.ts`.

## Putting it on a server
Needs Docker. Test from the server early: some government websites may block cloud or foreign addresses.

1. Copy `.env.example` to `.env`. Set `JWT_SECRET` and the `LLM_*` values.
   For Vertex, also set `LLM_CREDENTIALS_HOST_FILE` to the service account file's path on the server.
   Use a separate service account for this system. The file must be readable by user id 1000, and by no one else.
2. `docker compose up -d --build`
3. `docker compose exec api npm run user -- you@company.com admin`
4. Put an HTTPS web server (Caddy or nginx) in front of `127.0.0.1:4000` and set `COOKIE_SECURE=true`.

Back up the `mongo-data` and `files` volumes. Downloaded files are not cleaned up automatically yet,
so watch the disk. Logs: `docker compose logs -f worker`.
