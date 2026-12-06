/**
 * The shared job feed (packages/core/src/job-feed.ts): every live directory board's open jobs as slim
 * rows, rebuilt every 6 hours by the "Jobs · feed" workflow. Scans use it to skip companies with nothing
 * for a user; they still fetch the rest live.
 *
 *   pnpm exec tsx scripts/catalog/jobs.ts crawl --group sr|payroll|enterprise|join|rest [--generated ISO]
 *     [--directory out/directory.json] [--out out/jobs] [--max-minutes 240]
 *   pnpm exec tsx scripts/catalog/jobs.ts merge [--generated ISO] [--out out/jobs]
 *   pnpm exec tsx scripts/catalog/jobs.ts [--ats greenhouse,lever]   every group, then merge (local runs)
 *
 * crawl: one group of hiring systems (GROUPS), in parallel with the others on CI. Writes
 *   <out>/groups/<group>/: jobs-<ats>-<stamp>.json.gz (one shard per system), group.json, etags.json,
 *   board-ids.json. Unchanged boards cost an empty 304 (ETags: the one-request feeds). A board that
 *   fails, or that the time limit leaves out, keeps its previous rows and time: clients fetch stale
 *   ones live.
 * merge: every group's shards (a group that failed: its previous saved copy) into the published files:
 *   the first format (jobs-manifest.json + shards, the five original systems only), the second
 *   (jobs-v2-*, the same five) and the third (jobs-v3-*, every system); see lib/feed-v2.ts. Plus stats.json
 *   with per-system numbers and alerts. Upload manifests last.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  connectors,
  FileBoardIds,
  HOST_DELAYS,
  HttpClient,
  JOB_BOARDS,
  jobCompanyKey,
  JOB_FEED_SCHEMA,
  HttpError,
  HostSkippedError,
  NotModifiedError,
  refOfEntry,
  type CompanyRef,
  type DirectoryEntry,
  type FeedRow,
  type HttpCache,
  type JobFeedManifest,
  type JobFeedShard,
} from "@rawjobs/core";
import { readDenylist } from "./lib/denylist";
import { readFeed, stateOf, writeFeed } from "./lib/feed-v2";
import { feedSigner } from "./lib/web-bot-auth";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** Every hiring system with a connector (job boards aren't in the directory). */
export const FEED_ATS = Object.keys(connectors).filter((a) => !(JOB_BOARDS as readonly string[]).includes(a));
/** The first and second formats stay as apps from before the third know them: these five systems. */
export const ORIGINAL_ATS = ["greenhouse", "lever", "ashby", "smartrecruiters", "workday"];
/** CI runs one job per group, so the slow shared APIs don't hold each other up. "rest": every other system. */
export const GROUPS: Record<string, string[]> = {
  sr: ["smartrecruiters"],
  payroll: ["paylocity", "paycom", "hireology", "workable"],
  enterprise: ["workday", "icims", "oracle", "successfactors", "taleo", "phenom", "eightfold", "avature", "radancy"],
  // ~13,000 small boards on one host: in "rest" it used the whole time limit and left half unread.
  join: ["join"],
  // ~11,600 boards on one host, one request each: in "rest" it took ~195 of the 240 minutes alone (5 Nov).
  engage: ["engage"],
  rest: [],
};
export const atsOfGroup = (group: string): string[] => {
  const named = new Set(Object.values(GROUPS).flat());
  return group === "rest" ? FEED_ATS.filter((a) => !named.has(a)) : (GROUPS[group] ?? []).filter((a) => FEED_ATS.includes(a));
};

/**
 * Companies in flight per hiring system: shared API hosts just queue (HttpClient paces each host).
 * Eightfold one at a time: its CDN refuses a CI runner's whole IP past about a request a second overall.
 */
const WORKERS: Record<string, number> = {
  // 20 until Workday began answering 429 to the runner after ~700 boards (16 Nov 2026; see BUDGETED).
  workday: 10,
  icims: 10,
  successfactors: 8,
  join: 6,
  eightfold: 1,
  // One firewall across tenants, like Eightfold's CDN (CI_BOARD_GAPS). ~30 min, inside enterprise's ~90.
  avature: 1,
  // Enough boards in flight to reach each shared pace with slow answers (lanes ≈ rate × seconds a board).
  // SmartRecruiters allows 8 requests at once.
  smartrecruiters: 8,
  paycom: 10,
  paylocity: 8,
  // HTML pages answered slowly, so several boards in flight to keep up with the host's 1 s gap ("rest" isn't
  // adaptive). Its ~3 h runs (Dec 2026) were not about lanes: one tenant's bot challenge slowed the whole host
  // to 5 s a request (http.ts now leaves a challenge alone), and its place lookups never parsed, so repeated.
  jobvite: 8,
  workable: 6,
  dayforce: 6,
};
/** Groups whose shared APIs are paced adaptively (see the HttpClient in crawl). */
const ADAPTIVE_GROUPS = new Set(["join", "payroll", "sr"]);
/**
 * The feed's own ceilings, below the app's (http.ts PACES), for APIs held for an hour from one CI IP.
 * Workable at 3/s drew 104 × 429 and 67 slow-downs (test run 39659100795), and still 24 slow-downs at 2/s
 * (39727895352); at a fixed 1/s it drew none.
 * SmartRecruiters ran at 3.3/s with no 429s in two real runs (39776553388, 39829420348), so it now takes
 * the app's ceiling of 5/s (docs/plans/actions-speedup, decision 1). JOIN keeps the app's 3/s: a cap of
 * 2.5 drew as many 429s (see CLIMB_HOLD_MS).
 */
