import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("a private static ET poller rechecks due outreach and ignores preview deployments", () => {
  const config = JSON.parse(readFileSync(new URL("../../../../vercel.json", import.meta.url), "utf8"));
  const route = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
  assert.deepEqual(config.schedules["outreach-poller"], {
    schedule: "*/15 9-13 * * *",
    timezone: "America/New_York",
    topic: "outreach-dispatch",
  });

  assert.deepEqual(config.functions["app/api/queues/outreach/route.ts"].experimentalTriggers, [
    { type: "queue/v2beta", topic: "outreach-dispatch" },
  ]);
  assert.match(route, /message\.name !== "outreach-poller" \|\| message\.source !== "static"/);
  assert.match(route, /process\.env\.VERCEL_ENV !== "production"/);
  assert.match(route, /!isOutreachRecoveryDispatchWindow\(now\)/);
  assert.match(route, /isOutreachMorningDispatchWindow\(now\) \? "morning" : "recovery"/);
  assert.match(route, /findDueOutreach\(mode, now, 10\)/);
  assert.match(route, /dispatchScheduledOutreach\(row\.id\)/);
});

test("exact schedules have their own weekday recovery and only dispatch exact rows", () => {
  const config = JSON.parse(readFileSync(new URL("../../../../vercel.json", import.meta.url), "utf8"));
  const route = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
  assert.deepEqual(config.schedules["exact-outreach-recovery"], {
    schedule: "*/15 9-15 * * 1-5",
    timezone: "America/New_York",
    topic: "outreach-dispatch",
  });
  assert.match(route, /findDueOutreach\("exact", now, 10\)/);
  assert.match(route, /message\.source === "dynamic" && message\.namespace === "exact-outreach"/);
  assert.match(route, /dispatchScheduledOutreach\(id, true\)/);
});
