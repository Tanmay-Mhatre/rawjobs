// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyDraft, type Draft, type SaveResult } from "../src/lib/setup";

const saveConfig = vi.fn(async (_config: unknown): Promise<SaveResult> => ({ ok: true, path: "rawjobs.config.local.yaml" }));
vi.mock("../src/lib/setup", async (orig) => ({ ...(await orig<typeof import("../src/lib/setup")>()), saveConfig: (c: unknown) => saveConfig(c) }));
vi.mock("../src/lib/data", async (orig) => ({ ...(await orig<typeof import("../src/lib/data")>()), canRunLocally: true }));
const saveSchedule = vi.fn(async (_times: string[], _scope: string): Promise<{ installed: boolean } | { ok: false; error: string }> => ({ installed: true }));
const scheduleStatus = vi.fn(async () => ({ installed: false }));
vi.mock("../src/lib/automation", async (orig) => ({
  ...(await orig<typeof import("../src/lib/automation")>()),
  saveSchedule: (t: string[], s: string) => saveSchedule(t, s),
  scheduleStatus: () => scheduleStatus(),
}));

const { Review } = await import("../src/setup/Wizard");

const draft: Draft = { ...emptyDraft(), include: ["product manager"], places: ["dubai"], remote: true, minScore: 70 };
const renderReview = () =>
  render(<Review draft={draft} update={vi.fn()} goStep={vi.fn()} startScan={vi.fn(async () => {})} onSaved={vi.fn(async () => {})} onFinish={vi.fn()} hasResume={false} footer={(p) => p} />);
const save = () => fireEvent.click(screen.getByRole("button", { name: /Save and scan|Start scanning|Save/ }));

beforeEach(() => {
  saveConfig.mockReset();
  saveSchedule.mockClear();
  scheduleStatus.mockClear();
});
afterEach(cleanup);

describe("Wizard save errors", () => {
  it("fetch rejects → Couldn't reach RawJobs, with Try again that saves again", async () => {
    saveConfig.mockResolvedValue({ ok: false, errors: "Failed to fetch", issues: [], cause: "offline" });
    renderReview();
    save();
    expect(await screen.findByText(/^Couldn't reach RawJobs to save your setup\. Your answers are kept in this browser\./)).toBeTruthy();
    expect(screen.queryByText(/Check the steps above/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy details" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(2));
  });

  it("a server failure offers Try again and Copy details, without blaming the steps", async () => {
    saveConfig.mockResolvedValue({ ok: false, errors: "HTTP 500", issues: [], cause: "server" });
    renderReview();
    save();
    expect(await screen.findByText(/^RawJobs couldn't save your setup\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy details" })).toBeTruthy();
  });

  it("{ok:false, errors} from the server's check keeps the old copy, with no Try again", async () => {
    saveConfig.mockResolvedValue({ ok: false, errors: "titles: required", issues: [] });
    renderReview();
    save();
    expect(await screen.findByText("Couldn't save your setup. Check the steps above, then try again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText("titles: required")).toBeTruthy();
  });
});

describe("Keep me posted", () => {
  it("both ticked: saves notifications on this computer and installs the 08:00 scan of your companies", async () => {
    saveConfig.mockResolvedValue({ ok: true, path: "x" });
    renderReview();
    expect((screen.getByLabelText(/Check for new jobs every morning at 08:00/) as HTMLInputElement).checked).toBe(true);
    save();
    await vi.waitFor(() => expect(saveSchedule).toHaveBeenCalledWith(["08:00"], "mine"));
    expect((saveConfig.mock.calls[0]![0] as { alerts: { desktop: boolean } }).alerts.desktop).toBe(true);
  });

  it("unticked: no schedule and no notifications", async () => {
    saveConfig.mockResolvedValue({ ok: true, path: "x" });
    renderReview();
    fireEvent.click(screen.getByLabelText(/Check for new jobs every morning at 08:00/));
    fireEvent.click(screen.getByLabelText(/Show a notification on this computer/));
    save();
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveSchedule).not.toHaveBeenCalled();
    expect((saveConfig.mock.calls[0]![0] as { alerts: { desktop: boolean } }).alerts.desktop).toBe(false);
  });

  it("a schedule you already have is left alone: the morning scan isn't offered", async () => {
    scheduleStatus.mockResolvedValueOnce({ installed: true });
    saveConfig.mockResolvedValue({ ok: true, path: "x" });
    renderReview();
    await vi.waitFor(() => expect(screen.queryByLabelText(/Check for new jobs every morning/)).toBeNull());
    save();
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveSchedule).not.toHaveBeenCalled();
  });
});
