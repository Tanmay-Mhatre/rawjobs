import { type FeedRow, HostSkippedError, HttpError } from "@rawjobs/core";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  atsOfGroup,
  describeReasons,
  etagFor,
  GONE_AFTER,
  GROUPS,
  failReason,
  feedCoverage,
  isGone,
  QUIET_AFTER,
  QUIET_AFTER_DEFAULT,
  readOrder,
  rests,
  restsGone,
  sameJobs,
  sameSwing,
  slowHosts,
  systemAlerts,
} from "./jobs";

describe("failReason", () => {
  it("groups HTTP errors by status", () => {
    expect(failReason(new HttpError("HTTP 429 (https://a.dayforcehcm.com/x)", "https://a.dayforcehcm.com/x", 429))).toBe("HTTP 429");
  });

  it("groups timeouts whatever the wait", () => {
    expect(failReason(new HttpError("timed out after 30.002s (https://x.eightfold.ai/api)", "https://x.eightfold.ai/api"))).toBe("timeout");
  });

  it("drops URLs, names, hosts and numbers so boards with the same problem group together", () => {
    const a = failReason(new Error('Eightfold careers site "kroger.eightfold.ai" not found (no tenant domain on its page)'));
    const b = failReason(new Error('Eightfold careers site "zebra.eightfold.ai" not found (no tenant domain on its page)'));
    expect(a).toBe(b);
    expect(a).toBe('Eightfold careers site "…" not found (no tenant domain on its page)');
    expect(failReason(new HostSkippedError("skipped: x.example.com failed 5 times in a row (https://x.example.com/a)", "https://x.example.com/a"))).toBe("skipped: <host> failed N times in a row");
  });
});

describe("describeReasons", () => {
  it("lists the most common first and counts the rest", () => {
    expect(describeReasons({ timeout: 2, "HTTP 429": 600, "HTTP 404": 1, "HTTP 500": 3 }, 2)).toBe("HTTP 429 ×600, HTTP 500 ×3, 2 more");
    expect(describeReasons(undefined)).toBe("");
  });
});

describe("sameSwing", () => {
  it("ignores a growing directory: only the companies in both runs count", () => {
    // manatal on 14 Oct: 1113 -> 1673 companies, so 109829 -> 159486 jobs in all, but the same companies barely moved.
    expect(sameSwing({ before: 109829, after: 110200 })).toBeUndefined();
  });

  it("flags a big swing at the same companies", () => {
    expect(sameSwing({ before: 1000, after: 500 })).toBe("jobs at the same companies 1000 -> 500");
    expect(sameSwing({ before: 1000, after: 1300 })).toBe("jobs at the same companies 1000 -> 1300");
  });

  it("needs enough jobs to tell, and a count from the crawl", () => {
    expect(sameSwing({ before: 50, after: 0 })).toBeUndefined();
    expect(sameSwing(undefined)).toBeUndefined();
  });
});

describe("sameJobs", () => {
  const board = (n: number, partial?: boolean) => ({
    fetched_at: "2026-10-15T00:00:00Z",
    jobs: Array.from({ length: n }, (_, i) => [String(i), "t", "", "onsite", null] as FeedRow),
    ...(partial ? { partial } : {}),
  });

  it("counts only companies in both runs, and leaves out partial boards", () => {
    const previous = { a: board(100), b: board(300), c: board(50) };
    // b was refused partway this run: 20 of its 300 jobs read. d is new.
    const current = { a: board(110), b: board(20, true), d: board(500) };
    expect(sameJobs(previous, current)).toEqual({ before: 100, after: 110 });
  });
});

