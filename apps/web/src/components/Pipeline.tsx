import { displayName } from "@rawjobs/core/display-name";
import { ArrowRight, CalendarClock, Check, ChevronDown, History, Plus, X } from "lucide-react";
import { type DragEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { Job } from "../lib/data";
import { timeAgo } from "../lib/format";
import { type CardState, cardState, closeSuggestion, groupTasks, lastActivity, nextSteps, type Task } from "../lib/nextSteps";
import type { WeeklyPlan } from "../lib/prefs";
import { useMedia } from "../lib/useMedia";
import {
  addActivity,
  CLOSED_AS,
  CLOSED_AS_COMMON,
  type ClosedAs,
  dayAfter,
  type Entry,
  type EntryPatch,
  PIPELINE,
  type PipelineStatus,
  STATUS_LABEL,
  type Status,
  stageSince,
  hadOffer,
  removedEntries,
  statusLabel,
  today,
  type UserState,
} from "../lib/userState";
import { Dialog } from "./Dialog";
import { EmptyState } from "./EmptyState";
import { TaskActions } from "./pipeline/ActivityTab";
import { CHANNEL_ICON, Composer } from "./pipeline/Composer";
import { taskPrefill } from "./pipeline/detail";
import { type RemovedItem, RemovedDrawer } from "./pipeline/RemovedDrawer";
import { PipelineInsights } from "./PipelineInsights";
import { WatchPrompt } from "./pipeline/WatchPrompt";
import { Button, buttonClass, Chip, ChipGroup, Kbd, Menu } from "./primitives";
import { useHourlyNow } from "./radar/hooks";
import { toast } from "./Toast";
import { AddJobDialog, CompareOffers, nextInterview, TrackedJobDialog } from "./TrackedJob";
import { Card, cx, IconButton } from "./ui";

type Props = {
  user: UserState;
  jobsById: Map<string, Job>;
  /** The Radar's full view of a job ("Open full job" in the job's dialog). */
  onOpen: (job: Job) => void;
  /** Apply pressed in the job's dialog: the same "Did you apply?" as on the Radar. */
  onApply?: (job: Job) => void;
  /** Your minimum score, so the dialog's score badge reads the same as on the Radar. */
  minScore?: number;
  /** Change one card: a move (status undefined takes it off the board; its note, if any, stays), a follow-up date… */
  onPatch: (id: string, entry: Entry, patch: EntryPatch) => void;
  /** Write one job's entry back exactly as it was (Undo), or null to delete it for good. */
  onRestore: (id: string, entry: Entry | null) => void;
  /** Track a job RawJobs didn't find. */
  onAdd: (job: { title: string; company: string; url: string }, status: Status) => void;
  weeklyPlan?: WeeklyPlan;
  onWeeklyPlan: (plan: WeeklyPlan) => void;
  /** Radar not set up yet: the empty state points to setup instead of the Radar. */
  onSetup?: () => void;
  goRadar: () => void;
  /** Watch mode is on (scans.watch): the after-offer prompt doesn't ask. */
  watching?: boolean;
  /** Tests pin the clock; the app moves it on every hour. */
  now?: Date;
};

/** Closed shows this many cards, then "Show N more". */
const CLOSED_SHOWN = 3;

const shortDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** The word for a task on a card chip: "Follow up", "Apply by" (a Saved job's date), "Interview"… */
function taskWord(t: Task): string {
  if (t.kind === "follow-up") return t.label;
  if (t.kind === "reply") return "Reply";
  if (t.kind === "thank-you") return "Send thank-you";
  if (t.kind === "interview") return "Interview";
  if (t.kind === "deadline") return "Answer offer";
  return "Close as no response";
}

export type ChipTone = "danger" | "warning" | "neutral" | "none";

/**
 * The card's next-step chip: always a word, never colour alone (design/README.md). Overdue is danger,
 * today and "No reply" are warning, later is neutral with the date, none is a dashed "No next step".
 * Closed cards have no chip.
 */
export function cardChip(e: Entry, s: CardState, now = new Date()): { text: string; tone: ChipTone } | undefined {
  if (s.tone === "closed") return undefined;
  const t = s.task;
  // The close suggestion reads as how long it's been quiet.
  if (t?.kind === "close" && s.tone !== "overdue") return { text: `No reply · ${closeSuggestion(e, now)?.days ?? 0}d`, tone: "warning" };
  if (s.tone === "overdue" && t) return { text: `${taskWord(t)} · ${s.days}d overdue`, tone: "danger" };
  if (s.tone === "today" && t) return { text: `${taskWord(t)} today`, tone: "warning" };
  if (s.tone === "quiet") return { text: `No reply · ${s.days}d`, tone: "warning" };
  if (s.tone === "later" && t) return { text: `${taskWord(t)} ${shortDay(t.due)}`, tone: "neutral" };
  return { text: "No next step", tone: "none" };
}

const CHIP_CLASS: Record<ChipTone, string> = {
  danger: "border-danger bg-danger-subtle text-danger-text",
  warning: "border-warning bg-warning-subtle text-warning-text",
  neutral: "border-line bg-inset text-ink",
  none: "border-dashed border-line text-muted",
};
const DOT_CLASS: Record<CardState["tone"], string> = {
  overdue: "bg-danger",
  today: "bg-warning",
  quiet: "bg-warning",
  later: "bg-muted",
  none: "border border-dashed border-muted",
  closed: "bg-line",
};

type Item = [string, Entry];

/**
 * Cards in a column: overdue first, then by next-step date, then by time in the stage (longest
 * waiting first; Closed shows the most recently closed first).
 */
export function sortCards(items: Item[], tasks: Map<string, Task[]>, now = new Date()): Item[] {
  const day = today(now);
  const key = ([id]: Item) => {
    const due = tasks.get(id)?.[0]?.due;
    return { overdue: !!due && due < day, due: due ?? "9999-99-99" };
  };
  return [...items].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka.overdue !== kb.overdue) return ka.overdue ? -1 : 1;
    if (ka.due !== kb.due) return ka.due.localeCompare(kb.due);
    const sa = stageSince(a[1]);
    const sb = stageSince(b[1]);
    return a[1].status === "rejected" ? sb.localeCompare(sa) : sa.localeCompare(sb);
  });
}

