import { useCallback, useEffect, useState } from "react";
import { ROLE_FAMILIES } from "@rawjobs/core/catalog/roles";
import { careersUrl, companyKey, SUPPORTED_ATS } from "@rawjobs/core/company-key";
import type { AiProfile } from "@rawjobs/core/resume-parse";
import type { CompanyCheck, RunEvent, SaveResult as ServerSaveResult, ScanPlan, ScanOrigin, ScanScope, ScanSource, SetupStatus } from "@rawjobs/core/protocol";
import type { AtsType, Config } from "@rawjobs/core/schema";

export type { CompanyCheck, RunEvent, ScanPlan, ScanOrigin, ScanScope, ScanSource, SetupStatus };
/**
 * Why a save failed. invalid: the server checked the setup and refused it (its `errors` and `issues`
 * say why) · server: the server failed or answered something that isn't JSON · offline: it couldn't
 * be reached.
 */
export type SaveCause = "invalid" | "server" | "offline";
/** The server's answer, or what went wrong getting one. A failure with no `cause` is "invalid". */
export type SaveResult = { ok: true; path: string } | (Extract<ServerSaveResult, { ok: false }> & { cause?: SaveCause });
/** A failed save's cause: absent means the server's own validation refused it. */
export const causeOf = (r: Extract<SaveResult, { ok: false }>): SaveCause => r.cause ?? "invalid";
import { getJson, isRunEvent } from "./api";
import { canRunLocally } from "./data";
import { READ_TIMEOUT_MS } from "./net";

// ---------- API (dev server only, see apps/web/vite.config.ts) ----------

/**
 * null = no local API (hosted build): setup is done by editing the config file. `failed`: the local
 * API didn't answer in time (or answered an error): status stays unknown rather than passing for the
 * hosted build, and the page shows your jobs with a "Try again" instead of waiting.
 */
