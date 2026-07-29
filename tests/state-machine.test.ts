import { describe, expect, it } from "vitest";
import { canTransition } from "../src/state-machine.js";

describe("slot state machine", () => {
  it("允许建议场次转预留", () => {
    expect(canTransition("proposed", "reserved")).toBe(true);
  });

  it("禁止正式面试直接释放", () => {
    expect(canTransition("scheduled", "released")).toBe(false);
  });
});