const CI_PACE_CEILINGS: Record<string, number> = { workable: 1.5 };
/**
 * How long a group's pace holds after a slow-down before it climbs again (otherwise 60 s). JOIN answers
 * 429 at any pace we tried, a short-window quota rather than a rate: with a 60 s hold and a 2.5/s cap it
 * took 171 min (159 × 429; run 39829420348), the hold leaving it at half pace for most of the run; with
 * no hold it took 112-113 min but drew 780-814 × 429, ~5% of its requests (39876788840, 39910168772).
 * 15 s lets the quota's window pass before climbing again.
 */
const CLIMB_HOLD_MS: Record<string, number> = { join: 15_000 };
/**
 * The feed's pace per shared API host, faster than the app's own (HOST_DELAYS): one read per board per
 * run, from CI only. Any 429 still slows a host down for the rest of the run. In ADAPTIVE_GROUPS a host
 * with a shared pace (paceOf) ignores its gap here; the gap applies again if the group stops being adaptive.
 */
const CI_HOST_DELAYS: Record<string, number> = {
  ...HOST_DELAYS,
  "api.smartrecruiters.com": 500,
  "recruiting.paylocity.com": 550,
  "www.paycomonline.net": 667,
  // No shared pace (not in PACES), so a fixed gap: at the 1 s default it was payroll's slowest system.
  "api.hireology.com": 500,
  // One CSRF pair now serves every board (connectors/dayforce.ts), so each board is just its searches.
  "jobs.dayforcehcm.com": 400,
};
/**
 * Hiring systems whose every board is its own host, with the gap the feed keeps on each. Eightfold's CDN
 * (CloudFront) refuses (403) a CI runner's IP for every board after a few minutes at ~1.6 requests a second
 * across boards; with one board in flight (WORKERS), 1.25 s keeps it at ~0.8. Home connections aren't refused.
 * Avature's tenants share one firewall that answers 406 a few pages into most boards once ~50 boards are read
 * 4 at a time at the 1 s default (27 of 49 on 29 Oct, 37 of 57 on 4 Nov); same pace as Eightfold.
 */
const CI_BOARD_GAPS: Record<string, number> = { eightfold: 1_250, avature: 1_250 };

/** A board's host: Eightfold's slug is its host (own hosts included), Avature's is the tenant. */
const boardHost = (e: { ats: string; slug: string }) => (e.ats === "avature" ? `${e.slug}.avature.net` : e.slug).toLowerCase();

/** The gap per board host for CI_BOARD_GAPS' systems, from the directory. */
export function slowHosts(directory: { ats: string; slug: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of directory) {
    const gap = CI_BOARD_GAPS[e.ats];
    if (gap) out[boardHost(e)] = gap;
  }
  return out;
}
/** Feeds that are one request per board, so a 304 means nothing changed. Personio's: one host per board. */
const ETAG_HOSTS = new Set(["boards-api.greenhouse.io", "api.lever.co", "api.eu.lever.co", "api.ashbyhq.com"]);
export const etagFor = (url: string) => {
  const host = new URL(url).host;
  return ETAG_HOSTS.has(host) || host.endsWith(".jobs.personio.com");
};
/** Entries not refreshed for this long are dropped. */
const DROP_AFTER_DAYS = 7;
/** A run-over-run change this large in the jobs of the same companies (or a fall this large in companies) is flagged. */
const ALERT_CHANGE = 0.2;
/** A system whose boards fail this often (of at least ALERT_MIN tried) is flagged. */
const ALERT_FAILED = 0.3;
const ALERT_MIN = 20;
/** A system where more than this share of the quiet boards read on their turn had changed: resting delays its new jobs. */
const ALERT_WOKE = 0.1;
/** This many boards read with not one job between them: the connector reads nothing (a vendor changed its API). Not fewer:
 * empty boards are quiet and rest, so a few read on their turn can all be empty on a healthy system. */
const ALERT_EMPTY_BOARDS = 20;
/** A system where more than this share of the postings read were malformed (of at least ALERT_MIN). */
const ALERT_MALFORMED = 0.2;
/** This many failed boards in a row stops a system for the run (a blocked runner, across all its hosts). */
const BREAK_ATS_AFTER = 100;
/** Vague-location jobs ("3 Locations") looked up per company per run; the rest wait for the next run. */
const DESCRIBES_PER_COMPANY = 25;
/**
 * Systems that stop the runner's whole IP after a budget of requests, not a rate: Avature answers 406 to every
 * board once a run has read ~30 of its ~57 (4 Nov: boards 1-32 read, 33-57 all 406, at 1 board and 1.25 s).
 * They stop after a few failures in a row (one dead board alone mustn't stop them) and read the boards read
 * longest ago first, so the boards a run doesn't reach go first in the next one.
 * Workday (from 16 Nov 2026) and Personio (from 16 Nov 18:13) do the same at a larger budget: Workday answers 429
 * on every tenant after ~700 boards (run 44842336209: 725 read, then 4,877 × 429), Personio's CDN after ~1,000
 * (1,023 read, then 103 × 429), and both answer from a home connection. Read in turns, every board is still
 * read within about three days (Workday: ~7,400 boards at ~700 a run, 4 runs a day), inside the 7-day drop.
 * Workable (from 28 Nov 2026 12:13) answers the runner 429 ("temporarily throttled", retry-after: 0) after the
 * same 120 boards every run, the first 120 in directory order, so without turns the other ~4,050 were never read;
 * a home connection is answered. Its feed read now leaves out descriptions (listOnly), ~7 times less to send.
 */