export function useSetupStatus() {
  const [status, setStatus] = useState<SetupStatus | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(async () => {
    if (!canRunLocally) return setStatus(null);
    const r = await getJson("GET /api/setup", { cache: "no-store", timeoutMs: READ_TIMEOUT_MS });
    if (!r.ok) return setFailed(true);
    setStatus(r.data);
    setFailed(false);
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { status, refresh, failed };
}

/** Save the setup. Never throws: a failure comes back with its `cause` (see SaveCause). */
export async function saveConfig(config: Config): Promise<SaveResult> {
  const r = await getJson("POST /api/setup/config", { body: JSON.stringify(config) });
  if (r.ok) return r.data;
  return { ok: false, errors: r.error, issues: [], cause: r.status === 0 ? "offline" : "server" };
}

/** Start setup over: the config is moved to a backup file; resume and Telegram alerts stay. */
export async function resetSetup(): Promise<{ ok: true; backup: string | null } | { ok: false; errors: string }> {
  const r = await getJson("POST /api/setup/reset");
  return r.ok ? r.data : { ok: false, errors: r.error };
}

/** Live check through the local API; offline (hosted) falls back to URL detection only. */
export async function checkCompanies(urls: string[]): Promise<CompanyCheck[]> {
  if (!canRunLocally) {
    // Loaded on demand: URL detection pulls in every connector.
    const { detectCompany } = await import("@rawjobs/core/detect");
    return urls.map((input): CompanyCheck => {
      const d = detectCompany(input);
      if (!d) return { input, status: "unknown", error: "Not a careers site RawJobs can read yet." };
      const { supported, ...ref } = d;
      return { input, ...ref, key: companyKey(ref), careers_url: careersUrl(ref) || input, name_source: "slug", status: supported ? "live" : "soon" };
    });
  }
  const r = await getJson("POST /api/setup/check", { body: JSON.stringify({ urls }) });
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

export async function scanPlan(): Promise<ScanPlan | null> {
  const r = await getJson("GET /api/scan/plan", { cache: "no-store" });
  return r.ok ? r.data : null;
}

/** Ask the running scan to send a Telegram message when it finishes. */
export async function notifyWhenDone(): Promise<boolean> {
  const r = await getJson("POST /api/run/notify");
  return r.ok && r.data.ok === true;
}

/** Ask the running scan to stop (within seconds); it can be resumed later. */
export async function stopScan(): Promise<void> {
  await fetch("/api/run/stop", { method: "POST" }).catch(() => {});
}

/** "Check now": fetch just these directory companies ("ats:slug") on this machine. */
export async function checkNow(keys: string[]): Promise<Extract<RunEvent, { type: "done" | "error" }>> {
  const r = await getJson("POST /api/check", { body: JSON.stringify({ keys }) });
  return r.ok ? r.data : { type: "error", message: r.body?.message ?? r.error };
}

/** Run a scan on this machine, reporting progress as it streams in. */
export async function runScan(onEvent: (e: RunEvent) => void, opts: { scope?: ScanScope; fresh?: boolean; background?: boolean } = {}): Promise<void> {
  const res = await fetch("/api/run", { method: "POST", body: JSON.stringify({ scope: opts.scope ?? "mine", fresh: opts.fresh, background: opts.background }) });
  if (!res.ok || !res.body) {
    onEvent({ type: "error", message: `Couldn't start the scan (HTTP ${res.status}).` });
    return;
  }
  await readEvents(res.body, onEvent);
}

/**
 * Follow the scan that's already running (started before this page was opened or reloaded, by the
 * schedule, or in a terminal), from its first event. False when no scan is running; `started` gets
 * the scope and who started it before any event.
 */
export async function followScan(started: (scope: ScanScope, origin: ScanOrigin) => void, onEvent: (e: RunEvent) => void): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch("/api/run", { cache: "no-store" });
  } catch {
    return false;
  }
  if (res.status !== 200 || !res.body) return false;
  const scope = res.headers.get("x-rawjobs-scope");
  const origin = res.headers.get("x-rawjobs-origin");
  started(scope === "all" || scope === "yours" ? scope : "mine", origin === "scheduled" || origin === "terminal" ? origin : "page");
  await readEvents(res.body, onEvent);
  return true;
}

async function readEvents(body: ReadableStream<BufferSource>, onEvent: (e: RunEvent) => void): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // stray output
      }
      if (isRunEvent(event)) onEvent(event);
    }
  }
}

// ---------- the wizard's working copy ----------

/** A company on the watchlist. */
export type CompanyRow = {
  id: string;
  /** The careers link (or "ats: slug" for config lines without one). */
  input: string;
  /** saved: we can scan it now · soon: its hiring system is coming soon; kept until then. */
  state: "saved" | "soon";
  name: string;
  ats?: AtsType;
  slug?: string;
  region?: "global" | "eu";
  shard?: string;
  site?: string;
};

export type Draft = {
  name: string;
  include: string[];
  exclude: string[];
  seniority: string[];
  places: string[];
  /** Office jobs you'll take (Work style). None = remote only, so places are ignored. */
  office: ("onsite" | "hybrid")[];
  remote: boolean;
  remoteOk: string[];
  remoteExclude: string[];
  keywords: Record<string, number>;
  /** Industry ids (Settings; suggested from your resume). */
  industries: string[];
  /** Companies you've worked at (from your resume, confirmed by you): seeds "companies like them". */
  pastEmployers: string[];
  /** Dealbreakers (Settings): lowest base pay, as typed. Saved only with an amount and a 3-letter currency. */
  salaryFloor?: { amount: number; currency: string; period: "year" | "month" };
  /** Countries you can work in without a visa sponsor. Empty = not checked. */
  workAuthorization: string[];
  /** Countries you're a citizen of: a nationals-only role elsewhere is a dealbreaker. Empty = only flagged. */
  citizenship: string[];
  /** Work you won't do ("frontend", "credit risk"). */
  avoid: string[];
  /** Years of work experience: postings that ask for more rank lower. Undefined = not checked. */
  experienceYears?: number;
  companies: CompanyRow[];
  minScore: number;
  alerts: Config["alerts"];
  /** Shared company directory: auto-update, share companies you add. */
  directory: Config["directory"];
  /** How scans run: the background check after Scan now, and your industries ranking higher. */
  scans: Config["scans"];
  /** Companies never shown ("ats:slug" keys). */
  muted: string[];
  /** Old boards replaced by a new link ("ats:slug" keys): not suggested again. */
  replaced: string[];
  /** Furthest wizard step visited, so "Continue setup" can resume there. */
  furthestStep: number;
  /** Profile block from the AI master-resume answer, used for suggestions. */
  aiProfile?: AiProfile;
  /** Chosen job family id (Roles step); its titles are the toggle list. */
  family?: string;
};

