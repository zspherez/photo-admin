import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../.github/workflows/contact-audit.yml", import.meta.url),
  "utf8"
);
const agent = readFileSync(
  new URL("../.github/agents/contact-audit.agent.md", import.meta.url),
  "utf8"
);
const broker = readFileSync(
  new URL("./contact-audit-broker.mjs", import.meta.url),
  "utf8"
);
const prepareRoute = readFileSync(
  new URL(
    "../app/api/contact-audit/prepare/route.ts",
    import.meta.url,
  ),
  "utf8",
);
const migration = readFileSync(
  new URL(
    "../prisma/migrations/20260720080000_contact_audit/migration.sql",
    import.meta.url
  ),
  "utf8"
);
const resolutionMigration = readFileSync(
  new URL(
    "../prisma/migrations/20260720120000_contact_audit_resolution/migration.sql",
    import.meta.url
  ),
  "utf8"
);
const requestMigration = readFileSync(
  new URL(
    "../prisma/migrations/20260721030000_contact_audit_request_queue/migration.sql",
    import.meta.url
  ),
  "utf8"
);
const rosterMigration = readFileSync(
  new URL(
    "../prisma/migrations/20260721123000_contact_audit_rosters/migration.sql",
    import.meta.url
  ),
  "utf8"
);
const monthlyRequestMigration = readFileSync(
  new URL(
    "../prisma/migrations/20260723030000_monthly_contact_audit_requests/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const rollingMonthlyMigration = readFileSync(
  new URL(
    "../prisma/migrations/20260723040000_rolling_monthly_contact_audits/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

test("contact audit workflow polls explicitly requested work and is OIDC-authenticated", () => {
  assert.match(workflow, /workflow_dispatch/);
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /cron: "\*\/10 \* \* \* \*"/);
  assert.match(workflow, /cron: "17 15 1 \* \*"/);
  assert.match(workflow, /cron: "29 15 15 \* \*"/);
  assert.match(workflow, /enqueue_monthly:/);
  assert.match(workflow, /enqueue_rolling_monthly:/);
  assert.match(
    workflow,
    /photo-admin-contact-audit-monthly-request/,
  );
  assert.match(
    workflow,
    /photo-admin-contact-audit-rolling-monthly-request/,
  );
  assert.match(
    workflow,
    /prepare:[\s\S]*if: \$\{\{ github\.event\.schedule != '17 15 1 \* \*' && github\.event\.schedule != '29 15 15 \* \*' \}\}/,
  );
  assert.doesNotMatch(workflow, /pull_request:/);
  assert.match(workflow, /copilot-requests: write/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /audience=photo-admin-contact-audit/);
  assert.match(workflow, /Authorization:[^\n]*oidc_token/);
  assert.match(workflow, /\/api\/contact-audit\/prepare/);
  assert.match(workflow, /workflowRunId/);
  assert.match(
    workflow,
    /REQUEST_FULL_AUDIT: \$\{\{ github\.event_name == 'workflow_dispatch' \}\}/,
  );
  assert.match(workflow, /AUDIT_REQUEST_SOURCE:/);
  assert.match(workflow, /requestFullAudit: \$requestFullAudit/);
  assert.match(workflow, /requestSource: \$requestSource/);
  assert.match(
    workflow,
    /requestSource: "monthly"/,
  );
  assert.match(workflow, /requestSource: "rolling_monthly"/);
  assert.match(prepareRoute, /requestFullAudit must be a boolean/);
  assert.match(
    prepareRoute,
    /requestSource must be manual, monthly, rolling_monthly, or poll/,
  );
  assert.match(
    prepareRoute,
    /requestSource === "manual" && oidcEvent === "workflow_dispatch"[\s\S]*requestSource === "monthly"[\s\S]*requestSource === "rolling_monthly"[\s\S]*oidcEvent === "schedule"/,
  );
  assert.match(prepareRoute, /requestMonthlyContactAudit\(\)/);
  assert.match(prepareRoute, /requestRollingMonthlyContactAudit\(\)/);
  assert.match(prepareRoute, /queued: true/);
  assert.match(
    prepareRoute,
    /prepareContactAudit\(workflowRunId, new Date\(\), \{[\s\S]*requestIfMissing: requestFullAudit/,
  );
  assert.match(workflow, /requested=\$\{requested\}/);
  assert.match(
    workflow,
    /needs\.prepare\.outputs\.requested == 'true' && needs\.prepare\.outputs\.claimable != '0'/
  );
  assert.match(
    workflow,
    /No contact audit request is pending; schedule tick is a no-op/
  );
  assert.match(workflow, /lane_count > 10/);
  assert.match(workflow, /CONTACT_AUDIT_WORKERS: "4"/);
  assert.match(workflow, /npm run contact-audit:agent/);
  assert.doesNotMatch(workflow, /secrets\.CRON_SECRET/);
  assert.doesNotMatch(workflow, /secrets\.CONTACT_AUDIT_AGENT_TOKEN/);
  assert.doesNotMatch(workflow, /CONTACT_AUDIT_AGENT_TOKEN:/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /cancel-in-progress: true/);
  assert.doesNotMatch(workflow, /jq -er '\.resumed \| booleans'/);
  assert.match(
    workflow,
    /if \(\.resumed \| type\) == "boolean"[\s\S]*then \(\.resumed \| tostring\)[\s\S]*else error\("invalid resumed boolean"\)/
  );
  const prepareJob = workflow.slice(
    workflow.indexOf("  prepare:"),
    workflow.indexOf("  audit:")
  );
  assert.doesNotMatch(prepareJob, /actions\/checkout|npm ci|copilot@latest/);
  assert.match(workflow, /Requeue failed contact audit attempt/);
  assert.match(workflow, /\/api\/contact-audit\/attempt/);
});

test("audit agent and broker preserve review-only manager policy", () => {
  assert.match(agent, /review-only audit/);
  assert.match(agent, /Never edit, replace, approve, deactivate/);
  assert.match(agent, /Never propose\s+a booking agent, publicist/);
  assert.match(agent, /Never bypass a login, paywall/);
  assert.match(agent, /submit-result/);
  assert.match(agent, /immutable snapshot of every active contact/);
  assert.match(agent, /every supplied roster entry exactly once/);
  assert.match(agent, /Existing roster contacts must remain separate/);
  assert.match(agent, /`alternatives\[\]\.evidence`[\s\S]*exact proposed[\s\S]*`alternatives\[\]\.email`/);
  assert.match(agent, /Any active email in the roster is management context/);
  assert.match(
    agent,
    /Keep submitted evidence, notes, roster-review notes,[\s\S]*succinct and non-repetitive/,
  );
  assert.match(
    agent,
    /storedForAuditedArtist[\s\S]*stored only for another artist[\s\S]*eligible as a new alternative/,
  );
  assert.match(
    agent,
    /“Genuinely new” means new to this artist, not globally unique/,
  );
  assert.match(
    agent,
    /Every tool invocation must begin directly with `contact-audit-agent-tool`/,
  );
  assert.match(
    agent,
    /Never prefix it with `cd`[\s\S]*temporary files/,
  );
  assert.match(
    agent,
    /Never invoke `validate-result` or `submit-result`[\s\S]*host\s+runner validates and submits/,
  );
  assert.match(
    agent,
    /exact management email published by the[\s\S]*official website[\s\S]*sufficient evidence by itself/,
  );
  assert.match(
    agent,
    /Never use `stale`[\s\S]*official artist\/team source publishes a different management[\s\S]*that is `changed`/,
  );
  assert.match(
    agent,
    /also labeled for press[\s\S]*does not disqualify it[\s\S]*explicitly assigns it to management/,
  );
  assert.match(broker, /contactRoster/);
  assert.match(broker, /rosterReview/);
  assert.doesNotMatch(broker, /contactResearchCandidate/);
  assert.doesNotMatch(
    broker,
    /\/api\/contact-research\/[^"]*\/result/
  );
  assert.match(broker, /\/api\/contact-audit\//);
});

test("contact audit roster migration is normalized, immutable, and legacy-safe", () => {
  assert.match(rosterMigration, /^BEGIN;/);
  assert.match(rosterMigration, /CREATE TABLE "ContactAuditRosterSnapshot"/);
  assert.match(rosterMigration, /CREATE TABLE "ContactAuditRosterEntry"/);
  assert.match(
    rosterMigration,
    /ContactAuditRosterSnapshot_runId_snapshotArtistId_key/
  );
  assert.match(rosterMigration, /ContactAuditJob_roster_link_check/);
  assert.match(rosterMigration, /target must belong to the job artist roster/);
  assert.match(
    migration,
    /ContactAuditJob_artistId_fkey[\s\S]*ON DELETE SET NULL/
  );
  assert.match(
    rosterMigration,
    /NEW\."artistId" IS NULL AND TG_OP = 'INSERT'/
  );
  assert.match(
    rosterMigration,
    /NEW\."artistId" IS NOT NULL AND NEW\."artistId" <> roster_artist_id/
  );
  assert.match(
    rosterMigration,
    /OLD\."artistId" IS NOT NULL[\s\S]*OLD\."artistId" <> roster_artist_id/
  );
  assert.match(
    rosterMigration,
    /Contact audit roster and target links are immutable/
  );
  assert.match(
    rosterMigration,
    /NEW\."snapshotIsFullTeam" IS DISTINCT FROM OLD\."snapshotIsFullTeam"/
  );
  assert.match(rosterMigration, /roster snapshots are immutable/);
  assert.match(rosterMigration, /"rosterReview" IS DISTINCT FROM/);
  assert.doesNotMatch(rosterMigration, /UPDATE "ContactAuditJob"/);
  assert.doesNotMatch(rosterMigration, /DELETE FROM "ContactAudit/);
  assert.match(rosterMigration, /COMMIT;\s*$/);
});

test("roster target integrity preserves artist deletion set-null semantics", () => {
  assert.match(
    migration,
    /ContactAuditJob_artistId_fkey[\s\S]*ON DELETE SET NULL/
  );
  assert.match(
    rosterMigration,
    /IF NEW\."artistId" IS NULL AND TG_OP = 'INSERT' THEN[\s\S]*live artist link/
  );
  assert.match(
    rosterMigration,
    /NEW\."artistId" IS NULL[\s\S]*OLD\."artistId" IS NOT NULL[\s\S]*OLD\."artistId" <> roster_artist_id/
  );
  assert.match(
    rosterMigration,
    /NEW\."artistId" IS NOT NULL AND NEW\."artistId" <> roster_artist_id[\s\S]*target must belong/
  );
  assert.match(
    rosterMigration,
    /NEW\."rosterSnapshotId" IS DISTINCT FROM OLD\."rosterSnapshotId"[\s\S]*NEW\."targetRosterEntryId" IS DISTINCT FROM OLD\."targetRosterEntryId"[\s\S]*links are immutable/
  );
  assert.match(
    rosterMigration,
    /entry\."rosterSnapshotId" = NEW\."rosterSnapshotId"[\s\S]*snapshot\."runId" = NEW\."runId"/
  );
});

test("contact audit migration is explicit and transactional", () => {
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /CREATE TABLE "ContactAuditRun"/);
  assert.match(migration, /CREATE TABLE "ContactAuditJob"/);
  assert.match(migration, /CREATE TABLE "ContactAuditAlternative"/);
  assert.match(migration, /ON DELETE SET NULL/);
  assert.match(migration, /ContactAuditJob_result_consistency_check/);
  assert.match(migration, /COMMIT;\s*$/);
});

test("contact audit decisions have immutable constrained provenance", () => {
  assert.match(resolutionMigration, /^BEGIN;/);
  assert.match(
    resolutionMigration,
    /ContactAuditJob_resolution_consistency_check/
  );
  assert.match(
    resolutionMigration,
    /ContactAuditJob_selectedAlternativeId_fkey/
  );
  assert.match(
    resolutionMigration,
    /Selected contact audit alternative must belong to its job/
  );
  assert.match(
    resolutionMigration,
    /Resolved contact audit decisions and provenance are immutable/
  );
  assert.match(
    resolutionMigration,
    /Resolved contact audit alternatives are immutable/
  );
  assert.match(
    resolutionMigration,
    /Resolved contact audit history cannot be deleted/
  );
  assert.match(
    resolutionMigration,
    /"finding" IS NOT NULL[\s\S]*"verifiedAt" IS NOT NULL[\s\S]*"resolvedAt" IS NOT NULL/
  );
  assert.match(
    resolutionMigration,
    /"resolvedArtistName" IS NOT NULL[\s\S]*char_length\(btrim\("resolvedArtistName"\)\) > 0/
  );
  assert.match(resolutionMigration, /COMMIT;\s*$/);
});

test("contact audit request migration constrains lifecycle and one active request", () => {
  assert.match(requestMigration, /^BEGIN;/);
  assert.match(requestMigration, /CREATE TABLE "ContactAuditRequest"/);
  assert.match(
    requestMigration,
    /"status" IN \('pending', 'running', 'completed', 'failed'\)/
  );
  assert.match(
    requestMigration,
    /CREATE UNIQUE INDEX "ContactAuditRequest_one_active_key"[\s\S]*WHERE "status" IN \('pending', 'running'\)/
  );
  assert.match(requestMigration, /ContactAuditRequest_lifecycle_check/);
  assert.match(
    requestMigration,
    /INSERT INTO "ContactAuditRequest"[\s\S]*FROM "ContactAuditRun" running[\s\S]*WHERE running\."status" = 'running'[\s\S]*ORDER BY running\."createdAt" ASC, running\."id" ASC[\s\S]*LIMIT 1/
  );
  assert.match(requestMigration, /'legacy-' \|\| running\."id"/);
  assert.doesNotMatch(
    requestMigration,
    /UPDATE\s+"ContactAudit(?:Run|Job)"/
  );
  assert.doesNotMatch(requestMigration, /DELETE FROM "ContactAudit(?:Run|Job)"/);
  assert.match(requestMigration, /ContactAuditRequest_transition_guard/);
  assert.match(requestMigration, /run link is immutable/);
  assert.match(requestMigration, /COMMIT;\s*$/);
});

test("monthly audit requests are durable, queued, and idempotent", () => {
  assert.match(monthlyRequestMigration, /^BEGIN;/);
  assert.match(
    monthlyRequestMigration,
    /ADD COLUMN "requestKey" TEXT/,
  );
  assert.match(
    monthlyRequestMigration,
    /ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual'/,
  );
  assert.match(
    monthlyRequestMigration,
    /DROP INDEX "ContactAuditRequest_one_active_key"/,
  );
  assert.match(
    monthlyRequestMigration,
    /ContactAuditRequest_one_running_key[\s\S]*WHERE "status" = 'running'/,
  );
  assert.match(
    monthlyRequestMigration,
    /ContactAuditRequest_requestKey_key/,
  );
  assert.match(
    monthlyRequestMigration,
    /Contact audit request identity is immutable/,
  );
  assert.match(monthlyRequestMigration, /COMMIT;\s*$/);
  assert.match(rollingMonthlyMigration, /^BEGIN;/);
  assert.match(
    rollingMonthlyMigration,
    /CHECK \("source" IN \('manual', 'monthly', 'rolling_monthly', 'legacy'\)\)/,
  );
  assert.match(rollingMonthlyMigration, /COMMIT;\s*$/);
});