const BUDGETED: Record<string, { breakAfter: number; describes: number }> = {
  avature: { breakAfter: 3, describes: 5 },
  workday: { breakAfter: 25, describes: DESCRIBES_PER_COMPANY },
  personio: { breakAfter: 10, describes: DESCRIBES_PER_COMPANY },
  workable: { breakAfter: 10, describes: DESCRIBES_PER_COMPANY },
};
const breakAfter = (ats: string) => BUDGETED[ats]?.breakAfter ?? BREAK_ATS_AFTER;
/**
 * Systems that may refuse every reader, read only after a probe. Workday's Cloudflare has answered 429 with a bot
 * challenge (cf-mitigated: challenge) to every request since ~16 Nov 2026, from the runner and from a home
 * connection alike (it lets a browser through, not our HTTP client), so pacing can't help and we don't try to get
 * past it. A run first reads boards one at a time: one read means the system is open again and the rest follow as
 * usual; `refusals` refused first means it is paused for the run: its rows age out (DROP_AFTER_DAYS) and its "needs a
 * look" issue says it's paused, and stays open until the system is read again. The app tells users and links the
 * careers page.
 * A board that fails another way (a dead one) doesn't decide; at most PROBE_MAX boards are tried.
 */
const PROBED: Record<string, { refusals: number }> = { workday: { refusals: 3 } };
const PROBE_MAX = 10;
/** Failed boards printed per system and reason in the run log. */
const FAIL_EXAMPLES = 3;

/**
 * Quiet boards rest between reads, on every system. A board whose jobs came back the same `quietAfter` reads
 * in a row (an empty board too) is read in one feed run out of `every`, its turn picked from its key, so each
 * run reads about the same share; any change makes it busy again (read every run). A board whose rows are
 * maxHours old is read whatever its turn (a missed or failed run). Turns by age alone put every board on the
 * same run (all read 18:13, 6-7 Nov: 192 min, then ~5 min the other three). Once a day stays well inside the
 * app's 3-day feed age (FEED_MAX_AGE_DAYS) and the 7-day drop.
 *
 * About 3% of companies change between two runs (6,093 of 190,922 on 4 Dec 2026), yet every run read every
 * board: ~226,000 requests. Most systems send no ETag, so a 304 can't spare those reads. A board rests only
 * after a whole day unchanged (QUIET_AFTER_DEFAULT reads); the price is that a new job on such a board can
 * reach the feed up to a day later, so each run counts how many quiet boards had changed when read on their
 * turn (`woke`), and a system where too many had raises an alert (ALERT_WOKE).
 *
 * Engage, Workable and Personio rest after two unchanged reads (QUIET_AFTER), as they did before the rest:
 * Engage sends no ETag (Cache-Control: private), and Workable and Personio refuse the runner after a budget
 * of reads (BUDGETED), so resting their quiet boards leaves that budget to the boards that change.
 */
type Rest = { every: number; maxHours: number; quietAfter: number };
export const QUIET_AFTER = 2;
export const QUIET_AFTER_DEFAULT = 4;
const REST_DEFAULT: Rest = { every: 4, maxHours: 26, quietAfter: QUIET_AFTER_DEFAULT };
const RESTED: Record<string, Rest> = {
  engage: { ...REST_DEFAULT, quietAfter: QUIET_AFTER },
  workable: { ...REST_DEFAULT, quietAfter: QUIET_AFTER },
  personio: { ...REST_DEFAULT, quietAfter: QUIET_AFTER },
};
export const restOf = (ats: string): Rest => RESTED[ats] ?? REST_DEFAULT;
/** The feed runs every 6 hours (jobs-daily.yml): a run's turn is its 6-hour window. */
const RUN_HOURS = 6;
/** A board's turn, 0 to every-1, the same every run. */
const turnOf = (key: string, every: number) => createHash("sha1").update(key).digest().readUInt32BE(0) % every;
/** Whether this run (by its 6-hour window) is the board's turn. */
const onTurn = (key: string, every: number, now: number) => turnOf(key, every) === Math.floor(now / (RUN_HOURS * 3_600_000)) % every;
/** Whether a board is quiet enough to rest when it isn't its turn. */
export const isQuiet = (ats: string, quietRuns: number) => quietRuns >= restOf(ats).quietAfter;
/** Whether a board can skip this run: quiet long enough, not its turn, and its rows read recently enough. */
export function rests(ats: string, key: string, quietRuns: number, fetchedAt: string | undefined, now: number): boolean {
  const r = restOf(ats);
  if (!isQuiet(ats, quietRuns) || !fetchedAt) return false;
  if (now - Date.parse(fetchedAt) >= r.maxHours * 3_600_000) return false;
  return !onTurn(key, r.every, now);
}

/**
 * Boards that are gone (a 404 or 410, or the system says the company or board isn't there) GONE_AFTER runs in
 * a row are read once a day, not every run: their turn comes one run in GONE_EVERY, like a quiet board's. A
 * board that answers again is read every run from the next one. Refusals (403, 429), timeouts and server
 * errors never count: those are a host, not the board. On 4 Dec 2026 6,268 JOIN boards answered "not found"
 * every run. A failed board keeps its rows (until the 7-day drop) whether it was read or rested.
 */
export const GONE_AFTER = 2;
const GONE_EVERY = 4;
/** Whether a read failed because the board (or company) isn't there any more. */
export function isGone(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 404 || err.status === 410;
  if (err instanceof HostSkippedError || !(err instanceof Error)) return false;
  return /\bnot found\b|no longer exists/i.test(err.message) && !/timed out/i.test(err.message);
}
/** Whether a gone board skips this run: gone GONE_AFTER runs in a row and not its turn. */
export const restsGone = (key: string, goneRuns: number, now: number) => goneRuns >= GONE_AFTER && !onTurn(key, GONE_EVERY, now);

/** Boards in the order to read them: for BUDGETED and RESTED systems, the one read longest ago (or never) first. */
export function readOrder<T>(ats: string, todo: T[], lastRead: (e: T) => string | undefined): T[] {
  if (!BUDGETED[ats] && !RESTED[ats]) return todo;
  const at = (e: T) => Date.parse(lastRead(e) ?? "") || 0;
  return [...todo].sort((a, b) => at(a) - at(b));
}

