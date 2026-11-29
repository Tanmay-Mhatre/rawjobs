import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config, Job } from "./schema";
import type { ScanScope } from "./protocol";
import { findConfigPath, loadConfig } from "./config";
import { rawjobsHome } from "./paths";
import { readJsonOrSetAside, writeFileAtomic } from "./atomic";
import { safeUrl } from "./text";

/**
 * Telegram alerts: one short message per scan with how many new matches. The bot is the user's own (made with
 * @BotFather); its token and the chat id live in profile/secrets.json (gitignored, never in the
 * config) or, on a server, in TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID.
 */
export const SECRETS_PATH = "profile/secrets.json";

export type TelegramSecrets = { token?: string; chatId?: string /** The bot's @name (not secret; shown in Settings). */; bot?: string };
type Secrets = { telegram?: TelegramSecrets };

function readSecrets(cwd = rawjobsHome()): Secrets {
  const path = resolve(cwd, SECRETS_PATH);
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Secrets) : {};
  } catch {
    return {};
  }
}

/** The bot token and chat id: environment first (servers), then profile/secrets.json. */
export function telegramSecrets(cwd = rawjobsHome()): TelegramSecrets {
  const saved = readSecrets(cwd).telegram ?? {};
  return { token: process.env.TELEGRAM_BOT_TOKEN || saved.token, chatId: process.env.TELEGRAM_CHAT_ID || saved.chatId, bot: saved.bot };
}

