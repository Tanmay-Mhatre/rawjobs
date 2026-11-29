// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobCard } from "../src/components/radar/JobCard";
import type { Job } from "../src/lib/data";
import { shortAge } from "../src/lib/format";
import { makeJob } from "./helpers";

afterEach(cleanup);

const DAY = 86_400_000;
const job = (over: Partial<Job> = {}): Job =>
  makeJob({
    id: "greenhouse:acme:1",
    company: "Acme Exchange",
    title: "Head of Product, Exchange",
    workplace: "hybrid",
    postedAt: new Date(Date.now() - 2 * DAY).toISOString(),
    score: 74,
    why: { title: 30, location: 20, keywords: ["payments"], keywordPoints: 14, freshness: 10 },
    group: "Acme|head of product",
    hasDescription: true,
    ...over,
  });

function renderRow(over: Partial<ComponentProps<typeof JobCard>> = {}) {
  const lead = job();
  const props = { group: { key: lead.group, lead, jobs: [lead] }, min: 65, isNew: true, selected: false, onSelect: vi.fn(), onStatus: vi.fn(), yours: true, ...over };
  return {
    props,
    ...render(
      <ul>
        <JobCard {...props} />
      </ul>,
    ),
  };
}

describe("feed row (design/components/Feed)", () => {
  it("reads score, then title and meta, then actions and source", () => {
    const { container } = renderRow();
    const row = container.querySelector("li.rj-row")!;
    expect([...row.children].map((c) => c.className.split(" ")[0] || c.firstElementChild?.className.split(" ")[0])).toEqual(["rj-score", "rj-row__main", "rj-row__side"]);
    expect(screen.getByRole("img", { name: "Strong match, score 74" })).toBeTruthy();
    expect(container.querySelector(".rj-row__meta")!.textContent).toBe("Acme Exchange·Dubai·Hybrid");
    // How old it is, with where it came from in the tooltip; the new dot has a name.
    expect(container.querySelector(".rj-source")!.textContent).toBe("2d");
    expect(container.querySelector(".rj-source")!.getAttribute("title")).toMatch(/^On Acme Exchange's own careers site \(Greenhouse\), checked /);
    expect(screen.getByRole("img", { name: "New this scan" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "My company" }).getAttribute("class")).toContain("rj-star");
  });

  it("has no letter tile, no Matches line and no orange", () => {
    const { container } = renderRow({ selected: true });
    expect(container.textContent).not.toContain("Matches:");
    expect(container.innerHTML).not.toMatch(/accent/);
    expect(container.querySelector("li")!.getAttribute("aria-current")).toBe("true");
  });

  it("has two row actions, Save and Not interested, with their keys", async () => {
    const { props } = renderRow({ entry: { status: "saved", updatedAt: "" } as never });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.getAttribute("aria-pressed")).toBe("true");
    expect(save.querySelector(".rj-tip")?.textContent).toBe("Save");
    expect(save.querySelector<HTMLElement>(".rj-tip__kbd")?.dataset.key).toBe("S");
    await userEvent.click(screen.getByRole("button", { name: "Not interested" }));
    // The row's lead job, so the list can pass one handler to every row.
    expect(props.onStatus).toHaveBeenCalledWith(props.group.lead, "dismissed");
    expect(screen.getAllByRole("button")).toHaveLength(3); // the title, Save, Not interested
  });

  it("registers its element under the group key, and lets go of it when it unmounts", () => {
    const register = vi.fn();
    const { props, unmount } = renderRow({ register });
    expect(register).toHaveBeenCalledExactlyOnceWith(props.group.key, expect.any(HTMLLIElement));
    unmount();
    expect(register).toHaveBeenLastCalledWith(props.group.key, null);
  });

  it("tags a job that may be stale once, with the reasons in its tooltip; a single repost stays Reposted", () => {
    const stale = job({ repostedAt: new Date(Date.now() - 5 * DAY).toISOString(), repostCount: 2, descriptionLength: 200 });
    const { container } = renderRow({ group: { key: stale.group, lead: stale, jobs: [stale] } });
    const tag = screen.getByText("May be stale");
    expect(tag.className).toContain("text-warning-text");
    expect(tag.title).toMatch(/^Taken down and posted again twice .*\. The description is short \(200 characters\)$/);
    expect(container.textContent).not.toContain("Reposted");
    cleanup();
    const once = job({ repostedAt: new Date(Date.now() - 5 * DAY).toISOString() });
    renderRow({ group: { key: once.group, lead: once, jobs: [once] } });
    expect(screen.getByText("Reposted")).toBeTruthy();
    expect(screen.queryByText("May be stale")).toBeNull();
  });

  it("tags a role posted in several places only when every posting may be stale", () => {
    const reposted = { repostedAt: new Date(Date.now() - 5 * DAY).toISOString(), repostCount: 2 };
    const dubai = job({ id: "greenhouse:acme:1", ...reposted });
    const london = job({ id: "greenhouse:acme:2", location: "London", cities: ["London, United Kingdom"] });
    renderRow({ group: { key: dubai.group, lead: london, jobs: [dubai, london] } });
    expect(screen.queryByText("May be stale")).toBeNull();
    cleanup();
    const londonStale = { ...london, ...reposted };
    renderRow({ group: { key: dubai.group, lead: dubai, jobs: [dubai, londonStale] } });
    expect(screen.getByText("May be stale").title).toMatch(/^All 2 postings may be stale\. Taken down and posted again twice/);
  });

  it("says which dealbreaker a job breaks, in the warning treatment", () => {
    const lead = job({
      score: 37,
      why: { title: 30, location: 20, keywords: [], keywordPoints: 14, industry: 10, dealbreakers: ["Pay below your floor: up to EUR 55k vs your 60k a year", "About agency, which you avoid"] },
    });
    const { container } = render(
      <ul>
        <JobCard group={{ key: lead.group, lead, jobs: [lead] }} min={65} isNew={false} selected={false} onSelect={vi.fn()} onStatus={vi.fn()} />
      </ul>,
    );
    const note = screen.getByText(/Pay below your floor/);
    expect(note.className).toBe("text-warning-text");
    expect(note.textContent).toBe("Pay below your floor: up to EUR 55k vs your 60k a year +1");
    expect(note.getAttribute("title")).toContain("About agency, which you avoid");
    expect(container.querySelector("li")!.className).not.toContain("rj-row--muted");
  });

  it('muted row has no opacity class and shows "Not interested" when dismissed', () => {
    const { container } = renderRow({ entry: { status: "dismissed", updatedAt: "" } as never });
    const row = container.querySelector("li")!;
    // Quieter colour and weight (index.css), not opacity, so its text keeps its contrast.
    expect(row.className).toContain("rj-row--muted");
    expect(row.className).not.toMatch(/\bopacity-/);
    expect(container.querySelector(".rj-row__meta")!.textContent).toBe("Acme Exchange·Dubai·Hybrid·Not interested");
    cleanup();

    // A closed job says so in words too.
    const lead = job({ status: "closed" });
    const closed = renderRow({ group: { key: lead.group, lead, jobs: [lead] } });
    expect(closed.container.querySelector("li")!.className).toContain("rj-row--muted");
    expect(closed.container.querySelector(".rj-row__meta")!.textContent).toBe("Acme Exchange·Dubai·Hybrid·Closed");
  });

  it("the title is the button that opens the job", async () => {
    const { props } = renderRow();
    await userEvent.click(screen.getByRole("button", { name: "Head of Product, Exchange" }));
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(props.group.lead);
  });
});

describe("shortAge", () => {
  it("drops 'ago' for source tags", () => {
    const now = Date.parse("2026-10-09T12:00:00Z");
    expect(shortAge("2026-10-07T12:00:00Z", now)).toBe("2d");
    expect(shortAge("2026-10-09T09:00:00Z", now)).toBe("3h");
    expect(shortAge("2026-10-09T11:59:30Z", now)).toBe("now");
  });
});