type Entry = DirectoryEntry & { key: string; status: string };
type AtsStats = {
  companies: number;
  jobs: number;
  fetched: number;
  notModified: number;
  failed: number;
  kept: number;
  skipped: number;
  /** Quiet boards not read this run (rests): their rows stand, with the time they were read. */
  rested?: number;
  /** Quiet boards read on their turn, and how many of them had changed (a new job the rest delayed). */
  quietReads?: number;
  woke?: number;
  /** Gone boards not read this run (restsGone). */
  goneRested?: number;
  /** Of the failed boards, those already gone last run and gone again: expected, so not counted in the failed share. */
  goneAgain?: number;
  /** Jobs on the boards read (or confirmed unchanged) this run: none means a broken connector. */
  readJobs?: number;
  /** Jobs read without a title, link or id (kept, but a sign of a changed API). */
  unusable?: number;
  partial: number;
  described: number;
  badRows: number;
  tripped: boolean;
  /** PROBED: the probe's boards were all refused (a bot challenge), so the system wasn't read this run. */
  paused?: boolean;
  seconds: number;
  /** Failed boards by reason ("HTTP 429", "timeout"), so an alert says what went wrong. */
  reasons?: Record<string, number>;
  /** Jobs before and after of the companies in both runs: a growing directory alone moves no alert. */
  same?: { before: number; after: number };
};
type GroupFile = { group: string; generated_at: string; seconds: number; shards: JobFeedManifest["shards"]; stats: Record<string, AtsStats>; http: HttpClient["stats"] };

/** Keeps only ETags: on a 304 the client throws NotModifiedError and the previous rows are reused. */
class EtagStore implements HttpCache {
  readonly etags: Record<string, string>;
  constructor(...files: string[]) {
    const file = files.find((f) => existsSync(f));
    this.etags = file ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
  }
  get(url: string) {
    const etag = this.etags[url];
    return etag && etagFor(url) ? { etag } : undefined;
  }
  set(url: string, etag: string) {
    if (etagFor(url)) this.etags[url] = etag;
  }
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
};

const readShard = (dir: string, shards: JobFeedManifest["shards"] | undefined, ats: string): JobFeedShard | undefined => {
  const name = shards?.[ats]?.file;
  try {
    return name && existsSync(join(dir, name)) ? (JSON.parse(gunzipSync(readFileSync(join(dir, name))).toString("utf8")) as JobFeedShard) : undefined;
  } catch {
    return undefined;
  }
};

const writeShard = (dir: string, ats: string, stamp: string, shard: JobFeedShard) => {
  const gz = gzipSync(JSON.stringify(shard), { level: 9 });
  const file = `jobs-${ats}-${stamp}.json.gz`;
  writeFileSync(join(dir, file), gz);
  const companies = Object.keys(shard.companies).length;
  const jobs = Object.values(shard.companies).reduce((n, c) => n + c.jobs.length, 0);
  return { file, sha256: createHash("sha256").update(gz).digest("hex"), bytes: gz.length, companies, jobs };
};

const stampOf = (generated: string) => generated.replace(/[-:]/g, "").slice(0, 13);

