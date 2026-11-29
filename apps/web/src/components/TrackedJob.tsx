import { displayName } from "@rawjobs/core/display-name";
import { safeUrl } from "@rawjobs/core/text";
import { ArrowRight, ExternalLink, Eye, EyeOff, X } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { Job } from "../lib/data";
import { cleanLocation, companyName, formatSalary, postedOrSeen, timeAgo } from "../lib/format";
import type { CaptureResult } from "@rawjobs/core/protocol";
import { captureLink } from "../lib/automation";
import { type Entry, type EntryPatch, type Interview, OFFER_FIELDS, type Offer, PIPELINE, STATUS_LABEL, type Status, today } from "../lib/userState";
import { DateField } from "./DateField";
import { Dialog } from "./Dialog";
import { JobTracking } from "./pipeline/JobTracking";
import { Button, buttonClass, ScoreBadge } from "./primitives";
import { Card, IconButton, Select } from "./ui";

const input = "h-8 min-w-0 rounded-md border border-line bg-raised px-2 type-small text-ink placeholder:text-muted";

const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** The next interview from today, if any (for the Pipeline card). */
export const nextInterview = (e: Entry, now = new Date()): Interview | undefined => (e.interviews ?? []).filter((i) => i.on >= today(now)).sort((a, b) => a.on.localeCompare(b.on))[0];

const OFFER_LABEL: Record<keyof Offer, string> = {
  pay: "Pay",
  bonus: "Bonus",
  equity: "Equity",
  location: "Location / remote",
  start: "Start date",
  deadline: "Answer by",
  note: "Notes",
};
const OFFER_HINT: Partial<Record<keyof Offer, string>> = { pay: "AED 45k a month", bonus: "15% yearly", equity: "0.1% over 4 years", location: "Dubai, hybrid" };
const isDate = (k: keyof Offer) => k === "start" || k === "deadline";

/**
 * The offer's terms, each saved when you leave the field. Hidden until you press Show, every time
 * the job opens, so pay and equity never sit on screen by themselves.
 */
export function OfferFields({ offer, onSave }: { offer: Offer; onSave: (offer: Offer) => void }) {
  const uid = useId();
  const [shown, setShown] = useState(false);
  const save = (k: keyof Offer, v: string) => {
    if ((offer[k] ?? "") === v) return;
    onSave({ ...offer, [k]: v.trim() || undefined });
  };
  const toggle = (
    <Button size="sm" variant="quiet" aria-expanded={shown} onClick={() => setShown((v) => !v)}>
      {shown ? <EyeOff className="rj-icon" aria-hidden /> : <Eye className="rj-icon" aria-hidden />}
      {shown ? "Hide" : "Show"}
    </Button>
  );
  if (!shown) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-line py-1 pl-3 pr-1">
        <span className="type-label">The offer</span>
        <span className="type-small text-muted">{Object.values(offer).some(Boolean) ? "Hidden" : "Not added yet"}</span>
        <span className="ml-auto">{toggle}</span>
      </div>
    );
  }
  return (
    <fieldset className="@container grid gap-2 rounded-md border border-line p-3">
      <legend className="px-1 type-label">The offer</legend>
      <div className="-mt-1 justify-self-end">{toggle}</div>
      <div className="grid gap-2 @md:grid-cols-2">
        {OFFER_FIELDS.map((k) =>
          isDate(k) ? (
            <div key={k} className="grid gap-1 type-meta text-muted">
              <label htmlFor={`${uid}-${k}`}>{OFFER_LABEL[k]}</label>
              <DateField id={`${uid}-${k}`} label={OFFER_LABEL[k]} value={offer[k] ?? ""} clearable placeholder="No date" onChange={(d) => save(k, d)} />
            </div>
          ) : (
            <label key={k} className={`grid gap-1 type-meta text-muted ${k === "note" ? "@md:col-span-2" : ""}`}>
              {OFFER_LABEL[k]}
              <input type="text" defaultValue={offer[k] ?? ""} placeholder={OFFER_HINT[k]} onBlur={(e) => save(k, e.target.value)} className={input} />
            </label>
          ),
        )}
      </div>
    </fieldset>
  );
}