export function saveTelegramSecrets(patch: TelegramSecrets, cwd = rawjobsHome()): TelegramSecrets {
  const path = resolve(cwd, SECRETS_PATH);
  const all = readSecrets(cwd);
  const next = { ...all.telegram, ...patch };
  for (const k of Object.keys(next) as (keyof TelegramSecrets)[]) if (!next[k]) delete next[k];
  mkdirSync(dirname(path), { recursive: true });
  // The bot token: readable by this user only (modes are ignored on Windows).
  writeFileAtomic(path, `${JSON.stringify({ ...all, telegram: next }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return next;
}

/** "123456:ABC…xyz": enough to recognise it, not enough to use it. */
export const maskToken = (t?: string) => (t ? `${t.slice(0, t.indexOf(":") + 4)}…${t.slice(-3)}` : undefined);

/** Telegram alerts for the dashboard: set up? on? (the token is only ever sent back masked). */
export function telegramStatus(cwd = rawjobsHome()) {
  const secrets = telegramSecrets(cwd);
  let enabled = false;
  try {
    enabled = loadConfig(findConfigPath(cwd)).config.alerts.telegram;
  } catch {
    // no config yet
  }
  return { ok: true, token: maskToken(secrets.token) ?? null, bot: secrets.bot ?? null, connected: !!secrets.chatId, enabled, fromEnv: !!process.env.TELEGRAM_BOT_TOKEN };
}

const TOKEN = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
export const looksLikeToken = (t: string) => TOKEN.test(t.trim());

type Fetch = typeof fetch;

/** Telegram answered with an error: its status, and how long it asked us to wait (429). */
export class TelegramError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

async function call<T>(token: string, method: string, body: unknown, fetchImpl: Fetch = fetch): Promise<T> {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
  if (!json.ok) {
    if (res.status === 401) throw new TelegramError("Telegram didn't accept that bot token. Copy it again from @BotFather.", 401);
    if (res.status === 403) throw new TelegramError("The bot can't message you yet. Open your bot in Telegram and press Start.", 403);
    throw new TelegramError(`Telegram said: ${json.description ?? `HTTP ${res.status}`}`, res.status, json.parameters?.retry_after);
  }
  return json.result as T;
}

/** How many times a message is tried before it's left for later. */
const SEND_TRIES = 3;
/** The longest a send waits for Telegram's "slow down" (429) before trying again. */
const MAX_RETRY_AFTER_S = 30;

/** How long to wait before trying a failed send again, or undefined when trying again can't help (a bad token, a blocked bot). */
function retryWait(err: unknown, tries: number): number | undefined {
  if (!(err instanceof TelegramError)) return 2_000 * tries; // no answer: the network, or a timeout
  if (err.status === 429) return Math.min(err.retryAfter ?? 5, MAX_RETRY_AFTER_S) * 1_000;
  return err.status >= 500 ? 2_000 * tries : undefined;
}

/** The bot's own name, to check a token ("@my_jobs_bot"). */
export async function telegramBotName(token: string, fetchImpl?: Fetch): Promise<string> {
  const me = await call<{ username: string }>(token, "getMe", {}, fetchImpl);
  return `@${me.username}`;
}

/**
 * The chat to send to: the latest private chat that messaged the bot. The user sends the bot any
 * message first ("hi"); undefined until they have.
 */
export async function findTelegramChat(token: string, fetchImpl?: Fetch): Promise<{ chatId: string; name: string } | undefined> {
  const updates = await call<{ message?: { chat: { id: number; type: string; first_name?: string; username?: string } } }[]>(token, "getUpdates", { allowed_updates: ["message"] }, fetchImpl);
  const chat = updates
    .map((u) => u.message?.chat)
    .filter((c) => c?.type === "private")
    .at(-1);
  return chat ? { chatId: String(chat.id), name: chat.first_name ?? chat.username ?? "you" } : undefined;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Send a message, trying again (up to SEND_TRIES) when Telegram is busy, down or unreachable. */
export async function sendTelegram(text: string, secrets: TelegramSecrets, fetchImpl?: Fetch, sleep: (ms: number) => Promise<void> = realSleep): Promise<void> {
  if (!secrets.token || !secrets.chatId) throw new Error("Telegram isn't set up yet: add your bot in Settings → Alerts.");
  for (let tries = 1; ; tries++) {
    try {
      await call(secrets.token, "sendMessage", { chat_id: secrets.chatId, text, parse_mode: "HTML", disable_web_page_preview: true }, fetchImpl);
      return;
    } catch (err) {
      const wait = retryWait(err, tries);
      if (wait === undefined || tries >= SEND_TRIES) throw err;
      await sleep(wait);
    }
  }
}

/** Scan alerts that couldn't be sent yet, kept in the data folder for the next scan to send. */
export const OUTBOX_FILE = "telegram-outbox.json";
/** An alert older than this isn't sent any more: its counts are out of date by then. */
const OUTBOX_MAX_AGE_MS = 24 * 3_600_000;
/** `run`: the finishedAt of the scan the alert is about, when it was written ahead of that scan's save. */
type OutboxMessage = { text: string; at: string; run?: string };
type Outbox = { messages: OutboxMessage[] };

function readOutbox(path: string): OutboxMessage[] {
  const file = readJsonOrSetAside<Outbox>(path, (bad) => console.warn(`${path} couldn't be read; moved it to ${bad} and started a new one.`));
  return Array.isArray(file?.messages) ? file.messages.filter((m) => typeof m?.text === "string" && typeof m.at === "string") : [];
}

function writeOutbox(dataDir: string, path: string, messages: OutboxMessage[]): void {
  if (!messages.length) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(path, JSON.stringify({ messages } satisfies Outbox), undefined, { fsync: true });
}

/**
 * Write a scan's alert into the outbox before the scan saves (scan.ts), stamped with the run
 * (its finishedAt). If the scan is killed after saving, the next scan sends it: those jobs are
 * saved as seen, so it would never count them new again. Throws when the outbox can't be written.
 */
export function queueTelegram(dataDir: string, text: string, run: string | undefined, now = Date.now()): void {
  const path = resolve(dataDir, OUTBOX_FILE);
  writeOutbox(dataDir, path, [...readOutbox(path), { text, at: new Date(now).toISOString(), ...(run ? { run } : {}) }]);
}

/**
 * Send a scan's alert, after any earlier ones that didn't get through (oldest first). What still
 * can't be sent is kept for the next scan, so a moment without internet doesn't lose an alert for good
 * (the next scan wouldn't count those jobs as new again). "nothing": no alert and nothing waiting.
 *
 * `committed(run)` says whether a written-ahead alert's scan saved: true sends it, "pending" keeps
 * it (that scan may still be saving), false drops it (its save never finished, so the next scan
 * counts those jobs new again and alerts them itself). Alerts without a run are always sent.
 */
export async function sendTelegramQueued(
  dataDir: string,
  text: string | undefined,
  secrets: TelegramSecrets,
  opts: { fetchImpl?: Fetch; sleep?: (ms: number) => Promise<void>; now?: number; committed?: (run: string) => boolean | "pending" } = {},
): Promise<"sent" | "nothing" | `failed: ${string}`> {
  const path = resolve(dataDir, OUTBOX_FILE);
  const now = opts.now ?? Date.now();
  let waiting: OutboxMessage[] = [];
  try {
    waiting = readOutbox(path).filter((m) => now - Date.parse(m.at) < OUTBOX_MAX_AGE_MS);
  } catch {
    // An unreadable outbox: start a new one.
  }
  const pending: OutboxMessage[] = [];
  const ready: OutboxMessage[] = [];
  for (const m of waiting) {
    const state = m.run && opts.committed ? opts.committed(m.run) : true;
    if (state === "pending") pending.push(m);
    else if (state) ready.push(m);
  }
  const queue = [...ready, ...(text ? [{ text, at: new Date(now).toISOString() }] : [])];
  if (!queue.length) {
    writeOutbox(dataDir, path, pending);
    return "nothing";
  }
  for (let i = 0; i < queue.length; i++) {
    try {
      await sendTelegram(queue[i]!.text, secrets, opts.fetchImpl, opts.sleep);
    } catch (err) {
      writeOutbox(dataDir, path, [...pending, ...queue.slice(i)]);
      return `failed: ${(err as Error).message} (kept to send after the next scan)`;
    }
  }
  writeOutbox(dataDir, path, pending);
  return "sent";
}

/** "<b>12</b> new jobs": the number in bold. */
const plural = (n: number, one: string, many: string) => `<b>${n.toLocaleString()}</b> ${n === 1 ? one : many}`;

/**
 * Every message has the same three parts, a blank line apart: a bold header naming what it's about,
 * the facts, then what to do (👉, in italics). No job lists, scores or links: the details are in the app.
 */
export const telegramMessage = (header: string, facts: string, action: string) => `${header}\n\n${facts}\n\n👉 <i>${action}</i>`;
const message = telegramMessage;

/** "12 new jobs · 3 strong fits" (never a 0: "no strong fits"). Undefined when nothing is new. */
function newJobsLine(jobs: readonly Job[], minScore: number): string | undefined {
  if (!jobs.length) return undefined;
  const strong = jobs.filter((j) => j.score >= minScore).length;
  return `${plural(jobs.length, "new job", "new jobs")} · ${strong ? plural(strong, "strong fit", "strong fits") : "no strong fits"}`;
}

/** Which scan a message is about, short enough for a phone's notification. "background": the check of every other company after Scan now. */
export type AlertScope = ScanScope | "background";
const SCOPE_NAME: Record<AlertScope, string> = { mine: "Your scan", yours: "My companies", all: "Every company", background: "Background check" };

const seeThem = (n: number) => `Open RawJobs on your computer to see ${n === 1 ? "it" : "them"}.`;

/** The connect confirmation: what the bot will send, and where to choose. */
export const connectedMessage = () =>
  message(
    "🔔 <b>Connected</b>",
    "RawJobs will message you here when a scan finds new jobs or finishes, when an update is ready, and with reminders for follow-ups, interviews and offers.",
    "Choose which alerts you get in RawJobs settings.",
  );

export const testMessage = () => message("👋 <b>Test alert</b>", "Alerts from RawJobs are working.", "Go back to RawJobs on your computer.");

/** The jobs a scan's alert is about: its new matches, or with only_new off every strong match. */
export function alertJobs(config: Pick<Config, "alerts" | "profile">, jobs: readonly Job[], newIds: ReadonlySet<string>): Job[] {
  const matches = jobs.filter((j) => !j.why.gate);
  return config.alerts.only_new ? matches.filter((j) => newIds.has(j.id)) : matches.filter((j) => j.score >= config.profile.min_score);
}

/**
 * One message for a scan: how many new jobs and strong fits (with only_new off, `jobs` are every
 * strong fit, new or not). Undefined when there's nothing to say (no message beats an empty one).
 */
export function digest(jobs: readonly Job[], opts: { minScore: number; onlyNew?: boolean; scope: AlertScope; top?: number }): string | undefined {
  if (!jobs.length) return undefined;
  const scope = SCOPE_NAME[opts.scope];
  const top = opts.top ? `\n\n${topJobs(jobs, opts.top)}` : "";
  const action = opts.top ? `Tap a job to open it on the company's site, or open RawJobs on your computer to see ${jobs.length === 1 ? "it" : "them all"}.` : seeThem(jobs.length);
  if (opts.onlyNew === false) return message(`💼 <b>Strong fits · ${scope}</b>`, `${plural(jobs.length, "strong fit", "strong fits")}${top}`, action);
  return message(`💼 <b>New jobs · ${scope}</b>`, `${newJobsLine(jobs, opts.minScore)!}${top}`, action);
}

/** Text for Telegram's HTML, attribute values included. */
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The best `n` jobs, one per line, each linked to its page on the company's own site:
 * "• <a href=…>Head of Product</a> · Acme". Only with alerts.include_jobs, which you turn on.
 */
function topJobs(jobs: readonly Job[], n: number): string {
  return [...jobs]
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map((j) => {
      const url = safeUrl(j.url);
      const title = escapeHtml(j.title);
      return `• ${url ? `<a href="${escapeHtml(url)}">${title}</a>` : title} · ${escapeHtml(j.company)}`;
    })
    .join("\n");
}

/** How far back "available to apply" looks: the Radar's New tag uses the same 48 hours when it has no last visit. */
export const AVAILABLE_HOURS = 48;
/** Postings older than this don't count, even when RawJobs first saw them just now (the Radar's New rule too). */
const AVAILABLE_MAX_POSTED_DAYS = 30;

/** Jobs you could apply to now: still open, passed your gates, and first seen in the last 48 hours. */
export function availableJobs(jobs: readonly Job[], now = Date.now()): Job[] {
  const since = now - AVAILABLE_HOURS * 3_600_000;
  const oldest = now - AVAILABLE_MAX_POSTED_DAYS * 86_400_000;
  return jobs.filter((j) => j.status === "open" && !j.why.gate && Date.parse(j.firstSeen) > since && Date.parse(j.postedAt ?? j.firstSeen) >= oldest);
}

/**
 * The message for "tell me when this scan is done": always sent, finished or stopped. It counts the jobs
 * available to apply (availableJobs), not only this scan's finds, so it isn't "no jobs" after every quiet scan.
 */
/** A scheduled scan that failed: no details (they're on the computer), just that it did and what to do. */
export function scheduledFailedMessage(): string {
  return message("⚠️ <b>Scheduled scan didn't finish</b>", "Your earlier results are safe.", "Open RawJobs on your computer to see why and scan again.");
}

export function finishedMessage(o: { available: number; stopped?: boolean; scope: AlertScope }): string {
  const n = o.available;
  const facts = n ? plural(n, "job available to apply", "jobs available to apply") : "No new jobs in the last 2 days";
  const name = SCOPE_NAME[o.scope];
  const scan = /(?:scan|check)$/.test(name) ? name : `${name} scan`;
  if (o.stopped)
    return message(`⏸ <b>${scan} stopped</b>`, facts, n ? `Open RawJobs on your computer to see ${n === 1 ? "it" : "them"} and finish the scan.` : "Open RawJobs on your computer to finish the scan.");
  return message(`✅ <b>${scan} finished</b>`, facts, n ? seeThem(n) : "Open RawJobs on your computer to see your matches.");
}