/** Read one group's hiring systems into <out>/groups/<group>. */
async function crawl(out: string, group: string, generated: string, directoryFile: string, deadline: number, only?: string[]) {
  const dir = join(out, "groups", group);
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const atses = only ?? atsOfGroup(group);
  const denied = readDenylist();
  const directory = (JSON.parse(readFileSync(directoryFile, "utf8")) as { companies: Entry[] }).companies;
  // The group's own saved copy; before the first one, the single-job feed's (the first format, in <out>).
  const previousGroup = readJson<GroupFile>(join(dir, "group.json"));
  const legacy = previousGroup ? undefined : readJson<JobFeedManifest>(join(out, "jobs-manifest.json"));
  // The first format only has the original systems: without the group's copy (lost, or never saved), the
  // others' rows come from the published full copy, or every board that fails this run would lose its jobs.
  let v3: ReturnType<typeof readFeed> | null = null;
  const fromV3 = (ats: string): JobFeedShard["companies"] => {
    if (previousGroup) return {};
    if (v3 === null) v3 = readFeed(out, 3);
    const state = v3?.state;
    if (!state) return {};
    const partial = new Set(state.partial ?? []);
    const rows: JobFeedShard["companies"] = {};
    for (const [key, jobs] of Object.entries(state.jobs)) {
      const at = state.verified[key];
      if (key.startsWith(`${ats}:`) && at) rows[key] = { fetched_at: at, jobs, ...(partial.has(key) ? { partial: true } : {}) };
    }
    return rows;
  };
  const etags = new EtagStore(join(dir, "etags.json"), join(out, "etags.json"));
  // Ids some boards' APIs need, learned once (board-ids.ts).
  const ids = new FileBoardIds(join(dir, "board-ids.json"));
  // Unchanged reads in a row per board (rests), and gone reads in a row (restsGone).
  const quiet = readJson<Record<string, number>>(join(dir, "quiet.json")) ?? {};
  const failing = readJson<Record<string, number>>(join(dir, "failing.json")) ?? {};
  const http = new HttpClient({
    cache: etags,
    timeoutMs: 20_000,
    retries: 2,
    backoffMs: 3_000,
    breakAfter: 8,
    hostDelays: { ...CI_HOST_DELAYS, ...slowHosts(directory) },
    // These groups are paced like the app paces them (http.ts paceOf: each API up to its ceiling, halved on
    // a 429 and back up after). A fixed gap that a 429 doubles stays doubled for the run: two early 429s
    // left JOIN at 1.2 s for 4 h. Payroll's slowest host, Paycom's API, had no gap of its own (1 s default).
    adaptive: ADAPTIVE_GROUPS.has(group),
    // After a halving, hold for a minute: an hour at the ceiling from one IP must not keep re-testing a limit.
    climbHoldMs: CLIMB_HOLD_MS[group] ?? 60_000,
    paceCeilings: CI_PACE_CEILINGS,
    // A paced API that fails 8 times in a row rests and is tried again, instead of every one of its boards
    // keeping stale rows for the rest of the run.
    hostRests: ADAPTIVE_GROUPS.has(group),
    userAgent: "RawJobs-feed/0.2 (open-source job radar; one read per board every 6 hours; https://github.com/Tanmay-Mhatre/rawjobs)",
    // Web Bot Auth: signed only in CI with the WEB_BOT_AUTH_KEY secret set; unsigned otherwise.
    sign: await feedSigner(),
  });
  if (http.signing) console.log("Web Bot Auth: requests are signed");
  const now = new Date(generated);
  const stamp = stampOf(generated);
  const result: GroupFile = { group, generated_at: generated, seconds: 0, shards: {}, stats: {}, http: http.stats };

  await Promise.all(
    atses.map(async (ats) => {
      const t0 = Date.now();
      const connector = connectors[ats as CompanyRef["ats"]];
      const s: AtsStats = (result.stats[ats] = { companies: 0, jobs: 0, fetched: 0, notModified: 0, failed: 0, kept: 0, skipped: 0, partial: 0, described: 0, badRows: 0, tripped: false, seconds: 0 });
      if (!connector) return;
      const previous = (previousGroup ? readShard(dir, previousGroup.shards, ats) : readShard(out, legacy?.shards, ats))?.companies ?? fromV3(ats);
      const companies: JobFeedShard["companies"] = {};
      const seen = new Set<string>();
      const todo = readOrder(
        ats,
        directory.filter((e) => {
          if (e.ats !== ats || e.status !== "live" || denied(e)) return false;
          const key = jobCompanyKey(e);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
        (e) => previous[jobCompanyKey(e)]?.fetched_at,
      );
      const describesPer = BUDGETED[ats]?.describes ?? DESCRIBES_PER_COMPANY;
      const keep = (key: string) => {
        const p = previous[key];
        if (p && now.getTime() - Date.parse(p.fetched_at) <= DROP_AFTER_DAYS * 86_400_000) {
          companies[key] = p;
          s.kept++;
        }
      };
      let streak = 0;
      let refusals = 0;
      let next = 0;
      const worker = async (done: () => boolean) => {
        while (next < todo.length && !done()) {
          const e = todo[next++]!;
          const key = jobCompanyKey(e);
          if (Date.now() > deadline || s.tripped) {
            s.skipped++;
            keep(key);
            continue;
          }
          if (previous[key] && rests(ats, key, quiet[key] ?? 0, previous[key]!.fetched_at, now.getTime())) {
            companies[key] = previous[key]!;
            s.rested = (s.rested ?? 0) + 1;
            continue;
          }
          if (restsGone(key, failing[key] ?? 0, now.getTime())) {
            keep(key);
            s.goneRested = (s.goneRested ?? 0) + 1;
            continue;
          }
          const wasQuiet = !!previous[key] && isQuiet(ats, quiet[key] ?? 0);
          // refOfEntry keeps careers_url, which SuccessFactors boards need.
          const ref = refOfEntry(e);
          let partial = false;
          try {
            // The feed keeps list fields only (FeedRow), never descriptions.
            const raws = await connector.fetch(ref, { http, now, ids, partial: () => (partial = true), listOnly: true });
            const before = new Map((previous[key]?.jobs ?? []).map((r) => [r[0], r]));
            let describes = 0;
            const rows: FeedRow[] = [];
            for (const raw of raws) {
              let j: ReturnType<typeof connector.normalize>;
              try {
                j = connector.normalize(raw, ref);
              } catch {
                // One malformed posting (Workday lists some without a path) mustn't cost the whole board.
                s.badRows++;
                continue;
              }
              // Without a title, link or id a job is of little use: counted for the alert, kept as before.
              if (!j.id?.trim() || !j.title?.trim() || !j.url?.trim()) s.unusable = (s.unusable ?? 0) + 1;
              const id = j.id.slice(key.length + 1);
              const was = before.get(id);
              // The earlier posted date: relative dates ("30+ Days Ago") would otherwise move every run.
              let posted = j.postedAt ? j.postedAt.slice(0, 10) : null;
              if (was?.[4] && (!posted || was[4] < posted)) posted = was[4];
              const row: FeedRow = [id, j.title, j.location, j.workplace, posted];
              // "3 Locations": look up where once per job id, and carry it from run to run.
              if (connector.vagueLocation?.(raw) && connector.describe) {
                let resolved = was && was[2] === j.location ? was[5] : undefined;
                if (resolved === undefined && describes < describesPer && Date.now() < deadline) {
                  describes++;
                  try {
                    const d = await connector.describe(raw, ref, { http, now });
                    if (typeof d !== "string" && d.location) resolved = d.location;
                    s.described++;
                  } catch {
                    // Next run.
                  }
                }
                if (resolved !== undefined) row.push(resolved);
              }
              rows.push(row);
            }
            companies[key] = { fetched_at: generated, jobs: rows, ...(partial ? { partial: true } : {}) };
            const same = !partial && !!previous[key] && JSON.stringify(previous[key]!.jobs) === JSON.stringify(rows);
            if (same) quiet[key] = (quiet[key] ?? 0) + 1;
            else delete quiet[key];
            if (wasQuiet) {
              s.quietReads = (s.quietReads ?? 0) + 1;
              if (!same) s.woke = (s.woke ?? 0) + 1;
            }
            delete failing[key];
            s.readJobs = (s.readJobs ?? 0) + rows.length;
            if (partial) s.partial++;
            s.fetched++;
            streak = 0;
          } catch (err) {
            if (err instanceof NotModifiedError && previous[key]) {
              companies[key] = { ...previous[key]!, fetched_at: generated };
              // The same jobs as last time, like an identical read.
              quiet[key] = (quiet[key] ?? 0) + 1;
              if (wasQuiet) s.quietReads = (s.quietReads ?? 0) + 1;
              delete failing[key];
              s.readJobs = (s.readJobs ?? 0) + previous[key]!.jobs.length;
              s.notModified++;
              streak = 0;
            } else {
              s.failed++;
              if (isGone(err)) {
                if (failing[key]) s.goneAgain = (s.goneAgain ?? 0) + 1;
                failing[key] = (failing[key] ?? 0) + 1;
              }
              const reason = failReason(err);
              const reasons = (s.reasons ??= {});
              reasons[reason] = (reasons[reason] ?? 0) + 1;
              // A few examples per reason in the run log; all of them with FEED_DEBUG.
              if (process.env.FEED_DEBUG || reasons[reason] <= FAIL_EXAMPLES)
                console.error(`${ats} failed: ${key}: ${(err as Error).message}${err instanceof HttpError && err.detail ? ` [${err.detail}]` : ""}`);
              keep(key);
              // A blocked runner fails every board of a system, across all its hosts: stop asking. For a budgeted
              // system only refusals count, or a few dead boards (read longest ago, so first) would stop it every run.
              // A host skipped for failing again and again (Workday's tenants after their 429s) counts as a refusal too.
              const refused = err instanceof HostSkippedError || (err instanceof HttpError && [403, 406, 429].includes(err.status ?? 0));
              if (refused) refusals++;
              if (BUDGETED[ats] && !refused) streak = 0;
              else if (++streak >= breakAfter(ats) && !s.tripped) {
                s.tripped = true;
                // Measures the budget: how long and how many requests (the whole group's) before the block.
                console.error(`${ats}: stopped after ${s.fetched} boards read, ${Math.round((Date.now() - t0) / 1000)} s, ${http.stats.requests} requests in the group`);
              }
            }
          }
        }
      };
      const probe = PROBED[ats];
      if (probe) {
        const read = () => s.fetched + s.notModified > 0;
        await worker(() => read() || refusals >= probe.refusals || next >= PROBE_MAX);
        if (!read() && refusals >= probe.refusals) {
          s.paused = s.tripped = true;
          console.error(`${ats}: paused for this run: ${refusals} boards refused (bot challenge) before any was read`);
        }
      }
      await Promise.all(Array.from({ length: Math.min(WORKERS[ats] ?? 4, todo.length || 1) }, () => worker(() => false)));
      result.shards[ats] = writeShard(dir, ats, stamp, { schema: JOB_FEED_SCHEMA, ats, generated_at: generated, companies });
      s.companies = result.shards[ats]!.companies;
      s.jobs = result.shards[ats]!.jobs;
      s.seconds = Math.round((Date.now() - t0) / 1000);
      s.same = sameJobs(previous, companies);
      console.error(
        `${ats}: ${s.companies} companies, ${s.jobs} jobs (${s.fetched} fetched, ${s.notModified} unchanged, ${s.failed} failed${s.failed ? ` [${describeReasons(s.reasons)}]` : ""}, ${s.skipped} skipped${s.paused ? " (paused: refused by a bot challenge)" : s.tripped ? " after too many failures in a row" : ""}, ${s.rested ? `${s.rested} quiet ones rested, ` : ""}${s.quietReads ? `${s.woke ?? 0} of ${s.quietReads} quiet ones read had changed, ` : ""}${s.goneRested ? `${s.goneRested} gone ones rested, ` : ""}${s.partial} partial, ${s.described} places looked up, ${s.badRows} malformed postings) in ${s.seconds} s`,
      );
    }),
  );
  result.seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(join(dir, "etags.json"), JSON.stringify(etags.etags));
  // Only boards still in the directory, so the file doesn't grow with removed ones.
  const listed = new Set(directory.map((e) => jobCompanyKey(e)));
  writeFileSync(join(dir, "quiet.json"), JSON.stringify(Object.fromEntries(Object.entries(quiet).filter(([k]) => listed.has(k)))));
  writeFileSync(join(dir, "failing.json"), JSON.stringify(Object.fromEntries(Object.entries(failing).filter(([k]) => listed.has(k)))));
  ids.save();
  const current = new Set(Object.values(result.shards).map((x) => x.file));
  for (const f of readdirSync(dir)) if (/^jobs-.+\.json\.gz$/.test(f) && !current.has(f)) rmSync(join(dir, f));
  writeFileSync(join(dir, "group.json"), `${JSON.stringify(result, null, 2)}\n`);
  console.error(`Group ${group}: ${result.seconds} s, ${http.stats.requests} requests, ${http.stats.notModified} unchanged.`);
}

export type Alert = { ats?: string; text: string };

/** Why a board failed, grouped across boards: "HTTP 429", "timeout", or the message without its URLs and names. */
export function failReason(err: unknown): string {
  if (err instanceof HttpError && err.status) return `HTTP ${err.status}`;
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out/i.test(message)) return "timeout";
  return (
    message
      .replace(/\s*\(https?:\/\/[^)]*\)/g, "")
      .replace(/https?:\/\/\S+/g, "<url>")
      .replace(/"[^"]*"/g, '"…"')
      .replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi, "<host>")
      .replace(/\d+/g, "N")
      .slice(0, 80) || "unknown"
  );
}

