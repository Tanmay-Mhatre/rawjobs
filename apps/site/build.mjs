// Builds the RawJobs marketing site into apps/site/dist (served by Cloudflare, see wrangler.toml).
//
//   pnpm site:build                     # https://www.rawjobs.workers.dev
//   SITE_URL=https://example.com pnpm site:build
//
// The page's numbers (companies, jobs, dates) come from the shared directory's latest release at
// build time; the Site workflow rebuilds weekly, after the directory does. Offline, the last known
// numbers are used and the build says so.
//
// It also writes the update beacon, v1/latest.json: the newest RawJobs version on each channel,
// from the app's GitHub releases. Installed copies read it every few minutes (packages/core
// update.ts, fetchBeacon); the release workflow deploys the site when it publishes a release.
// With REQUIRE_BEACON=1 (the Site workflow) a beacon that can't be built fails the build, so a
// deploy never drops it.
//
// The page uses the app's own design files, so the site and the dashboard never drift:
// tokens and fonts from apps/web/src/design, components from design/components/bundle.css.
// No dependencies: plain Node, so it runs in CI without installing the workspace.
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const SITE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SITE, "../..");
const DS = join(ROOT, "apps/web/src/design");
const DIST = join(SITE, "dist");

const SITE_URL = (process.env.SITE_URL || "https://www.rawjobs.workers.dev").replace(/\/$/, "");
// Cloudflare Web Analytics site token (public, cookieless). Unset: no analytics script.
const ANALYTICS_TOKEN = (process.env.CF_ANALYTICS_TOKEN || "").trim();
const DATA_REPO = process.env.DATA_REPO || "Tanmay-Mhatre/rawjobs-directory";
const APP_REPO = process.env.APP_REPO || "Tanmay-Mhatre/rawjobs";

const read = (p) => readFileSync(p, "utf8");

// ---------- hiring systems and job boards, from the app's own code ----------
// Read from packages/core (ATS_TYPES, JOB_BOARDS) and named as the dashboard names them
// (packages/core/src/directory-boards.ts, ATS_LABEL), so a new connector shows up here with no site edit.
const listIn = (src, name) => {
  const m = src.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\]`));
  if (!m) throw new Error(`${name} not found in packages/core/src/schema.ts`);
  return [...m[1].matchAll(/"([a-z0-9]+)"/g)].map((x) => x[1]);
};
const schemaSrc = read(join(ROOT, "packages/core/src/schema.ts"));
const labelBlock = read(join(ROOT, "packages/core/src/directory-boards.ts")).match(/export const ATS_LABEL[^{]*\{([\s\S]*?)\n\};/);
if (!labelBlock) throw new Error("ATS_LABEL not found in packages/core/src/directory-boards.ts");
const LABEL = Object.fromEntries([...labelBlock[1].matchAll(/^\s*(\w+): "([^"]+)"/gm)].map((m) => [m[1], m[2]]));
const label = (id) => {
  if (!LABEL[id]) throw new Error(`no ATS_LABEL for "${id}" in packages/core/src/directory-boards.ts`);
  return LABEL[id];
};
const SYSTEMS = listIn(schemaSrc, "ATS_TYPES").map(label);
const BOARDS = listIn(schemaSrc, "JOB_BOARDS").map(label);
const andList = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

// ---------- numbers from the directory's releases ----------
// Last known values, used only when GitHub can't be reached (and the build log says so).
const FALLBACK = { companies: 210606, liveBoards: 153939, indexed: 27713, builtAt: "2026-10-19T19:25:29Z", feedJobs: 1673409, feedAt: "2026-10-20T05:35:08Z" };

async function getJson(url) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** The whole directory (companies with name, ats, careers_url, status...). */
async function getDirectory(url) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const d = JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8"));
  return Array.isArray(d) ? d : (d.companies ?? []);
}

// ---------- the hero wall: real careers-page addresses from the directory ----------
const WALL_SIZE = 520;
const WALL_FALLBACK = join(SITE, "src/wall-fallback.json");
/** "https://jobs.ashbyhq.com/airwallex/" -> "jobs.ashbyhq.com/airwallex"; hosts that carry the company in the path keep it. */
export function wallHost(url) {
  const parts = String(url)
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "")
    .split("/");
  let h = parts[0];
  if (/greenhouse|ashbyhq|lever\.co|smartrecruiters|workable|rippling|comeet|jobvite/.test(h) && parts[1]) h += "/" + parts[1];
  h = h.toLowerCase();
  return h.length <= 38 && /^[a-z0-9./_-]+$/.test(h) ? h : null;
}
/**
 * A deterministic, varied sample of live boards: every hiring system gets a share in proportion to
 * its live boards (at least 6), picked by a seeded shuffle of the sorted directory, then interleaved.
 * The same directory always gives the same wall; a new directory gives a new one.
 */
export function wallSample(companies, size = WALL_SIZE) {
  let seed = 20261011;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const shuffle = (a) => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const live = companies.filter((c) => c.status === "live" && c.careers_url).sort((a, b) => String(a.key ?? a.name).localeCompare(String(b.key ?? b.name)));
  const by = new Map();
  let usable = 0;
  for (const c of live) {
    const h = wallHost(c.careers_url);
    if (h) {
      (by.get(c.ats) ?? by.set(c.ats, []).get(c.ats)).push(h);
      usable++;
    }
  }
  const seen = new Set();
  const out = [];
  for (const [, hosts] of [...by].sort((a, b) => a[0].localeCompare(b[0]))) {
    const take = Math.max(6, Math.ceil((size * hosts.length) / usable));
    let n = 0;
    for (const h of shuffle(hosts)) {
      if (n >= take) break;
      if (!seen.has(h)) {
        seen.add(h);
        out.push(h);
        n++;
      }
    }
  }
  return shuffle(out).slice(0, size);
}

async function directoryNumbers() {
  const base = `https://github.com/${DATA_REPO}/releases`;
  try {
    const [dir, feed, companies] = await Promise.all([
      getJson(`${base}/latest/download/manifest.json`),
      getJson(`${base}/download/jobs/jobs-manifest.json`),
      getDirectory(`${base}/latest/download/directory.json.gz`),
    ]);
    // Directory companies whose job board answered at the last check (status "live"; the rest are dormant).
    const liveBoards = companies.filter((c) => c.status === "live").length;
    const feedJobs = Object.values(feed.shards ?? {}).reduce((sum, s) => sum + (s.jobs ?? 0), 0);
    if (!(dir.companies > 0 && dir.indexed > 0 && feedJobs > 0 && liveBoards > 0)) throw new Error("manifest without counts");
    const wall = wallSample(companies);
    if (wall.length < WALL_SIZE / 2) throw new Error("directory without enough live boards for the wall");
    return { companies: dir.companies, liveBoards, indexed: dir.indexed, builtAt: dir.generated_at, feedJobs, feedAt: feed.generated_at, wall, live: true };
  } catch (err) {
    console.warn(`Directory numbers: ${err.message}. Using the last known ones.`);
    return { ...FALLBACK, wall: JSON.parse(read(WALL_FALLBACK)), live: false };
  }
}