/** "2 rejected, 1 no response": the Closed column's outcomes. */
export function closedHint(items: Item[]): string {
  const counts = new Map<string, number>();
  for (const [, e] of items) {
    const label = statusLabel(e).toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => `${n} ${label}`).join(", ");
}

export function Pipeline({ user, jobsById, onOpen, onApply, minScore, onPatch, onRestore, onAdd, weeklyPlan, onWeeklyPlan, onSetup, goRadar, watching, now: fixedNow }: Props) {
  const hourly = useHourlyNow();
  const nowMs = fixedNow?.getTime() ?? hourly;
  const now = useMemo(() => new Date(nowMs), [nowMs]);
  /** Every job's tasks, worked out once per change or hour; the cards, the sort and Next steps read it. */
  const tasks = useMemo(() => nextSteps(user, now), [user, now]);
  /** A card for a job not on the Radar (added by hand, or no longer listed) opens here instead of the job drawer. */
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [comparing, setComparing] = useState(false);
  /** A move to Closed waits here for how it ended. */
  const [closing, setClosing] = useState<{ id: string; entry: Entry } | null>(null);
  /** Log follow-up / Log thank-you: the composer pop-over. */
  const [logging, setLogging] = useState<Task | null>(null);
  const [moreClosed, setMoreClosed] = useState(false);
  // Every job with offer terms written down, whatever its stage now (accepted, declined…).
  const offers = Object.entries(user)
    .filter(([, e]) => e.offer && e.status !== "dismissed")
    .map(([id, entry]) => ({ id, entry }));
  const addDialog = <AddJobDialog open={adding} onClose={() => setAdding(false)} onAdd={onAdd} />;
  const [showRemoved, setShowRemoved] = useState(false);
  const removed = useMemo(() => removedEntries(user), [user]);
  /** Every move goes through here: Closed asks how it ended first, and no stage takes it off the board. */
  const onMove = (id: string, entry: Entry, status: Status | undefined) => {
    if (status === undefined) removeFromPipeline(id, entry);
    else if (status === "rejected" && entry.status !== "rejected") setClosing({ id, entry });
    else onPatch(id, entry, { status });
  };
  const [dragOver, setDragOver] = useState<PipelineStatus | null>(null);
  /** Phones show one column at a time, picked from the status chips. */
  const [mobileCol, setMobileCol] = useState<PipelineStatus | null>(null);
  /** What the last keyboard move or log did, for screen readers (design/components/Pipeline: a polite live region). */
  const [announce, setAnnounce] = useState("");
  /**
   * The card just moved with [ or ]: it re-renders in its new column, then gets focus back. After a
   * remove it's the next card instead ("#<id>": its column's heading, or the Removed link when the board is empty).
   */
  const refocus = useRef<string | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = refocus.current;
    if (!id) return;
    refocus.current = null;
    if (id.startsWith("#")) return void (document.getElementById(id.slice(1)) ?? document.getElementById("pipeline-removed-link"))?.focus();
    const card = [...(boardRef.current?.querySelectorAll<HTMLElement>("[data-card-id]") ?? [])].find((el) => el.dataset.cardId === id);
    card?.querySelector<HTMLElement>("[data-card-title]")?.focus();
  });
  /**
   * Take a job off the board (the card's menu or the Stage select in its dialog). Its history stays,
   * so Undo puts it back exactly as it was, and it's listed under Removed. `fromDialog` leaves focus there.
   */
  const removeFromPipeline = (id: string, entry: Entry, fromDialog = false) => {
    if (!fromDialog) {
      const card = [...(boardRef.current?.querySelectorAll<HTMLElement>("[data-card-id]") ?? [])].find((el) => el.dataset.cardId === id);
      const next = (card?.nextElementSibling ?? card?.previousElementSibling) as HTMLElement | null;
      refocus.current = next?.dataset.cardId ?? `#col-${entry.status}`;
    }
    onPatch(id, entry, { status: undefined });
    const stage = entry.status as PipelineStatus;
    toast({
      message: (
        <>
          Removed <b>{entry.snapshot.title}</b> from the Pipeline
        </>
      ),
      actionLabel: "Undo",
      onAction: () => {
        onRestore(id, entry);
        if (!fromDialog) refocus.current = id;
        setMobileCol(stage);
        setAnnounce(`Back on the Pipeline in ${STATUS_LABEL[stage]}.`);
      },
    });
  };
  /** Put back from Removed: its last stage, dated when it got there, so days in the stage stay true. */
  const putBack = ({ id, entry, stage }: RemovedItem) => {
    const at = entry.history?.findLast((h) => h.status === stage)?.at;
    onPatch(id, entry, { status: stage, ...(at ? { since: dayAfter(at, 0) } : {}) });
    setMobileCol(stage);
    toast({ message: `Put ${entry.snapshot.title} back in ${STATUS_LABEL[stage]}` });
  };
  const removedLink = removed.length > 0 && (
    <button type="button" id="pipeline-removed-link" className="type-small font-medium text-muted underline hover:text-ink" onClick={() => setShowRemoved(true)}>
      Removed ({removed.length})
    </button>
  );
  const removedDrawer = (
    <RemovedDrawer
      open={showRemoved}
      items={removed}
      onClose={() => setShowRemoved(false)}
      onPutBack={putBack}
      onDelete={({ id, entry }) => {
        onRestore(id, null);
        toast({ message: `Deleted ${entry.snapshot.title}` });
      }}
    />
  );
  const entries = Object.entries(user).filter(([, e]) => e.status && e.status !== "dismissed");

  if (entries.length === 0) {
    return (
      <>
        {addDialog}
        {removedDrawer}
        <EmptyState
          title="Track your applications here"
          actions={
            onSetup ? (
              <Button variant="primary" onClick={onSetup}>
                Set up my radar <ArrowRight className="size-4" />
              </Button>
            ) : (
              <Button variant="primary" onClick={goRadar}>
                Browse my matches <ArrowRight className="size-4" />
              </Button>
            )
          }
        >
          {onSetup ? (
            "Jobs you save or apply to show up here as cards you can move from Saved to Offer. Set up your radar to start finding them."
          ) : (
            <>
              Save a job on the Radar (press <Kbd>S</Kbd>) and it shows up here. Drag cards between columns as you progress. Applied somewhere else?{" "}
              <button type="button" className="font-medium text-ink underline" onClick={() => setAdding(true)}>
                Track a job by hand
              </button>
              .
            </>
          )}
        </EmptyState>
        {removedLink && <div className="mt-3 flex justify-center">{removedLink}</div>}
      </>
    );
  }

  const columns: { col: PipelineStatus; items: Item[] }[] = PIPELINE.map((col) => ({
    col,
    items: sortCards(
      entries.filter(([, e]) => e.status === col),
      tasks,
      now,
    ),
  }));
  const chips = columns.map((c) => ({ col: c.col, count: c.items.length }));
  // Default to the first column with cards in it.
  const shown = mobileCol ?? chips.find((c) => c.count)?.col ?? PIPELINE[0];

  /** [ and ] move a card one column back or forward; focus stays on it and the move is announced. */
  const moveBy = (id: string, entry: Entry, d: -1 | 1) => {
    const at = PIPELINE.indexOf(entry.status as PipelineStatus);
    const to = PIPELINE[at + d];
    if (at < 0 || !to) return;
    // Closed waits for "How did it end?": focus and the phone column follow in onPick.
    if (to === "rejected") return onMove(id, entry, to);
    refocus.current = id;
    // Phones show one column: follow the card into its new one.
    setMobileCol(to);
    setAnnounce(`Moved ${entry.snapshot.title} to ${STATUS_LABEL[to]}`);
    onMove(id, entry, to);
  };
  /** Every card opens the same wide dialog; a job still on the Radar adds its summary and Open full job. */
  const open = (id: string) => setEditing(id);
  const loggingEntry = logging ? user[logging.id] : undefined;

  const dropTarget = (col: PipelineStatus) => ({
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setDragOver(col);
    },
    onDragLeave: () => setDragOver((c) => (c === col ? null : c)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDragOver(null);
      const data = e.dataTransfer.getData("text/plain");
      const entry = user[data];
      if (entry && entry.status !== col) onMove(data, entry, col);
    },
  });

  return (
    // Grows to the bottom of the page, and the columns with it.
    <div ref={boardRef} className="flex flex-1 flex-col pb-2">
      {addDialog}
      {removedDrawer}
      <TrackedJobDialog
        id={editing}
        entry={editing ? user[editing] : undefined}
        job={editing ? jobsById.get(editing) : undefined}
        minScore={minScore}
        onApply={onApply}
        onOpenFull={(job) => {
          setEditing(null);
          onOpen(job);
        }}
        onClose={() => setEditing(null)}
        // A new title, company or link goes in through the entry's snapshot, which the patch is applied to.
        onUpdate={(patch, job) => editing && user[editing] && onPatch(editing, job ? { ...user[editing], snapshot: { ...user[editing].snapshot, ...job } } : user[editing], patch)}
        onRemove={() => editing && user[editing] && removeFromPipeline(editing, user[editing], true)}
      />
      {comparing && <CompareOffers offers={offers} onClose={() => setComparing(false)} />}
      <CloseDialog
        target={closing}
        onClose={() => setClosing(null)}
        onPick={(how) => {
          if (!closing) return;
          onPatch(closing.id, closing.entry, { status: "rejected", closedAs: how });
          refocus.current = closing.id;
          setMobileCol("rejected");
          setAnnounce(`Closed ${closing.entry.snapshot.title}: ${CLOSED_AS[how].toLowerCase()}`);
          setClosing(null);
        }}
      />
      <Dialog open={!!logging && !!loggingEntry} onClose={() => setLogging(null)} labelledBy="log-task-title" initialFocus="textarea">
        {logging && loggingEntry && (
          <Card className="grid gap-3 p-5 shadow-l3 sm:p-6">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <h2 id="log-task-title" className="type-subheading">
                  {logging.kind === "thank-you" ? "Log thank-you" : logging.kind === "reply" ? "Log reply" : "Log follow-up"}
                </h2>
                <p className="truncate type-small text-muted">
                  {loggingEntry.snapshot.title} · {displayName(loggingEntry.snapshot.company)}
                </p>
              </div>
              <IconButton label="Close" className="-mr-2 -mt-1" onClick={() => setLogging(null)}>
                <X className="size-4" />
              </IconButton>
            </div>
            <Composer
              contacts={loggingEntry.contacts ?? []}
              initial={taskPrefill(loggingEntry, logging, loggingEntry.snapshot.title)}
              hasFollowUp={!!loggingEntry.followUp && !loggingEntry.followUpPicked}
              followUps={loggingEntry.status !== "saved"}
              onLog={({ followUp, ...a }, opts) => {
                // A Saved job's date is "Apply by": nothing logged there counts as a follow-up.
                const activity = followUp && loggingEntry.status !== "saved" ? { ...a, followUp } : a;
                onPatch(logging.id, loggingEntry, addActivity(loggingEntry, activity, opts, now));
                setLogging(null);
              }}
              onAnnounce={setAnnounce}
              onAddPerson={() => {
                const id = logging.id;
                setLogging(null);
                // After the pop-over has closed, so the drawer isn't opened under it.
                requestAnimationFrame(() => open(id));
              }}
              now={now}
            />
          </Card>
        )}
      </Dialog>
      <div className="mb-3 flex justify-end gap-2">
        {offers.length >= 2 && (
          <Button size="sm" onClick={() => setComparing(true)}>
            Compare {offers.length} offers
          </Button>
        )}
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus className="size-4" /> Track a job
        </Button>
      </div>
      <WatchPrompt user={user} watching={watching} />
      <PipelineInsights user={user} plan={weeklyPlan ?? {}} onPlan={onWeeklyPlan} minScore={minScore} />
      <NextSteps user={user} tasks={tasks} now={now} onOpen={open} onPatch={onPatch} onLog={setLogging} onCompare={offers.length >= 2 ? () => setComparing(true) : undefined} />
      <p id="pipeline-move-help" className="sr-only">
        Press [ or ] to move this job to the previous or next stage.
      </p>
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <div className="-mx-4 mb-3 overflow-x-auto px-4 md:hidden [mask-image:linear-gradient(to_right,transparent,black_1rem,black_calc(100%-1.5rem),transparent)]">
        <ChipGroup label="Pipeline column" className="w-max pr-4">
          {chips.map(({ col, count }) => (
            <Chip key={col} pressed={shown === col} onClick={() => setMobileCol(col)} count={count} className="whitespace-nowrap">
              {STATUS_LABEL[col]}
            </Chip>
          ))}
        </ChipGroup>
      </div>
      <div className="flex flex-1 flex-col md:overflow-x-auto">
        <div className="grid flex-1 gap-3 md:grid-cols-[repeat(5,minmax(220px,1fr))]">
          {columns.map(({ col, items }) => {
            const closed = col === "rejected";
            const visible = closed && !moreClosed ? items.slice(0, CLOSED_SHOWN) : items;
            return (
              <section
                key={col}
                {...dropTarget(col)}
                aria-labelledby={`col-${col}`}
                className={cx(
                  "min-h-64 flex-col rounded-md border bg-inset/50 p-2 transition-colors md:flex",
                  shown === col ? "flex" : "hidden",
                  dragOver === col ? "border-ink bg-active" : "border-line",
                )}
              >
                <h2 id={`col-${col}`} tabIndex={-1} className="flex items-center justify-between px-1.5 py-1 type-small font-semibold">
                  {STATUS_LABEL[col]} <span className="tabular type-meta font-medium text-muted">{items.length}</span>
                </h2>
                {closed && items.length > 0 && <p className="px-1.5 type-meta text-muted">{closedHint(items)}</p>}
                <ul className="mt-1 flex flex-col gap-2">
                  {visible.map(([id, e]) => (
                    <BoardCard
                      key={id}
                      id={id}
                      entry={e}
                      job={jobsById.get(id)}
                      tasks={tasks.get(id) ?? []}
                      now={now}
                      onOpen={() => open(id)}
                      onMove={(to) => onMove(id, e, to)}
                      onMoveBy={(d) => moveBy(id, e, d)}
                    />
                  ))}
                </ul>
                {closed && items.length > CLOSED_SHOWN && (
                  <button type="button" className="mt-2 px-1.5 text-left type-small font-medium text-ink underline" onClick={() => setMoreClosed((v) => !v)}>
                    {moreClosed ? "Show fewer" : `Show ${items.length - CLOSED_SHOWN} more`}
                  </button>
                )}
              </section>
            );
          })}
        </div>
      </div>
      {removedLink && <div className="mt-3 flex justify-end">{removedLink}</div>}
    </div>
  );
}