/** "HTTP 429 ×600, timeout ×259": most common first. */
export function describeReasons(reasons: Record<string, number> | undefined, max = 3): string {
  const sorted = Object.entries(reasons ?? {}).sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, max).map(([r, n]) => `${r} ×${n}`);
  if (sorted.length > max) shown.push(`${sorted.length - max} more`);
  return shown.join(", ");
}

/** Jobs before and after of the companies in both runs, leaving out partial boards (capped, or refused partway). */
export function sameJobs(previous: JobFeedShard["companies"], current: JobFeedShard["companies"]): { before: number; after: number } {
  const same = { before: 0, after: 0 };
  for (const [key, c] of Object.entries(current)) {
    const p = previous[key];
    if (!p || c.partial) continue;
    same.before += p.jobs.length;
    same.after += c.jobs.length;
  }
  return same;
}

/** A swing in the jobs of the companies in both runs, or undefined when it's small (or too few jobs to tell). */
export function sameSwing(same: { before: number; after: number } | undefined): string | undefined {
  if (!same || same.before < 100 || Math.abs(same.after - same.before) / same.before <= ALERT_CHANGE) return undefined;
  return `jobs at the same companies ${same.before} -> ${same.after}`;
}

/**
 * One system's alerts from its run stats: a stop, many failed boards, a big swing in jobs, boards read with no
 * jobs at all or mostly malformed ones (a vendor changed an API it never documented: no error, just nothing
 * usable), too many quiet boards changed, or a pause (PROBED).
 */
