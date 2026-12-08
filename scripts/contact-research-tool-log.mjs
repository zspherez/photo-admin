export function toolStartLabel(event) {
  return (
    event?.data?.arguments?.description ??
    event?.data?.arguments?.command ??
    event?.data?.toolName ??
    "tool"
  );
}

export function formatToolFailure(event, startedTools, agentTool) {
  const toolCallId = event?.data?.toolCallId;
  const started =
    typeof toolCallId === "string" ? startedTools.get(toolCallId) : null;
  const label =
    started?.label ?? event?.data?.toolName ?? "unidentified tool";
  const error = event?.data?.error;
  const denied =
    error?.code === "denied" ||
    event?.data?.toolTelemetry?.properties?.shell_error_category ===
      "permission_denied";
  const prefix = denied ? "Tool denied" : "Tool failed";
  const detail =
    typeof error?.message === "string" && error.message.trim()
      ? ` — ${error.message.trim()}`
      : "";
  let commandShape = "";
  if (denied && agentTool) {
    const [executable, operation] =
      typeof started?.command === "string"
        ? started.command.trimStart().split(/\s+/, 3)
        : [];
    const form =
      executable === agentTool
        ? "direct"
        : executable === `./scripts/${agentTool}`
          ? "relative"
          : executable?.endsWith(`/scripts/${agentTool}`)
            ? "absolute"
            : executable
              ? "other"
              : "missing";
    const action = /^(validate-result|submit-[a-z-]+)$/.test(operation)
      ? operation
      : "other";
    commandShape = ` [broker command: ${form}/${action}]`;
  }
  return `${prefix}: ${label}${detail}${commandShape}`;
}
