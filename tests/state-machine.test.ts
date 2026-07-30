import { describe, expect, it } from "vitest";
import { canTransition } from "../src/state-machine.js";

describe("slot state machine", () => {
  it("允许建议场次转预留", () => {
    expect(canTransition("proposed", "reserved")).toBe(true);
  });

  it("禁止正式面试直接释放", () => {
    expect(canTransition("scheduled", "released")).toBe(false);
  });

  it("允许已可约场次直接绑定候选人（跳过短时占住）", () => {
    expect(canTransition("reserved", "pending")).toBe(true);
  });

  it("允许建议中场次直接绑定候选人（一句话约面）", () => {
    expect(canTransition("proposed", "pending")).toBe(true);
  });
});
