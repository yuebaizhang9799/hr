import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/parser.js";

describe("parseCommand", () => {
  it("解析多个确认场次", () => {
    expect(parseCommand("确认 S01、S02")).toEqual({ intent: "confirm_slots", slotIds: ["S01", "S02"] });
  });

  it("解析候选人锁定", () => {
    expect(parseCommand("锁定 S03 给林可 15分钟")).toEqual({
      intent: "lock_slot",
      slotId: "S03",
      candidateName: "林可",
      minutes: 15
    });
  });

  it("解析候选人确认", () => {
    expect(parseCommand("林可确认S03")).toEqual({
      intent: "bind_candidate",
      candidateName: "林可",
      slotId: "S03"
    });
  });

  it("解析正式约面确认", () => {
    expect(parseCommand("正式约面 S03")).toEqual({
      intent: "finalize_schedule",
      slotId: "S03"
    });
  });
});
