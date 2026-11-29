import { PartyPopper, X } from "lucide-react";
import { useState } from "react";
import { load, save } from "../../lib/storage";
import type { UserState } from "../../lib/userState";
import { Button, IconButton } from "../primitives";

/** Remembered once you answer, so it asks once. */
export const WATCH_PROMPT_KEY = "rawjobs.watchPrompt";

/**
 * Once you close a job as "Accepted the offer": congratulations, and an offer of watch mode (scheduled
 * scans once a week instead of every day), set up in Settings › Scans. Asked once; never on by itself.
 */
export function WatchPrompt({ user, watching }: { user: UserState; watching?: boolean }) {
  const [answered, setAnswered] = useState(() => load(WATCH_PROMPT_KEY, false));
  const accepted = Object.values(user).some((e) => e.status === "rejected" && e.closedAs === "accepted");
  if (!accepted || watching || answered) return null;
  const answer = () => {
    save(WATCH_PROMPT_KEY, true);
    setAnswered(true);
  };
  return (
    <section aria-labelledby="watch-prompt-title" className="mb-3 flex items-start gap-3 rounded-md border border-line bg-raised p-3 shadow-l1">
      <PartyPopper className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <h2 id="watch-prompt-title" className="type-small font-semibold">
          Congratulations on the new job
        </h2>
        <p className="type-small text-muted">Want RawJobs to keep a quiet watch? Watch mode scans once a week instead of every day, so you still hear when your companies post something good.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={() => {
              answer();
              location.hash = "#settings/scans";
            }}
          >
            Set up watch mode
          </Button>
          <Button size="sm" variant="quiet" onClick={answer}>
            No thanks
          </Button>
        </div>
      </div>
      <IconButton label="Close" size="sm" className="-mr-1 -mt-1" onClick={answer}>
        <X className="rj-icon" />
      </IconButton>
    </section>
  );
}
