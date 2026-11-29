import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";
import type { ScheduledRun } from "../src/protocol";
import { WATCH_EVERY_MS, WATCH_SKIPPED, watchSkip } from "../src/schedule";
import { configToYaml } from "../src/yaml-writer";

const now = new Date("2026-11-29T08:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
const done = (days: number, ok = true, error?: string): ScheduledRun => ({ startedAt: ago(days), finishedAt: ago(days), scope: "mine", ok, ...(error ? { error } : {}) });

describe("watchSkip", () => {
  it("runs when no scan has finished in the last 6.5 days, skips otherwise", () => {
    expect(watchSkip([], now)).toBeUndefined();
    expect(watchSkip([done(7)], now)).toBeUndefined();
    expect(watchSkip([done(1)], now)).toMatch(/^Watch mode: scans once a week/);
    expect(watchSkip([done(WATCH_EVERY_MS / 86_400_000 - 0.01)], now)).toBeDefined();
  });

  it("only counts scans that finished: failed and skipped days don't", () => {
    expect(watchSkip([done(1, false, "boom"), done(2, false, WATCH_SKIPPED), done(8)], now)).toBeUndefined();
  });
});

describe("the config file keeps the Scans switches", () => {
  it("writes scans (background, industry boost, watch) so a save doesn't reset them", () => {
    const c = parseConfig(`profile:\n  titles: { include: ["pm"] }\n  locations: { include: ["dubai"] }\nscans:\n  background: false\n  industry_boost: false\n  watch: true\n`);
    expect(parseConfig(configToYaml(c)).scans).toEqual({ background: false, industry_boost: false, watch: true });
  });
});