export function systemAlerts(ats: string, s: AtsStats): Alert[] {
  const alerts: Alert[] = [];
  const why = s.reasons ? ` (${describeReasons(s.reasons)})` : "";
  // A paused system (PROBED) was refused before any board was read: nothing else to say about it.
  if (s.paused) return [{ ats, text: `${ats}: paused this run: the first boards were all refused${why}, so none was read` }];
  // A board gone last run and gone again (read on its daily turn, restsGone) is no news: leave it out of the share,
  // or a system with many dead boards (JOIN) would alert every run. A board newly gone still counts.
  const again = s.goneAgain ?? 0;
  const failed = s.failed - again;
  const tried = s.fetched + s.notModified + failed;
  // A budgeted system stopping part-way is expected (its skipped boards go first next run): only none read is news.
  if (s.tripped && !(BUDGETED[ats] && s.fetched > 0))
    alerts.push({ ats, text: `${ats}: stopped after ${breakAfter(ats)} failed boards in a row (${s.failed} failed, ${s.skipped} skipped)${why}; a host may be blocking the runner` });
  else if (tried >= ALERT_MIN && failed / tried > ALERT_FAILED)
    alerts.push({ ats, text: `${ats}: ${Math.round((100 * failed) / tried)}% of ${tried} boards failed${again ? ` (leaving out ${again} still gone since last run)` : ""}${why}` });
  const swing = sameSwing(s.same);
  if (swing) alerts.push({ ats, text: `${ats}: ${swing}` });
  const read = s.fetched + s.notModified;
  // readJobs is missing from a group saved before it was counted: no alert then.
  if (s.readJobs === 0 && read >= ALERT_EMPTY_BOARDS) alerts.push({ ats, text: `${ats}: ${read} boards read, not one job between them; the connector may be broken` });
  // Thrown postings (badRows) are left out of readJobs; unusable ones are in it.
  const bad = s.badRows + (s.unusable ?? 0);
  const postings = (s.readJobs ?? 0) + s.badRows;
  if (bad >= ALERT_MIN && bad / postings > ALERT_MALFORMED) alerts.push({ ats, text: `${ats}: ${bad} of ${postings} postings malformed (no title, link or id); the connector may be broken` });
  if ((s.quietReads ?? 0) >= ALERT_MIN && (s.woke ?? 0) / s.quietReads! > ALERT_WOKE)
    alerts.push({ ats, text: `${ats}: ${s.woke} of ${s.quietReads} quiet boards had changed when read on their turn; resting them delays new jobs` });
  return alerts;
}

/**
 * How much of the feed this run read: companies in it against the previous feed, and how many were read
 * (or confirmed unchanged) this run rather than kept from an earlier one. The proof that a speed-up
 * dropped no company.
 */
export function feedCoverage(companies: JobFeedShard["companies"], previous: number | undefined, generated: string) {
  const all = Object.values(companies);
  const thisRun = all.filter((c) => c.fetched_at === generated).length;
  return { companies: all.length, previous: previous ?? null, this_run: thisRun, kept: all.length - thisRun, jobs: all.reduce((n, c) => n + c.jobs.length, 0) };
}

