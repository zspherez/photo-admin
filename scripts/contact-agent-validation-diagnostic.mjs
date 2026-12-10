import { z } from "zod";

const fields = new Set([
  "jobId",
  "claimToken",
  "finding",
  "sourceUrls",
  "evidence",
  "confidence",
  "notes",
  "alternatives",
  "rosterReview",
  "rosterEntryId",
  "assessment",
  "email",
  "name",
  "role",
  "candidates",
  "reviewedEmails",
  "directOutreach",
  "officialSource",
  "personName",
  "classification",
  "ruleVersion",
  "ruleText",
  "action",
  "payload",
]);

export function validationDiagnostic(error) {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const path =
      issue.path
        .filter((part) => typeof part === "string" && fields.has(part))
        .join(".") || "root";
    return `schema.${path}.${issue.code}`;
  }
  if (error instanceof SyntaxError) return "json_syntax";
  if (error.message.startsWith("rosterReview must include")) {
    return "roster_review_mismatch";
  }
  if (error.message.startsWith("reviewedEmails contains duplicate")) {
    return "reviewed_email_duplicate";
  }
  if (error.message.startsWith("Candidate email(s) missing from")) {
    return "candidate_unreviewed";
  }
  if (error.message.startsWith("Excluded non-manager email(s)")) {
    return "excluded_candidate";
  }
  if (error.message.startsWith("Candidate submission omitted named manager")) {
    return "named_manager_omitted";
  }
  if (error.message.includes("first candidate must be a named manager")) {
    return "named_manager_order";
  }
  if (error.message.startsWith("Named manager candidate")) {
    return "named_manager_missing_name";
  }
  if (error.message.includes("synthetic test or placeholder")) {
    return "synthetic_text";
  }
  if (error.message.includes("must be substantive")) {
    return "short_evidence";
  }
  if (error.message.includes("must include the exact candidate email")) {
    return "alternative_evidence_identity";
  }
  if (
    error.message.includes("URL") ||
    error.message.endsWith(" is invalid")
  ) {
    return "invalid_source_url";
  }
  return "payload_policy";
}
