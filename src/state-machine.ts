import type { Actor, InterviewSlot, SlotStatus } from "./domain.js";

const allowed: Record<SlotStatus, SlotStatus[]> = {
  proposed: ["reserved", "released"],
  reserved: ["locked", "released"],
  locked: ["reserved", "pending"],
  pending: ["reserved", "scheduled"],
  scheduled: ["reschedule_requested"],
  released: [],
  reschedule_requested: ["scheduled"]
};

export function canTransition(from: SlotStatus, to: SlotStatus): boolean {
  return allowed[from].includes(to);
}

export function assertTransition(slot: InterviewSlot, to: SlotStatus): void {
  if (!canTransition(slot.status, to)) {
    throw new Error(`场次 ${slot.id} 不能从 ${slot.status} 变更为 ${to}`);
  }
}

export function assertCanConfirm(actor: Actor, slot: InterviewSlot): void {
  if (actor.role === "admin") return;
  if (actor.role !== "interviewer" || actor.id !== slot.interviewerId) {
    throw new Error(`只有该场次的面试官可以确认 ${slot.id}`);
  }
}

export function assertHr(actor: Actor): void {
  if (actor.role !== "hr" && actor.role !== "admin") {
    throw new Error("该操作需要 HR 权限");
  }
}
