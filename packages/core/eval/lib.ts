/**
 * The matching eval set: invented profiles, invented postings, and a 0..4 label for every pair.
 * Loads the set, scores every pair with the real scoreJob, and measures how well the score order
 * agrees with the labels. run.ts prints it; test/eval.test.ts guards against regressions.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { ProfileSchema, type Profile, type Salary, type Workplace } from "../src/schema";
import { scoreJob } from "../src/score";

export const EVAL_DIR = dirname(fileURLToPath(import.meta.url));

export type EvalProfile = { id: string; summary: string; about: string; profile: Profile };
export type EvalJob = {
  id: string;
  title: string;
  company: string;
  /** The company's industry ids; missing when unknown. */
  industries?: string[];
  location: string;
  workplace: Workplace;
  salary?: Salary;
  postedAt?: string;
  /** Missing on title-only postings, like estimated index jobs. */
  description?: string;
  /** What hard case the posting tests (see TAGS), so the report can count misses per case. */
  tags?: Tag[];
};
/** The hard cases a posting can be tagged with. */
export const TAGS = [
  "near-title",
  "hard-negative",
  "title-only",
  "new-title",
  "blocker:language",
  "blocker:licence",
  "blocker:clearance",
  "blocker:degree",
  "blocker:travel",
  "blocker:shift",
  "blocker:stack",
] as const;
export type Tag = (typeof TAGS)[number];
export type Label = { label: number; why: string; by: "draft" | "reconciled" | "user" };
export type EvalSet = { profiles: EvalProfile[]; jobs: EvalJob[]; labels: Record<string, Record<string, Label>> };

export function loadSet(dir = EVAL_DIR): EvalSet {
  const profiles = readdirSync(join(dir, "profiles"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => {
      const raw = parseYaml(readFileSync(join(dir, "profiles", f), "utf8")) as Omit<EvalProfile, "profile"> & { profile: unknown };
      return { ...raw, profile: ProfileSchema.parse(raw.profile) };
    });
  const jobs = readdirSync(join(dir, "jobs"))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => JSON.parse(readFileSync(join(dir, "jobs", f), "utf8")) as EvalJob[]);
  const labels = parseYaml(readFileSync(join(dir, "labels.yaml"), "utf8")) as EvalSet["labels"];
  return { profiles, jobs, labels };
}

/** Everything wrong with the set: missing or unknown pairs, bad labels, duplicate ids. Empty when it's sound. */
export function problems(set: EvalSet): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const j of set.jobs) {
    if (ids.has(j.id)) out.push(`duplicate job id ${j.id}`);
    ids.add(j.id);
    for (const t of j.tags ?? []) if (!(TAGS as readonly string[]).includes(t)) out.push(`${j.id}: unknown tag ${t}`);
    if (j.tags?.includes("title-only") && j.description) out.push(`${j.id}: tagged title-only but has a description`);
  }
  for (const p of set.profiles) {
    const mine = set.labels[p.id];
    if (!mine) {
      out.push(`no labels for profile ${p.id}`);
      continue;
    }
    for (const j of set.jobs) {
      const l = mine[j.id];
      if (!l) out.push(`${p.id}/${j.id}: not labelled`);
      else {
        if (!Number.isInteger(l.label) || l.label < 0 || l.label > 4) out.push(`${p.id}/${j.id}: label must be 0..4`);
        if (!l.why?.trim()) out.push(`${p.id}/${j.id}: no why`);
        if (l.by !== "draft" && l.by !== "reconciled" && l.by !== "user") out.push(`${p.id}/${j.id}: by must be draft, reconciled or user`);
      }
    }
    for (const id of Object.keys(mine)) if (!ids.has(id)) out.push(`${p.id}/${id}: no such job`);
  }
  for (const id of Object.keys(set.labels)) if (!set.profiles.some((p) => p.id === id)) out.push(`labels for unknown profile ${id}`);
  return out;
}

// ---------- metrics ----------

