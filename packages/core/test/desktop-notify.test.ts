import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dashboardUrl, desktopDigest, notifyDesktop, WINDOWS_TOAST_APP, type DesktopRunner } from "../src/desktop-notify";
import { makeJob } from "./helpers";

const note = { title: `RawJobs: 3 new strong fits <b>"&'`, body: "12 new jobs", url: "http://127.0.0.1:4317/#/radar" };

/** Records each call and answers like the command would. */
function recorder(answer: ReturnType<DesktopRunner> = { status: 0 }) {
  const calls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];
  const run: DesktopRunner = (cmd, args, env) => {
    calls.push({ cmd, args, env });
    return answer;
  };
  return { calls, run };
}

describe("notifyDesktop", () => {
  it("Windows: runs Windows PowerShell 5.1 with the text in the environment, never in the script", () => {
    const { calls, run } = recorder();
    expect(notifyDesktop(note, { platform: "win32", run })).toBe("sent");
    expect(calls[0]!.cmd).toBe("powershell.exe");
    const script = calls[0]!.args.at(-1)!;
    expect(script).not.toContain(note.title);
    expect(script).toContain("[Security.SecurityElement]::Escape");
    expect(calls[0]!.env).toEqual({ RJ_TITLE: note.title, RJ_BODY: note.body, RJ_URL: note.url, RJ_APP: WINDOWS_TOAST_APP });
  });

  it("macOS: osascript gets the title and text as arguments", () => {
    const { calls, run } = recorder();
    expect(notifyDesktop(note, { platform: "darwin", run })).toBe("sent");
    expect(calls[0]!.cmd).toBe("osascript");
    expect(calls[0]!.args.slice(-2)).toEqual([note.title, note.body]);
    expect(
      calls[0]!.args
        .filter((a) => a !== "-e")
        .slice(0, 3)
        .join("\n"),
    ).not.toContain(note.title);
  });

  it("Linux: notify-send on the session bus; none found is unsupported", () => {
    const { calls, run } = recorder();
    expect(notifyDesktop(note, { platform: "linux", run, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" } })).toBe("sent");
    expect(calls[0]!.cmd).toBe("notify-send");
    expect(calls[0]!.args).toEqual(["-a", "RawJobs", "-u", "normal", "--", note.title, note.body]);
    expect(notifyDesktop(note, { platform: "linux", run, env: {}, uid: 999_999 })).toBe("unsupported");
    expect(calls).toHaveLength(1);
  });

  it("a missing command is unsupported; a failure says why; nothing throws", () => {
    const missing = Object.assign(new Error("spawn notify-send ENOENT"), { code: "ENOENT" });
    expect(notifyDesktop(note, { platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "x" }, run: () => ({ status: null, error: missing }) })).toBe("unsupported");
    expect(notifyDesktop(note, { platform: "win32", run: () => ({ status: 1, stderr: "Access denied\nmore" }) })).toBe("failed: Access denied");
    expect(
      notifyDesktop(note, {
        platform: "darwin",
        run: () => {
          throw new Error("boom");
        },
      }),
    ).toBe("failed: boom");
    expect(notifyDesktop(note, { platform: "aix", run: recorder().run })).toBe("unsupported");
  });
});

describe("desktopDigest", () => {
  const job = (score: number) => makeJob({ score });
  it("counts strong fits and new jobs; nothing new says nothing", () => {
    expect(desktopDigest([], { minScore: 70 })).toBeUndefined();
    expect(desktopDigest([job(80), job(75), job(40)], { minScore: 70, platform: "win32" })).toEqual({
      title: "RawJobs: 2 new strong fits",
      body: "3 new jobs from your scheduled scan. Click to see them in RawJobs.",
    });
    expect(desktopDigest([job(40)], { minScore: 70, platform: "win32" })).toEqual({ title: "RawJobs: 1 new job", body: "No strong fits this time. Click to see them in RawJobs." });
    expect(desktopDigest([job(90)], { minScore: 70, onlyNew: false, platform: "linux" })!.title).toBe("RawJobs: 1 strong fit");
  });

  it("doesn't say click on a Mac (it opens Script Editor there)", () => {
    expect(desktopDigest([job(80)], { minScore: 70, platform: "darwin" })!.body).toBe("1 new job from your scheduled scan. Open RawJobs to see them.");
  });
});

describe("dashboardUrl", () => {
  it("uses the port the server saved, else 4317", () => {
    const home = mkdtempSync(join(tmpdir(), "rj-dn-"));
    expect(dashboardUrl(home)).toBe("http://127.0.0.1:4317/#/radar");
    writeFileSync(join(home, "state.json"), JSON.stringify({ port: 4319 }));
    expect(dashboardUrl(home)).toBe("http://127.0.0.1:4319/#/radar");
    writeFileSync(join(home, "state.json"), JSON.stringify({ port: "evil" }));
    expect(dashboardUrl(home)).toBe("http://127.0.0.1:4317/#/radar");
  });
});
