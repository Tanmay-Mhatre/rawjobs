import { describe, expect, it } from "vitest";
import { csvToState, guessMapping, parseCsv, stageOf } from "../src/lib/csvImport";

describe("parseCsv", () => {
  it("reads quotes, doubled quotes, commas and line breaks inside quotes, CRLF and a BOM; skips blank lines", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi""\nthere"\r\n\r\n,\nlast,row')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\nthere'],
      ["last", "row"],
    ]);
  });
});

describe("guessMapping", () => {
  it("finds the columns by their usual names, whatever their case or underscores", () => {
    expect(guessMapping(["Company Name", "Job_Title", "URL", "List", "Date Applied", "Notes", "Salary"])).toEqual({ title: 1, company: 0, url: 2, status: 3, applied: 4, notes: 5 });
    expect(guessMapping(["Position", "Employer", "Something"])).toEqual({ title: 0, company: 1, url: -1, status: -1, applied: -1, notes: -1 });
  });
});

describe("stageOf", () => {
  it("maps trackers' stage names to Pipeline stages", () => {
    expect(stageOf("Wishlist")).toEqual({ status: "saved" });
    expect(stageOf("Applied")).toEqual({ status: "applied" });
    expect(stageOf("Phone screen")).toEqual({ status: "interviewing" });
    expect(stageOf("Interviewing")).toEqual({ status: "interviewing" });
    expect(stageOf("Offer")).toEqual({ status: "offer" });
    expect(stageOf("Offer accepted")).toEqual({ status: "rejected", closedAs: "accepted" });
    expect(stageOf("Rejected")).toEqual({ status: "rejected", closedAs: "rejected" });
    expect(stageOf("Withdrawn")).toEqual({ status: "rejected", closedAs: "withdrew" });
    expect(stageOf("Ghosted")).toEqual({ status: "rejected", closedAs: "no-response" });
    expect(stageOf("")).toEqual({ status: "saved" });
  });
});

describe("csvToState", () => {
  const now = new Date("2026-11-29T10:00:00Z");
  const rows = parseCsv(
    'Job Title,Company,URL,Status,Date Applied,Notes\nPM,Acme,https://acme.com/jobs/1,Applied,2026-11-01,Met at a meetup\n"Head of Product",Globex,not a link,Interviewing,,\n,NoTitle,,Applied,,\nAnalyst,Initech,,Wishlist,,',
  );
  const out = csvToState(rows, guessMapping(rows[0]!), now);

  it("makes one hand-added job per row, skipping rows without a title or company", () => {
    expect(out.skipped).toBe(1);
    expect(out.counts).toEqual({ applied: 1, interviewing: 1, saved: 1 });
    const entries = Object.entries(out.state);
    expect(entries).toHaveLength(3);
    expect(entries.every(([id]) => id.startsWith("manual:imp-"))).toBe(true);
    const pm = entries.find(([, e]) => e.snapshot.title === "PM")![1];
    expect(pm).toMatchObject({
      status: "applied",
      note: "Met at a meetup",
      history: [{ status: "applied", at: "2026-11-01T00:00:00.000Z" }],
      snapshot: { company: "Acme", url: "https://acme.com/jobs/1", score: 0 },
    });
  });

  it("dates a later stage after an Applied step, and keeps only real links", () => {
    const hop = Object.values(out.state).find((e) => e.snapshot.title === "Head of Product")!;
    expect(hop.history).toEqual([
      { status: "applied", at: now.toISOString() },
      { status: "interviewing", at: now.toISOString() },
    ]);
    expect(hop.snapshot.url).toBe("");
  });

  it("gives the same row the same id, so importing again updates it", () => {
    expect(Object.keys(csvToState(rows, guessMapping(rows[0]!), now).state)).toEqual(Object.keys(out.state));
  });
});