describe("feedCoverage", () => {
  const board = (fetched_at: string, n: number) => ({ fetched_at, jobs: Array.from({ length: n }, (_, i) => [String(i), "t", "", "onsite", null] as FeedRow) });
  const run = "2026-10-21T06:13:00Z";

  it("splits companies read this run from those kept from an earlier one", () => {
    const companies = { a: board(run, 3), b: board("2026-10-20T06:13:00Z", 2), c: board(run, 0) };
    expect(feedCoverage(companies, 4, run)).toEqual({ companies: 3, previous: 4, this_run: 2, kept: 1, jobs: 5 });
  });

  it("says there was no previous feed rather than 0", () => {
    expect(feedCoverage({}, undefined, run).previous).toBeNull();
  });
});

describe("slowHosts", () => {
  it("gives every Eightfold board host, companies' own included, the feed's slower gap", () => {
    expect(
      slowHosts([
        { ats: "eightfold", slug: "Bayer.eightfold.ai" },
        { ats: "eightfold", slug: "explore.jobs.netflix.net" },
        { ats: "greenhouse", slug: "acme" },
      ]),
    ).toEqual({ "bayer.eightfold.ai": 1250, "explore.jobs.netflix.net": 1250 });
  });

  it("gives every Avature tenant's host the same gap", () => {
    expect(slowHosts([{ ats: "avature", slug: "Bloomberg" }])).toEqual({ "bloomberg.avature.net": 1250 });
  });
});

describe("etagFor", () => {
  it("revalidates the one-request feeds, Personio's per-board hosts included", () => {
    expect(etagFor("https://boards-api.greenhouse.io/v1/boards/acme/jobs")).toBe(true);
    expect(etagFor("https://acme.jobs.personio.com/xml")).toBe(true);
    expect(etagFor("https://apply.workable.com/api/v1/widget/accounts/acme")).toBe(false);
    expect(etagFor("https://jobs.personio.com.example/xml")).toBe(false);
  });
});

describe("readOrder", () => {
  const last: Record<string, string> = { a: "2026-11-04T13:16:00Z", b: "2026-10-29T18:14:00Z", c: "2026-11-04T00:14:00Z" };
  const boards = ["a", "b", "c", "new"];

  it("reads a budgeted system's boards read longest ago first, never-read ones before all", () => {
    expect(readOrder("avature", boards, (e) => last[e])).toEqual(["new", "b", "c", "a"]);
    expect(readOrder("workday", boards, (e) => last[e])).toEqual(["new", "b", "c", "a"]);
    expect(readOrder("personio", boards, (e) => last[e])).toEqual(["new", "b", "c", "a"]);
    expect(readOrder("workable", boards, (e) => last[e])).toEqual(["new", "b", "c", "a"]);
  });

  it("keeps the directory order for other systems", () => {
    expect(readOrder("icims", boards, (e) => last[e])).toEqual(boards);
  });

  it("reads a rested system's boards read longest ago first too", () => {
    expect(readOrder("engage", boards, (e) => last[e])).toEqual(["new", "b", "c", "a"]);
  });
});

