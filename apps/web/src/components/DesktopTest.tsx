import { LoaderCircle, Send } from "lucide-react";
import { useState } from "react";
import { testDesktopAlert } from "../lib/automation";
import { Button } from "./primitives";

/** macOS shows osascript's notifications as Script Editor, and drops them until Script Editor may notify. */
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);

/** Settings › Notifications › On this computer: show a test notification now, and say what happened. */
export function DesktopTest() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const test = async () => {
    setBusy(true);
    setResult(null);
    const r = await testDesktopAlert();
    setBusy(false);
    if (r.ok) setResult({ ok: true, text: "Sent. If you don't see it, check Do not disturb or Focus on this computer." });
    else if (r.error === "unsupported") setResult({ ok: false, text: "This computer has no way for RawJobs to show notifications. On Linux, install notify-send (libnotify)." });
    else setResult({ ok: false, text: `Couldn't show it: ${r.error ?? "no answer"}. Make sure RawJobs is running, then try again.` });
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" onClick={() => void test()} disabled={busy}>
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Send className="size-3.5" />} Send a test
        </Button>
        {result && (
          <p role="status" className={result.ok ? "type-small text-success-text" : "type-small text-danger-text"}>
            {result.text}
          </p>
        )}
      </div>
      {isMac && (
        <p className="type-small text-muted">
          On a Mac, notifications come from Script Editor. Don't see the test? Open Script Editor once, then allow its notifications in System Settings › Notifications.
        </p>
      )}
    </div>
  );
}
