import { describe, expect, it } from "vitest";
import { initialDispatchPolicy } from "@/lib/dispatchPilot";

describe("H3 rollout cohort", () => {
  const base = { passengerId: "fixture", scheduled: false, enabled: "true" };
  it("fails closed when disabled, invalid, zero or unsupplied", () => {
    for (const percentage of [undefined, "0", "", "-1", "101", "1.5", "5%"]) {
      expect(initialDispatchPolicy({ ...base, percentage })).toBe("v1");
    }
    expect(initialDispatchPolicy({ ...base, enabled: "false", percentage: "100" })).toBe("v1");
  });
  it("leaves scheduled dispatch unchanged", () => {
    expect(initialDispatchPolicy({ ...base, percentage: "100", scheduled: true })).toBe("v1");
  });
  it("keeps stable accounts in their cohort as the rollout increases", () => {
    const accounts = Array.from({ length: 1000 }, (_, i) => ({ ...base, passengerId: `fixture-${i}` }));
    const at5 = accounts.filter((input) => initialDispatchPolicy({ ...input, percentage: "5" }) === "h3-v1");
    expect(at5.length).toBeGreaterThan(30);
    expect(at5.length).toBeLessThan(75);
    expect(at5.every((input) => initialDispatchPolicy({ ...input, percentage: "10" }) === "h3-v1")).toBe(true);
    expect(accounts.every((input) => initialDispatchPolicy({ ...input, percentage: "100" }) === "h3-v1")).toBe(true);
  });
});