/** A tracked job's card: dot, title, company, last activity, next step, next interview, time in stage. No score. */
function BoardCard({
  id,
  entry: e,
  job,
  tasks,
  now,
  onOpen,
  onMove,
  onMoveBy,
}: {
  id: string;
  entry: Entry;
  job?: Job;
  tasks: Task[];
  now: Date;
  onOpen: () => void;
  onMove: (to: Status | undefined) => void;
  onMoveBy: (d: -1 | 1) => void;
}) {
  const s = e.snapshot;
  const state = cardState(e, tasks, now);
  const chip = cardChip(e, state, now);
  const last = lastActivity(e);
  const LastIcon = last?.channel ? CHANNEL_ICON[last.channel] : History;
  const interview = nextInterview(e, now);
  // The interview chip only when the next-step chip isn't already that interview.
  const showInterview = interview && !(state.task?.kind === "interview" && state.task.due === interview.on);
  const onKeys = (ev: KeyboardEvent) => {
    if ((ev.key !== "[" && ev.key !== "]") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    ev.preventDefault();
    onMoveBy(ev.key === "[" ? -1 : 1);
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: mouse shortcut: the card's title button is the keyboard and screen-reader way in
    <li
      data-card-id={id}
      draggable
      onDragStart={(ev) => ev.dataTransfer.setData("text/plain", id)}
      // Mouse shortcut: the whole card opens the job; the title button is the keyboard / screen-reader way in.
      onClick={onOpen}
      className="cursor-pointer rounded-md border border-line bg-raised p-3 shadow-l1 transition-shadow hover:shadow-l2"
    >
      <div className="flex items-start gap-2">
        <span aria-hidden className={cx("mt-1.5 size-2 shrink-0 rounded-dot", DOT_CLASS[state.tone])} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            data-card-title
            aria-describedby="pipeline-move-help"
            aria-keyshortcuts="[ ]"
            className="line-clamp-2 text-left type-small font-semibold leading-5 hover:underline"
            onClick={(ev) => {
              ev.stopPropagation();
              onOpen();
            }}
            onKeyDown={onKeys}
          >
            {s.title}
          </button>
          <p className="truncate type-small text-muted">
            {displayName(s.company)}
            {job?.status === "closed" ? " · Closed" : id.startsWith("manual:") ? " · Added by you" : !job ? " · No longer listed" : ""}
          </p>
        </div>
      </div>
      {last && (
        <p className="mt-2 flex items-center gap-1.5 type-meta text-muted">
          <LastIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">
            {last.text} · {timeAgo(last.at, now.getTime())}
          </span>
        </p>
      )}
      {e.status === "rejected" && e.closedAs && e.closedAs !== "rejected" && (
        <p className="mt-2 flex items-center gap-1 type-meta text-muted">
          {e.closedAs === "accepted" && <Check className="size-3.5 shrink-0" aria-hidden />}
          {statusLabel(e)}
        </p>
      )}
      {(chip || showInterview) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {chip && <span className={cx("inline-flex items-center rounded-sm border px-1.5 py-0.5 type-meta font-medium", CHIP_CLASS[chip.tone])}>{chip.text}</span>}
          {showInterview && (
            <span className="inline-flex items-center gap-1 rounded-sm border border-line px-1.5 py-0.5 type-meta font-medium text-ink">
              <CalendarClock className="size-3.5" aria-hidden />
              {interview.what} {shortDay(interview.on)}
              {interview.time ? `, ${interview.time}` : ""}
            </span>
          )}
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-2">
        {/* Keyboard / touch alternative to dragging. Clicks stay here, not on the card (which opens the job). */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: only stops the click reaching the card; the menu is the control */}
        <span onClick={(ev) => ev.stopPropagation()}>
          <Menu
            label={`Move ${s.title} to`}
            align="start"
            trigger={(t) => (
              <button type="button" aria-label={`Move ${s.title} to`} className={buttonClass("quiet", "sm", "-ml-1.5 px-1.5")} {...t}>
                Move <ChevronDown className="rj-icon" aria-hidden />
              </button>
            )}
            items={[
              ...PIPELINE.filter((p) => p !== e.status).map((p) => ({ id: p, label: STATUS_LABEL[p], onSelect: () => onMove(p) })),
              { separator: true as const, id: "sep" },
              { id: "remove", label: "Remove from Pipeline", danger: true, onSelect: () => onMove(undefined) },
            ]}
          />
        </span>
        {/* Time in this stage, not since the last note edit. */}
        <span className="shrink-0 type-meta text-muted">{timeAgo(stageSince(e), now.getTime())}</span>
      </div>
    </li>
  );
}

/** A card dropped on (or moved to) Closed: how did it end? */
function CloseDialog({ target, onClose, onPick }: { target: { entry: Entry } | null; onClose: () => void; onPick: (how: ClosedAs) => void }) {
  return (
    <Dialog open={!!target} onClose={onClose} labelledBy="close-job-title">
      {target && (
        <Card className="grid gap-3 p-5 shadow-l3 sm:p-6">
          <div>
            <h2 id="close-job-title" className="type-subheading">
              How did it end?
            </h2>
            <p className="truncate type-small text-muted">
              {target.entry.snapshot.title} · {displayName(target.entry.snapshot.company)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {CLOSED_AS_COMMON.map((how) => (
              <Button key={how} size="sm" onClick={() => onPick(how)}>
                {CLOSED_AS[how]}
              </Button>
            ))}
            <Button size="sm" variant="quiet" onClick={onClose}>
              Cancel
            </Button>
          </div>
          {/* Rare, so a quiet link, and only for a job that got an offer. */}
          {hadOffer(target.entry) && (
            <p className="type-meta text-muted">
              Reached Offer ·{" "}
              <button type="button" className="rounded-sm text-muted underline underline-offset-2 hover:text-ink" onClick={() => onPick("accepted")}>
                Accepted the offer?
              </button>
            </p>
          )}
        </Card>
      )}
    </Dialog>
  );
}

/**
 * Next steps: Overdue and Today shown, This week folded. Each row has its task's actions (shared
 * with the job's Activity tab). On phones the whole list folds to one line with the counts.
 */
function NextSteps({
  user,
  tasks,
  now,
  onOpen,
  onPatch,
  onLog,
  onCompare,
}: {
  user: UserState;
  tasks: Map<string, Task[]>;
  now: Date;
  onOpen: (id: string) => void;
  onPatch: (id: string, entry: Entry, patch: EntryPatch) => void;
  onLog: (t: Task) => void;
  onCompare?: () => void;
}) {
  const wide = useMedia("(min-width: 768px)");
  const groups = groupTasks(tasks, now);
  const rootRef = useRef<HTMLElement>(null);
  const headRef = useRef<HTMLElement>(null);
  /**
   * A row about to go (logged, done, snoozed, closed): once it's gone, focus moves to the row after
   * it (or before it), else to the Next steps heading, instead of dropping to the page.
   */
  const pending = useRef<{ from: string; to?: string } | null>(null);
  /** A row's key: the job and its task, as two jobs can have the same task ("follow-up:2026-10-28"). */
  const rowKey = (t: Task) => `${t.id} ${t.key}`;
  const leaving = (t: Task) => {
    const list = [...groups.overdue, ...groups.today, ...groups.week];
    const i = list.findIndex((x) => rowKey(x) === rowKey(t));
    const to = list[i + 1] ?? list[i - 1];
    pending.current = { from: rowKey(t), to: to && rowKey(to) };
  };
  useEffect(() => {
    const p = pending.current;
    const root = rootRef.current;
    if (!p || !root) return;
    const rowOf = (key: string) => [...root.querySelectorAll<HTMLElement>("[data-task-key]")].find((el) => el.dataset.taskKey === key);
    if (rowOf(p.from)) return;
    pending.current = null;
    // Next frame: after a closing pop-over has put focus back where it could.
    requestAnimationFrame(() => {
      const next = p.to ? rowOf(p.to)?.querySelector<HTMLElement>("button") : undefined;
      if (next?.getClientRects().length) next.focus();
      else headRef.current?.focus();
    });
  });
  const row = (t: Task) => {
    const e = user[t.id];
    if (!e) return null;
    return (
      <li key={rowKey(t)} data-task-key={rowKey(t)} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="type-small">
            <span className="font-semibold">{t.label}</span>
            <span className="text-muted"> · </span>
            <button type="button" className="text-left hover:underline" onClick={() => onOpen(t.id)}>
              {e.snapshot.title}
            </button>
          </p>
          <p className="truncate type-meta text-muted">
            {displayName(e.snapshot.company)} · {t.why}
          </p>
        </div>
        <TaskActions
          task={t}
          skipped={e.skipped ?? []}
          onLog={(task) => {
            leaving(task);
            onLog(task);
          }}
          onMarkDone={(task) => {
            leaving(task);
            onPatch(t.id, e, { skipped: [...(e.skipped ?? []), task.key] });
          }}
          onUpdate={(patch) => {
            leaving(t);
            onPatch(t.id, e, patch);
          }}
          saved={e.status === "saved"}
          now={now}
          onOpen={(task) => (task.kind === "deadline" && onCompare ? onCompare() : onOpen(task.id))}
          deadlineLabel={onCompare ? "Compare offers" : "Open"}
          quiet
        />
      </li>
    );
  };
  const group = (title: string, list: Task[], tone?: string) =>
    list.length > 0 && (
      <div>
        <h3 className={cx("pt-2 type-meta font-semibold", tone ?? "text-muted")}>
          {title} <span className="tabular font-medium">{list.length}</span>
        </h3>
        <ul className="flex flex-col divide-y divide-line">{list.map(row)}</ul>
      </div>
    );
  const due = groups.overdue.length + groups.today.length;
  const counts = [groups.overdue.length && `${groups.overdue.length} overdue`, groups.today.length && `${groups.today.length} today`, groups.week.length && `${groups.week.length} this week`]
    .filter(Boolean)
    .join(" · ");
  const body = (
    <>
      {due === 0 && <p className="pt-1 type-small text-muted">Nothing due.</p>}
      {group("Overdue", groups.overdue, "text-danger-text")}
      {group("Today", groups.today, "text-warning-text")}
      {groups.week.length > 0 && (
        <details className="group/week">
          <summary className="flex cursor-pointer list-none items-center gap-1 pt-2 type-meta font-semibold text-muted">
            This week <span className="tabular font-medium">{groups.week.length}</span>
            <span className="font-normal group-open/week:hidden">· Show</span>
          </summary>
          <ul className="flex flex-col divide-y divide-line">{groups.week.map(row)}</ul>
        </details>
      )}
    </>
  );
  if (!wide) {
    return (
      <details ref={rootRef as React.RefObject<HTMLDetailsElement>} aria-label="Next steps" className="group/steps mb-3 rounded-md border border-line bg-raised px-3 py-2 shadow-l1">
        <summary ref={headRef} className="flex cursor-pointer list-none items-center gap-2 type-small">
          <span className="font-semibold">Next steps</span>
          <span className="truncate text-muted">{counts || "Nothing due."}</span>
          <ChevronDown className="ml-auto size-4 shrink-0 text-muted transition-transform group-open/steps:rotate-180" aria-hidden />
        </summary>
        {body}
      </details>
    );
  }
  return (
    <section ref={rootRef} aria-labelledby="next-steps-title" className="mb-3 rounded-md border border-line bg-raised px-3 py-2 shadow-l1">
      <h2 ref={headRef as React.RefObject<HTMLHeadingElement>} id="next-steps-title" tabIndex={-1} className="type-small font-semibold outline-none">
        Next steps
      </h2>
      {body}
    </section>
  );
}
