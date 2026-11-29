import { detectCompany, getConnector } from "./connectors";
import { HttpClient } from "./http";
import type { CompanyRef, Config, Job, NormalizedJob } from "./schema";
import { scoreJob } from "./score";

/** A job read from a pasted link: enough to track it, scored against your profile. */
export type CapturedJob = {
  id: string;
  title: string;
  company: string;
  url: string;
  location: string;
  score: number;
  ats: string;
  postedAt?: string;
  /** Left out of your matches: the title or the place isn't one your profile takes. */
  gate?: "title" | "location";
};
export type CaptureResult =
  /** On its board (or already in your jobs): scored. `saved`: from your jobs, no request made. */
  | { kind: "found"; job: CapturedJob; from: "saved" | "board" }
  /** A board RawJobs reads, but the job isn't listed on it now: closed, or the link isn't a job's own page. */
  | { kind: "not-listed"; company: string; ats: string }
  /** LinkedIn's pages aren't read (its terms); the dashboard asks for the title and company instead. */
  | { kind: "linkedin" }
  /** A site RawJobs doesn't read: the dashboard falls back to filling it in by hand. */
  | { kind: "unknown" }
  | { kind: "error"; message: string };

/** How long reading one board may take before the dashboard falls back to filling it in by hand (under its 30 s wait). */
export const CAPTURE_TIMEOUT_MS = 25_000;

/** "jobs.lever.co/acme/123/" and "https://Jobs.Lever.co/acme/123?lever-source=x" are the same page. */
export function sameJobPage(a: string, b: string): boolean {
  const key = (u: string) => {
    try {
      const url = new URL(u);
      return `${url.hostname.toLowerCase().replace(/^www\./, "")}${url.pathname
        .replace(/\/+$/, "")
        .replace(/\/apply$/i, "")
        .toLowerCase()}`;
    } catch {
      return null;
    }
  };
  const ka = key(a);
  return ka !== null && ka === key(b);
}

/** The posting's own id in a pasted link: a path segment, or Greenhouse's ?gh_jid= on a company's own page. */
function postingIds(link: URL): Set<string> {
  const ids = new Set(
    link.pathname
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s).toLowerCase()),
  );
  const gh = link.searchParams.get("gh_jid");
  if (gh) ids.add(gh.toLowerCase());
  return ids;
}
/** The ATS's id at the end of a job id ("lever:acme:<uuid>" → "<uuid>"). */
const atsJobId = (id: string) => id.slice(id.lastIndexOf(":") + 1).toLowerCase();

const toCaptured = (j: Pick<Job, "id" | "title" | "company" | "url" | "location" | "score" | "ats" | "postedAt"> & { why?: Pick<Job["why"], "gate"> }): CapturedJob => ({
  id: j.id,
  title: j.title,
  company: j.company,
  url: j.url,
  location: j.location,
  score: j.score,
  ats: j.ats,
  ...(j.postedAt ? { postedAt: j.postedAt } : {}),
  ...(j.why?.gate ? { gate: j.why.gate } : {}),
});

/**
 * Read a job link someone pasted: first your own jobs (no request), else its company's board, once,
 * the same request a scan makes, then score it with your profile. Only boards RawJobs already reads
 * are contacted, never the pasted address itself. Never throws.
 */
export async function captureJob(input: string, opts: { config: Config; jobs: readonly Job[]; http?: HttpClient; now?: Date; timeoutMs?: number }): Promise<CaptureResult> {
  let link: URL;
  try {
    link = new URL(input.trim());
    if (link.protocol !== "https:" && link.protocol !== "http:") return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
  if (/(^|\.)linkedin\.com$/i.test(link.hostname)) return { kind: "linkedin" };
  const saved = opts.jobs.find((j) => j.url && sameJobPage(j.url, link.href));
  if (saved) return { kind: "found", job: toCaptured(saved), from: "saved" };
  const detected = detectCompany(link.href);
  if (!detected?.supported) return { kind: "unknown" };
  const connector = getConnector(detected.ats);
  if (!connector) return { kind: "unknown" };
  const mine = opts.config.companies.find((c) => c.ats === detected.ats && c.slug.toLowerCase() === detected.slug.toLowerCase() && (c.site ?? "") === (detected.site ?? ""));
  const ref: CompanyRef = mine ?? {
    name: detected.name,
    ats: detected.ats,
    slug: detected.slug,
    enabled: true,
    ...(detected.region ? { region: detected.region } : {}),
    ...(detected.shard ? { shard: detected.shard } : {}),
    ...(detected.site ? { site: detected.site } : {}),
  };
  const ctx = { http: opts.http ?? new HttpClient(), now: opts.now ?? new Date() };
  const ids = postingIds(link);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = async (): Promise<CaptureResult> => {
      const raws = await connector.fetch(ref, ctx);
      for (const raw of raws) {
        let base: NormalizedJob;
        try {
          base = connector.normalize(raw, ref);
        } catch {
          continue;
        }
        if (!sameJobPage(base.url, link.href) && !ids.has(atsJobId(base.id))) continue;
        // Lists without descriptions: read this one job's page, so its keywords count.
        if (!base.description && connector.describe) {
          const d = await connector.describe(raw, ref, ctx).catch(() => "");
          if (typeof d === "string") base.description = d;
          else for (const [k, v] of Object.entries(d)) if (v) Object.assign(base, { [k]: v });
        }
        const { score, why } = scoreJob(base, opts.config.profile, { tracked: !!mine });
        return { kind: "found", job: toCaptured({ ...base, score, why }), from: "board" };
      }
      return { kind: "not-listed", company: ref.name, ats: ref.ats };
    };
    const timeout = new Promise<CaptureResult>((done) => {
      timer = setTimeout(() => done({ kind: "error", message: "timeout" }), opts.timeoutMs ?? CAPTURE_TIMEOUT_MS);
    });
    return await Promise.race([read(), timeout]);
  } catch (err) {
    return { kind: "error", message: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