/** Every group's shards into the published files. */
async function merge(out: string, generated: string) {
  // How long each part takes, for the workflow log (the step has run 15+ minutes).
  let lapAt = Date.now();
  const lap = (what: string) => {
    console.error(`Merge: ${what} in ${((Date.now() - lapAt) / 1000).toFixed(1)} s`);
    lapAt = Date.now();
  };
  const previousManifest = readJson<JobFeedManifest>(join(out, "jobs-manifest.json"));
  const stamp = stampOf(generated);
  const everyone: JobFeedShard["companies"] = {};
  const byAts: Record<string, JobFeedShard["companies"]> = {};
  const stats: Record<string, AtsStats & { group: string; fresh: boolean }> = {};
  const groups: Record<string, { generated_at?: string; seconds?: number; fresh: boolean; http?: GroupFile["http"] }> = {};
  const alerts: Alert[] = [];
  for (const group of Object.keys(GROUPS)) {
    const dir = join(out, "groups", group);
    const g = readJson<GroupFile>(join(dir, "group.json"));
    const fresh = g?.generated_at === generated;
    groups[group] = { generated_at: g?.generated_at, seconds: g?.seconds, fresh, http: g?.http };
    if (!fresh) alerts.push({ text: `group ${group} didn't finish this run; ${g ? `kept its copy from ${g.generated_at}` : "no saved copy, so its systems are left out"}` });
    for (const ats of Object.keys(g?.shards ?? {})) {
      const shard = readShard(dir, g!.shards, ats);
      // A system that moved groups (engage left "rest") can be in an old copy too: this run's read wins.
      if (!shard || (stats[ats]?.fresh && !fresh)) continue;
      byAts[ats] = shard.companies;
      Object.assign(everyone, shard.companies);
      stats[ats] = { ...g!.stats[ats]!, group, fresh };
    }
  }
  lap("read the groups' shards");

  // Per system: a stop, many failures or a big swing in jobs usually means a broken connector or a blocked runner.
  const atsJobs: Record<string, number> = {};
  for (const [ats, companies] of Object.entries(byAts)) atsJobs[ats] = Object.values(companies).reduce((n, c) => n + c.jobs.length, 0);
  for (const [ats, s] of Object.entries(stats)) {
    if (!s.fresh) continue;
    alerts.push(...systemAlerts(ats, s));
  }

  // The first format: the original five systems, as before (five columns, no capped flag).
  const manifest: JobFeedManifest = { schema: JOB_FEED_SCHEMA, generated_at: generated, shards: {} };
  for (const ats of ORIGINAL_ATS) {
    const companies = byAts[ats];
    if (!companies) {
      // A system no group has: keep its previous shard rather than drop it from older apps.
      const prev = previousManifest?.shards[ats];
      if (prev && existsSync(join(out, prev.file))) manifest.shards[ats] = prev;
      continue;
    }
    const slim: JobFeedShard["companies"] = {};
    for (const [key, c] of Object.entries(companies)) slim[key] = { fetched_at: c.fetched_at, jobs: c.jobs.map((r) => r.slice(0, 5) as FeedRow) };
    manifest.shards[ats] = writeShard(out, ats, stamp, { schema: JOB_FEED_SCHEMA, ats, generated_at: generated, companies: slim });
  }
  const total = (m: JobFeedManifest | undefined, f: "jobs" | "companies") => Object.values(m?.shards ?? {}).reduce((n, x) => n + x[f], 0);
  // Its jobs are watched per system above. More companies is the directory growing; far fewer means boards dropped.
  if (previousManifest) {
    const before = total(previousManifest, "companies");
    const after = total(manifest, "companies");
    if (before > 0 && (before - after) / before > ALERT_CHANGE) alerts.push({ text: `first format companies: ${before} -> ${after}` });
  }
  // The previous run's shards stay published one more run: an app may be part-way through downloading them.
  const current = new Set(Object.values(manifest.shards).map((x) => x.file));
  const v1Previous = Object.values(previousManifest?.shards ?? {})
    .map((x) => x.file)
    .filter((f) => !current.has(f));
  for (const f of readdirSync(out)) if (/^jobs-.+\.json\.gz$/.test(f) && !current.has(f)) rmSync(join(out, f));
  writeFileSync(join(out, "jobs-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // A system no group has (its group never ran): keep its rows from the previous full copy while fresh enough.
  const previousV3 = readFeed(out, 3)?.state;
  const missing = FEED_ATS.filter((a) => !byAts[a]);
  if (previousV3 && missing.length) {
    const cutoff = Date.parse(generated) - DROP_AFTER_DAYS * 86_400_000;
    const partial = new Set(previousV3.partial ?? []);
    for (const [key, rows] of Object.entries(previousV3.jobs)) {
      if (!missing.some((a) => key.startsWith(`${a}:`)) || !(Date.parse(previousV3.verified[key] ?? "") >= cutoff)) continue;
      everyone[key] = { fetched_at: previousV3.verified[key]!, jobs: rows, ...(partial.has(key) ? { partial: true } : {}) };
    }
  }

  lap("read the previous third format");

  const original = Object.fromEntries(Object.entries(everyone).filter(([key]) => ORIGINAL_ATS.some((a) => key.startsWith(`${a}:`))));
  const v2State = stateOf(original, 2);
  const v3State = stateOf(everyone, 3);
  lap("built the second and third formats' states");
  // Side by side: their compressions share the runner's cores (feed-v2.ts brotliAsync).
  const [v2, v3] = await Promise.all([writeFeed(out, v2State, generated, 2, console.error), writeFeed(out, v3State, generated, 3, console.error)]);
  lap("wrote the second and third formats");
  const mb = (n: number) => (n / 1e6).toFixed(2);
  for (const [name, v] of [
    ["v2", v2],
    ["v3", v3],
  ] as const)
    console.error(
      `${name}: #${v.seq}, full copy ${mb(v.snapshotBytes)} MB${v.diffBytes !== undefined ? `, change file ${mb(v.diffBytes)} MB (${v.changedCompanies} companies)` : ""}${v.note ? ` (${v.note})` : ""}`,
    );
  const coverage = feedCoverage(everyone, previousV3 ? Object.keys(previousV3.jobs).length : undefined, generated);
  writeFileSync(join(out, "stats.json"), `${JSON.stringify({ generated_at: generated, groups, ats: stats, ats_jobs: atsJobs, alerts, coverage, v1: { previous: v1Previous }, v2, v3 }, null, 2)}\n`);
  console.error(`Feed: ${Object.keys(everyone).length} companies, ${Object.values(atsJobs).reduce((a, b) => a + b, 0)} jobs.`);
  for (const a of alerts) console.error(`Alert: ${a.text}`);
}

async function main() {
  const out = resolve(arg("--out") ?? join(here, "out", "jobs"));
  mkdirSync(out, { recursive: true });
  const generated = new Date(arg("--generated") ?? Date.now()).toISOString();
  const deadline = Date.now() + Number(arg("--max-minutes") ?? 240) * 60_000;
  const directory = resolve(arg("--directory") ?? join(here, "out", "directory.json"));
  const command = process.argv[2];
  if (command === "crawl") {
    const group = arg("--group") ?? "";
    if (!(group in GROUPS)) throw new Error(`--group must be one of ${Object.keys(GROUPS).join(", ")}`);
    await crawl(out, group, generated, directory, deadline);
  } else if (command === "merge") {
    await merge(out, generated);
  } else {
    // Everything in one go (local runs): --ats narrows it to some systems.
    const only = arg("--ats")?.split(",");
    for (const a of only ?? []) if (!FEED_ATS.includes(a)) console.error(`${a}: no connector; skipped.`);
    await Promise.all(
      Object.keys(GROUPS).map((group) => {
        const atses = atsOfGroup(group).filter((a) => !only || only.includes(a));
        return atses.length ? crawl(out, group, generated, directory, deadline, atses) : undefined;
      }),
    );
    await merge(out, generated);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
