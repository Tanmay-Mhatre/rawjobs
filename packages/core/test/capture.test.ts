import { describe, expect, it } from "vitest";
import { captureJob, sameJobPage } from "../src/capture";
import { parseConfig } from "../src/config";
import { fakeHttp, fixture, json, makeJob } from "./helpers";

const config = parseConfig(`
profile:
  titles: { include: ["head of product"] }
  locations: { include: ["dubai"], remote_ok: ["emea"] }
companies:
  - { name: "Acme Exchange", ats: lever, slug: "acme" }
`);
const LEVER = "https://jobs.lever.co/acme/6ed76ce8-0000-4b60-b120-403538bd66cd";

describe("sameJobPage", () => {
  it("ignores case, www, a trailing slash, /apply and the query", () => {
    expect(sameJobPage(`${LEVER}/`, `${LEVER.replace("jobs.lever", "Jobs.Lever")}?lever-source=LinkedIn`)).toBe(true);
    expect(sameJobPage(`${LEVER}/apply`, LEVER)).toBe(true);
    expect(sameJobPage("https://www.acme.com/careers/1", "https://acme.com/careers/1")).toBe(true);
    expect(sameJobPage(LEVER, "https://jobs.lever.co/acme/other")).toBe(false);
    expect(sameJobPage("not a url", "not a url")).toBe(false);
  });
});

describe("captureJob", () => {
  it("finds a job you already have without a request", async () => {
    const { http, calls } = fakeHttp(() => json([]));
    const saved = makeJob({ url: LEVER, title: "Head of Product", company: "Acme Exchange", score: 81 });
    const r = await captureJob(`${LEVER}?lever-source=x`, { config, jobs: [saved], http });
    expect(r).toMatchObject({ kind: "found", from: "saved", job: { id: saved.id, score: 81 } });
    expect(calls).toHaveLength(0);
  });

  it("reads the board once, picks the pasted job and scores it with your profile", async () => {
    const { http, calls } = fakeHttp(() => json(fixture("lever.json")));
    const r = await captureJob(LEVER, { config, jobs: [], http });
    expect(calls).toHaveLength(1);
    expect(r.kind).toBe("found");
    if (r.kind !== "found") return;
    expect(r.from).toBe("board");
    expect(r.job).toMatchObject({ id: "lever:acme:6ed76ce8-0000-4b60-b120-403538bd66cd", title: "Head of Product, Exchange", company: "Acme Exchange", ats: "lever" });
    expect(r.job.score).toBeGreaterThan(0);
  });

  it("a board RawJobs reads without that job on it is not-listed", async () => {
    const { http } = fakeHttp(() => json(fixture("lever.json")));
    expect(await captureJob("https://jobs.lever.co/acme/00000000-dead-beef-0000-000000000000", { config, jobs: [], http })).toEqual({ kind: "not-listed", company: "Acme Exchange", ats: "lever" });
  });

  it("LinkedIn and unknown sites make no request; a failing board is an error, not a throw", async () => {
    const { http, calls } = fakeHttp(() => json([]));
    expect(await captureJob("https://www.linkedin.com/jobs/view/123", { config, jobs: [], http })).toEqual({ kind: "linkedin" });
    expect(await captureJob("https://example.com/careers/123", { config, jobs: [], http })).toEqual({ kind: "unknown" });
    expect(await captureJob("javascript:alert(1)", { config, jobs: [], http })).toEqual({ kind: "unknown" });
    expect(await captureJob("", { config, jobs: [], http })).toEqual({ kind: "unknown" });
    expect(calls).toHaveLength(0);
    const down = fakeHttp(() => json({ error: "no" }, 500));
    expect((await captureJob(LEVER, { config, jobs: [], http: down.http })).kind).toBe("error");
  });
});
