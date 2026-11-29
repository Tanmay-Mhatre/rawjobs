import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

let stdin = "";
vi.mock("../src/util", async (orig) => ({ ...(await orig<typeof import("../src/util")>()), readStdin: async () => stdin }));
const { runCli } = await import("../src/main");

const dir = mkdtempSync(join(tmpdir(), "rawjobs-capture-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** `rawjobs capture` with `body` on stdin, in a RawJobs folder: what it printed, as JSON. */
async function capture(home: string, body: string) {
  vi.stubEnv("RAWJOBS_HOME", home);
  stdin = body;
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await runCli(["capture", "--data", join(home, "data")]);
  return { code, answer: JSON.parse(out.join("\n")) as unknown };
}

describe("rawjobs capture", () => {
  it("asks you to finish setup first when there's no config", async () => {
    const empty = mkdtempSync(join(dir, "empty-"));
    expect(await capture(empty, JSON.stringify({ url: "https://jobs.lever.co/acme/1" }))).toEqual({ code: 0, answer: { kind: "error", message: "Finish setup first." } });
  });

  it("answers what the link is, without a request for LinkedIn or an unknown site", async () => {
    const home = mkdtempSync(join(dir, "home-"));
    writeFileSync(join(home, "rawjobs.config.local.yaml"), 'profile:\n  titles: { include: ["product manager"] }\n  locations: { include: ["dubai"] }\n');
    expect((await capture(home, JSON.stringify({ url: "https://www.linkedin.com/jobs/view/1" }))).answer).toEqual({ kind: "linkedin" });
    expect((await capture(home, JSON.stringify({ url: "https://example.com/careers/1" }))).answer).toEqual({ kind: "unknown" });
    expect((await capture(home, "not json")).answer).toEqual({ kind: "unknown" });
  });
});