/**
 * Open jobs per role family and country (the job feed's `counts` file, scripts/catalog/role-counts.ts)
 * for the "How many jobs are waiting?" picker; null hides the picker. ROLE_COUNTS_FILE: a local copy.
 */
async function roleCounts() {
  try {
    let c;
    if (process.env.ROLE_COUNTS_FILE) c = JSON.parse(read(process.env.ROLE_COUNTS_FILE));
    else {
      const base = `https://github.com/${DATA_REPO}/releases/download/jobs`;
      const m = await getJson(`${base}/jobs-v3-manifest.json`);
      if (!m.counts?.file || !/^jobs-counts-\d+\.json$/.test(m.counts.file)) return null;
      c = await getJson(`${base}/${m.counts.file}`);
    }
    return c?.schema === 1 && Array.isArray(c.families) && c.counts && typeof c.generated_at === "string" ? c : null;
  } catch (err) {
    console.warn(`Role counts: ${err.message}. The picker is left out.`);
    return null;
  }
}

const n = await directoryNumbers();
const counts = await roleCounts();
/** Inert JSON for the picker's script; "<" escaped so it can't close the tag. */
const ROLE_COUNTS = `<script type="application/json" id="role-counts">${JSON.stringify(counts).replace(/</g, "\\u003c")}</script>`;
const int = (x) => x.toLocaleString("en-US");
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
/** 21,485 -> "21,000+"; 1,338,418 -> "1.3M+": numbers in prose round down, so they stay true for a while. */
const atLeast = (x) => (x >= 1e6 ? `${Math.floor(x / 1e5) / 10}M+` : `${int(Math.floor(x / 1000) * 1000)}+`);