/** Groups of equal scores, best first. Ties are averaged so the order of equal scores never matters. */
function tiedGroups(pairs: { score: number; label: number }[]): { score: number; label: number }[][] {
  const sorted = [...pairs].sort((a, b) => b.score - a.score);
  const groups: { score: number; label: number }[][] = [];
  for (const p of sorted) {
    const last = groups.at(-1);
    if (last && last[0]!.score === p.score) last.push(p);
    else groups.push([p]);
  }
  return groups;
}

const gain = (label: number) => 2 ** label - 1;

/** DCG of the top k, each tied group spreading its mean gain over the places it takes. */
function dcg(groups: { label: number }[][], k: number): number {
  let at = 0;
  let sum = 0;
  for (const g of groups) {
    const mean = g.reduce((s, p) => s + gain(p.label), 0) / g.length;
    for (let i = 0; i < g.length && at < k; i++, at++) sum += mean / Math.log2(at + 2);
    if (at >= k) break;
  }
  return sum;
}

/** NDCG@k of the score order (gain 2^label - 1). 1 when no pair has any gain. */
export function ndcg(pairs: { score: number; label: number }[], k: number): number {
  const ideal = dcg(
    [...pairs].sort((a, b) => b.label - a.label).map((p) => [p]),
    k,
  );
  return ideal === 0 ? 1 : dcg(tiedGroups(pairs), k) / ideal;
}

/** Share of the top k (by score) labelled 3 or 4, ties averaged. */
export function precisionAt(pairs: { score: number; label: number }[], k: number): number {
  let at = 0;
  let hits = 0;
  for (const g of tiedGroups(pairs)) {
    const take = Math.min(g.length, k - at);
    hits += (take * g.filter((p) => p.label >= 3).length) / g.length;
    at += take;
    if (at >= k) break;
  }
  return hits / k;
}

