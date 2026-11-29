// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WATCH_PROMPT_KEY, WatchPrompt } from "../src/components/pipeline/WatchPrompt";
import type { Entry, UserState } from "../src/lib/userState";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const entry = (extra: Partial<Entry>): Entry => ({ updatedAt: "2026-11-01T00:00:00Z", snapshot: { title: "PM", company: "Acme", url: "", location: "", score: 80 }, ...extra });
const hired: UserState = { a: entry({ status: "rejected", closedAs: "accepted" }) };

describe("WatchPrompt", () => {
  it("asks once after an accepted offer, and not when watch mode is on or nothing was accepted", () => {
    const { unmount } = render(<WatchPrompt user={{ a: entry({ status: "offer" }) }} />);
    expect(screen.queryByText("Congratulations on the new job")).toBeNull();
    unmount();
    render(<WatchPrompt user={hired} watching />);
    expect(screen.queryByText("Congratulations on the new job")).toBeNull();
    cleanup();
    render(<WatchPrompt user={hired} />);
    expect(screen.getByText("Congratulations on the new job")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "No thanks" }));
    expect(screen.queryByText("Congratulations on the new job")).toBeNull();
    expect(localStorage.getItem(WATCH_PROMPT_KEY)).toBe("true");
  });

  it("Set up watch mode opens Settings › Scans", () => {
    render(<WatchPrompt user={hired} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up watch mode" }));
    expect(location.hash).toBe("#settings/scans");
  });
});