// ---------- the project in the open: GitHub stars and the latest release ----------
// Shown next to "Star on GitHub" and under the numbers. With GitHub out of reach (or rate-limited)
// the page says neither, rather than showing a stale or made-up figure.
async function projectNumbers() {
  const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const get = async (path) => {
    const res = await fetch(`https://api.github.com/repos/${APP_REPO}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const [repo, release] = await Promise.allSettled([get(""), get("/releases/latest")]);
  if (repo.status === "rejected") console.warn(`GitHub stars: ${repo.reason.message}. Leaving the count out.`);
  if (release.status === "rejected") console.warn(`Latest release: ${release.reason.message}. Leaving it out.`);
  return {
    stars: repo.status === "fulfilled" && Number.isInteger(repo.value.stargazers_count) ? repo.value.stargazers_count : null,
    release: release.status === "fulfilled" && release.value.tag_name ? { tag: release.value.tag_name, at: release.value.published_at } : null,
  };
}
const proj = await projectNumbers();
/** 1234 -> "1.2k" */
const compact = (x) => (x >= 1000 ? `${Math.floor(x / 100) / 10}k` : String(x));
// A tiny count reads as "nobody uses this", so the star count shows only from STAR_MIN up.
const STAR_MIN = 50;
const showStars = proj.stars !== null && proj.stars >= STAR_MIN;
const STARS = !showStars ? "" : `<span class="stars num" aria-label="${int(proj.stars)} ${proj.stars === 1 ? "star" : "stars"}">${compact(proj.stars)}</span>`;
const escAttr = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const releaseBits = [
  proj.release
    ? `Latest release <a href="https://github.com/${APP_REPO}/releases/latest" target="_blank" rel="noopener">${escAttr(proj.release.tag)}<span class="rj-sr"> (opens in a new tab)</span></a>, ${day(proj.release.at)}`
    : "",
  !showStars ? "" : `${int(proj.stars)} ${proj.stars === 1 ? "star" : "stars"} on GitHub`,
  "MIT licensed, built in the open",
].filter(Boolean);
const OPEN_LINE = releaseBits.join(" · ");
const VERSION = JSON.parse(read(join(ROOT, "package.json"))).version;
// The install mock prints the version people will get: the latest release, or package.json without GitHub.
const SHOWN_VERSION = proj.release ? proj.release.tag.replace(/^v/, "") : VERSION;
const NUMBERS = {
  __VERSION__: VERSION,
  __SYSTEMS_N__: String(SYSTEMS.length),
  __BOARDS_N__: String(BOARDS.length),
  __BOARD_NAMES__: andList(BOARDS),
  __COMPANIES__: int(n.companies),
  __COMPANIES_ROUND__: atLeast(n.companies),
  __LIVE_ROUND__: atLeast(n.liveBoards),
  __INDEXED__: int(n.indexed),
  __FEED_JOBS__: atLeast(n.feedJobs),
  __DIR_DATE__: day(n.builtAt),
  __FEED_DATE__: day(n.feedAt),
};

// Fonts are served as files next to the page instead of the app's relative ./fonts/ paths.
let tokens = read(join(DS, "tokens.css")).replace(/url\('\.\/fonts\//g, "url('/fonts/");
// Follow the OS when no theme is set yet (and when scripts are off): reuse the theme blocks.
const block = (id) => {
  const m = tokens.match(new RegExp(`\\[data-theme="${id}"\\] \\{([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`tokens.css: ${id} theme block not found`);
  return m[1];
};
const [dark, lightHc, darkHc] = ["dark", "light-hc", "dark-hc"].map(block);
tokens = tokens.replace('[data-theme="dark"] {', '[data-theme="dark"] { color-scheme: dark;').replace('[data-theme="dark-hc"] {', '[data-theme="dark-hc"] { color-scheme: dark;');
tokens += `
@media (prefers-color-scheme: dark) { :root:not([data-theme]) {${dark}\n  color-scheme: dark;\n} }
@media (prefers-contrast: more) { :root:not([data-theme]) {${lightHc}\n} }
@media (prefers-contrast: more) and (prefers-color-scheme: dark) { :root:not([data-theme]) {${darkHc}\n  color-scheme: dark;\n} }
`;

const bundle = read(join(ROOT, "design/components/bundle.css"));
// The letters follow the text color; the cursor is brand-signal, the same orange in every theme.
/** `s` with `from` replaced once; a missing `from` stops the build (the logo file changed) instead of passing silently. */
const replaceOnce = (s, from, to) => {
  if (!s.includes(from)) throw new Error(`The wordmark SVG no longer contains ${from}: update apps/site/build.mjs.`);
  return s.replace(from, to);
};
const wordmark = [
  ['fill="#151412"', 'fill="currentColor"'],
  ['fill="#ff5a1f"', 'style="fill: var(--brand-signal)"'],
  ['role="img" aria-label="rawjobs"', 'aria-hidden="true" focusable="false"'],
].reduce((svg, [from, to]) => replaceOnce(svg, from, to), read(join(DS, "logos/rawjobs-wordmark-ink.svg")).trim());
// The wall's addresses, with the hero's example stamps forced in so each stamp sits on a real address.
// Pass --wall-fallback to also save this build's wall as src/wall-fallback.json (the offline list).
const stampHosts = [...read(join(SITE, "src/index.html")).matchAll(/"host":\s*"([^"]+)"/g)].map((m) => m[1]);
const wallHosts = n.wall.filter((h) => !stampHosts.includes(h)).slice(0, WALL_SIZE - stampHosts.length);
for (const [i, h] of stampHosts.entries()) wallHosts.splice(Math.round(((i + 0.5) * wallHosts.length) / stampHosts.length), 0, h);
if (process.argv.includes("--wall-fallback") && n.live) writeFileSync(WALL_FALLBACK, JSON.stringify(n.wall, null, 0) + "\n");
const escHtml = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const wallMarkup = wallHosts.map((h) => `<span>${escHtml(h)}</span>`).join("");
const ats = SYSTEMS.map((s) => `<li class="ats">${s}</li>`).join("");
// The scoring demo's rules, inlined as a plain script (packages/core/test/site-demo.test.ts checks them).
const score = read(join(SITE, "src/score.js")).replace(/^export /gm, "");
const analytics = ANALYTICS_TOKEN ? `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='${JSON.stringify({ token: ANALYTICS_TOKEN })}'></script>` : "";

// Tokens and components, shared by the home and features pages: one file named by its content, so a
// visitor's browser keeps it across pages and visits (public/_headers caches /css/* for good).
const sharedCss = `${tokens}\n${bundle}`;
const SHARED_CSS = `/css/${createHash("sha256").update(sharedCss).digest("hex").slice(0, 16)}.css`;
// What search engines read about the app (schema.org). A data block, so the CSP never runs it.
const jsonLd = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "RawJobs",
  description: "Free, open-source job search app that checks companies' own careers pages and scores every job with rules you can read.",
  url: `${SITE_URL}/`,
  applicationCategory: "BusinessApplication",
  operatingSystem: "Windows, macOS, Linux",
  softwareVersion: SHOWN_VERSION,
  license: "https://opensource.org/licenses/MIT",
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  downloadUrl: `https://github.com/${APP_REPO}/releases/latest`,
  author: { "@type": "Person", name: "Tanmay Mhatre" },
}).replace(/</g, "\\u003c");
const JSONLD = `<script type="application/ld+json">${jsonLd}</script>`;

const page = (name) => {
  let out = read(join(SITE, "src", name))
    .replace("/*__TOKENS__*/", () => tokens)
    .replace("/*__BUNDLE__*/", () => bundle)
    .replace("/*__SCORE__*/", () => score)
    .replaceAll("__WORDMARK__", () => wordmark)
    .replaceAll("__ATS__", () => ats)
    .replace("<!--__WALL__-->", () => wallMarkup)
    .replace("<!--__ANALYTICS__-->", () => analytics)
    .replace("<!--__JSONLD__-->", () => JSONLD)
    .replace("<!--__ROLE_COUNTS__-->", () => ROLE_COUNTS)
    .replaceAll("__SHARED_CSS__", () => SHARED_CSS)
    .replaceAll("<!--__STARS__-->", () => STARS)
    .replaceAll("<!--__OPEN_LINE__-->", () => OPEN_LINE)
    .replaceAll("__SHOWN_VERSION__", () => SHOWN_VERSION)
    .replaceAll("__SITE_URL__", () => SITE_URL);
  for (const [key, value] of Object.entries(NUMBERS)) out = out.replaceAll(key, () => value);
  const left = out.match(/__[A-Z_]+__/);
  if (left) throw new Error(`Unfilled placeholder ${left[0]} in src/${name}`);
  return out;
};
/**
 * Inline scripts move to files named by their content (/js/<hash>.js), so the site's CSP can allow
 * scripts from the site itself only (public/_headers: script-src 'self'). A plain <script src> with
 * no async or defer runs at the same point as the inline one did. JSON data blocks stay inline:
 * the browser never runs them.
 */
const scripts = new Map();
const externalize = (pageHtml) =>
  pageHtml.replace(/<script>([\s\S]*?)<\/script>/g, (_, code) => {
    const name = `${createHash("sha256").update(code).digest("hex").slice(0, 16)}.js`;
    scripts.set(name, code);
    return `<script src="/js/${name}"></script>`;
  });
const html = externalize(page("index.html"));
// Same tokens and theme script as the home page, so it follows all four themes.
const notFound = externalize(page("404.html"));
const features = externalize(page("features.html"));
if (/<script>/.test(html + notFound + features)) throw new Error("An inline script was left in a page: the CSP would block it.");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, "fonts"), { recursive: true });
mkdirSync(join(DIST, "js"), { recursive: true });
mkdirSync(join(DIST, "css"), { recursive: true });
writeFileSync(join(DIST, SHARED_CSS.slice(1)), sharedCss);
for (const [name, code] of scripts) writeFileSync(join(DIST, "js", name), code);
writeFileSync(join(DIST, "index.html"), html);
writeFileSync(join(DIST, "404.html"), notFound);
writeFileSync(join(DIST, "features.html"), features);
// The share image's template, only when asked (pnpm site:og renders it to public/og.png).
if (process.argv.includes("--og")) writeFileSync(join(DIST, "og.html"), page("og.html"));
for (const f of readdirSync(join(DS, "fonts"))) copyFileSync(join(DS, "fonts", f), join(DIST, "fonts", f));
copyFileSync(join(DS, "logos/rawjobs-mark.svg"), join(DIST, "favicon.svg"));
cpSync(join(SITE, "public"), DIST, { recursive: true });
// The dashboard screenshots the README uses (pnpm design:shots, demo data only).
mkdirSync(join(DIST, "images"));
for (const f of ["radar-light.png", "radar-dark.png"]) copyFileSync(join(ROOT, "docs/images", f), join(DIST, "images", f));
await writeBeacon();
// Every deploy rebuilds both pages (their numbers change), so the build day is their last change.
const BUILT_ON = new Date().toISOString().slice(0, 10);
writeFileSync(join(DIST, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
writeFileSync(
  join(DIST, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE_URL}/</loc><lastmod>${BUILT_ON}</lastmod></url>\n  <url><loc>${SITE_URL}/features</loc><lastmod>${BUILT_ON}</lastmod></url>\n</urlset>\n`,
);

console.log(
  `Built ${DIST} for ${SITE_URL}${ANALYTICS_TOKEN ? " (with Web Analytics)" : ""}: ${Math.round(Buffer.byteLength(html) / 1024)} KB page, ` +
    `${NUMBERS.__COMPANIES__} companies (${n.live ? "live" : "last known"}).`,
);

/**
 * v1/latest.json, the update beacon: { stable: { version, critical, date }, beta: {...} }. Stable is
 * the newest release, beta the newest pre-release when it's newer than that. Built from GitHub's
 * release list (with GITHUB_TOKEN when there is one, for the higher rate limit).
 */
async function writeBeacon() {
  try {
    const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
    const res = await fetch(`https://api.github.com/repos/${APP_REPO}/releases?per_page=30`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`GitHub releases: HTTP ${res.status}`);
    const list = (await res.json()).filter((r) => !r.draft && /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(r.tag_name));
    const entry = (r) => r && { version: r.tag_name.slice(1), critical: /\*\*Required update\.\*\*/.test(r.body ?? ""), date: (r.published_at ?? "").slice(0, 10) };
    const stable = list.filter((r) => !r.prerelease).sort((a, b) => cmp(b.tag_name, a.tag_name))[0];
    const beta = list.filter((r) => r.prerelease).sort((a, b) => cmp(b.tag_name, a.tag_name))[0];
    const beacon = { stable: entry(stable), ...(beta && (!stable || cmp(beta.tag_name, stable.tag_name) > 0) ? { beta: entry(beta) } : {}) };
    if (!beacon.stable) throw new Error("no release yet");
    mkdirSync(join(DIST, "v1"), { recursive: true });
    writeFileSync(join(DIST, "v1/latest.json"), `${JSON.stringify(beacon)}\n`);
    console.log(`Update beacon: ${beacon.stable.version}${beacon.beta ? `, beta ${beacon.beta.version}` : ""}`);
  } catch (err) {
    if (process.env.REQUIRE_BEACON === "1") throw new Error(`Couldn't build the update beacon: ${err.message}`);
    console.log(`No update beacon (${err.message}).`);
  }
}

/** Compare "v0.10.2" and "v0.9.0" (a pre-release sorts before its release). */
function cmp(a, b) {
  const parse = (v) => {
    const [main, pre] = v.replace(/^v/, "").split("-", 2);
    return { nums: main.split(".").map(Number), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}