/** Ranks from 1, ties sharing their mean rank. */
function ranks(xs: number[]): number[] {
  const order = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(xs.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]![0] === order[i]![0]) j++;
    for (let m = i; m <= j; m++) out[order[m]![1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return out;
}

/** Spearman correlation of score and label; 0 when either doesn't vary. */
export function spearman(pairs: { score: number; label: number }[]): number {
  const a = ranks(pairs.map((p) => p.score));
  const b = ranks(pairs.map((p) => p.label));
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i]! - ma) * (b[i]! - mb);
    da += (a[i]! - ma) ** 2;
    db += (b[i]! - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

export const BANDS = ["strong", "good", "weak"] as const;
export type Band = (typeof BANDS)[number];
/** The score's band, the way the app shows it: strong at min_score, good within 20 below. */
export const scoreBand = (score: number, minScore: number): Band => (score >= minScore ? "strong" : score >= minScore - 20 ? "good" : "weak");
/** The label's band: 4-3 strong, 2 good, 1-0 weak. */
export const labelBand = (label: number): Band => (label >= 3 ? "strong" : label === 2 ? "good" : "weak");

/** confusion[labelBand][scoreBand] = pairs. */
export type Confusion = Record<Band, Record<Band, number>>;
const emptyConfusion = (): Confusion => ({
  strong: { strong: 0, good: 0, weak: 0 },
  good: { strong: 0, good: 0, weak: 0 },
  weak: { strong: 0, good: 0, weak: 0 },
});

export type Pair = { profile: string; job: string; title: string; company: string; score: number; label: number; why: string; strong: boolean; tags: Tag[] };
/**
 * The two misses that hurt most, counted over all pairs and per tag: `missed` is a pair labelled 3-4
 * that scores 0 (a fitting job hidden, as an adjacent title is), `falseStrong` a pair labelled 0-1
 * that scores at or above the profile's min_score (a wrong job shown as a strong match).
 */
export type Misses = { pairs: number; missed: number; falseStrong: number };
/**
 * Ranking quality, plus how finely scores tell jobs apart: `ties` is the share of pairs of matched
 * jobs (score above 0) with the same score, and `tiesNoTopics` the same for the profile with its
 * topics taken out, the case where scores bunched on a few values. Lower ties are better.
 */
export type Metrics = { ndcg5: number; ndcg10: number; p5: number; spearman: number; ties: number; tiesNoTopics: number };
export type ProfileReport = Metrics & { id: string; confusion: Confusion };
export type Report = {
  overall: Metrics & { confusion: Confusion; pairs: number };
  misses: Misses & { byTag: Partial<Record<Tag, Misses>> };
  profiles: ProfileReport[];
  worst: (Pair & { gap: number })[];
  pairs: Pair[];
};
/** What baseline.json holds: the report, with each pair's score in place of the pairs. */
export type Baseline = Omit<Report, "pairs"> & { scores: Record<string, number> };

const round = (x: number) => Math.round(x * 1000) / 1000;

/** Scores every pair with scoreJob (pure fit, no recency) and measures it against the labels. */
/** Share of pairs of matched jobs (score above 0) that share a score: 0 when every score differs. */
export function tieRate(scores: number[]): number {
  const matched = scores.filter((s) => s > 0);
  const n = matched.length;
  if (n < 2) return 0;
  const counts = new Map<number, number>();
  for (const s of matched) counts.set(s, (counts.get(s) ?? 0) + 1);
  let tied = 0;
  for (const c of counts.values()) tied += (c * (c - 1)) / 2;
  return tied / ((n * (n - 1)) / 2);
}

export function evaluate(set: EvalSet): Report {
  const all: Pair[] = [];
  const profiles: ProfileReport[] = [];
  const total = emptyConfusion();
  for (const p of set.profiles) {
    const pairs: Pair[] = set.jobs.map((j) => {
      const l = set.labels[p.id]?.[j.id];
      const { score } = scoreJob(j, p.profile, j.industries ? { industries: j.industries } : {});
      const strong = score >= p.profile.min_score;
      return { profile: p.id, job: j.id, title: j.title, company: j.company, score, label: l?.label ?? 0, why: l?.why ?? "", strong, tags: j.tags ?? [] };
    });
    const confusion = emptyConfusion();
    for (const x of pairs) {
      confusion[labelBand(x.label)][scoreBand(x.score, p.profile.min_score)]++;
      total[labelBand(x.label)][scoreBand(x.score, p.profile.min_score)]++;
    }
    const noTopics = { ...p.profile, keywords: {} };
    const plain = set.jobs.map((j) => scoreJob(j, noTopics, j.industries ? { industries: j.industries } : {}).score);
    profiles.push({
      id: p.id,
      ndcg5: round(ndcg(pairs, 5)),
      ndcg10: round(ndcg(pairs, 10)),
      p5: round(precisionAt(pairs, 5)),
      spearman: round(spearman(pairs)),
      ties: round(tieRate(pairs.map((x) => x.score))),
      tiesNoTopics: round(tieRate(plain)),
      confusion,
    });
    all.push(...pairs);
  }
  const mean = (key: keyof Metrics) => round(profiles.reduce((s, r) => s + r[key], 0) / (profiles.length || 1));
  // Disagreement: the score read on the label's 0..4 scale, against the label.
  const worst = all
    .map((x) => ({ ...x, gap: round(x.score / 25 - x.label) }))
    .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap) || a.profile.localeCompare(b.profile) || a.job.localeCompare(b.job))
    .slice(0, 10);
  return {
    misses: { ...countMisses(all), byTag: Object.fromEntries(TAGS.map((t) => [t, countMisses(all.filter((x) => x.tags.includes(t)))]).filter(([, m]) => (m as Misses).pairs > 0)) },
    overall: { ndcg5: mean("ndcg5"), ndcg10: mean("ndcg10"), p5: mean("p5"), spearman: mean("spearman"), ties: mean("ties"), tiesNoTopics: mean("tiesNoTopics"), confusion: total, pairs: all.length },
    profiles,
    worst,
    pairs: all,
  };
}

/** See Misses. */
export function countMisses(pairs: Pair[]): Misses {
  return { pairs: pairs.length, missed: pairs.filter((x) => x.label >= 3 && x.score === 0).length, falseStrong: pairs.filter((x) => x.label <= 1 && x.strong).length };
}
