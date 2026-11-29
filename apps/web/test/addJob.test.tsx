// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const captureLink = vi.fn();
vi.mock("../src/lib/automation", () => ({ captureLink: (url: string) => captureLink(url) }));
import { AddJobDialog } from "../src/components/TrackedJob";

afterEach(() => {
  cleanup();
  captureLink.mockReset();
});

const LINK = "https://jobs.lever.co/acme/123";

function show() {
  const onAdd = vi.fn();
  render(<AddJobDialog open onClose={() => {}} onAdd={onAdd} />);
  return onAdd;
}

describe("Track a job: paste a link", () => {
  it("fills in a job read from its link and tracks it under its own id and score", async () => {
    captureLink.mockResolvedValue({ kind: "found", from: "board", job: { id: "lever:acme:123", title: "Head of Product", company: "Acme", url: LINK, location: "Dubai", score: 78, ats: "lever" } });
    const onAdd = show();
    fireEvent.change(screen.getByLabelText("Job link"), { target: { value: LINK } });
    fireEvent.click(screen.getByRole("button", { name: "Look it up" }));
    expect(await screen.findByText(/Found: Head of Product · Acme/)).toBeTruthy();
    expect(captureLink).toHaveBeenCalledWith(LINK);
    expect((screen.getByLabelText("Job title") as HTMLInputElement).value).toBe("Head of Product");
    fireEvent.click(screen.getByRole("button", { name: "Track it" }));
    expect(onAdd).toHaveBeenCalledWith({ id: "lever:acme:123", title: "Head of Product", company: "Acme", url: LINK, location: "Dubai", score: 78 }, "applied");
  });

  it("says why when it can't read the link, and the job is typed in by hand as before", async () => {
    captureLink.mockResolvedValue({ kind: "linkedin" });
    const onAdd = show();
    fireEvent.change(screen.getByLabelText("Job link"), { target: { value: "https://www.linkedin.com/jobs/view/1" } });
    fireEvent.click(screen.getByRole("button", { name: "Look it up" }));
    expect(await screen.findByText("LinkedIn links can't be read. Add the title and company below.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Job title"), { target: { value: "PM" } });
    fireEvent.change(screen.getByLabelText("Company"), { target: { value: "Globex" } });
    fireEvent.click(screen.getByRole("button", { name: "Track it" }));
    expect(onAdd).toHaveBeenCalledWith({ title: "PM", company: "Globex", url: "https://www.linkedin.com/jobs/view/1" }, "applied");
  });

  it("doesn't look up text that isn't a link", () => {
    show();
    fireEvent.change(screen.getByLabelText("Job link"), { target: { value: "acme product manager" } });
    fireEvent.click(screen.getByRole("button", { name: "Look it up" }));
    expect(captureLink).not.toHaveBeenCalled();
  });
});
