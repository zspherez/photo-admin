import { handleCallback } from "@vercel/queue";
import type { ScheduleQueueMessage } from "@vercel/schedules";
import { findDueOutreach } from "@/lib/scheduledOutreachDue";
import { dispatchScheduledOutreach } from "@/lib/sendOutreach";
import {
  isCustomEmailDispatchWindow,
  isOutreachMorningDispatchWindow,
  isOutreachRecoveryDispatchWindow,
} from "@/lib/schedule";

export const maxDuration = 60;

export const POST = handleCallback<ScheduleQueueMessage<{ id: string }>>(
  async (message) => {
    if (process.env.VERCEL_ENV !== "production") return;
    const now = new Date();
    if (message.source === "static" && message.name === "exact-outreach-recovery") {
      if (!isCustomEmailDispatchWindow(now)) return;
      const startedAt = Date.now();
      for (const row of await findDueOutreach("exact", now, 10)) {
        if (Date.now() - startedAt >= 20_000 || !isCustomEmailDispatchWindow()) return;
        await dispatchExactOutreach(row.id);
      }
      return;
    }
    if (message.source === "dynamic" && message.namespace === "exact-outreach") {
      const id = message.payload?.id;
      if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(id) ||
          !message.name.startsWith(`outreach-${id}-`) ||
          !/^\d+$/.test(message.name.slice(`outreach-${id}-`.length))) {
        throw new Error("Invalid exact outreach alarm");
      }
      if (isCustomEmailDispatchWindow(now)) await dispatchExactOutreach(id);
      return;
    }
    if (message.name !== "outreach-poller" || message.source !== "static") {
      throw new Error("Invalid outreach schedule message");
    }
    if (!isOutreachRecoveryDispatchWindow(now)) return;
    const mode = isOutreachMorningDispatchWindow(now) ? "morning" : "recovery";
    const startedAt = Date.now();
    const due = await findDueOutreach(mode, now, 10);
    for (const row of due) {
      if (Date.now() - startedAt >= 20_000 || !isOutreachRecoveryDispatchWindow()) return;
      const result = await dispatchScheduledOutreach(row.id);
      if (!result.ok && !result.retryScheduled) {
        console.error("Scheduled outreach dispatch failed", row.id, result.error);
        throw new Error(`Scheduled outreach dispatch failed: ${row.id}`);
      }
    }
  },
);

async function dispatchExactOutreach(id: string) {
  const result = await dispatchScheduledOutreach(id, true);
  if (!result.ok && !result.retryScheduled) {
    console.error("Exact outreach dispatch failed", id, result.error);
    throw new Error(`Exact outreach dispatch failed: ${id}`);
  }
}
