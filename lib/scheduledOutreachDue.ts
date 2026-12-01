import { db } from "@/lib/db";
import {
  getOutreachRecoveryCutoff,
  OUTREACH_CLAIM_TIMEOUT_MS,
} from "@/lib/schedule";

type DispatchMode = "morning" | "recovery" | "manual";

export function scheduledOutreachDueWhere(mode: DispatchMode, now: Date) {
  const staleBefore = new Date(now.getTime() - OUTREACH_CLAIM_TIMEOUT_MS);
  return {
    OR: [
      {
        status: "scheduled",
        nextAttemptAt: { lte: mode === "recovery" ? getOutreachRecoveryCutoff(now) : now },
      },
      {
        status: "retry_scheduled",
        nextAttemptAt: { lte: now },
      },
      {
        status: "queued",
        nextAttemptAt: { lte: now },
        OR: [{ claimedAt: null }, { claimedAt: { lte: staleBefore } }],
      },
    ],
  };
}

export function findDueOutreach(mode: DispatchMode, now: Date, take: number) {
  return db.outreach.findMany({
    where: scheduledOutreachDueWhere(mode, now),
    select: { id: true, nextAttemptAt: true, createdAt: true },
    orderBy: [
      { nextAttemptAt: "asc" },
      { createdAt: "asc" },
      { id: "asc" },
    ],
    take,
  });
}
