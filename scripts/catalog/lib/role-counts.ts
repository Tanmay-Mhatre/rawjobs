/**
 * Open jobs per role family and country, from the job feed's full copy, for the website's "how many
 * jobs are waiting for you" picker (apps/site). Published as jobs-counts-<seq>.json next to the feed
 * and listed in the third format's manifest as `counts`; apps ignore it. Counts only: no titles,
 * companies or links.
 */
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countryOfLocation, type FeedManifestV2, type FeedState } from "@rawjobs/core";
import { ROLE_FAMILIES } from "@rawjobs/core/catalog/roles";
import { readFeed, sha } from "./feed-v2";

export const ROLE_COUNTS_SCHEMA = 1;
/** Jobs whose place names no country but that are remote: their own row in the picker. */
export const REMOTE = "remote";

export type RoleCounts = {
  schema: typeof ROLE_COUNTS_SCHEMA;
  generated_at: string;
  /** The role families, in the order setup shows them. */
  families: { id: string; label: string }[];
  /** Open jobs by family id, then by country (lowercase, as countryOfLocation names it) or "remote". */
  counts: Record<string, Record<string, number>>;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** One regex per family: any of its titles as whole words. */
const MATCHERS = ROLE_FAMILIES.map((f) => ({ id: f.id, re: new RegExp(`\\b(?:${f.titles.map(escapeRe).join("|")})\\b`) }));

/** Count every job in the feed under each family its title names, by the one country its place names. */
export function countRoles(state: FeedState, generatedAt: string): RoleCounts {
  const counts: Record<string, Record<string, number>> = {};
  for (const rows of Object.values(state.jobs)) {
    for (const [, title, location, workplace, , resolved] of rows) {
      const where = countryOfLocation(resolved || location) ?? (workplace === "remote" ? REMOTE : undefined);
      if (!where) continue;
      const t = title.toLowerCase();
      for (const m of MATCHERS) {
        if (!m.re.test(t)) continue;
        const byCountry = (counts[m.id] ??= {});
        byCountry[where] = (byCountry[where] ?? 0) + 1;
      }
    }
  }
  return { schema: ROLE_COUNTS_SCHEMA, generated_at: generatedAt, families: ROLE_FAMILIES.map((f) => ({ id: f.id, label: f.label })), counts };
}

const writeWhole = (path: string, body: string | Buffer) => {
  writeFileSync(`${path}.tmp`, body);
  renameSync(`${path}.tmp`, path);
};

/**
 * Count the third format's full copy in `out` and write jobs-counts-<seq>.json, then (last) the
 * manifest's `counts` entry, so a failure anywhere leaves the manifest as it was.
 */
export function writeRoleCounts(out: string): { file: string; bytes: number; families: number; jobs: number } {
  const feed = readFeed(out, 3);
  if (!feed) throw new Error(`no third-format feed in ${out}: run jobs.ts first`);
  const file = countRoles(feed.state, feed.manifest.generated_at);
  const buf = Buffer.from(JSON.stringify(file));
  const name = `jobs-counts-${feed.manifest.seq}.json`;
  writeWhole(join(out, name), buf);
  for (const f of readdirSync(out)) if (/^jobs-counts-\d+\.json$/.test(f) && f !== name) rmSync(join(out, f));
  const path = join(out, "jobs-v3-manifest.json");
  const next: FeedManifestV2 = { ...feed.manifest, counts: { file: name, sha256: sha(buf), bytes: buf.length } };
  writeWhole(path, `${JSON.stringify(next, null, 2)}\n`);
  const jobs = Object.values(file.counts).reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0);
  return { file: name, bytes: buf.length, families: Object.keys(file.counts).length, jobs };
}
