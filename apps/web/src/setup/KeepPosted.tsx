import { Bell } from "lucide-react";

export type KeepPostedChoice = { daily: boolean; desktop: boolean };

/** One choice in the card: a checkbox, its label and a quieter line under it. */
function Choice({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 type-small">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-ink" />
      <span>
        {label}
        <span className="block text-muted">{hint}</span>
      </span>
    </label>
  );
}

/**
 * Setup's last step: a morning scan on a schedule, and a notification on this computer when it finds
 * new jobs. Both ticked for a new setup and shown, never done silently. `hasSchedule`: one is already
 * installed, so the morning scan isn't offered (your times stay as they are).
 */
export function KeepPosted({ value, onChange, hasSchedule }: { value: KeepPostedChoice; onChange: (v: KeepPostedChoice) => void; hasSchedule: boolean }) {
  return (
    <fieldset className="grid gap-3 rounded-md border border-line p-4">
      <legend className="flex items-center gap-2 px-1 type-label">
        <Bell className="size-4 text-muted" aria-hidden /> Keep me posted
      </legend>
      {!hasSchedule && (
        <Choice
          checked={value.daily}
          onChange={(daily) => onChange({ ...value, daily })}
          label="Check for new jobs every morning at 08:00"
          hint="Runs on this computer, even with RawJobs closed. Change the time or turn it off in Settings › Scans."
        />
      )}
      <Choice
        checked={value.desktop}
        onChange={(desktop) => onChange({ ...value, desktop })}
        label="Show a notification on this computer when there are new jobs"
        hint="Counts only, like “3 new strong fits”. Nothing leaves your computer."
      />
      <p className="type-meta text-muted">Want alerts on your phone? Set up Telegram later in Settings › Notifications.</p>
    </fieldset>
  );
}
