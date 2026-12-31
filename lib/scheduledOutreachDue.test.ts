import assert from "node:assert/strict";
import test from "node:test";
import { scheduledOutreachDueWhere } from "./scheduledOutreachDue";

test("morning poll includes due originals while recovery waits two hours", () => {
  const now = new Date("2026-12-01T14:15:00Z");
  const morning = scheduledOutreachDueWhere("morning", now);
  const recovery = scheduledOutreachDueWhere("recovery", now);
  const manual = scheduledOutreachDueWhere("manual", now);

  assert.deepEqual(morning.OR[0], {
    status: "scheduled", nextAttemptAt: { lte: now },
  });

  assert.deepEqual(manual.OR[0], morning.OR[0]);
  assert.deepEqual(recovery.OR[0], {
    status: "scheduled",
    nextAttemptAt: { lte: new Date("2026-12-01T12:15:00Z") },
  });
  assert.deepEqual(recovery.OR.slice(1), [
    { status: "retry_scheduled", nextAttemptAt: { lte: now } },
    {
      status: "queued", nextAttemptAt: { lte: now },
      OR: [
        { claimedAt: null },
        { claimedAt: { lte: new Date("2026-12-01T14:00:00Z") } },
      ],
    },
  ]);
});

test("explicit schedules have separate due recovery and respect the weekday window", () => {
  const now = new Date("2026-12-01T20:55:00Z");
  const exact = scheduledOutreachDueWhere("exact", now);
  assert.equal(exact.exactSchedule, true);
  assert.deepEqual(exact.OR[0].nextAttemptAt, { lte: now });
  assert.equal(scheduledOutreachDueWhere("morning", now).exactSchedule, false);
  assert.equal(scheduledOutreachDueWhere("recovery", now).exactSchedule, false);
  assert.equal(scheduledOutreachDueWhere("manual", now).exactSchedule, undefined);
  assert.equal(
    scheduledOutreachDueWhere("manual", new Date("2026-12-01T21:00:00Z")).exactSchedule,
    false,
  );
});