describe("rests", () => {
  // Four feed runs a day, 6 hours apart: each 6-hour window is one run's turn.
  const runs = ["2026-11-08T00:13:00Z", "2026-11-08T06:13:00Z", "2026-11-08T12:13:00Z", "2026-11-08T18:13:00Z"].map(Date.parse);
  const boards = Array.from({ length: 2000 }, (_, i) => `engage:board-${i}`);
  const readAt = "2026-11-07T19:00:00Z";

  it("reads each quiet engage board on exactly one run of the four", () => {
    for (const key of boards.slice(0, 50)) {
      const reads = runs.filter((t) => !rests("engage", key, QUIET_AFTER, readAt, t)).length;
      expect(reads).toBe(1);
    }
  });

  it("spreads the boards about evenly over the four runs", () => {
    for (const t of runs) {
      const read = boards.filter((key) => !rests("engage", key, QUIET_AFTER, readAt, t)).length;
      expect(read).toBeGreaterThan(400);
      expect(read).toBeLessThan(600);
    }
  });

  it("reads a board whatever its turn once its rows are 26 hours old", () => {
    const t = Date.parse("2026-11-08T21:00:00Z");
    for (const key of boards.slice(0, 20)) expect(rests("engage", key, QUIET_AFTER + 5, readAt, t)).toBe(false);
  });

  it("reads a board that changed lately, or was never read, every run", () => {
    for (const t of runs) {
      expect(rests("engage", boards[0]!, QUIET_AFTER - 1, readAt, t)).toBe(false);
      expect(rests("engage", boards[0]!, QUIET_AFTER, undefined, t)).toBe(false);
    }
  });

  it("rests quiet Workable and Personio boards the same way", () => {
    for (const ats of ["workable", "personio"]) {
      for (const n of [1, 2, 3]) {
        const key = `${ats}:board-${n}`;
        expect(runs.filter((t) => !rests(ats, key, QUIET_AFTER, readAt, t)).length).toBe(1);
      }
    }
  });

  it("rests other systems' boards only after a whole day unchanged", () => {
    for (const ats of ["icims", "jobvite", "workday"]) {
      for (const n of [1, 2, 3]) {
        const key = `${ats}:board-${n}`;
        for (const t of runs) expect(rests(ats, key, QUIET_AFTER_DEFAULT - 1, readAt, t)).toBe(false);
        expect(runs.filter((t) => !rests(ats, key, QUIET_AFTER_DEFAULT, readAt, t)).length).toBe(1);
      }
    }
  });
});

describe("isGone", () => {
  it("counts a 404 or 410, and a system saying the board or company isn't there", () => {
    expect(isGone(new HttpError("HTTP 404 (https://x)", "https://x", 404))).toBe(true);
    expect(isGone(new HttpError("HTTP 410 (https://x)", "https://x", 410))).toBe(true);
    expect(isGone(new Error('JOIN company "acme" not found'))).toBe(true);
    expect(isGone(new Error('Freshteam board not found: "ccare" no longer exists'))).toBe(true);
  });

  it("never counts refusals, timeouts, server errors or a skipped host: those are the host, not the board", () => {
    for (const status of [403, 406, 429, 500, 502]) expect(isGone(new HttpError(`HTTP ${status} (https://x)`, "https://x", status))).toBe(false);
    expect(isGone(new HttpError("timed out after 20s (https://x)", "https://x"))).toBe(false);
    expect(isGone(new HostSkippedError("skipped: x failed 5 times in a row (https://x)", "https://x"))).toBe(false);
    expect(isGone(new Error("socket hang up"))).toBe(false);
  });
});

describe("restsGone", () => {
  const runs = ["2026-12-05T00:13:00Z", "2026-12-05T06:13:00Z", "2026-12-05T12:13:00Z", "2026-12-05T18:13:00Z"].map(Date.parse);

  it("reads a board gone twice in a row on one run of the four: once a day", () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const key = `join:board-${n}`;
      expect(runs.filter((t) => !restsGone(key, GONE_AFTER, t)).length).toBe(1);
      expect(runs.filter((t) => !restsGone(key, GONE_AFTER + 10, t)).length).toBe(1);
    }
  });

  it("reads a board that failed once, or answered again, every run", () => {
    for (const t of runs) {
      expect(restsGone("join:acme", GONE_AFTER - 1, t)).toBe(false);
      expect(restsGone("join:acme", 0, t)).toBe(false);
    }
  });
});