/** Your offers side by side, deadline first. */
export function CompareOffers({ offers, onClose }: { offers: { id: string; entry: Entry }[]; onClose: () => void }) {
  const sorted = [...offers].sort((a, b) => (a.entry.offer?.deadline ?? "9").localeCompare(b.entry.offer?.deadline ?? "9"));
  return (
    <Dialog open onClose={onClose} labelledBy="compare-title" className="max-w-4xl">
      <Card className="p-5 shadow-l3 sm:p-6">
        <div className="flex items-start gap-3">
          <h2 id="compare-title" className="min-w-0 flex-1 type-subheading">
            Compare offers
          </h2>
          <IconButton label="Close" className="-mr-2 -mt-1" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full type-small">
            <thead>
              <tr className="text-left">
                <th className="w-32" />
                {sorted.map(({ id, entry }) => (
                  <th key={id} scope="col" className="px-2 pb-2 align-bottom font-semibold">
                    {entry.snapshot.title}
                    <span className="block font-normal text-muted">{displayName(entry.snapshot.company)}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {OFFER_FIELDS.map((k) => (
                <tr key={k}>
                  <th scope="row" className="py-1.5 pr-2 text-left font-normal text-muted">
                    {OFFER_LABEL[k]}
                  </th>
                  {sorted.map(({ id, entry }) => {
                    const v = entry.offer?.[k];
                    return (
                      <td key={id} className="px-2 py-1.5 align-top">
                        {v ? isDate(k) ? day(v) : v : <span className="text-muted">–</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </Dialog>
  );
}

/** A job you added by hand: its title, company and link, the CV you sent, and the offer. */
function JobFields({ entry, onUpdate }: { entry: Entry; onUpdate: (patch: EntryPatch, job?: JobFieldsValue) => void }) {
  const s = entry.snapshot;
  const saveJob = (k: keyof JobFieldsValue, raw: string) => {
    const v = raw.trim();
    if (k === "url" && v && !/^https?:\/\//.test(v)) return;
    if ((k !== "url" && !v) || v === s[k]) return;
    onUpdate({}, { title: s.title, company: s.company, url: s.url, [k]: v });
  };
  return (
    <div className="@container grid gap-3">
      <div className="grid gap-3 @md:grid-cols-2">
        <label className="grid gap-1 type-label">
          Job title
          <input key={s.title} defaultValue={s.title} required onBlur={(e) => saveJob("title", e.target.value)} className={`${input} h-9`} />
        </label>
        <label className="grid gap-1 type-label">
          Company
          <input key={s.company} defaultValue={s.company} required onBlur={(e) => saveJob("company", e.target.value)} className={`${input} h-9`} />
        </label>
        <label className="grid gap-1 type-label">
          Link to the posting
          <input key={s.url} type="url" defaultValue={s.url} placeholder="https://" onBlur={(e) => saveJob("url", e.target.value)} className={`${input} h-9`} />
        </label>
        <label className="grid gap-1 type-label">
          CV used
          <input
            key={entry.cv ?? ""}
            defaultValue={entry.cv ?? ""}
            placeholder="Fintech PM v3"
            onBlur={(e) => e.target.value.trim() !== (entry.cv ?? "") && onUpdate({ cv: e.target.value.trim() || undefined })}
            className={`${input} h-9`}
          />
        </label>
      </div>
      <OfferFields offer={entry.offer ?? {}} onSave={(offer) => onUpdate({ offer })} />
    </div>
  );
}

type JobFieldsValue = { title: string; company: string; url: string };

/**
 * The job itself, for one still on the Radar: its score, place, pay and age, Apply while you haven't
 * yet, and the way to the Radar's full view (description, why it matched, referrals).
 */
function JobSummary({ job, entry, minScore, onApply, onOpenFull }: { job: Job; entry: Entry; minScore?: number; onApply?: (job: Job) => void; onOpenFull?: () => void }) {
  const closed = job.status === "closed";
  const facts = [cleanLocation(job.location), formatSalary(job.salary), `Posted ${timeAgo(postedOrSeen(job))}`].filter(Boolean);
  return (
    <div className="grid gap-3">
      <div className="flex items-start gap-3">
        <ScoreBadge score={job.score} threshold={minScore} estimated={job.estimated} />
        <ul className="grid min-w-0 flex-1 type-small">
          {facts.map((f) => (
            <li key={f} className="truncate">
              {f}
            </li>
          ))}
          {closed && <li className="text-muted">No longer taking applications</li>}
        </ul>
      </div>
      <div className="flex flex-wrap gap-2">
        {/* Apply only until you have: after that it's the posting link in the header. */}
        {!closed && (!entry.status || entry.status === "saved") && (
          <a href={safeUrl(job.url)} target="_blank" rel="noreferrer" onClick={() => onApply?.(job)} className={buttonClass("primary", "sm")}>
            <ExternalLink className="rj-icon" aria-hidden />
            {job.estimated ? "Open careers page" : `Apply at ${companyName(job.company)}`}
          </a>
        )}
        {onOpenFull && (
          <Button size="sm" variant="quiet" onClick={onOpenFull}>
            Open full job <ArrowRight className="rj-icon" aria-hidden />
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * A tracked job's progress, opened from the Pipeline: Activity with a side panel of the next step,
 * interviews, people and details (tabs on narrow screens). `job` is set for one still on the Radar,
 * which adds its summary, Apply and Open full job; one added by hand gets its own fields to edit.
 * `onUpdate`'s `job` renames it (title, company, link).
 */
export function TrackedJobDialog({
  id,
  entry,
  job,
  minScore,
  onClose,
  onUpdate,
  onRemove,
  onApply,
  onOpenFull,
}: {
  id: string | null;
  entry: Entry | undefined;
  job?: Job;
  minScore?: number;
  onClose: () => void;
  onUpdate: (patch: EntryPatch, job?: JobFieldsValue) => void;
  /** The Stage select's "Remove from Pipeline": the board's remove, with its Undo toast. */
  onRemove?: () => void;
  onApply?: (job: Job) => void;
  /** Close this and open the Radar's view of `job`. */
  onOpenFull?: (job: Job) => void;
}) {
  if (!entry || !id) return null;
  const s = job ? { ...entry.snapshot, title: job.title, company: job.company, url: job.url } : entry.snapshot;
  const manual = id.startsWith("manual:");
  return (
    // Wide and as tall as the window: on laptops Activity and the side panel scroll on their own, so the
    // dialog itself never does. Phones get the whole screen.
    <Dialog open onClose={onClose} labelledBy="tracked-title" className="h-[calc(100dvh-2rem)] max-w-[69rem]! max-sm:h-dvh max-sm:w-full! max-sm:max-h-dvh">
      <div className="flex h-full flex-col overflow-hidden rounded-md border border-line bg-overlay shadow-l3 max-sm:rounded-none">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline px-5 py-3">
          <div className="min-w-0 flex-1">
            <h2 id="tracked-title" className="type-subheading">
              {s.title}
            </h2>
            <p className="type-small text-muted">
              {displayName(s.company)}
              {s.url && (
                <>
                  {" · "}
                  <a href={safeUrl(s.url)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                    Posting <ExternalLink className="size-3" aria-hidden />
                  </a>
                </>
              )}
            </p>
          </div>
          <label htmlFor="tracked-status" className="order-last flex basis-full items-center gap-2 type-small text-muted sm:order-none sm:basis-auto">
            Stage
            <Select
              id="tracked-status"
              value={entry.status ?? ""}
              onChange={(e) => (e.target.value ? onUpdate({ status: e.target.value as Status }) : onRemove ? onRemove() : onUpdate({ status: undefined }))}
            >
              {PIPELINE.map((p) => (
                <option key={p} value={p}>
                  {STATUS_LABEL[p]}
                </option>
              ))}
              <option value="">Remove from Pipeline</option>
            </Select>
          </label>
          <IconButton label="Close" className="-mr-2" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5 lg:overflow-hidden lg:p-0">
          <JobTracking
            key={id}
            jobId={id}
            entry={entry}
            title={s.title}
            foundAt={job?.firstSeen}
            onUpdate={onUpdate}
            wide
            summary={job && <JobSummary job={job} entry={entry} minScore={minScore} onApply={onApply} onOpenFull={onOpenFull && (() => onOpenFull(job))} />}
            jobTab={
              manual ? (
                <JobFields entry={entry} onUpdate={onUpdate} />
              ) : entry.status === "offer" || entry.offer ? (
                <OfferFields offer={entry.offer ?? {}} onSave={(offer) => onUpdate({ offer })} />
              ) : undefined
            }
          />
        </div>
      </div>
    </Dialog>
  );
}

/** What "Track a job" adds: typed in, or read from its link (then with the job's own id, place and score). */
export type AddedJob = { title: string; company: string; url: string; id?: string; location?: string; score?: number };

type LinkState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; result: CaptureResult };

/** What a link lookup says under the field when it didn't find the job. */
function linkNote(r: CaptureResult): string | null {
  if (r.kind === "linkedin") return "LinkedIn links can't be read. Add the title and company below.";
  if (r.kind === "unknown") return "RawJobs doesn't read this site yet. Fill in the details below.";
  if (r.kind === "not-listed") return `${r.company}'s board doesn't list this job now: it may have closed. You can still track it below.`;
  if (r.kind === "error") return "Couldn't read that link just now. Fill in the details below, or try again.";
  return null;
}

/**
 * Track a job RawJobs didn't find (a referral, a recruiter's message). Paste its link first: a job on a
 * board RawJobs reads is filled in and scored; anything else is typed in by hand, as before.
 */
export function AddJobDialog({ open, onClose, onAdd }: { open: boolean; onClose: () => void; onAdd: (job: AddedJob, status: Status) => void }) {
  const [status, setStatus] = useState<Status>("applied");
  const [link, setLink] = useState("");
  const [title, setTitle] = useState("");
  const [company, setCompany] = useState("");
  const [lookup, setLookup] = useState<LinkState>({ kind: "idle" });
  const found = lookup.kind === "done" && lookup.result.kind === "found" ? lookup.result.job : null;
  const look = async (value: string) => {
    const url = value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return;
    setLookup({ kind: "busy" });
    const r = await captureLink(url);
    const result: CaptureResult = "kind" in r ? r : { kind: "error", message: (r as { error?: string }).error ?? "" };
    setLookup({ kind: "done", result });
    if (result.kind === "found") {
      setTitle(result.job.title);
      setCompany(result.job.company);
    }
  };
  const submit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const t = title.trim();
    const c = company.trim();
    if (!t || !c) return;
    const url = link.trim();
    // A job read from its link keeps its own id, so it's the same job the Radar shows.
    if (found) onAdd({ id: found.id, title: t, company: c, url: found.url, location: found.location, score: found.score }, status);
    else onAdd({ title: t, company: c, url: /^https?:\/\//.test(url) ? url : "" }, status);
    onClose();
  };
  const note = lookup.kind === "done" ? linkNote(lookup.result) : null;
  return (
    <Dialog open={open} onClose={onClose} labelledBy="add-job-title" initialFocus="[name=url]">
      <Card className="p-5 shadow-l3 sm:p-6">
        <form onSubmit={submit} className="grid gap-3">
          <div className="flex items-start gap-3">
            <h2 id="add-job-title" className="min-w-0 flex-1 type-subheading">
              Track a job
            </h2>
            <IconButton label="Close" className="-mr-2 -mt-1" onClick={onClose}>
              <X className="size-4" />
            </IconButton>
          </div>
          <p className="-mt-2 type-small text-muted">For a job RawJobs didn't find: a referral, a recruiter's message, a site it doesn't check.</p>
          <div className="grid gap-1">
            <label htmlFor="add-job-url" className="type-label">
              Job link
            </label>
            <div className="flex gap-2">
              <input
                id="add-job-url"
                name="url"
                type="url"
                inputMode="url"
                placeholder="https://jobs.lever.co/acme/…"
                aria-describedby="add-job-url-hint"
                value={link}
                onChange={(e) => {
                  setLink(e.target.value);
                  setLookup({ kind: "idle" });
                }}
                onPaste={(e) => void look(e.clipboardData.getData("text"))}
                className={`${input} h-9 min-w-0 flex-1`}
              />
              <Button type="button" onClick={() => void look(link)} disabled={lookup.kind === "busy" || !link.trim()}>
                {lookup.kind === "busy" ? "Looking it up…" : "Look it up"}
              </Button>
            </div>
            <p id="add-job-url-hint" className="type-meta text-muted">
              Paste it from the company's careers page, Greenhouse, Lever, Ashby, Workday and more. Optional.
            </p>
            <div aria-live="polite">
              {found && (
                <div className="mt-1 flex items-center gap-3 rounded-md border border-line p-3">
                  <ScoreBadge score={found.score} />
                  <div className="min-w-0 type-small">
                    <p className="font-semibold">
                      Found: {found.title} · {companyName(found.company)}
                    </p>
                    <p className="text-muted">{[cleanLocation(found.location), "read from its careers page"].filter(Boolean).join(" · ")}</p>
                    {found.gate && <p className="text-muted">Outside your profile: {found.gate === "location" ? "not in your places" : "not one of your titles"}, so it isn't scored.</p>}
                  </div>
                </div>
              )}
              {note && <p className="mt-1 type-small text-warning-text">{note}</p>}
            </div>
          </div>
          <label className="grid gap-1 type-label">
            Job title
            <input name="title" required value={title} onChange={(e) => setTitle(e.target.value)} className={`${input} h-9`} />
          </label>
          <label className="grid gap-1 type-label">
            Company
            <input name="company" required value={company} onChange={(e) => setCompany(e.target.value)} className={`${input} h-9`} />
          </label>
          <label htmlFor="add-job-stage" className="flex items-center gap-3 type-label">
            Stage
            <Select id="add-job-stage" value={status} onChange={(e) => setStatus(e.target.value as Status)}>
              {PIPELINE.map((p) => (
                <option key={p} value={p}>
                  {STATUS_LABEL[p]}
                </option>
              ))}
            </Select>
          </label>
          <div className="mt-2 flex justify-end gap-2">
            <Button type="button" variant="quiet" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Track it
            </Button>
          </div>
        </form>
      </Card>
    </Dialog>
  );
}
