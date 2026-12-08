import { spawnSync } from "node:child_process";

const researchActions = new Set([
  "submit-candidates",
  "submit-direct-outreach",
  "submit-exhausted",
  "submit-skipped",
]);

export function submitAgentResult(agentTool, message, env = process.env) {
  const allowedActions =
    agentTool === "contact-research-agent-tool"
      ? researchActions
      : agentTool === "contact-audit-agent-tool"
        ? new Set(["submit-result"])
        : null;
  if (!allowedActions) throw new Error("Unsupported host submission agent");
  if (!message || Buffer.byteLength(message) > 90_000) {
    throw new Error("Agent did not return a bounded final result");
  }

  let result;
  try {
    result = JSON.parse(message);
  } catch {
    throw new Error("Agent final result is not JSON");
  }
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !allowedActions.has(result.action) ||
    !result.payload ||
    typeof result.payload !== "object" ||
    Array.isArray(result.payload) ||
    Object.keys(result).some((key) => key !== "action" && key !== "payload")
  ) {
    throw new Error("Agent final result has an invalid action or payload");
  }

  const payload = JSON.stringify(result.payload);
  const validationArguments =
    agentTool === "contact-audit-agent-tool"
      ? ["validate-result", payload]
      : ["validate-result", result.action, payload];
  for (const [phase, args] of [
    ["validation", validationArguments],
    ["submission", [result.action, payload]],
  ]) {
    const execution = spawnSync(agentTool, args, {
      env,
      encoding: "utf8",
      timeout: 135_000,
      maxBuffer: 2_000_000,
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (execution.error || execution.status !== 0) {
      const status = execution.stderr?.match(/tool returned (\d{3}):/)?.[1];
      throw new Error(
        `Host ${phase} failed${status ? ` (broker ${status})` : ` (exit ${execution.status ?? "unknown"})`}${execution.error ? `: ${execution.error.message}` : ""}`
      );
    }
  }
  return result.action;
}