describe("systemAlerts", () => {
  const base = { companies: 100, jobs: 1000, fetched: 100, notModified: 0, failed: 0, kept: 0, skipped: 0, partial: 0, described: 0, badRows: 0, tripped: false, seconds: 60, readJobs: 1000 };

  it("says nothing about a healthy system", () => {
    expect(systemAlerts("lever", base)).toEqual([]);
  });

  it("leaves boards still gone since last run out of the failed share", () => {
    // JOIN on 6 Dec: dead boards read on their daily turn made 70% "failed" every run.
    const join = { ...base, fetched: 1500, failed: 3600, goneAgain: 3500, reasons: { 'JOIN company "…" not found': 3600 } };
    expect(systemAlerts("join", join)).toEqual([]);
    expect(systemAlerts("join", { ...join, goneAgain: 0 })[0]?.text).toBe('join: 71% of 5100 boards failed (JOIN company "…" not found ×3600)');
    // Boards newly gone still count.
    expect(systemAlerts("join", { ...join, goneAgain: 1000 })[0]?.text).toBe('join: 63% of 4100 boards failed (leaving out 1000 still gone since last run) (JOIN company "…" not found ×3600)');
  });

  it("flags boards read with not one job between them", () => {
    expect(systemAlerts("lever", { ...base, readJobs: 0 })[0]?.text).toBe("lever: 100 boards read, not one job between them; the connector may be broken");
    expect(systemAlerts("lever", { ...base, fetched: 19, readJobs: 0 })).toEqual([]);
    // A group saved before readJobs was counted.
    expect(systemAlerts("lever", { ...base, readJobs: undefined })).toEqual([]);
  });

  it("flags mostly malformed postings", () => {
    expect(systemAlerts("lever", { ...base, readJobs: 50, badRows: 200 })[0]?.text).toBe("lever: 200 of 250 postings malformed (no title, link or id); the connector may be broken");
    expect(systemAlerts("lever", { ...base, badRows: 30 })).toEqual([]);
    expect(systemAlerts("lever", { ...base, readJobs: 100, unusable: 60 })[0]?.text).toBe("lever: 60 of 100 postings malformed (no title, link or id); the connector may be broken");
  });

  it("flags quiet boards that changed too often when read on their turn", () => {
    expect(systemAlerts("icims", { ...base, quietReads: 100, woke: 15 })[0]?.text).toBe("icims: 15 of 100 quiet boards had changed when read on their turn; resting them delays new jobs");
    expect(systemAlerts("icims", { ...base, quietReads: 100, woke: 5 })).toEqual([]);
    expect(systemAlerts("icims", { ...base, quietReads: 10, woke: 9 })).toEqual([]);
  });

  it("reports a paused system, and nothing else about it", () => {
    const alerts = systemAlerts("workday", { ...base, fetched: 0, failed: 3, paused: true, tripped: true, reasons: { "HTTP 429": 3 }, readJobs: 0 });
    expect(alerts).toEqual([{ ats: "workday", text: "workday: paused this run: the first boards were all refused (HTTP 429 ×3), so none was read" }]);
  });
});

describe("GROUPS in the workflow", () => {
  // A group missing from one of these lists crawls but isn't saved, or vanishes from the feed when its upload fails.
  const groups = Object.keys(GROUPS).sort();
  const workflow = readFileSync(new URL("../../.github/workflows/jobs-daily.yml", import.meta.url), "utf8");
  const words = (list: string) =>
    list
      .split(/[\s,|]+/)
      .filter(Boolean)
      .sort();

  it("crawls every group (the matrix)", () => {
    expect(words(workflow.match(/group: \[([^\]]+)\]/)![1]!)).toEqual(groups);
  });

  it("stands in for every group in the merge job", () => {
    expect(words(workflow.match(/for g in ([^;]+); do/)![1]!)).toEqual(groups);
  });

  it("saves every group's state (state.sh)", () => {
    const state = readFileSync(new URL("./state.sh", import.meta.url), "utf8");
    const sets = state.match(/^\s*(jobs-sr \|[^)]+)\)/m)![1]!;
    expect(words(sets).map((s) => s.replace(/^jobs-/, ""))).toEqual(groups);
  });
});

describe("atsOfGroup", () => {
  it("gives engage its own group, out of rest", () => {
    expect(atsOfGroup("engage")).toEqual(["engage"]);
    expect(atsOfGroup("rest")).not.toContain("engage");
  });
});
