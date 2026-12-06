# Shared company directory

The company list (and job index) behind the Radar's jobs and the Companies tab search lives online, is rebuilt weekly,
and grows with every company a user adds by link. Every install downloads it; nothing about the
user is ever uploaded.

```
 Each install                                   Online
 ────────────                                   ──────
 Add by link ── live check ── outbox ──POST──►  Contribution inbox (Cloudflare Worker)
                                                   │ keeps boards only (no user data), 30 days max
                                                   ▼ every 3 h
                                                Contributions workflow (GitHub Actions, code repo)
                                                   pulls the inbox, live-checks each board again,
                                                   appends good ones to contributions.json,
                                                   publishes an updated directory, acknowledges
                                                   ▼
 data/catalog ◄── download (weekly, checksum) ── Public directory repo: rawjobs-directory
   directory.json, index.json, manifest.json       releases/latest: manifest.json,
                                                   directory.json.gz, index.json.gz
                                                   ▲ every Monday
                                                Weekly rebuild workflow
                                                   public lists + our URL indexes (read daily)
                                                   + contributions + seeds (industry list, Wikidata)
                                                   + boards found by trying known companies elsewhere
                                                   → check → index → tag → publish → release
```

## Pieces

| Piece | Where | What it does |
|---|---|---|
| Outbox and sharing | `packages/core/src/directory.ts`, CLI `setup check` | Boards found by Add by link (and not in the directory) are queued in `data/catalog/outbox.json` and sent to the inbox. Kept until sent. Off with `directory.share_additions: false`. |
| Moves outbox | `packages/core/src/directory.ts` (`queueMove`, `sendMoves`), `POST /api/directory/moves` | When you confirm a company's new careers link, the local server queues `{ name, from, to }` (boards checked like additions, from ≠ to) in `data/catalog/moves-outbox.json`, once per from+to. `rawjobs directory update` (and `share`) sends them to the inbox's `POST /v1/moves`, 10 a request, never at the moment of the click. 2xx or 400: dropped. 404 (an inbox from before moves), 429 (full or rate-limited), 503 (not open yet), other errors, offline: kept. Same switch as additions; with it off, nothing is queued and anything waiting is dropped unsent. The directory bar's "waiting to be shared" counts added boards only (`outbox`); `GET /api/directory` reports waiting moves separately as `moves`. |
| Directory download | `packages/core/src/directory.ts`, `rawjobs directory update` | Reads `manifest.json`, downloads newer files, checks SHA-256, swaps them in. The dev server runs it weekly in the background (`directory.auto_update`). |
| Contribution inbox | `services/contribute` | Cloudflare Worker. `POST /v1/contributions` (public, rate-limited, shape-checked, capped at `DAILY_CAP` boards a day for everyone, repeats within 7 days skipped); `GET /v1/pending` (500 a page, `?cursor=` for the next) and `POST /v1/ack` (up to 1,000 ids) for the workflow (token). Move reports ("this careers page moved"): `POST /v1/moves` (public, same rate limiter, up to 10 moves, each two boards and a company name; at most `MOVES_DAILY_CAP` new ones a day; distinct reporters counted with a keyed hash of IP + old board, made with `REPORTER_SECRET`, 503 without it); `GET /v1/moves/pending` (reporter count only, never the hashes) and `POST /v1/moves/ack` for the workflow (token). Moves are kept under `m:` keys, which `/v1/pending` never lists. |
| Contributions workflow | `.github/workflows/directory-contributions.yml` | Every 6 hours, and within about 15 minutes of something new in the inbox (the [scheduler](#scheduler) starts it): read the job boards for links to companies' own boards (`feed-boards.ts`, see [Coverage](#coverage)), accept, publish incrementally, commit `contributions.json`, acknowledge. Then review move reports (below). |
| Move review | `scripts/catalog/moves.ts`, `moves-approve.ts`, `lib/moves.ts`, `.github/workflows/directory-move-approval.yml` | Moved careers pages users report: checked and recorded by the contributions workflow (every 6 hours, and soon after a report arrives), approved by a maintainer on a GitHub issue, or accepted automatically with company-owned evidence when `MOVES_AUTO_ACCEPT` is set. See [Moved careers pages](#moved-careers-pages). |
| Weekly rebuild | `.github/workflows/directory-rebuild.yml` | Full rebuild and a dated release. `resolve` (company-first resolving) and `check-known` (the monthly check of known boards, then the cross-probe) run side by side and hand their files to `collect`, which merges, checks the boards this week found and saves the working state; `publish` builds, gates and releases. `collect` and `publish` run even if an earlier job failed or ran out of time. The working state is saved as the `state` release, so the next run skips recently checked boards. Each collector runs under its own time cap (`scripts/catalog/capped.sh`) and may stop early without stopping the rebuild, so build and publish always get their turn. A run that doesn't publish opens a "Directory rebuild did not publish" issue. GitHub's schedules are best effort, so Monday has backup times (03:07, 05:37, 09:41, and Tuesday 03:13); each runs only if no rebuild has published in the last 5 days. The contributions, URL-index and job-feed workflows also start it when it's overdue (`scripts/catalog/watchdog.sh`: nothing for 8 days, or none yet this week by Monday 12:00 UTC), at most once a day and not while a "did not publish" issue is open; they also keep the scheduled workflows from being switched off after 60 quiet days. The directory runs share one concurrency group with `queue: max`, so a waiting run is never cancelled by a newer one. A published rebuild starts the site deploy. To test the workflow without publishing: `gh workflow run directory-rebuild.yml -f smoke=true` (about 25 minutes). |
| Releases | `rawjobs-directory` releases | Every publish is a new dated release, so earlier ones stay: `directory-YYYY-MM-DD` from the weekly rebuild, `directory-YYYY-MM-DD-HHMM-shared` when users' companies are added in between. Apps read the one marked latest. **Roll back:** see [Roll back the directory](#roll-back-the-directory). |
| Daily URL indexes | `.github/workflows/directory-commoncrawl.yml` | Our own URL indexes, which the weekly rebuild no longer reads: 50 minutes a day of the Common Crawl URL index (the newest crawls, about a year), then 25 minutes of the Wayback Machine's on Tuesday, Thursday and Saturday (never Monday), one request every 4.5 seconds. Each resumes per query and stops when its index keeps failing. Data · health opens its issue when Wayback is blocked or makes no progress in two runs. The boards it finds are merged and checked by the next contributions run or rebuild. |
| Release gate | `scripts/catalog/guard.ts`, `gate.sh` | Runs before every upload, in the rebuild and the contributions workflow. Refuses a directory under 90% of the live release's companies or 85% of its indexed ones, under a floor of companies and indexed companies, with broken rows, or with broken or too many new moves (the thresholds are the constants at the top of `guard.ts`). A deliberate shrink: `gh workflow run directory-rebuild.yml -f allow_shrink=true`. |
| Finding more companies | `scripts/catalog/` | See [Coverage](#coverage) below. |
| Visa sponsors | `scripts/catalog/visa.ts`, `lib/visa.ts`, `packages/core/src/catalog/visa.ts` | Government lists of employers that may sponsor work visas, matched to directory companies by name. See [Visa sponsors](#visa-sponsors). |
| Public directory repo | `Tanmay-Mhatre/rawjobs-directory` | Releases (the files apps download), `contributions.json`, `coverage.md`, attribution. |

Overrides: `RAWJOBS_DIRECTORY_URL` (download base) and `RAWJOBS_CONTRIBUTE_URL` (inbox) point an install at your own copies. See [self-hosting.md](self-hosting.md).

## Coverage

The goal is to hold at least 90% of the companies on each hiring system the directory tracks
(Greenhouse, Lever, Ashby; at least 80% for SmartRecruiters and Workday). The weekly rebuild and the daily URL-index run grow the list from seven directions:

| Step | Script | What it adds | Per run |
|---|---|---|---|
| Common Crawl URL index | `commoncrawl.ts --crawls 12 --per-run 2 --max-minutes 50` (daily) | Board URLs in the newest crawls (`--crawls`), including the boards' API URLs. Incremental: only crawls not read yet. | 50 min a day |
| Wayback Machine URL index | `wayback.ts --max-minutes 25` (Tue, Thu, Sat) | Board URLs the Internet Archive kept (snapshots from the last 3 years). Resumable; a full pass takes a few weeks, then starts again after 30 days. | 25 min, 3 days a week |
| Wikidata companies | `seeds-bulk.ts`, `resolve.ts --bulk --limit 1500` | Companies with 50+ staff or listed (CC0), resolved from their own websites. Results are reused for 90 days. | 1,500 companies |
| Try known companies elsewhere | `crossprobe.ts --max-minutes 45` | Dead or empty boards (the company usually moved systems), companies whose site had no readable board, and Workday tenants whose site is dead. A board counts only if it is live and its own name matches the company. Attempts are kept for 90 days. | 45 min |
| Workday companies' own careers sites | `own-sites.ts --max-minutes 15` (in the rebuild's resolve job) | Workday turns automated readers away (since 16 Nov 2026), so for each Workday company with a known website (the one its careers page led from, its Wikidata website, else `{tenant}.com`) it reads that website and the careers pages it links on the company's own domains, never a Workday host: robots.txt honoured, at most 10 pages. A careers site on a system we can read (Phenom, Radancy, Eightfold, iCIMS, Avature, SuccessFactors…) is added when it is live and its host or board id carries the company's name. The site then leads the company: `publish.ts` sets `same_as` on it and on the tenant's Workday boards, so the Radar shows each opening once, scans fetch the site instead of the Workday board, and a failing Workday board in your companies is offered the site. Biggest companies first; attempts are kept for 90 days (`out/own-sites.jsonl`). | 15 min |
| Job board links | `feed-boards.ts --max-minutes 5` (contributions workflow, every 6 hours) | Boards the public job boards' jobs link to (apply links, links in Hacker News posts), kept in `raw/feeds/boards.json` with which feed saw each and when. Only the board is kept, never the jobs. Each feed is read at most as often as its connector allows (Himalayas daily, Hacker News twice a day, the rest every 6 hours). | every public job board |
| Add by link | contributions | Boards users add (see above). | – |

`coverage.md` (in the directory repo) opens with the **Universe** table:
- **Sample coverage** is the figure the target is measured on: the share of Wikidata companies' live boards that our URL sources already had.
- **Estimate** is a lower bound from how often the URL sources agree (Chao2).
- A **hold-one-out** table shows how many live boards only one source lists.

Restricted lists (share-alike or no licence) are only counted, never published. yc-oss/api was left out because it has no licence.

## Visa sponsors

Governments publish lists of employers allowed to sponsor work visas. The weekly rebuild downloads
them (`pnpm catalog:visa`, before the build), keeps each as normalised names in
`scripts/catalog/raw/visa/<country>.json` (in the saved state, so a failed download uses last week's
copy, and the contributions publishes keep the field), and `publish.ts` tags each company it finds:

```json
{ "key": "greenhouse:acme", "name": "Acme", "visa": { "GB": "2026-10-13", "US": "FY2026", "CA": "2026Q1", "NL": "2026-10-05" } }
```

Country code → the list the company was on: a date (UK, Netherlands), a US fiscal year, or a
quarter (Canada). The same field is on `index.json` companies. It's optional and new: older apps
read directory files with a plain JSON parse and only the fields they know, so they ignore it.

Sources (each with its own terms; the app names the source on every job it shows the badge on):

| Country | Register | Terms | What's used |
|---|---|---|---|
| GB | Home Office, [Register of licensed sponsors: workers](https://www.gov.uk/government/publications/register-of-licensed-sponsors-workers) | Open Government Licence v3.0 | Work routes: Skilled Worker, Global Business Mobility (Senior or Specialist, Graduate Trainee, UK Expansion), Scale-up |
| US | USCIS, [H-1B Employer Data Hub](https://www.uscis.gov/tools/reports-and-studies/h-1b-employer-data-hub) | US government work, public domain | Last two fiscal years with data; employers with at least one new-employment or continuation approval |
| CA | ESDC, [Positive LMIA employers list](https://open.canada.ca/data/en/dataset/90fed587-1364-4f33-a9ee-208181dc0b97) | Open Government Licence – Canada | Last four quarters, every stream except primary agriculture |
| NL | IND, [Public register of recognised sponsors](https://ind.nl/en/public-register-recognised-sponsors/public-register-work) (work) | "Reuse of content is allowed, if you mention the source" ([proclaimer](https://ind.nl/en/proclaimer)) | The whole work register |

**Matching** (`scripts/catalog/lib/visa.ts`) is by name only, since no register lists websites, and
prefers missing a sponsor to tagging the wrong company. Names are lower-cased, stripped of accents,
punctuation, a leading "The" and trailing legal forms and fillers (Ltd, Limited, LLC, Inc, Corp, PLC,
GmbH, LLP, B.V., & Co, UK, USA, Group, Holdings…); a trading name ("t/a", "DBA") counts as a second
name. A directory name is never matched when it is:
- shorter than 4 letters, only digits, or on the stoplist (`VISA_STOPLIST`: "Digital", "Solutions"…);
- shared by several directory companies;
- common on the registers (other employers use it: "Passion" is in "Passion Foods", "Passion
  Care"…): from 3 such names only for a company with 25+ open jobs or on the curated list, from 10
  never ("Nationwide", "Ideal").

The run log prints matches per country and how many names were skipped. To check matches by eye:
`pnpm catalog:visa --match` (against `out/directory.json`).

**In the app:** a job whose company is on the register for the job's country (any of a role's
places) shows "Sponsors visas", with the register, the list's date and its source on the job page,
and Radar › More › "Only companies that sponsor visas" keeps only those. It's a filter only: it
doesn't change scores or order. A company on the list can sponsor; that doesn't mean a given role will.

## Industry tags

Industries don't decide what a scan fetches, but they rank jobs higher ("Rank jobs in my
industries higher" in Settings → Scans), and the Companies page's industry filter and its starter
packs only see directory companies with an industry, so `publish.ts` tags as many as it can verify. No AI:
each tag comes from one of these sources (`scripts/catalog/lib/tags.ts`):

| Source | `tag_src` | How | Kept in |
|---|---|---|---|
| Hand-made lists | (absent) | The seed list (`seeds/industries.json`), the curated list's `segment`, crypto-jobs-fyi's `category`. The other public lists have no industry column. | `tags` |
| Wikidata (CC0) | `wikidata` | The industries (P452) of the companies `seeds-bulk.ts` reads, fetched by two more item-pair queries in the same run (seconds each). Mapped by a fixed table of Wikidata items (`lib/wikidata.ts`; broad ones like "financial services" count only when nothing more specific does). A company matches by the board `resolve.ts --bulk` found on its website, or by the same name (one Wikidata company has it) and a board named like its website (`visa` for visa.com). | `tags` |
| Job titles | `titles` | `industriesFromTitles` (8% of titles, at least 2). Role words ("Store Manager", "Cashier") count anywhere; an industry's generic words ("retail", "healthcare", "banking") don't count where they name a customer segment: in a business-to-business selling title ("Account Executive, Retail", "Healthcare Solutions Engineer") or after "for"/"to", so a restaurant-software company isn't tagged Retail. Measured with `scripts/catalog/industry-precision.ts`. Titles come from the job index (Greenhouse, Lever, Ashby, SmartRecruiters); else from the daily job feed's full copy (`jobs-v2-snapshot-<seq>.json.br`; the first format's shards if it can't be downloaded) for Workday and boards the index didn't reach, downloaded by `scripts/catalog/feed.sh` (one row per job id, up to 300 titles per company); else from the titles a live check read anyway (systems with no cheap count read the whole list: up to 60 distinct titles go to `out/titles.jsonl`, kept in the saved state). No extra requests. | `title_tags` |

In `directory.json` (and `index.json`) each company keeps `tags` (what the company is: lists,
Wikidata) and `title_tags` (what it hires for: titles only), as apps have always read them; scans
use both. `tag_src` (new, ignored by older apps) names the source of each tag that isn't from a
hand-made list, e.g. `{"payments": "titles", "banking": "wikidata"}`; the Companies page shows it
after the industry ("Payments · from its job titles"). `out/tags.json` records every source of
every tag. The publish log prints how many live companies have an industry, by source.

Wikidata and job titles tag many more live companies than the hand-made lists alone, and more get
an industry as their monthly recheck keeps titles. The publish log has the current numbers.

## What is shared, and what isn't

Shared (on by default, off with `directory.share_additions: false` or Settings → Data & privacy → Sharing): hiring
system, board slug (plus Workday shard/site, EU region), company name, and the app name
(`rawjobs`, optionally `/version`; any other value is dropped).
Confirmed careers-link moves (same switch): the company name and its old and new board, sent with
the next directory update. A move names a company the user follows, which additions don't.
Never shared: profile, resume, searches, statuses, which jobs you open. The inbox uses the IP
address only for rate limiting and stores none; for move reports it keeps a keyed hash of IP + old
board (30 days) to count distinct reporters. Full details for users: [PRIVACY.md](../PRIVACY.md).

The published data is CC BY 4.0 (`LICENSE-DATA` in the directory repo); sources and credits are
in its `NOTICE.md`. Public job boards (Hacker News, Remotive, Arbeitnow, Remote OK, Himalayas, Jobicy, We Work Remotely, Remote First Jobs) are
never published; only the hiring-system boards their jobs link to are kept, as a source of companies.

## Denylist

Companies removed on request (takedowns, see `NOTICE.md` in the directory repo; we reply within 7
days) are listed in `denylist.json` at the root of the directory repo:

```json
{
  "companies": [
    { "key": "lever:acme", "reason": "Asked by the company (issue #123)", "added": "2026-10-09" },
    { "domain": "example.com", "reason": "Not a real employer", "added": "2026-10-09" },
    { "name": "Example Holdings", "reason": "Asked by the company", "added": "2026-10-09" }
  ]
}
```

Each entry has `reason` and `added` (`YYYY-MM-DD`) and at least one of:
- `key`: a directory key, `{ats}:{slug}` as in `directory.json` (case-insensitive);
- `domain`: matches a company whose careers page, or the website it was resolved from, is on this
  domain or a subdomain of it;
- `name`: matches the company name exactly, ignoring case and extra spaces.

How it's applied (`scripts/catalog/lib/denylist.ts`, read from `DENYLIST_FILE`):
- `build.ts` leaves matching companies out of `directory.json`, so they're also left out of the
  index and the release built from it;
- `jobs.ts` leaves them out of the job feed;
- `contributions.ts` rejects matching boards, so a user can't add one back by link;
- every workflow reads `denylist.json` from the directory repo; a missing file means nothing is
  removed, and an unreadable one fails the run (never publish without it);
- apps need no change: a removed company disappears with the next download.

## Moved careers pages

When a company's board stops working and a user finds its new one, the app can report the move
(`POST /v1/moves` on the inbox; plan: `docs/plans/update-careers-link-plan.md`, PR 3). Every report
is checked and recorded, and a maintainer approves the good ones. A move whose company page proves it
can also be accepted automatically, but only with the `MOVES_AUTO_ACCEPT` repo variable set (see
[Company evidence and auto-accept](#company-evidence-and-auto-accept); plan: `docs/plans/archive/auto-accept-moves.md`).

**Files in the directory repo** (written by the workflows, next to `denylist.json`):
- `moves-pending.json`: reports waiting, keyed by the old board (`ats:slug|shard|site`), each with its
  candidate new boards, reporter counts, the old board's checks, each candidate's gate results and its
  review issue. Holds expire 30 days after the first report.
- `moves.json`: accepted moves (`by: "review"` or `"auto"`), and later reverts (`reverted: true`,
  `reverted_at`). Auto moves also keep `evidence_url`, `verified` and `confirmed_at`.
- `moves-blocked.json`: moves nobody may make again: a maintainer closed the review, or an auto move
  was reverted. Gate 0 rejects them, for the scheduled run and for approvals. Only editing this file
  lifts a block.
- `moves-baselines.json`: snapshots of company careers pages (which boards each one linked, and when),
  taken 40 a run, so a later before/after swap can be proven.

**Every contributions run** (`directory-contributions.yml`, after the contributions): `scripts/catalog/moves.ts`
pulls `GET /v1/moves/pending` (an inbox without it answers 404 and the steps are skipped), copies the
reports into `moves-pending.json`, commits it, then acknowledges them. It checks up to 50 old boards a
run (10 minutes at most, the usual HttpClient and user agent; an old board at most every 6 hours) and
runs the gates, cheapest first:

1. Denylist: neither board, nor the name.
2. The old board is in the directory under that name (the live release's `directory.json`), or was
   when it was first checked (the build drops dead boards).
3. The old board is gone: a 404/410 on two checks at least 24 hours apart with no 200 in between, on
   Greenhouse, Lever or Ashby. Anything else that doesn't answer for 24 hours (SmartRecruiters' 0
   jobs, a page read's "not found", Workday, timeouts) is *not proven*: it still goes to review, marked
   so. Until then the report is held; an old board that answers again is held too.
4. The new board is live with open jobs.
5. The new board isn't a different company in the directory (the same name is fine), and wasn't
   first contributed less than 30 days ago.
6. No chains or cycles: the new board isn't itself reported or accepted as moved, the old board
   hasn't moved already, and nothing moved to the old board.
7. If the company has another live board, it's recorded as a removal, not a move.

For every old board with a candidate that passes, it opens **one** issue, "Move review: <old board>",
labelled `move-review`, and keeps it up to date. Names and slugs are only inside a code block (no `@`,
no backticks); the only links are careers URLs computed from the checked board shape. A closed issue
is never reopened. The run summary counts new, passing, held, rejected, removed and expired reports,
and one "Move reports need a look" issue opens on a spike or when a run can't take everything.

**Approving** (`directory-move-approval.yml`): add the `move-approved` label to the issue. If more than
one candidate passes, first tick exactly one box in the issue (each box names a candidate by an id
computed from `moves-pending.json`). The workflow then:
- ignores the label unless whoever added it has **maintain or admin** access (asked of the API);
- reads the move from `moves-pending.json` by the issue number, never from the issue's text;
- runs every gate again with fresh checks;
- appends it to `moves.json`, comments and closes the issue; or comments why not and removes the label.

To refuse, close the issue. Only one candidate per old board can be approved.

**Build and release:** `build.ts` reads `moves.json` (`MOVES_FILE`) and adds a `moves` list to
`directory.json`: `[{ from, to, name, accepted_at }]` (board keys), accepted and not reverted, and
only when the new board is in the directory. They aren't counted as companies. A moved-away board is
left out of the directory, so it's never scanned or indexed again (a warning if it answers again).
The release gate refuses a directory whose moves point at a board it doesn't list, that still lists a
moved-away board, or that adds more than 50 moves since the live release. Older apps read only
`companies` and ignore `moves`. An approval reaches apps with the next release (the next
contributions publish or the weekly rebuild).

### Company evidence and auto-accept

Only the company itself can point at its new board, so evidence comes from one page: the
company-hosted careers page the directory already had for the old board (its `careers_url` on a host
that isn't a hiring system), plus that same host's homepage. Never a sibling subdomain, never anything
a reporter or a board owner typed, never a name match (`scripts/catalog/lib/evidence.ts`).
- **S1:** the page links exactly one hiring-system board, and it's the candidate. URLs are pulled out
  (after undoing JSON and HTML escapes) and run through the board detectors, so `acme` never matches
  `acme-fake`, and an Oracle board on another career site doesn't count. Several boards on the page
  (group or subsidiary sites) go to a person.
- **S2:** the old careers URL now redirects to the candidate, every hop before the last on the trusted host.
- **Old board gone:** besides 404/410 on Greenhouse, Lever and Ashby, a vendor-provisioned host (Taleo,
  Workday, Oracle, SuccessFactors) that is NXDOMAIN on two checks 24 h apart is proven gone.
- **Domain age:** RDAP (IANA bootstrap): the domain must be over a year old, and not registered after
  our first snapshot of the page. Some TLDs have no RDAP (`.ae`, `.io`, `.co`): unknown age means a
  person approves.

Pages are fetched by `lib/safe-fetch.ts`: https on port 443 only, every hop's host resolved and refused
if it's private, loopback, link-local or CGNAT, redirects followed by hand (5 at most), a 2 MB body cap,
no cookies, and a strict robots.txt (a 4xx allows, a 5xx or no answer disallows).

Each passing candidate gets a **verdict**, shown in a "Company evidence" block on the review issue:
- `auto`: S1 or S2, the old board proven gone (or a before/after swap against a snapshot from before
  the report), a domain old enough, and not a pack company (an industry-tagged one; those always get a person);
- `fast`: S1 or S2, but something above is missing. The issue opens with that candidate's box ticked,
  and a maintainer adds `move-approved`;
- `manual`: no usable evidence.
A company page that points at a board no one reported is flagged on the issue for a person.

With `MOVES_AUTO_ACCEPT` unset (the default), that's all: **shadow mode**. The run summary counts
"would auto-accept" and fast-track, so you can see the volume before switching it on. Set it to `true`
and the scheduled run accepts `auto` verdicts itself, at most 10 a run and 20 a day:
- the move is written with `by: "auto"` but **not published** until a look at the company page at
  least a day later still shows it (`confirmed_at`). Until then nothing is delisted and no app sees it;
- the review issue is closed with the evidence;
- for 30 days the page is checked again every 6 hours. Only a contradiction (the page now points at a
  different board) reverts the move and blocks it for good; an unreadable or bot-blocked page doesn't,
  it's just looked at again later. A revert opens or comments on the "Move reports need a look" issue.
  An auto move never confirmed within those 30 days is dropped (reverted, but not blocked).
Apps show auto moves like approved ones ("checked by RawJobs").

Undo an auto move by hand: set `reverted: true` (and `reverted_at`) on it in `moves.json`, and add the
pair to `moves-blocked.json`. Both workflows run `scripts/catalog/moves-lint.ts` after rebasing, so a
race between an approval and an auto-accept can't leave two active moves for one old board.

**Setup** (once): create the two labels in the code repo, then deploy the inbox Worker with `/v1/moves`:

```bash
gh label create move-review -R Tanmay-Mhatre/rawjobs --color FBCA04 --description "A reported careers page move to review"
gh label create move-approved -R Tanmay-Mhatre/rawjobs --color 0E8A16 --description "Maintainer approval of a move (maintain/admin only)"
```

## Job feed

Every 6 hours, `Jobs · feed every 6 h` (`.github/workflows/jobs-daily.yml`, script `scripts/catalog/jobs.ts`)
reads every live directory board on every hiring system with a connector once, for everyone, and
publishes slim rows (job id, title, location, workplace, posted date; for Workday's "3 Locations"
jobs, where they are; no descriptions) on the `jobs` release of the directory repo.

- **Six groups, one merge:** a crawl job per group of systems (`GROUPS` in `jobs.ts`: SmartRecruiters;
  Paylocity, Paycom, Hireology, Workable; Workday and the other enterprise systems; JOIN; everything else)
  runs side by side, each with its own saved state (`jobs-<group>-state.tar.gz` on the `state`
  release). The merge job alone writes, signs and publishes; a group that failed is replaced by its
  previous saved copy. CI paces the shared APIs faster than the app does (`CI_HOST_DELAYS`).
- **Started twice, run once:** GitHub's cron often starts hours late, so the [scheduler Worker](#scheduler)
  also starts the workflow, 10 minutes before it. The first job skips the run when this schedule
  slot's feed is already built (`scripts/catalog/slot-covered.mjs`; `force` overrides). `publish: false` runs everything but publishes,
  saves and opens nothing (and a run publishes only from `main`).
- **Cheap to run:** Greenhouse, Lever and Ashby boards that haven't changed answer an empty 304.
  A board that fails, or that the 4-hour limit leaves out, keeps its previous rows and time. A system
  with 100 failed boards in a row is stopped for the run (a blocked runner).
- **Quiet and gone boards rest:** only about 3% of companies change between two runs, so a board whose
  jobs came back the same for a whole day (4 runs; Engage, Workable and Personio: 2) is read once a day,
  on its own turn, until it changes; one whose rows are 26 hours old is read whatever its turn. A board
  that is gone (404, 410, or "not found") two runs in a row is also read once a day until it answers.
  Refusals, timeouts and server errors never count as gone. Each group keeps the counts in
  `quiet.json` and `failing.json` in its saved state.
- **How apps use it** (`packages/core/src/job-feed.ts`): every scan brings its copy up to date, then
  fetches live only the directory companies whose jobs could pass the user's filters, plus any the
  feed doesn't cover, that are more than 3 days old, or whose board stopped at a cap (`partial`).
  Every job shown is still checked live; the feed only decides which companies are worth a request.
  `rawjobs scan --full` skips the feed.
- **Watching it:** the merge job opens (or comments on) one issue per hiring system that stops, is
  paused by a bot challenge, has more than 30% of its boards fail (leaving out boards still gone since the last run), moves more than 20% in jobs, reads
  20 or more boards with not one job between them, has more than 20% of its postings malformed (no
  title, link or id), or finds more than 10% of the quiet boards it read on their turn changed (resting
  them would delay new jobs). It closes the issue after two healthy runs in a row, and opens one when a run fails. It also
  re-enables itself each run, so GitHub doesn't switch the schedule off after 60 quiet days.

### Formats: a full copy, then a change file per run

Only a few % of jobs change between runs, so apps download a full copy once and then only change files
(`packages/core/src/job-feed-diff.ts`, `scripts/catalog/lib/feed-v2.ts`), the way OpenStreetMap ships
updates:

- `jobs-v3-snapshot-<seq>.txt.br`: the full copy of every system in the compact text format
  (`job-feed-compact.ts`: each title and place stored once, each company's jobs one string), so an app
  holds millions of jobs in a few hundred MB. `jobs-v3-diff-<seq>.json.br`: one run's changes.
  `jobs-v3-manifest.json` (uploaded last): version `seq`, the fingerprint of the full state
  (`feedStateHash`), the snapshot, and the last 56 change files (14 days).
- `jobs-v2-*` (JSON) and the first format (`jobs-manifest.json`, one gzipped shard per system) stay
  frozen to Greenhouse, Lever, Ashby, SmartRecruiters and Workday, for apps from before the third.

The build checks every change file before publishing it: the previous copy plus the change file must
reproduce this copy exactly, or only the full copy is published. Apps apply the change files since
their version and check the result against the manifest's fingerprint; when they're too far behind,
a file is missing, or the fingerprint doesn't match, they take the full copy. The previous run's full
copy and shards stay published one more run, for apps part-way through downloading them. Apps keep
the copy in `catalog/jobs/v3-state.txt.br` and remember which companies matched, so after an update
only companies whose jobs changed are checked again. The directory build reads the second format's
full copy for industry tags (`feed.sh`, `readFeedTitles`).

**Format changes:** bump the schema; older apps ignore a feed they don't understand and scan live.

### Hiring activity

After the feed is built, `scripts/catalog/activity.ts` reads today's change file and records each
company's new roles (`packages/core/src/activity.ts`, `scripts/catalog/lib/activity.ts`). A new role
is a job id first seen that day whose title (groupKey's title part: place left out) the company hasn't
listed in the last 60 days, so reposts and one role posted per city don't count; a company's first day
in the feed (or its first day back after it was dropped) is its starting point, not new roles. Titles
are also sorted into internships, graduate and early-career roles, and the rest, from their words.

- `activity-state.json` (kept in the saved state, about 18 MB): per company, its titles of the last
  60 days, new roles per day for 60 days and per month for 13 months. Losing it restarts the records.
- `jobs-activity-<seq>.json.br` (listed as `activity` in `jobs-v2-manifest.json`, with its SHA-256;
  about 0.2 MB): per company, new roles per month (total, internships, graduate), new roles and roles
  posted (from posted dates) in the last 30 days, the day its records start when later than the
  file's `since`, and `e: 1` for mass posters (over 500 open jobs and new ids mostly reposts, or new
  roles over half the open jobs: lists turning over at a hiring system's cap). Mass posters are never
  a hiring surge.

The step may fail without stopping the feed: the manifest then has no `activity` entry that day and
apps keep what they have. A day without a change file (the feed published only a full copy) or a day
the step didn't run goes uncounted. Apps compare the last 30 days with the usual pace after 42 days
of records (`BASELINE_MIN_DAYS`).

In the app, the activity file comes with the feed (checked against the signed manifest's SHA-256,
kept as `catalog/jobs/activity.json.br`, ignored once over 7 days old). Each scan writes
`data/activity.json` for the companies in your history: the feed's numbers where it covers the company,
else the same numbers from your own scans (`localActivity`: records start the day the company was first
scanned). The job drawer shows "Hiring at {company}"; a company with at least 5 new roles in the last 30
days, twice its usual pace or more, gets a "Hiring surge" tag and the Radar's "Only companies with a
hiring surge" filter. Both stay hidden until some company has 6 weeks of records (`meta.json`
`hiringReady`), so nobody sees a filter that can only be empty. None of it changes a job's score.

### Web Bot Auth

The feed can prove who it is with [Web Bot Auth](https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/),
so it can be registered as a Cloudflare verified bot instead of looking like any script that copied
its User-Agent. It's off until the key is set: without it nothing changes.

- **Requests** (`scripts/catalog/lib/web-bot-auth.ts`, used by `jobs.ts` through `HttpClient`'s `sign`
  option): every attempt carries an Ed25519 HTTP Message Signature (RFC 9421) over `@authority` and
  `signature-agent`, tagged `web-bot-auth`, valid 5 minutes, with a nonce and `keyid` = the key's JWK
  thumbprint. `Signature-Agent` is a quoted string naming the site (`"https://www.rawjobs.workers.dev"`,
  or the `SITE_URL` variable), the form Cloudflare's docs ask for. The User-Agent stays as it was.
  The feed signs only in GitHub Actions (`GITHUB_ACTIONS=true`) with the `WEB_BOT_AUTH_KEY` secret
  set. The desktop app never loads the key or this code.
- **Key directory**: the site serves the public key at
  `/.well-known/http-message-signatures-directory` (`application/http-message-signatures-directory+json`,
  a JWK set), signed on every read over `"@authority";req` and tagged
  `http-message-signatures-directory`. That one path runs `apps/site/worker.ts`
  (`run_worker_first` in `apps/site/wrangler.toml`), which needs the same key as a Worker secret.
  Every other path is still served as static files. Without the secret the path is a 404.
- **robots.txt**: 17 connectors (`avature`, `pageup`, `radancy` and others; `robotsAllows` in
  `packages/core/src/robots.ts`) skip what robots.txt disallows for `rawjobs` or `*`, and keep its
  `Crawl-delay` as the host's minimum gap. The others, Workday included, call the vendor's public job
  API (`/wday/cxs/...` on Workday) without reading robots.txt. Workday's robots.txt lists careers-site paths, not that API.
  The feed reads each board once per run (every 6 hours) and backs off on 429s and 5xx.

**Setup (once):**

1. Make a key, outside the repo: `pnpm feed:bot-auth keygen ~/rawjobs-web-bot-auth.pem`. It prints the
   `keyid` and public key. (`openssl genpkey -algorithm ed25519 -out <file>` makes the same kind of key.)
2. Add it to the repo's `data-repo` environment:
   `gh secret set WEB_BOT_AUTH_KEY --env data-repo < ~/rawjobs-web-bot-auth.pem`.
3. Add it to the site's Worker: `cd apps/site`, then
   `pnpm exec wrangler secret put WEB_BOT_AUTH_KEY < ~/rawjobs-web-bot-auth.pem`. Then deploy the
   site (push to `main`, or run **Site** from the Actions tab).
4. Check: `pnpm feed:bot-auth check ~/rawjobs-web-bot-auth.pem`. Cloudflare's test endpoint
   (`crawltest.com/cdn-cgi/web-bot-auth`) answers 401 for a well-formed signature from a key it doesn't
   know yet, 200 once the key is registered, 400 when it can't read the signature. The check also reads
   the site's key directory and says whether it lists the key.
5. Register: in the Cloudflare dashboard, **Manage Account → Configurations → Bot Submission Form**:
   verification method **Request Signature**, validation instructions = the key directory URL
   (`https://www.rawjobs.workers.dev/.well-known/http-message-signatures-directory`). Follow the request
   under **BotBase → Submission history**.

To rotate the key, repeat steps 1 to 4 with a new file; the next feed run and site deploy use it.
To stop signing, delete the `WEB_BOT_AUTH_KEY` secret from the `data-repo` environment.

## Scheduler

GitHub's scheduled crons are best effort: from 6 Oct to 5 Nov 2026 they started 3–10 hours late, and
the contributions workflow (then `17 */3 * * *`) got about 110 of its about 238 slots. So a Cloudflare Worker,
`rawjobs-scheduler` (`services/scheduler`), starts the scheduled workflows on time. It wakes every
5 minutes and dispatches (`workflow_dispatch` on `main`, input `source: scheduler`) each entry of
`SCHEDULE` in `src/index.ts` whose time fell in those 5 minutes:

| Workflow | Scheduler (UTC) | GitHub cron (backup) |
|---|---|---|
| `jobs-daily.yml` | `13 */6 * * *` | `23 */6 * * *` |
| `directory-contributions.yml` | `7 1,7,13,19 * * *` | `17 1,7,13,19 * * *` |
| `data-health.yml` | `27 11,23 * * *` | `37 11 * * *`, `37 23 * * *` |
| `directory-commoncrawl.yml` | `30 13 * * *` | `40 13 * * *` |
| `concepts-weekly.yml` | `31 3 * * 0` | `41 3 * * 0` |

- **Run once per slot:** each entry is 10 minutes before the workflow's GitHub cron, which stays as the
  backup. Scheduler runs are named `<workflow> · scheduler`. `scripts/catalog/slot-covered.mjs` puts
  both triggers in the same slot (from 10 minutes before each cron time), so the later one skips:
  the feed when this slot's feed is already built, the contributions, URL-index and word-list
  workflows when another run of the slot is queued, running or succeeded. Data · health has no
  guard: a second run repeats cheap checks and updates the same issue, nothing more.
- **Contributions on demand:** every 15 minutes the Worker also asks the inbox (`GET /v1/waiting`,
  with `WAITING_TOKEN`) when the newest waiting contribution or move report arrived. When that was
  after the contributions workflow's last run on `main` started, it starts one (input `source: inbox`,
  named `<workflow> · inbox`), so a company a user shares is in the directory within the hour. Something
  a run couldn't take stays waiting with its old time and never starts run after run. Each ask costs
  the inbox two KV list operations (about 200 of the free plan's 1,000 a day).
- **Not scheduled here:** the weekly rebuild (its backup crons and `watchdog.sh` start it) and the
  site's Monday backup deploy (the rebuild starts the deploy).
- **Watching it:** Data · health checks twice a day that every workflow above had a scheduler run
  recently (12 hours for the feed and contributions, 26 for the daily ones, 8 days for the word list)
  and opens (or comments on) one "Scheduler: no runs started" issue if not; it closes the issue once
  they're back. It stays quiet until the Worker has started its first run.
- **Change a time:** edit the workflow's cron and the `SCHEDULE` entry together (cron minus 10
  minutes); `services/scheduler/test/scheduler.test.ts` fails when they disagree, or when an entry
  sends an input the workflow doesn't declare (GitHub refuses those with HTTP 422).

**Deploy** (once, and again when the token expires; not done by CI):

1. Create a fine-grained token (GitHub, Settings, Developer settings, Fine-grained tokens): repository
   access *Only select repositories*, `Tanmay-Mhatre/rawjobs`; permission *Actions: read and write*,
   nothing else. Note its expiry date: when it expires, the dispatches fail with HTTP 401 and the
   "Scheduler: no runs started" issue is what tells you. GitHub's own crons keep running meanwhile.
2. Make a long random string for `WAITING_TOKEN` and give it to the inbox first:
   `cd services/contribute`, `pnpm exec wrangler secret put WAITING_TOKEN`, `pnpm exec wrangler deploy`.
3. `cd services/scheduler`, then `pnpm exec wrangler secret put GITHUB_TOKEN` (paste the token),
   `pnpm exec wrangler secret put WAITING_TOKEN` (the same string) and `pnpm exec wrangler deploy`.
   Without `WAITING_TOKEN` the scheduler still starts the schedule, just not the on-demand runs.

## One-time setup

1. **GitHub permission for workflow files** (once): `gh auth refresh -s workflow`
2. **Public directory repo**: `gh repo create Tanmay-Mhatre/rawjobs-directory --public`, then add the files from `services/directory-repo-template/`.
3. **Seed it** from an existing local build so the first weekly run is quick:
   `pnpm catalog:release --out dist`, then `gh release create directory-YYYY-MM-DD dist/* --latest -R <repo>`;
   and upload `catalog-state.tar.gz` (out/checks.jsonl, out/index-all.jsonl, out/titles.jsonl, out/resolved.json, raw/wikidata/companies.json) to a prerelease tagged `state`.
4. **Inbox** (Cloudflare account needed): in `services/contribute`
   (after `pnpm install` at the repo root) `npx wrangler login`, `npx wrangler kv namespace create INBOX` (put the id in `wrangler.toml`),
   `npx wrangler secret put INBOX_TOKEN` (a long random string), `npx wrangler secret put REPORTER_SECRET`
   (another long random string, kept only in the Worker; it keys the reporter hashes on move reports, and
   without it `/v1/moves` answers 503), `npx wrangler deploy`. `DAILY_CAP`, `PER_KEY_DAILY` (boards a day per network) and `MOVES_DAILY_CAP` are in `wrangler.toml`.
5. **Secrets in the code repo**, in GitHub environments that only `main` may use (Settings →
   Environments; deployment branches: `main` only). Make `data-repo`, `data-signing` and
   `data-rollback` (this one also with the owner as required reviewer), then
   `gh secret set NAME --env ENVIRONMENT` (details: [self-hosting.md](self-hosting.md#tokens)):
   - `INBOX_URL` (`data-repo`): the Worker URL from step 4
   - `INBOX_TOKEN` (`data-repo`): the same string as step 4
   - `DATA_REPO_TOKEN` (`data-repo`): a fine-grained token with *Contents: read and write* on the directory repo only, expiring in 90 days
     (rotation steps: [self-hosting.md](self-hosting.md#tokens))
   - `RAWJOBS_DATA_SIGNING_KEY` (`data-signing`, and a copy in `data-rollback`; nothing else in
     either): the private data signing key (PEM). Apps accept `manifest.json`,
     `jobs-manifest.json` and `jobs-v2-manifest.json` only with a valid `.sig` made with it
     (`packages/core/src/data-signing.ts`; making the key: [self-hosting.md](self-hosting.md#run-your-own-directory))
     The publishing workflows sign what they publish. To sign what's already out there (the first
     time, after a failed signing step, or after changing the key), run **Data · sign what's
     published** from the Actions tab: a minute, no rebuild.
6. **Point apps at the inbox**: set `DEFAULT_CONTRIBUTE_URL` in `packages/core/src/directory.ts` to the Worker URL.

## Roll back the directory

Every publish is a new dated release, so an earlier directory is always there to go back to. But
apps refuse a directory older than the one they have (they compare `published_at`, else
`generated_at`), and the signing jobs refuse to sign a manifest older than the live one
(`scripts/catalog/check-manifest.mjs`). So making an old release the latest again
(`gh release edit <tag> --latest`) no longer rolls installs back. To roll back on purpose:

1. Find the release to go back to: `gh release list -R Tanmay-Mhatre/rawjobs-directory`.
2. Actions → **Data · sign what's published** → Run workflow, with *tag* set to that release and
   *restamp* on (or `gh workflow run sign-data.yml -f tag=<tag> -f restamp=true`).
3. Approve the `restamp` job when GitHub asks: it runs in the `data-rollback` environment.

The job adds a signed `published_at` (now) and `rolled_back_from` (the release it replaces) to that
release's `manifest.json`, keeps its `generated_at`, re-signs it and makes the release the latest.
The files themselves don't change. The next rebuild or contributions run publishes a newer directory
again as usual, so pause those workflows first if the rollback must stay.

## Cost

Free tiers cover it: Cloudflare Workers + KV (well under the daily limits), GitHub Releases for the
files (about 7 MB per directory release, roughly 10–20 MB for the job feed), and GitHub Actions, which
is free and unmetered for public repos.
