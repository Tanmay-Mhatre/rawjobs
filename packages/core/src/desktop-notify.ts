import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "./schema";

/**
 * Notifications on this computer, shown by the operating system with what it already has: no
 * dependency, nothing sent anywhere. Windows: a toast from Windows PowerShell 5.1 (PowerShell 7 can't
 * load the WinRT types). macOS: osascript's display notification (macOS shows it as Script Editor).
 * Linux: notify-send from libnotify. Text goes in through the environment or as arguments, never
 * into the script itself. Counts only, like the Telegram alerts.
 */
export type DesktopNote = { title: string; body: string; url?: string };
export type DesktopResult = "sent" | "unsupported" | `failed: ${string}`;
export type DesktopRunner = (cmd: string, args: string[], env: Record<string, string>) => { status: number | null; error?: Error; stderr?: string };

/**
 * Windows PowerShell's own app id: toasts under it need no registration. The toast says it came
 * from Windows PowerShell; the title starts with RawJobs so it's clear what it's about.
 */
export const WINDOWS_TOAST_APP = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "function Esc($s) { [Security.SecurityElement]::Escape([string]$s) }",
  "$launch = ''",
  "if ($env:RJ_URL) { $launch = ' activationType=\"protocol\" launch=\"' + (Esc $env:RJ_URL) + '\"' }",
  "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$x.LoadXml('<toast' + $launch + '><visual><binding template=\"ToastGeneric\"><text>' + (Esc $env:RJ_TITLE) + '</text><text>' + (Esc $env:RJ_BODY) + '</text></binding></visual></toast>')",
  "$t = New-Object Windows.UI.Notifications.ToastNotification $x",
  "$t.Group = 'rawjobs'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:RJ_APP).Show($t)",
].join("\n");

/** osascript reads the title and text as arguments, so nothing in them is run as AppleScript. */
const MAC_SCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];

const defaultRunner: DesktopRunner = (cmd, args, env) => {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, timeout: 10_000, windowsHide: true, encoding: "utf8" });
  return { status: r.status, error: r.error, stderr: r.stderr };
};

/** Show a notification on this computer. Never throws: "unsupported" when the system has no way to. */
export function notifyDesktop(note: DesktopNote, opts: { platform?: NodeJS.Platform; run?: DesktopRunner; env?: NodeJS.ProcessEnv; uid?: number } = {}): DesktopResult {
  const platform = opts.platform ?? process.platform;
  const run = opts.run ?? defaultRunner;
  const env = opts.env ?? process.env;
  const result = (r: ReturnType<DesktopRunner>): DesktopResult => {
    if (r.error) return (r.error as NodeJS.ErrnoException).code === "ENOENT" ? "unsupported" : `failed: ${r.error.message}`;
    return r.status === 0 ? "sent" : `failed: ${(r.stderr ?? "").trim().split("\n")[0] || `exit ${r.status}`}`;
  };
  try {
    if (platform === "win32")
      return result(
        run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_SCRIPT], {
          RJ_TITLE: note.title,
          RJ_BODY: note.body,
          RJ_URL: note.url ?? "",
          RJ_APP: WINDOWS_TOAST_APP,
        }),
      );
    if (platform === "darwin") return result(run("osascript", [...MAC_SCRIPT.flatMap((l) => ["-e", l]), note.title, note.body], {}));
    if (platform === "linux") {
      // notify-send talks to the desktop over the session bus; a scheduled scan may not be told where it is.
      const bus = env.DBUS_SESSION_BUS_ADDRESS || busFor(opts.uid ?? process.getuid?.());
      if (!bus) return "unsupported";
      return result(run("notify-send", ["-a", "RawJobs", "-u", "normal", "--", note.title, note.body], { DBUS_SESSION_BUS_ADDRESS: bus }));
    }
    return "unsupported";
  } catch (err) {
    return `failed: ${(err as Error).message}`;
  }
}

/** The usual session bus of a logged-in user, when it's there. */
function busFor(uid: number | undefined): string | undefined {
  if (uid === undefined) return undefined;
  const path = `/run/user/${uid}/bus`;
  return existsSync(path) ? `unix:path=${path}` : undefined;
}

const n = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

/**
 * A scheduled scan's notification: how many new jobs and strong fits (with only_new off, `jobs` are
 * every strong fit). Undefined when there's nothing to say. macOS opens Script Editor on a click,
 * so there it doesn't say "click".
 */
export function desktopDigest(jobs: readonly Job[], opts: { minScore: number; onlyNew?: boolean; platform?: NodeJS.Platform }): DesktopNote | undefined {
  if (!jobs.length) return undefined;
  const see = (opts.platform ?? process.platform) === "darwin" ? "Open RawJobs to see them." : "Click to see them in RawJobs.";
  if (opts.onlyNew === false) return { title: `RawJobs: ${n(jobs.length, "strong fit", "strong fits")}`, body: `From your scheduled scan. ${see}` };
  const strong = jobs.filter((j) => j.score >= opts.minScore).length;
  if (!strong) return { title: `RawJobs: ${n(jobs.length, "new job", "new jobs")}`, body: `No strong fits this time. ${see}` };
  return { title: `RawJobs: ${n(strong, "new strong fit", "new strong fits")}`, body: `${n(jobs.length, "new job", "new jobs")} from your scheduled scan. ${see}` };
}

export const desktopFailed = (): DesktopNote => ({ title: "RawJobs: scheduled scan didn't finish", body: "Your earlier results are safe. Open RawJobs to see why and scan again." });
export const desktopTest = (): DesktopNote => ({ title: "RawJobs: notifications work", body: "You'll see one like this when a scheduled scan finds new jobs." });

/** The dashboard's Radar on this computer, at the port the server last said it uses (4317 by default). */
export function dashboardUrl(home: string): string {
  let port = 4317;
  try {
    const p = (JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as { port?: unknown }).port;
    if (typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536) port = p;
  } catch {
    // No state yet: the default port.
  }
  return `http://127.0.0.1:${port}/#/radar`;
}
