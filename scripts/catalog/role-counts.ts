/**
 * Open jobs per role family and country for the website (lib/role-counts.ts): run after jobs.ts.
 *
 *   pnpm exec tsx scripts/catalog/role-counts.ts [--out out/jobs]
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeRoleCounts } from "./lib/role-counts";

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf("--out");
const OUT = resolve(i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : join(here, "out", "jobs"));
const r = writeRoleCounts(OUT);
console.error(`Role counts: ${r.file}, ${(r.bytes / 1e3).toFixed(1)} KB, ${r.families} families, ${r.jobs.toLocaleString()} job matches.`);
