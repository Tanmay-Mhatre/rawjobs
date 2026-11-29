import type { ClosedAs, Entry, Status, UserState } from "./userState";

/**
 * Jobs from another tracker's CSV export (Huntr, Teal, Simplify) or any spreadsheet, read in the
 * browser: nothing is uploaded. Columns are guessed from their names and can be changed; each row
 * becomes a hand-added job (a "manual:imp-" id from its link, title and company, so importing the
 * same file again updates the jobs instead of adding them twice).
 */

/** RFC 4180: commas, quotes ("" inside quotes), line breaks inside quotes, CRLF, a leading BOM. Blank lines are left out. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  const endRow = () => {
    row.push(cell);
    if (row.some((c) => c.trim())) rows.push(row);
    row = [];
    cell = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") endRow();
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) endRow();
  return rows;
}

export const CSV_FIELDS = ["title", "company", "url", "status", "applied", "notes"] as const;
export type CsvField = (typeof CSV_FIELDS)[number];
export const CSV_FIELD_LABEL: Record<CsvField, string> = { title: "Job title", company: "Company", url: "Link", status: "Stage", applied: "Date applied", notes: "Notes" };
/** Which column holds each field, by its index; -1 for none. */
export type CsvMapping = Record<CsvField, number>;

/** Column names each field goes by in trackers' exports and people's own sheets, lowercase. */
const SYNONYMS: Record<CsvField, string[]> = {
  title: ["job title", "title", "position", "position title", "role", "job", "job position"],
  company: ["company", "company name", "employer", "organization", "organisation"],
  url: ["url", "link", "job link", "job url", "posting link", "posting url", "job posting", "application link"],
  status: ["status", "stage", "list", "application status", "state"],
  applied: ["date applied", "applied", "applied on", "applied date", "application date", "date", "created", "created at", "date added"],
  notes: ["notes", "note", "comments", "description"],
};

/** Guess the columns from the header row; a field with no match stays unset (-1). */
export function guessMapping(header: readonly string[]): CsvMapping {
  const names = header.map((h) => h.trim().toLowerCase().replace(/[_-]+/g, " "));
  const taken = new Set<number>();
  const out = {} as CsvMapping;
  for (const f of CSV_FIELDS) {
    const i = SYNONYMS[f].map((s) => names.findIndex((n, j) => n === s && !taken.has(j))).find((j) => j >= 0) ?? -1;
    out[f] = i;
    if (i >= 0) taken.add(i);
  }
  return out;
}

/** A tracker's stage name as a Pipeline stage (and how it ended, for closed ones); anything else is Saved. */
export function stageOf(raw: string): { status: Status; closedAs?: ClosedAs } {
  const s = raw.trim().toLowerCase();
  if (/offer/.test(s)) return /accept/.test(s) ? { status: "rejected", closedAs: "accepted" } : { status: "offer" };
  if (/interview|screen|onsite|on-site|assessment|final round/.test(s)) return { status: "interviewing" };
  if (/withdr/.test(s)) return { status: "rejected", closedAs: "withdrew" };
  if (/no response|ghost/.test(s)) return { status: "rejected", closedAs: "no-response" };
  if (/reject|declin|closed|archiv|not selected|unsuccessful/.test(s)) return { status: "rejected", closedAs: "rejected" };
  if (/appl|submit|sent/.test(s)) return { status: "applied" };
  return { status: "saved" };
}

/** A date written any common way, as ISO; undefined when it can't be read. */
function dateOf(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** A short stable id from the job's link, title and company (FNV-1a). */
function importId(url: string, title: string, company: string): string {
  let h = 0x811c9dc5;
  for (const ch of `${url}|${title}|${company}`.toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `manual:imp-${h.toString(36)}`;
}

export type CsvImport = { state: UserState; skipped: number; counts: Partial<Record<Status, number>> };

/** The rows under the header as Pipeline jobs. Rows without a title or company are skipped. */
export function csvToState(rows: readonly string[][], mapping: CsvMapping, now = new Date()): CsvImport {
  const state: UserState = {};
  const counts: Partial<Record<Status, number>> = {};
  let skipped = 0;
  const get = (row: readonly string[], f: CsvField) => (mapping[f] >= 0 ? (row[mapping[f]] ?? "").trim() : "");
  for (const row of rows.slice(1)) {
    const title = get(row, "title");
    const company = get(row, "company");
    if (!title || !company) {
      skipped++;
      continue;
    }
    const link = get(row, "url");
    const url = /^https?:\/\//i.test(link) ? link : "";
    const { status, closedAs } = stageOf(get(row, "status"));
    const applied = dateOf(get(row, "applied"));
    const at = applied ?? now.toISOString();
    // Past Applied, the job was applied to first: the stats count it as an application.
    const history: NonNullable<Entry["history"]> =
      status === "saved" || status === "applied"
        ? [{ status, at }]
        : [
            { status: "applied", at },
            { status, at },
          ];
    const note = get(row, "notes");
    state[importId(url, title, company)] = {
      status,
      ...(closedAs ? { closedAs } : {}),
      history,
      ...(note ? { note: note.slice(0, 2000) } : {}),
      updatedAt: now.toISOString(),
      snapshot: { title, company, url, location: "", score: 0 },
    };
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return { state, skipped, counts };
}
