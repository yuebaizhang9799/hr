import { describe, expect, it } from "vitest";
import { canActAsHr, hasRole, makeActor, primaryRole } from "../src/domain.js";
import { assertCanConfirm, assertHr } from "../src/state-machine.js";
import type { InterviewSlot } from "../src/domain.js";

function slotFor(interviewerId: string): InterviewSlot {
  return {
    id: "S99",
    interviewerId,
    interviewerName: "测试面试官",
    startsAt: "2030-01-01T10:00:00+08:00",
    endsAt: "2030-01-01T11:00:00+08:00",
    scope: "test",
    status: "proposed",
    updatedAt: "2030-01-01T09:00:00+08:00"
  };
}

describe("一人多角色", () => {
  it("roles 同时包含 hr 与 interviewer 时 primary 为 hr", () => {
    expect(primaryRole(["hr", "interviewer"])).toBe("hr");
    const actor = makeActor({ id: "u1", name: "张爽", roles: ["hr", "interviewer"] });
    expect(actor.role).toBe("hr");
    expect(actor.roles).toEqual(["hr", "interviewer"]);
    expect(hasRole(actor, "hr")).toBe(true);
    expect(hasRole(actor, "interviewer")).toBe(true);
    expect(canActAsHr(actor)).toBe(true);
  });

  it("双角色可做 HR 操作，也可确认自己的场次", () => {
    const actor = makeActor({ id: "u1", name: "张爽", roles: ["hr", "interviewer"] });
    expect(() => assertHr(actor)).not.toThrow();
    expect(() => assertCanConfirm(actor, slotFor("u1"))).not.toThrow();
  });

  it("纯 HR 不能确认别人的场次", () => {
    const hr = makeActor({ id: "hr-1", name: "李华", role: "hr" });
    expect(() => assertHr(hr)).not.toThrow();
    expect(() => assertCanConfirm(hr, slotFor("interviewer-1"))).toThrow(/面试官/);
  });

  it("纯面试官不能做 HR 操作，但可确认自己的场次", () => {
    const interviewer = makeActor({ id: "iv-1", name: "周敏", role: "interviewer" });
    expect(() => assertHr(interviewer)).toThrow(/HR/);
    expect(() => assertCanConfirm(interviewer, slotFor("iv-1"))).not.toThrow();
  });

  it("兼容旧 Actor 仅有 role、roles 为空时仍可鉴权", () => {
    const actor = { id: "hr-1", name: "李华", role: "hr" as const, roles: [] };
    expect(hasRole(actor, "hr")).toBe(true);
    expect(canActAsHr(actor)).toBe(true);
  });
});
