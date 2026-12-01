import { handleCallback } from "@vercel/queue";
import type { ScheduleQueueMessage } from "@vercel/schedules";
import { findDueOutreach } from "@/lib/scheduledOutreachDue";
import { dispatchScheduledOutreach } from "@/lib/sendOutreach";
import {
  isOutreachMorningDispatchWindow,
  isOutreachRecoveryDispatchWindow,
} from "@/lib/schedule";

export const maxDuration = 60;

export const POST = handleCallback<ScheduleQueueMessage>(
  async (message) => {
    if (message.name !== "outreach-poller" || message.source !== "static") {
      throw new Error("Invalid outreach schedule message");
    }
    if (process.env.VERCEL_ENV !== "production") return;
    const now = new Date();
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
