import { describe, expect, it } from "vitest";
import type { FeedState } from "@rawjobs/core";
import { countRoles, REMOTE } from "./lib/role-counts";

const state: FeedState = {
  verified: {},
  jobs: {
    "lever:acme": [
      ["1", "Senior Product Manager", "London, United Kingdom", "hybrid", null],
      ["2", "Product Manager, Payments", "Dubai, United Arab Emirates", "onsite", null],
      ["3", "Head of Product", "Remote", "remote", null],
      ["4", "Office Manager", "London, United Kingdom", "onsite", null],
      ["5", "Product Manager", "3 Locations", "onsite", null, "Berlin, Germany"],
      ["6", "Product Manager", "Somewhere", "onsite", null],
    ],
  },
};

describe("countRoles", () => {
  const out = countRoles(state, "2026-11-29T12:00:00.000Z");

  it("counts each job under its role family, by the country its place names", () => {
    expect(out.counts.product).toEqual({ "united kingdom": 1, "united arab emirates": 1, [REMOTE]: 1, germany: 1 });
  });

  it("uses where a vague place actually is, puts remote jobs with no country under remote, and skips the rest", () => {
    expect(out.counts.product?.germany).toBe(1);
    expect(Object.values(out.counts.product ?? {}).reduce((a, b) => a + b, 0)).toBe(4);
  });

  it("lists every family with its label, and only counts", () => {
    expect(out.schema).toBe(1);
    expect(out.families[0]).toEqual({ id: "product", label: "Product Management" });
    expect(JSON.stringify(out)).not.toMatch(/Acme|Senior Product Manager/);
  });
});