let seq = 0;
export const rowId = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;

export function emptyDraft(): Draft {
  return {
    name: "My job search",
    include: [],
    exclude: [],
    seniority: [],
    places: [],
    office: ["onsite", "hybrid"],
    remote: false,
    remoteOk: [],
    remoteExclude: [],
    keywords: {},
    industries: [],
    pastEmployers: [],
    workAuthorization: [],
    citizenship: [],
    avoid: [],
    companies: [],
    minScore: 70,
    alerts: { telegram: false, email: false, desktop: false, include_jobs: false, only_new: true },
    directory: { auto_update: true, share_additions: true },
    scans: { background: true, industry_boost: true, watch: false },
    muted: [],
    replaced: [],
    furthestStep: 0,
  };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Build a draft from a valid config, or best-effort from a broken one. */
export function draftFromConfig(input: unknown): Draft {
  const c = obj(input);
  const p = obj(c.profile);
  const t = obj(p.titles);
  const l = obj(p.locations);
  const d = emptyDraft();
  const remoteOk = strings(l.remote_ok);
  const keywords: Record<string, number> = {};
  for (const [k, w] of Object.entries(obj(p.keywords))) {
    if (typeof w === "number") keywords[k] = Math.min(5, Math.max(1, Math.round(w)));
  }
  const companies: CompanyRow[] = (Array.isArray(c.companies) ? c.companies : []).flatMap((x): CompanyRow[] => {
    const co = obj(x);
    if (typeof co.slug !== "string" || typeof co.ats !== "string") return [];
    return [
      {
        id: rowId(),
        input: typeof co.careers_url === "string" ? co.careers_url : `${co.ats}: ${co.slug}`,
        // Saved companies on ATSs we can't fetch yet stay "coming soon".
        state: SUPPORTED_ATS.has(co.ats as AtsType) ? "saved" : "soon",
        name: typeof co.name === "string" ? co.name : co.slug,
        ats: co.ats as AtsType,
        slug: co.slug,
        region: co.region as CompanyRow["region"],
        shard: typeof co.shard === "string" ? co.shard : undefined,
        site: typeof co.site === "string" ? co.site : undefined,
      },
    ];
  });
  const alerts = obj(c.alerts);
  const directory = obj(c.directory);
  const scans = obj(c.scans);
  return {
    name: typeof p.name === "string" ? p.name : d.name,
    include: strings(t.include),
    exclude: strings(t.exclude),
    seniority: strings(p.seniority_boost),
    places: strings(l.include),
    office: officeFromConfig(l.workplace, strings(l.include).length > 0, remoteOk.length > 0),
    remote: remoteOk.length > 0,
    remoteOk,
    remoteExclude: strings(l.remote_exclude),
    keywords,
    industries: strings(p.industries),
    pastEmployers: strings(p.past_employers),
    salaryFloor: salaryFloorFromConfig(p.salary_floor),
    workAuthorization: strings(p.work_authorization),
    citizenship: strings(p.citizenship),
    avoid: strings(p.avoid),
    ...(typeof p.experience_years === "number" ? { experienceYears: p.experience_years } : {}),
    companies,
    minScore: typeof p.min_score === "number" ? p.min_score : d.minScore,
    alerts: {
      telegram: alerts.telegram === true,
      email: alerts.email === true,
      desktop: alerts.desktop === true,
      include_jobs: alerts.include_jobs === true,
      only_new: alerts.only_new !== false,
    },
    directory: { auto_update: directory.auto_update !== false, share_additions: directory.share_additions !== false },
    scans: { background: scans.background !== false, industry_boost: scans.industry_boost !== false, watch: scans.watch === true },
    muted: strings(c.companies_muted).map((k) => k.toLowerCase()),
    replaced: strings(c.companies_replaced).map((k) => k.toLowerCase()),
    furthestStep: STEPS.length,
    family: inferFamily(strings(t.include)),
  };
}

/** A saved salary floor, or undefined when it's missing or not a number. */
function salaryFloorFromConfig(v: unknown): Draft["salaryFloor"] {
  const s = obj(v);
  if (typeof s.amount !== "number" || !(s.amount > 0)) return undefined;
  return { amount: s.amount, currency: typeof s.currency === "string" ? s.currency : "", period: s.period === "month" ? "month" : "year" };
}

/** The salary floor as the config takes it: a positive amount and a 3-letter currency, else none. */
export function salaryFloorToConfig(f: Draft["salaryFloor"]): Config["profile"]["salary_floor"] {
  const currency = f?.currency.trim().toUpperCase() ?? "";
  return f && f.amount > 0 && /^[A-Z]{3}$/.test(currency) ? { amount: f.amount, currency, period: f.period } : undefined;
}

/** Saved workplace list -> Work style: empty means both, unless the search is remote only (no places). */
function officeFromConfig(v: unknown, hasPlaces: boolean, hasRemote: boolean): Draft["office"] {
  const picked = strings(v).filter((x): x is "onsite" | "hybrid" => x === "onsite" || x === "hybrid");
  if (picked.length) return picked;
  return !hasPlaces && hasRemote ? [] : ["onsite", "hybrid"];
}

/** Office places that count: none when you only want remote work. */
export const officePlaces = (d: Pick<Draft, "office" | "places">) => (d.office.length ? d.places : []);

/** Rows that go into the config: trackable now, or coming soon with what they need (Workday needs its site). */
export function usableCompanies(d: Draft): CompanyRow[] {
  return d.companies.filter((r) => (r.state === "saved" || r.ats !== "workday" || (r.shard && r.site)) && r.ats && r.slug);
}

export function draftToConfig(d: Draft): Config {
  const seen = new Set<string>();
  const companies = usableCompanies(d)
    .filter((r) => {
      const k = `${r.ats}:${r.slug!.toLowerCase()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((r) => ({
      name: r.name.trim() || r.slug!,
      ats: r.ats!,
      slug: r.slug!,
      ...(r.region && r.region !== "global" ? { region: r.region } : {}),
      ...(r.shard ? { shard: r.shard } : {}),
      ...(r.site ? { site: r.site } : {}),
      ...(/^https?:\/\//i.test(r.input) ? { careers_url: r.input } : {}),
      enabled: true,
    }));
  return {
    profile: {
      name: d.name.trim() || "My job search",
      titles: { include: d.include, exclude: d.exclude },
      seniority_boost: d.seniority,
      locations: {
        include: officePlaces(d),
        remote_ok: d.remote ? d.remoteOk : [],
        remote_exclude: d.remote ? d.remoteExclude : [],
        // Both kinds is the default, written as "any".
        workplace: d.office.length === 1 ? d.office : [],
      },
      industries: d.industries,
      past_employers: d.pastEmployers,
      keywords: d.keywords,
      min_score: d.minScore,
      // Dealbreakers only when set, so a config without them reads exactly as before.
      ...(salaryFloorToConfig(d.salaryFloor) ? { salary_floor: salaryFloorToConfig(d.salaryFloor) } : {}),
      ...(d.workAuthorization?.length ? { work_authorization: d.workAuthorization } : {}),
      ...(d.citizenship?.length ? { citizenship: d.citizenship } : {}),
      ...(d.avoid?.length ? { avoid: d.avoid } : {}),
      ...(d.experienceYears !== undefined ? { experience_years: d.experienceYears } : {}),
    },
    companies,
    companies_muted: d.muted,
    companies_replaced: d.replaced ?? [],
    alerts: d.alerts,
    directory: d.directory,
    scans: d.scans ?? { background: true, industry_boost: true, watch: false },
  };
}

// ---------- step rules (shared by the wizard and Settings) ----------

export const STEPS = [
  { id: 1, key: "resume", label: "Resume" },
  { id: 2, key: "roles", label: "Roles" },
  { id: 3, key: "locations", label: "Locations" },
  { id: 4, key: "industries", label: "Industries" },
  { id: 5, key: "review", label: "Review" },
] as const;

/** Step numbers by name, so screens never hard-code positions. */
export const STEP = { welcome: 0, resume: 1, roles: 2, locations: 3, industries: 4, review: 5 } as const;
export const STEP_COUNT = STEPS.length;

/** Why the user can't continue yet, or null. Resume and Industries are optional. */
export function stepBlocker(step: number, d: Draft): string | null {
  if (step === STEP.roles && d.include.length === 0) return "Pick at least one job title.";
  if (step === STEP.locations) {
    if (!d.office.length && !d.remote) return "Pick at least one work style.";
    if (!officePlaces(d).length && !(d.remote && d.remoteOk.length > 0)) return d.office.length ? "Add a place you can work from." : "Pick where you can work remotely.";
  }
  return null;
}

export type SetupProgress = {
  /** The user has answered anything yet. */
  started: boolean;
  /** Where "Continue setup" should go. */
  nextStep: number;
};

export function setupProgress(d: Draft, hasResume = false): SetupProgress {
  const furthest = d.furthestStep ?? 0;
  const started = furthest > 0 || hasResume || d.include.length > 0 || d.places.length > 0 || d.industries.length > 0 || Object.keys(d.keywords).length > 0;
  // Optional steps only send people back if they never got past them.
  if (furthest <= STEP.resume && !hasResume && d.include.length === 0) return { started, nextStep: STEP.resume };
  for (const s of [STEP.roles, STEP.locations]) if (stepBlocker(s, d)) return { started, nextStep: s };
  if (furthest <= STEP.industries && d.industries.length === 0) return { started, nextStep: STEP.industries };
  return { started, nextStep: STEP.review };
}

/** Steps that still block saving, for the Review screen. */
export function saveBlockers(d: Draft): { step: number; message: string }[] {
  const out = [STEP.roles, STEP.locations].flatMap((step): { step: number; message: string }[] => {
    const message = stepBlocker(step, d);
    return message ? [{ step, message }] : [];
  });
  // Only Settings sets a salary floor: an amount with no usable currency can't be saved.
  if (d.salaryFloor && d.salaryFloor.amount > 0 && !salaryFloorToConfig(d.salaryFloor)) out.push({ step: STEP.review, message: "Add the salary floor's currency as 3 letters, such as EUR." });
  return out;
}

/** The job family whose titles overlap most with these titles. */
export function inferFamily(titles: readonly string[]): string | undefined {
  let best: { id: string; n: number } | undefined;
  for (const f of ROLE_FAMILIES) {
    const n = titles.filter((t) => f.titles.includes(t)).length;
    if (n > 0 && (!best || n > best.n)) best = { id: f.id, n };
  }
  return best?.id;
}

/**
 * The saved config changed under an open draft (e.g. the Companies page saved itself): take the new
 * saved value for every field the user hasn't touched, and keep their edits to the rest.
 */
export function rebaseDraft(draft: Draft, prevSaved: Draft, nextSaved: Draft): Draft {
  const out = { ...nextSaved } as Record<string, unknown>;
  const d = draft as unknown as Record<string, unknown>;
  const prev = prevSaved as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(draft), ...Object.keys(nextSaved)])) {
    if (JSON.stringify(d[k]) !== JSON.stringify(prev[k])) out[k] = d[k];
  }
  return out as unknown as Draft;
}
