import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { submitAgentResult } from "./contact-agent-host-submission.mjs";

test("host validates before submitting research and audit results", () => {
  const directory = mkdtempSync(join(tmpdir(), "contact-host-submission-"));
  try {
    const callsFile = join(directory, "calls.jsonl");
    for (const tool of [
      "contact-research-agent-tool",
      "contact-audit-agent-tool",
    ]) {
      const executable = join(directory, tool);
      writeFileSync(
        executable,
        `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.TEST_CALLS_FILE, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.TEST_REJECT_VALIDATION === "1" && process.argv[2] === "validate-result") {
  console.error('tool returned 400: {"diagnostic":"roster_review_mismatch","error":"invalid result"}');
  process.exit(1);
}
`
      );
      chmodSync(executable, 0o755);
    }
    const env = {
      ...process.env,
      PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
      TEST_CALLS_FILE: callsFile,
    };
    const payload = { jobId: "job", claimToken: "private-token", notes: "Real evidence" };
    assert.equal(
      submitAgentResult(
        "contact-research-agent-tool",
        JSON.stringify({ action: "submit-exhausted", payload }),
        env
      ),
      "submit-exhausted"
    );
    assert.equal(
      submitAgentResult(
        "contact-audit-agent-tool",
        JSON.stringify({ action: "submit-result", payload }),
        env
      ),
      "submit-result"
    );
    const calls = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(calls, [
      ["validate-result", "submit-exhausted", JSON.stringify(payload)],
      ["submit-exhausted", JSON.stringify(payload)],
      ["validate-result", JSON.stringify(payload)],
      ["submit-result", JSON.stringify(payload)],
    ]);

    assert.throws(
      () =>
        submitAgentResult(
          "contact-audit-agent-tool",
          JSON.stringify({ action: "submit-result", payload }),
          { ...env, TEST_REJECT_VALIDATION: "1" }
        ),
      /Host validation failed \(broker 400, roster_review_mismatch\)/
    );
    assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 5);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("host rejects invalid final results without invoking a tool", () => {
  assert.throws(
    () => submitAgentResult("contact-audit-agent-tool", "not JSON"),
    /not JSON/
  );
  assert.throws(
    () =>
      submitAgentResult(
        "contact-research-agent-tool",
        JSON.stringify({ action: "search", payload: {} })
      ),
    /invalid action or payload/
  );
  assert.throws(
    () =>
      submitAgentResult(
        "contact-research-agent-tool",
        JSON.stringify({ action: "submit-skipped", payload: {}, extra: true })
      ),
    /invalid action or payload/
  );
});

test("agent-side broker tools refuse writes reserved for the host", () => {
  for (const [tool, action] of [
    ["contact-research-agent-tool.mjs", "submit-exhausted"],
    ["contact-audit-agent-tool.mjs", "submit-result"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [new URL(`./${tool}`, import.meta.url).pathname, action, "{}"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CONTACT_AGENT_TOOL_READ_ONLY: "1",
          CONTACT_RESEARCH_BROKER_SOCKET: "/tmp/nonexistent.sock",
          CONTACT_RESEARCH_AGENT_SESSION: "test",
          CONTACT_AUDIT_BROKER_SOCKET: "/tmp/nonexistent.sock",
          CONTACT_AUDIT_AGENT_SESSION: "test",
        },
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /host runner handles validation and submission/);
  }
});
