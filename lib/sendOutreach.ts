import { createHash, randomUUID } from "node:crypto";
import { Prisma, type EmailTemplatePurpose } from "@prisma/client";
import { db } from "@/lib/db";
import {
  festivalLeadTimeError,
  festivalLeadTimeExclusion,
} from "@/lib/festivalEligibility";
import {
  applyTemplate,
  buildVarsForShow,
  ensureFestivalMultiArtistTemplate,
  ensureFollowUpTemplateForShow,
  ensureOriginalTemplateForShow,
  followUpTemplateContentForShow,
  followUpTemplatePurposeForShow,
  normalizeLegacyRateTemplateHtml,
  normalizeLegacyOutreachSnapshot,
  normalizeLegacyRateTemplateVariable,
  originalTemplatePurposeForShow,
} from "@/lib/template";
import {
  appendEmailUtmToHtml,
  renderTrackedEmailHtml,
} from "@/lib/emailUtm";
import { readEmailUtmSettingsSnapshot } from "@/lib/generalSettings";
import { readFestivalShowTemplate } from "@/lib/festivalShowTemplate";
import {
  RESEND_CONFIGURATION_ERROR,
  acquireResendProviderMessageLocks,
  buildResendDeliveryPolicy,
  canRetryResendRequest,
  compareResendRequestBatchToPolicy,
  duplicateProviderMessageIdConflict,
  getResendConfigurationError,
  getResendCredentialScope,
  getResendDeliverySettingsSnapshot,
  getResendSubmissionCredential,
  hashAttachmentContent,
  hashResendRequestBatchSnapshot,
  hashResendRequestSnapshot,
  hasAcceptedProviderMessageId,
  hasAcceptedProviderRequestResult,
  isNonemptyProviderMessageId,
  isProviderMessageIdConflictError,
  nonemptyProviderMessageIds,
  normalizeEmails,
  parseResendRequestBatchSnapshot,
  parseResendRequestResultSnapshot,
  prepareResendRequestBatch,
  providerMessageIdsAreComplete,
  sendPreparedEmailBatchViaResend,
  mergeResendRequestResults,
  summarizeResendRequestResults,
  type ResendAttachmentBlob,
  type ResendDeliveryPolicy,
  type ResendFailureDisposition,
  type ResendPreparationDisposition,
  type ResendRequestSnapshot,
  type ResendRequestBatchSnapshot,
  type ResendSubmissionCredential,
} from "@/lib/resend";
import {
  canRefreshSentMailboxTargetBeforeSubmission,
  ensureOutreachSentMailCopiesQueued,
} from "@/lib/sentMailCopy";
import { acquireOutreachRecipientPolicyLocks } from "@/lib/outreachPolicyLocks";
import {
  customizeRecipientIdentity,
  customizeRecipientIdentityError,
  followUpRecipientIdentityError,
  type CustomizeRecipientIdentity,
} from "@/lib/customizeRecipients";
import {
  CANCELLABLE_OUTREACH_STATUSES,
  isCancellableOutreachStatus,
} from "@/lib/outreachStatus";
import {
  isCustomEmailDispatchWindow,
  isStaleOutreachClaim,
  OUTREACH_CLAIM_TIMEOUT_MS,
  OUTREACH_PROVIDER_TRANSACTION_TIMEOUT_MS,
} from "@/lib/schedule";
import { artistDisplayName } from "@/lib/artistDisplayName";
import {
  requireActionableTrajectoryRecommendationInTransaction,
  runAfterActionableTrajectoryValidation,
  trajectoryActionTargetMismatch,
  type TrajectoryActionContext,
} from "@/lib/trajectoryActiveRun";
import { trajectoryActionErrorMessage } from "@/lib/trajectoryActionError";
import {
  DEFAULT_RECIPIENT_DELIVERY_MODE,
  isRecipientDeliveryMode,
  recipientDeliveryLayout,
  type RecipientDeliveryMode,
} from "@/lib/recipientDelivery";
import { sleep } from "@/lib/integrationUtils";

export { OUTREACH_PROVIDER_TRANSACTION_TIMEOUT_MS } from "@/lib/schedule";

const OUTREACH_TRANSACTION_ATTEMPTS = 4;
const OUTREACH_TRANSACTION_MAX_WAIT_MS = 1_000;
const OUTREACH_TRANSACTION_TIMEOUT_MS = 3_000;

export function outreachTransactionRetryDelayMs(
  failedAttempt: number,
  jitter: number,
): number {
  const boundedAttempt = Math.max(0, Math.min(failedAttempt, 3));
  const boundedJitter = Math.max(0, Math.min(jitter, 1));
  return (
    Math.min(25 * 2 ** boundedAttempt, 800) +
    Math.floor(boundedJitter * 75)
  );
}

export function followUpRecipientsForSnapshot(
  coveredArtistIds: readonly string[],
  contacts: readonly {
    artistId: string;
    email: string | null;
    state: "active" | "quarantined";
  }[],
  partition: { festivalRecipientPartition: boolean; recipientEmails: readonly string[] },
): string[] {
  const shared = currentFollowUpRecipientEmails(coveredArtistIds, contacts);
  if (!partition.festivalRecipientPartition) return shared;
  const initialRecipient = normalizeEmails([...partition.recipientEmails]);
  return initialRecipient.length === 1 && shared.includes(initialRecipient[0])
    ? initialRecipient
    : [];
}

export function partitionedBounceResendError(input: {
  kind: OutreachKindValue;
  originalContactId: string | null;
  replacementContactId: string;
  recipientEmails: readonly string[];
  replacementEmail: string | null;
  coveredArtistIds: readonly string[];
  activeContacts: readonly { artistId: string; email: string | null }[];
  parentRecipientEmails?: readonly string[];
}): string | null {
  const snapshot = normalizeEmails([...input.recipientEmails]);
  if (snapshot.length !== 1) {
    return "Partitioned resend requires exactly one verified original recipient";
  }
  if (input.originalContactId !== input.replacementContactId ||
      input.replacementEmail !== snapshot[0]) {
    return "Partitioned resend currently supports only the original contact and address. Corrected addresses require a separate reviewed migration of immutable recipient and artist coverage.";
  }
  if (input.kind === "follow_up" &&
      (!input.parentRecipientEmails ||
        !sameEmails([...input.parentRecipientEmails], [...input.recipientEmails]))) {
    return "Follow-up recipient differs from its original outreach";
  }
  if (!input.coveredArtistIds.every((artistId) =>
    input.activeContacts.some((contact) =>
      contact.artistId === artistId &&
      normalizeEmails([contact.email ?? ""]).includes(snapshot[0]),
    ))) {
    return "Original recipient is no longer active for every covered artist";
  }
  return null;
}

export interface SendOutreachInput {
  showId: string;
  contactId: string;
  subjectOverride?: string;
  htmlOverride?: string;
  singleRecipient?: boolean;
  allContacts?: boolean;
  expectedRecipientIdentity?: CustomizeRecipientIdentity;
  trajectoryContext?: TrajectoryActionContext;
  festivalCoveredArtistIds?: string[];
  festivalAllContacts?: boolean;
  festivalRecipientPartition?: boolean;
  recipientDeliveryMode?: RecipientDeliveryMode;
  expectedRecipientEmails?: readonly string[];
}

export interface FollowUpContentOverrides {
  subjectOverride?: string;
  htmlOverride?: string;
  recipientDeliveryMode?: RecipientDeliveryMode;
  expectedRecipientEmails?: readonly string[];
  expectedCoveredArtistIds?: readonly string[];
}

export type OutreachKindValue = "original" | "follow_up";

export interface SendOutreachOutput {
  ok: boolean;
  outreachId?: string;
  error?: string;
  trajectoryError?: boolean;
  scheduled?: boolean;
  scheduledFor?: Date;
  skipped?: boolean;
  retryScheduled?: boolean;
  nextAttemptAt?: Date;
  warnings?: string[];
}

export function scheduledOutreachDispatchResult(
  result: SendOutreachOutput,
): SendOutreachOutput {
  if (!result.ok && result.error === MANUAL_REVIEW_SNAPSHOT) {
    return { ...result, skipped: true };
  }
  return result;
}

export interface FollowUpParentOutreachProof {
  id: string;
  kind: OutreachKindValue;
  parentOutreachId: string | null;
  idempotencyKey: string;
  providerMessageId: string | null;
  providerMessageIds?: string[];
}

export interface FollowUpParentAttemptProof {
  outreachId: string;
  status: string;
  idempotencyKey: string;
  testSend: boolean | null;
  providerMessageId: string | null;
  providerMessageIds?: string[];
  acceptedAt: Date | null;
}

export function isConclusiveRealOutreachAcceptance(
  outreach: Pick<
    FollowUpParentOutreachProof,
    "id" | "idempotencyKey" | "providerMessageId" | "providerMessageIds"
  >,
  attempt: FollowUpParentAttemptProof | null | undefined,
): boolean {
  return (
    !!attempt &&
    attempt.outreachId === outreach.id &&
    attempt.idempotencyKey === outreach.idempotencyKey &&
    attempt.testSend === false &&
    isNonemptyProviderMessageId(outreach.providerMessageId) &&
    isNonemptyProviderMessageId(attempt.providerMessageId) &&
    outreach.providerMessageId === attempt.providerMessageId &&
    sameOrderedStrings(
      outreach.providerMessageIds ?? [],
      attempt.providerMessageIds ?? [],
    ) &&
    attempt.acceptedAt !== null &&
    ["accepted", "delivery_failed"].includes(attempt.status)
  );
}

export function followUpParentBlockingReason(
  parent: FollowUpParentOutreachProof | null | undefined,
  attempt: FollowUpParentAttemptProof | null | undefined,
): string | null {
  if (!parent) return "Original outreach not found";
  if (parent.kind !== "original" || parent.parentOutreachId !== null) {
    return "Follow-ups can only be sent from an original outreach";
  }
  if (!attempt) {
    return "Original outreach has no matching immutable provider attempt";
  }
  if (
    attempt.outreachId !== parent.id ||
    attempt.idempotencyKey !== parent.idempotencyKey
  ) {
    return "Original outreach current provider attempt does not match";
  }
  if (attempt.testSend !== false) {
    return attempt.testSend === true
      ? "Test sends do not qualify for follow-up"
      : "Original outreach has no verified real/test classification";
  }
  if (
    !isNonemptyProviderMessageId(parent.providerMessageId) ||
    !isNonemptyProviderMessageId(attempt.providerMessageId) ||
    parent.providerMessageId !== attempt.providerMessageId
  ) {
    return "Original outreach has no matching provider acceptance";
  }
  if (
    !sameOrderedStrings(
      parent.providerMessageIds ?? [],
      attempt.providerMessageIds ?? [],
    )
  ) {
    return "Original outreach provider message set does not match";
  }
  if (!attempt.acceptedAt) {
    return "Original outreach provider acceptance is not conclusive";
  }
  if (!["accepted", "delivery_failed"].includes(attempt.status)) {
    return "Original outreach provider attempt is not conclusively accepted";
  }
  if (!isConclusiveRealOutreachAcceptance(parent, attempt)) {
    return "Original outreach provider acceptance is not conclusive";
  }
  return null;
}

export interface FollowUpEligibility {
  parentOutreachId: string;
  contactId?: string;
  eligible: boolean;
  state: "eligible" | "pending" | "sent" | "blocked";
  mode: "new" | "retry" | null;
  reason: string | null;
  recipients: string[];
  fullTeamSend: boolean;
  recipientDeliveryMode?: RecipientDeliveryMode;
  primaryRecipientEmail?: string | null;
  toRecipients?: string[];
  ccRecipients?: string[];
  providerLayouts?: Array<{ to: string[]; cc: string[] }>;
  testSend?: boolean;
  followUpOutreachId?: string;
  followUpStatus?: string;
  nextAttemptAt?: Date;
}

export function resolveFollowUpRecipientDeliveryMode(
  eligibility: Pick<FollowUpEligibility, "mode" | "recipientDeliveryMode">,
  override?: RecipientDeliveryMode,
):
  | { ok: true; recipientDeliveryMode: RecipientDeliveryMode }
  | { ok: false; error: string } {
  if (
    override === "legacy_multi_to" &&
    !(
      eligibility.mode === "retry" &&
      eligibility.recipientDeliveryMode === "legacy_multi_to"
    )
  ) {
    return {
      ok: false,
      error:
        "Legacy multi-recipient delivery is allowed only for the current immutable retry",
    };
  }
  if (
    eligibility.mode === "retry" &&
    override &&
    override !== eligibility.recipientDeliveryMode
  ) {
    return {
      ok: false,
      error: "Immutable follow-up retry delivery mode changed during preparation",
    };
  }
  return {
    ok: true,
    recipientDeliveryMode:
      override ??
      (eligibility.mode === "new" &&
      eligibility.recipientDeliveryMode === "cc_thread"
        ? "to_thread"
        : eligibility.recipientDeliveryMode) ??
      DEFAULT_RECIPIENT_DELIVERY_MODE,
  };
}

interface PreparedOutreach {
  kind: OutreachKindValue;
  parentOutreachId: string | null;
  trajectoryRecommendationId: string | null;
  trajectoryContext: TrajectoryActionContext | null;
  showId: string;
  artistId: string;
  contactId: string;
  templateId: string;
  templatePurpose: EmailTemplatePurpose;
  recipients: string[];
  recipientDeliveryMode: RecipientDeliveryMode;
  primaryRecipientEmail: string | null;
  fullTeamSend: boolean;
  festivalAllContactsSend: boolean;
  festivalRecipientPartition: boolean;
  subject: string;
  html: string;
  expectedRecipientIdentity: CustomizeRecipientIdentity | null;
  coveredArtistIds: string[];
  reviewedBounce?: { outreachId: string; idempotencyKey: string };
}

async function reviewedBounceGuard(
  tx: Prisma.TransactionClient,
  prep: PreparedOutreach,
): Promise<string | null> {
  if (!prep.reviewedBounce) return null;
  const row = await tx.outreach.findUnique({
    where: { id: prep.reviewedBounce.outreachId },
    select: {
      id: true, idempotencyKey: true, status: true, error: true, kind: true,
      contactId: true, showId: true, parentOutreachId: true,
      festivalRecipientPartition: true, recipientEmails: true,
      coveredArtists: { select: { artistId: true } },
    },
  });
  if (!row || row.idempotencyKey !== prep.reviewedBounce.idempotencyKey ||
      row.status !== "cancelled" ||
      row.error !== "Operator reviewed bounced outreach for resend" ||
      row.kind !== prep.kind || row.showId !== prep.showId ||
      row.parentOutreachId !== prep.parentOutreachId ||
      !row.festivalRecipientPartition || row.contactId !== prep.contactId ||
      !sameEmails(row.recipientEmails, prep.recipients) ||
      !sameOrderedStrings(
        (row.coveredArtists.length ? row.coveredArtists.map((covered) => covered.artistId) : [prep.artistId]).sort(),
        [...prep.coveredArtistIds].sort(),
      )) {
    return "Reviewed partitioned resend changed. Refresh the review before sending.";
  }

  return null;
}

export function attemptedOutreachScopeError(
  existing: {
    festivalRecipientPartition: boolean;
    recipientEmails: readonly string[];
    coveredArtistIds: readonly string[];
    recipientDeliveryMode: string;
    primaryRecipientEmail: string | null;
  },
  prepared: {
    festivalRecipientPartition: boolean;
    recipients: readonly string[];
    coveredArtistIds: readonly string[];
    recipientDeliveryMode: RecipientDeliveryMode;
    primaryRecipientEmail: string | null;
  },
  hasHistoricalProviderAttempt: boolean,
): string | null {
  if (!hasHistoricalProviderAttempt) return null;
  if (!existing.festivalRecipientPartition && !prepared.festivalRecipientPartition) {
    return null;
  }
  return existing.festivalRecipientPartition === prepared.festivalRecipientPartition &&
    existing.recipientDeliveryMode === prepared.recipientDeliveryMode &&
    existing.primaryRecipientEmail === prepared.primaryRecipientEmail &&
    sameEmails([...existing.recipientEmails], [...prepared.recipients]) &&
    sameOrderedStrings(
      [...existing.coveredArtistIds].sort(),
      [...prepared.coveredArtistIds].sort(),
    )
    ? null
    : "Existing attempted outreach has immutable recipient coverage and delivery mode";
}

async function existingAttemptedScopeError(
  tx: Prisma.TransactionClient,
  existing: {
    id: string; artistId: string; festivalRecipientPartition: boolean;
    recipientEmails: string[]; recipientDeliveryMode: string;
    primaryRecipientEmail: string | null;
  },
  prep: PreparedOutreach,
): Promise<string | null> {
  const attempts = await tx.outreachSendAttempt.findMany({
    where: { outreachId: existing.id },
    select: {
      attemptCount: true, firstAttemptAt: true, providerMessageId: true,
      providerMessageIds: true,
    },
  });
  const historical = attempts.some((attempt) =>
    attempt.attemptCount > 0 || attempt.firstAttemptAt !== null ||
    isNonemptyProviderMessageId(attempt.providerMessageId) ||
    hasAcceptedProviderMessageId(attempt.providerMessageIds),
  );
  if (!historical) return null;
  const covered = await tx.outreachCoveredArtist.findMany({
    where: { outreachId: existing.id },
    select: { artistId: true },
  });
  return attemptedOutreachScopeError({
    festivalRecipientPartition: existing.festivalRecipientPartition,
    recipientEmails: existing.recipientEmails,
    recipientDeliveryMode: existing.recipientDeliveryMode,
    primaryRecipientEmail: existing.primaryRecipientEmail,
    coveredArtistIds: covered.length ? covered.map((row) => row.artistId) : [existing.artistId],
  }, prep, historical);
}

export function resolveTrajectoryRecommendationAttribution(
  explicitRecommendationId: string | null,
  inheritedRecommendationId: string | null,
  existingRecommendationId: string | null = null,
): string | null {
  return (
    explicitRecommendationId ??
    existingRecommendationId ??
    inheritedRecommendationId
  );
}

function trajectoryAttributionData(
  outreach: Pick<
    PreparedOutreach,
    "trajectoryRecommendationId" | "trajectoryContext"
  >,
  existingRecommendationId: string | null = null,
): { trajectoryRecommendationId?: string } {
  const recommendationId = resolveTrajectoryRecommendationAttribution(
    outreach.trajectoryContext?.recommendationId ?? null,
    outreach.trajectoryRecommendationId,
    existingRecommendationId,
  );
  return recommendationId
    ? { trajectoryRecommendationId: recommendationId }
    : {};
}

interface StoredExpectedRecipientIdentity {
  expectedRecipientContactId: string | null;
  expectedRecipientArtistId: string | null;
  expectedRecipientEmail: string | null;
  expectedRecipientUpdatedAt: Date | null;
}

function expectedRecipientIdentityData(
  identity: CustomizeRecipientIdentity | null,
): StoredExpectedRecipientIdentity {
  return {
    expectedRecipientContactId: identity?.contactId ?? null,
    expectedRecipientArtistId: identity?.artistId ?? null,
    expectedRecipientEmail: identity?.normalizedEmail ?? null,
    expectedRecipientUpdatedAt: identity
      ? new Date(identity.updatedAt)
      : null,
  };
}

function storedExpectedRecipientIdentity(
  row: StoredExpectedRecipientIdentity,
): CustomizeRecipientIdentity | null {
  const values = [
    row.expectedRecipientContactId,
    row.expectedRecipientArtistId,
    row.expectedRecipientEmail,
    row.expectedRecipientUpdatedAt,
  ];
  if (values.every((value) => value === null)) return null;
  if (values.some((value) => value === null)) {
    throw new Error("Stored Customize recipient identity is incomplete");
  }
  return {
    contactId: row.expectedRecipientContactId!,
    artistId: row.expectedRecipientArtistId!,
    normalizedEmail: row.expectedRecipientEmail!,
    updatedAt: row.expectedRecipientUpdatedAt!.toISOString(),
  };
}

function sameExpectedRecipientIdentity(
  row: StoredExpectedRecipientIdentity,
  identity: CustomizeRecipientIdentity | null,
): boolean {
  const stored = storedExpectedRecipientIdentity(row);
  if (!stored || !identity) return stored === identity;
  return (
    stored.contactId === identity.contactId &&
    stored.artistId === identity.artistId &&
    stored.normalizedEmail === identity.normalizedEmail &&
    stored.updatedAt === identity.updatedAt
  );
}

interface StoredAttempt {
  id: string;
  outreachId: string;
  status: string;
  idempotencyKey: string;
  providerRequest: Prisma.JsonValue | null;
  requestHash: string | null;
  testSend: boolean | null;
  sentMailboxCopyRequested: boolean | null;
  sentMailboxTargetScope: string | null;
  sentMailboxCopyConfigurationError: string | null;
  providerCredentialScope: string | null;
  providerMessageId: string | null;
  providerMessageIds?: string[];
  providerRequestResults?: Prisma.JsonValue | null;
  firstAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
  failureDisposition: string | null;
  nextAttemptAt: Date | null;
  acceptedAt: Date | null;
  error: string | null;
  deliveredAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
}

export interface OutreachAttemptRecoveryState {
  status: string;
  error: string | null;
  failureDisposition: string | null;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
}

export interface OutreachClaimRecoveryState {
  status: string;
  error: string | null;
  scheduledFor: Date | null;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
}

interface ClaimedOutreach {
  id: string;
  kind: OutreachKindValue;
  parentOutreachId: string | null;
  showId: string;
  artistId: string;
  contactId: string | null;
  claimToken: string;
  finalSubject: string;
  finalHtml: string;
  recipientEmails: string[];
  recipientSnapshotState: string;
  recipientDeliveryMode?: string;
  primaryRecipientEmail?: string | null;
  fullTeamSend: boolean;
  festivalAllContactsSend?: boolean;
  festivalRecipientPartition: boolean;
  idempotencyKey: string;
  providerMessageId: string | null;
  sentAt: Date | null;
  attemptCount: number;
  attempt: StoredAttempt | null;
  automaticRetry: boolean;
  preparationRetryCount: number;
  claimRecovery: OutreachClaimRecoveryState;
  expectedRecipientIdentity: CustomizeRecipientIdentity | null;
  contact: {
    id: string;
    artistId: string;
    email: string | null;
    state: "active" | "quarantined";
    isFullTeam?: boolean;
  } | null;
}

type CompletedResult = { kind: "complete"; result: SendOutreachOutput };

type ClaimResult =
  | { kind: "claimed"; outreach: ClaimedOutreach }
  | CompletedResult;

type AttemptResult =
  | {
      kind: "ready";
      outreach: ClaimedOutreach;
      attempt: StoredAttempt;
      warnings: string[];
    }
  | CompletedResult;

type SendingClaimResult =
  | {
      kind: "ready";
      attempt: StoredAttempt;
      configurationRecovery: OutreachAttemptRecoveryState;
    }
  | CompletedResult;

type StartedAttempt =
  | {
      kind: "ready";
      requestBatch: ResendRequestBatchSnapshot;
      requestHash: string;
      testSend: boolean;
      attachmentBlobs: ResendAttachmentBlob[];
      result: Awaited<ReturnType<typeof sendPreparedEmailBatchViaResend>>;
    }
  | CompletedResult;

const MANUAL_REVIEW_EXPIRED =
  "Resend idempotency retention expired; do not retry this immutable request without manual review";
const MANUAL_REVIEW_LEGACY =
  "Provider attempt has no immutable request snapshot; review manually before sending again";
const MANUAL_REVIEW_UNCERTAIN =
  "Provider acceptance is uncertain; review the provider state before sending again";
const MANUAL_REVIEW_IN_FLIGHT =
  "Resend reports this idempotency key is still processing; reconcile provider or webhook state before replacing the immutable request";
const MANUAL_REVIEW_IN_FLIGHT_EXPIRED =
  "Resend idempotency retention expired while provider acceptance remained unresolved; reconcile provider or webhook state before replacing the immutable request";
const MANUAL_REVIEW_SNAPSHOT =
  "Current active contact membership, recipient addresses, or suppressions conflict with the verified outreach snapshot; review manually";
const MANUAL_REVIEW_LEGACY_RATE_SNAPSHOT =
  "Scheduled outreach contains legacy rate/custom-price content that could not be normalized safely; review manually before sending";
const MANUAL_REVIEW_LEGACY_RATE_ATTEMPT =
  "Immutable provider request contains legacy rate/custom-price content; review manually and do not resend this request";
const MANUAL_REVIEW_CREDENTIAL_SCOPE_MISSING =
  "Provider attempt has no provable Resend credential scope; reconcile provider or webhook state before retrying";
const MANUAL_REVIEW_CREDENTIAL_SCOPE_CHANGED =
  "Resend credential scope changed; do not retry this immutable request in a different provider idempotency namespace";
const TERMINAL_PERMANENT_FAILURE =
  "The immutable provider request failed permanently and cannot be retried";
export const LEGACY_AMBIGUOUS_BOUNCE_QUARANTINE_ERROR =
  "Legacy failed bounce may have been a test send; provider events are quarantined and real outreach may replace it";
export const DEFINITIVELY_UNSENT_CANCELLATION_ERROR =
  "Cancelled only after the provider request was proven unsent";

export const OUTREACH_MAX_SEND_ATTEMPTS = 5;
export const OUTREACH_RETRY_BASE_DELAY_MS = 60 * 1000;
export const OUTREACH_RETRY_MAX_DELAY_MS = 30 * 60 * 1000;

export type LegacyScheduledSnapshotProtection =
  | { kind: "unchanged" }
  | { kind: "normalize"; subject: string; html: string }
  | { kind: "block"; error: string };

export interface LegacyScheduledSnapshotProtectionInput {
  status: string;
  finalSubject: string;
  finalHtml: string;
  trustedTemplate?: {
    templateId: string;
    subject: string;
    html: string;
  } | null;
  immutableRequest?: { subject: string; html: string } | null;
}

export function schedulingTimeTemplateProvenance(
  outreachCreatedAt: Date,
  template: {
    id: string;
    subject: string;
    htmlBody: string;
    updatedAt: Date;
  } | null,
): { templateId: string; subject: string; html: string } | null {
  // Template contents are only scheduling-time evidence if the row has not
  // changed since this immutable outreach snapshot was created.
  if (!template || template.updatedAt >= outreachCreatedAt) return null;
  return {
    templateId: template.id,
    subject: template.subject,
    html: template.htmlBody,
  };
}

export function protectLegacyScheduledSnapshot(
  input: LegacyScheduledSnapshotProtectionInput,
): LegacyScheduledSnapshotProtection {
  if (
    input.status !== "scheduled" &&
    input.status !== "retry_scheduled" &&
    input.status !== "queued"
  ) {
    return { kind: "unchanged" };
  }

  const snapshot = normalizeLegacyOutreachSnapshot({
    subject: input.finalSubject,
    html: input.finalHtml,
    trustedTemplateSubject: input.trustedTemplate?.subject,
    trustedTemplateHtml: input.trustedTemplate?.html,
  });

  if (input.immutableRequest) {
    const request = normalizeLegacyOutreachSnapshot({
      subject: input.immutableRequest.subject,
      html: input.immutableRequest.html,
      trustedTemplateSubject: input.trustedTemplate?.subject,
      trustedTemplateHtml: input.trustedTemplate?.html,
    });
    return snapshot.outcome !== "safe_unchanged" ||
      request.outcome !== "safe_unchanged"
      ? { kind: "block", error: MANUAL_REVIEW_LEGACY_RATE_ATTEMPT }
      : { kind: "unchanged" };
  }

  if (snapshot.outcome === "safe_unchanged") return { kind: "unchanged" };
  if (snapshot.outcome === "requires_manual_review") {
    return { kind: "block", error: MANUAL_REVIEW_LEGACY_RATE_SNAPSHOT };
  }
  return {
    kind: "normalize",
    subject: snapshot.subject,
    html: snapshot.html,
  };
}

export function getOutreachRetryDelayMs(completedAttempts: number): number {
  const exponent = Math.max(0, completedAttempts - 1);
  return Math.min(
    OUTREACH_RETRY_BASE_DELAY_MS * 2 ** exponent,
    OUTREACH_RETRY_MAX_DELAY_MS,
  );
}

export function activeContactRecipientEmails(
  contacts: readonly {
    email: string | null;
    directOutreachNote?: string | null;
    state: "active" | "quarantined";
  }[],
): string[] {
  return normalizeEmails(
    contacts.flatMap((contact) =>
      contact.state === "active" && contact.email ? [contact.email] : [],
    ),
  );
}

export function currentFollowUpRecipientEmails(
  coveredArtistIds: readonly string[],
  contacts: readonly {
    artistId: string;
    email: string | null;
    state: "active" | "quarantined";
  }[],
): string[] {
  const artistIds = Array.from(new Set(coveredArtistIds));
  if (artistIds.length === 0) return [];
  const emailSets = artistIds.map(
    (artistId) =>
      new Set(
        activeContactRecipientEmails(
          contacts.filter((contact) => contact.artistId === artistId),
        ),
      ),
  );
  return normalizeEmails(
    [...emailSets[0]].filter((email) =>
      emailSets.every((emails) => emails.has(email)),
    ),
  );
}

function currentFollowUpContact<
  T extends {
    id: string;
    artistId: string;
    email: string | null;
    state: "active" | "quarantined";
  },
>(
  artistId: string,
  recipientEmails: readonly string[],
  contacts: readonly T[],
  preferredContactId?: string | null,
): T | null {
  const recipients = new Set(normalizeEmails([...recipientEmails]));
  const candidates = contacts
    .filter(
      (contact) =>
        contact.artistId === artistId &&
        contact.state === "active" &&
        normalizeEmails(contact.email ? [contact.email] : []).some((email) =>
          recipients.has(email),
        ),
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  return (
    candidates.find((contact) => contact.id === preferredContactId) ??
    candidates[0] ??
    null
  );
}

export function getOutreachConfigurationRetryAt(
  completedAttempts: number,
  now: Date = new Date(),
): Date {
  return new Date(
    now.getTime() + getOutreachRetryDelayMs(Math.max(1, completedAttempts)),
  );
}

export type OutreachConfigurationOutageState =
  | {
      status: "retry_scheduled";
      error: string;
      nextAttemptAt: Date;
      retryScheduled: true;
    }
  | {
      status: "failed";
      error: string;
      nextAttemptAt: null;
      retryScheduled: false;
    };

export function getOutreachConfigurationOutageState(
  automaticRetry: boolean,
  completedAttempts: number,
  error: string,
  now: Date = new Date(),
): OutreachConfigurationOutageState {
  const visibleError = `configuration_unavailable: ${error}`;
  if (!automaticRetry) {
    return {
      status: "failed",
      error: visibleError,
      nextAttemptAt: null,
      retryScheduled: false,
    };
  }
  return {
    status: "retry_scheduled",
    error: visibleError,
    nextAttemptAt: getOutreachConfigurationRetryAt(completedAttempts, now),
    retryScheduled: true,
  };
}

export function getOutreachConfigurationAttemptRecoveryData(
  prior: OutreachAttemptRecoveryState,
) {
  return {
    status: prior.status,
    error: prior.error,
    failureDisposition: prior.failureDisposition,
    nextAttemptAt: prior.nextAttemptAt,
    lastAttemptAt: prior.lastAttemptAt,
    attemptCount: prior.attemptCount,
  };
}

export function getOutreachClaimRecoveryData(
  prior: OutreachClaimRecoveryState,
) {
  return {
    status: prior.status,
    error: prior.error,
    scheduledFor: prior.scheduledFor,
    nextAttemptAt: prior.nextAttemptAt,
    lastAttemptAt: prior.lastAttemptAt,
    attemptCount: prior.attemptCount,
    claimedAt: null,
    claimToken: null,
  };
}

function attemptRecoveryState(
  attempt: StoredAttempt,
): OutreachAttemptRecoveryState {
  return {
    status: attempt.status,
    error: attempt.error,
    failureDisposition: attempt.failureDisposition,
    nextAttemptAt: attempt.nextAttemptAt,
    lastAttemptAt: attempt.lastAttemptAt,
    attemptCount: attempt.attemptCount,
  };
}

function outreachClaimRecoveryState(outreach: {
  status: string;
  error: string | null;
  scheduledFor: Date | null;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
}): OutreachClaimRecoveryState {
  return {
    status: outreach.status,
    error: outreach.error,
    scheduledFor: outreach.scheduledFor,
    nextAttemptAt: outreach.nextAttemptAt,
    lastAttemptAt: outreach.lastAttemptAt,
    attemptCount: outreach.attemptCount,
  };
}

function freshImmediateClaimRecoveryState(): OutreachClaimRecoveryState {
  return {
    status: "failed",
    error: null,
    scheduledFor: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    attemptCount: 0,
  };
}

export function isOutreachConfigurationOutageError(
  error: string | null,
): boolean {
  return error?.startsWith("configuration_unavailable:") ?? false;
}

export function canRecoverConfigurationOutageWithoutAttempt(outreach: {
  status: string;
  error: string | null;
  attemptCount: number;
  providerMessageId: string | null;
}): boolean {
  return (
    outreach.status === "retry_scheduled" &&
    isOutreachConfigurationOutageError(outreach.error) &&
    outreach.attemptCount === 0 &&
    !isNonemptyProviderMessageId(outreach.providerMessageId)
  );
}

const RETRYABLE_PREPARATION_ERROR_PREFIX = "preparation_retryable:";

export type OutreachPreparationFailureState =
  | {
      status: "retry_scheduled";
      storedError: string;
      nextAttemptAt: Date;
      retryScheduled: true;
      retryCount: number;
    }
  | {
      status: "failed";
      storedError: string;
      nextAttemptAt: null;
      retryScheduled: false;
      retryCount: number;
    };

export function getOutreachPreparationFailureState(
  automaticRetry: boolean,
  previousRetryCount: number,
  disposition: ResendPreparationDisposition,
  error: string,
  now: Date = new Date(),
): OutreachPreparationFailureState {
  const retryCount = Math.max(0, previousRetryCount) + 1;
  if (automaticRetry && disposition === "retryable") {
    return {
      status: "retry_scheduled",
      storedError: `${RETRYABLE_PREPARATION_ERROR_PREFIX}${retryCount}: ${error}`,
      nextAttemptAt: new Date(
        now.getTime() + getOutreachRetryDelayMs(retryCount),
      ),
      retryScheduled: true,
      retryCount,
    };
  }
  return {
    status: "failed",
    storedError: `preparation_failed: ${error}`,
    nextAttemptAt: null,
    retryScheduled: false,
    retryCount,
  };
}

export function getOutreachPreparationRetryCount(
  error: string | null,
): number | null {
  const match = error?.match(/^preparation_retryable:(\d+): /);
  if (!match) return null;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

export function canRecoverPreparationFailureWithoutAttempt(outreach: {
  status: string;
  error: string | null;
  attemptCount: number;
  providerMessageId: string | null;
}): boolean {
  return (
    outreach.status === "retry_scheduled" &&
    getOutreachPreparationRetryCount(outreach.error) !== null &&
    outreach.attemptCount === 0 &&
    !isNonemptyProviderMessageId(outreach.providerMessageId)
  );
}

export function hasProtectedCurrentSendState(
  outreach: {
    attemptCount: number;
    providerMessageId: string | null;
  },
  hasCurrentAttempt: boolean,
): boolean {
  return (
    hasCurrentAttempt ||
    outreach.attemptCount > 0 ||
    isNonemptyProviderMessageId(outreach.providerMessageId)
  );
}

export function canReplaceUnattemptedOutreachSnapshot(
  outreach: {
    attemptCount: number;
    providerMessageId: string | null;
    recipientSnapshotState: string;
  },
  hasCurrentAttempt: boolean,
): boolean {
  return (
    outreach.recipientSnapshotState === "verified" &&
    !hasProtectedCurrentSendState(outreach, hasCurrentAttempt)
  );
}

export function isNonBlockingLegacyUnknownAttempt(
  attempt:
    | (Pick<
        StoredAttempt,
        | "status"
        | "providerRequest"
        | "requestHash"
        | "providerMessageId"
        | "providerRequestResults"
        | "providerMessageIds"
        | "attemptCount"
        | "bouncedAt"
        | "complainedAt"
      > &
        Partial<Pick<StoredAttempt, "error" | "testSend">>)
    | null
    | undefined,
): boolean {
  if (
    attempt?.status === "legacy_unknown" &&
    attempt.providerRequest === null &&
    attempt.requestHash === null
  ) {
    return (
      (!isNonemptyProviderMessageId(attempt.providerMessageId) &&
        !hasAcceptedProviderMessageId(attempt.providerMessageIds ?? []) &&
        attempt.attemptCount === 0 &&
        attempt.bouncedAt === null &&
        attempt.complainedAt === null) ||
      (attempt.error === LEGACY_AMBIGUOUS_BOUNCE_QUARANTINE_ERROR &&
        attempt.testSend == null &&
        attempt.complainedAt === null)
    );
  }
  return false;
}

function hasProviderSubmissionMarker(
  attempt: Pick<
    StoredAttempt,
    "status" | "firstAttemptAt" | "attemptCount" | "failureDisposition"
  >,
): boolean {
  return (
    attempt.firstAttemptAt !== null ||
    attempt.attemptCount > 0 ||
    attempt.status === "sending" ||
    attempt.failureDisposition === "in_flight" ||
    attempt.failureDisposition === "uncertain"
  );
}

function requestResultEntries(
  value: Prisma.JsonValue | null | undefined,
): Array<Record<string, Prisma.JsonValue>> {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, Prisma.JsonValue> =>
          !!entry && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function hasUncertainRequestResult(
  value: Prisma.JsonValue | null | undefined,
): boolean {
  return requestResultEntries(value).some(
    (entry) =>
      entry.failureDisposition === "uncertain" ||
      entry.failureDisposition === "in_flight",
  );
}

export function isProviderAcceptanceUnresolvedAttempt(
  attempt: Pick<
    StoredAttempt,
    | "status"
    | "providerMessageId"
    | "providerMessageIds"
    | "providerMessageIds"
    | "providerRequestResults"
    | "providerCredentialScope"
    | "firstAttemptAt"
    | "attemptCount"
    | "failureDisposition"
  >,
): boolean {
  if (hasUncertainRequestResult(attempt.providerRequestResults)) return true;
  if (
    isNonemptyProviderMessageId(attempt.providerMessageId) ||
    hasAcceptedProviderMessageId(attempt.providerMessageIds ?? []) ||
    hasAcceptedProviderRequestResult(attempt.providerRequestResults)
  ) {
    return false;
  }
  if (
    attempt.status === "sending" ||
    attempt.failureDisposition === "in_flight" ||
    attempt.failureDisposition === "uncertain"
  ) {
    return true;
  }
  return (
    attempt.providerCredentialScope === null &&
    hasProviderSubmissionMarker(attempt) &&
    attempt.failureDisposition !== "configuration"
  );
}

export function getResendCredentialScopeConflict(
  attempt: Pick<
    StoredAttempt,
    | "status"
    | "providerCredentialScope"
    | "firstAttemptAt"
    | "attemptCount"
    | "failureDisposition"
  >,
  currentCredentialScope: string | null | undefined,
): string | null {
  if (!attempt.providerCredentialScope) {
    return hasProviderSubmissionMarker(attempt)
      ? MANUAL_REVIEW_CREDENTIAL_SCOPE_MISSING
      : null;
  }
  if (
    currentCredentialScope &&
    attempt.providerCredentialScope !== currentCredentialScope
  ) {
    return attempt.failureDisposition === "in_flight"
      ? `${MANUAL_REVIEW_IN_FLIGHT}: ${MANUAL_REVIEW_CREDENTIAL_SCOPE_CHANGED}`
      : MANUAL_REVIEW_CREDENTIAL_SCOPE_CHANGED;
  }
  return null;
}

export function isDefinitivelyUnsentOutreachAttempt(
  attempt: Pick<
    StoredAttempt,
    | "status"
    | "providerCredentialScope"
    | "providerMessageId"
    | "providerMessageIds"
    | "providerRequestResults"
    | "firstAttemptAt"
    | "attemptCount"
    | "failureDisposition"
  >,
): boolean {
  if (
    isNonemptyProviderMessageId(attempt.providerMessageId) ||
    hasAcceptedProviderMessageId(attempt.providerMessageIds ?? []) ||
    hasAcceptedProviderRequestResult(attempt.providerRequestResults) ||
    hasUncertainRequestResult(attempt.providerRequestResults)
  ) {
    return false;
  }
  if (attempt.status === "prepared") {
    return attempt.firstAttemptAt === null && attempt.attemptCount === 0;
  }
  if (
    hasProviderSubmissionMarker(attempt) &&
    attempt.providerCredentialScope === null &&
    attempt.failureDisposition !== "configuration"
  ) {
    return false;
  }
  if (attempt.status === "request_failed") {
    return ["configuration", "retryable", "permanent", "policy"].includes(
      attempt.failureDisposition ?? "",
    );
  }
  return (
    attempt.status === "cancelled" &&
    ["configuration", "retryable", "permanent", "policy"].includes(
      attempt.failureDisposition ?? "",
    )
  );
}

export function isDefinitiveConfigurationRejection(
  attempt:
    | Pick<
        StoredAttempt,
        | "status"
        | "providerMessageId"
        | "providerMessageIds"
        | "providerRequestResults"
        | "firstAttemptAt"
        | "attemptCount"
        | "failureDisposition"
      >
    | null
    | undefined,
): boolean {
  return (
    !!attempt &&
    !isNonemptyProviderMessageId(attempt.providerMessageId) &&
    !hasAcceptedProviderMessageId(attempt.providerMessageIds ?? []) &&
    !hasAcceptedProviderRequestResult(attempt.providerRequestResults) &&
    !hasUncertainRequestResult(attempt.providerRequestResults) &&
    attempt.firstAttemptAt !== null &&
    attempt.attemptCount > 0 &&
    attempt.failureDisposition === "configuration" &&
    ["request_failed", "manual_review", "cancelled"].includes(attempt.status)
  );
}

type AttemptRetryDecision =
  | { ok: true }
  | { ok: false; state: "manual_review" | "failed"; error: string };

export function evaluateAttemptRetryEligibility(
  attempt: Pick<
    StoredAttempt,
    | "status"
    | "providerMessageId"
    | "providerMessageIds"
    | "providerRequestResults"
    | "providerRequest"
    | "requestHash"
    | "providerCredentialScope"
    | "firstAttemptAt"
    | "attemptCount"
    | "failureDisposition"
    | "error"
  >,
  now: Date = new Date(),
  currentCredentialScope?: string | null,
): AttemptRetryDecision {
  if (hasUncertainRequestResult(attempt.providerRequestResults)) {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_UNCERTAIN };
  }
  if (
    isNonemptyProviderMessageId(attempt.providerMessageId) ||
    hasAcceptedProviderMessageId(attempt.providerMessageIds ?? []) ||
    hasAcceptedProviderRequestResult(attempt.providerRequestResults)
  ) {
    return {
      ok: false,
      state: "manual_review",
      error:
        "Resend already accepted this provider request; review delivery before sending again",
    };
  }
  if (!attempt.providerRequest || !attempt.requestHash) {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_LEGACY };
  }
  const credentialScopeConflict = getResendCredentialScopeConflict(
    attempt,
    currentCredentialScope,
  );
  if (credentialScopeConflict) {
    return {
      ok: false,
      state: "manual_review",
      error: credentialScopeConflict,
    };
  }
  if (attempt.status === "sending") {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_UNCERTAIN };
  }
  if (attempt.status === "manual_review" || attempt.status === "legacy_unknown") {
    return {
      ok: false,
      state: "manual_review",
      error: attempt.error ?? MANUAL_REVIEW_UNCERTAIN,
    };
  }
  if (attempt.status === "accepted" || attempt.status === "delivery_failed") {
    return {
      ok: false,
      state: "manual_review",
      error:
        attempt.error ??
        "Resend accepted this immutable request; review delivery before sending again",
    };
  }
  if (attempt.status === "prepared") {
    if (attempt.attemptCount !== 0) {
      return {
        ok: false,
        state: "manual_review",
        error: MANUAL_REVIEW_UNCERTAIN,
      };
    }
    return canRetryResendRequest(attempt.firstAttemptAt, now)
      ? { ok: true }
      : { ok: false, state: "manual_review", error: MANUAL_REVIEW_EXPIRED };
  }
  if (attempt.status !== "request_failed") {
    return {
      ok: false,
      state: "manual_review",
      error: `Immutable provider attempt is in unsupported state ${attempt.status}`,
    };
  }
  if (attempt.failureDisposition === "uncertain") {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_UNCERTAIN };
  }
  if (attempt.failureDisposition === "in_flight") {
    if (attempt.attemptCount >= OUTREACH_MAX_SEND_ATTEMPTS) {
      return {
        ok: false,
        state: "manual_review",
        error: `${MANUAL_REVIEW_IN_FLIGHT}: automatic retry attempt cap reached (${OUTREACH_MAX_SEND_ATTEMPTS})`,
      };
    }
    if (!canRetryResendRequest(attempt.firstAttemptAt, now)) {
      return {
        ok: false,
        state: "manual_review",
        error: MANUAL_REVIEW_IN_FLIGHT_EXPIRED,
      };
    }
    return { ok: true };
  }
  if (attempt.failureDisposition === "configuration") {
    return { ok: true };
  }
  if (attempt.failureDisposition === "policy") {
    return {
      ok: false,
      state: "manual_review",
      error: attempt.error ?? "Stored provider request violates safety policy",
    };
  }
  if (attempt.failureDisposition === "permanent") {
    return {
      ok: false,
      state: "failed",
      error: attempt.error ?? TERMINAL_PERMANENT_FAILURE,
    };
  }
  if (attempt.failureDisposition !== "retryable") {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_UNCERTAIN };
  }
  if (attempt.attemptCount >= OUTREACH_MAX_SEND_ATTEMPTS) {
    return {
      ok: false,
      state: "failed",
      error:
        attempt.error ??
        `Automatic retry attempt cap reached (${OUTREACH_MAX_SEND_ATTEMPTS})`,
    };
  }
  if (!canRetryResendRequest(attempt.firstAttemptAt, now)) {
    return { ok: false, state: "manual_review", error: MANUAL_REVIEW_EXPIRED };
  }
  return { ok: true };
}

function sameEmails(left: string[], right: string[]): boolean {
  const normalizedLeft = normalizeEmails(left);
  const normalizedRight = normalizeEmails(right);
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((email, index) => email === normalizedRight[index])
  );
}

export function earliestDeliveryDate(
  current: Date | null,
  candidate: Date | null,
): Date | null {
  if (!candidate) return current;
  return !current || candidate < current ? candidate : current;
}

function sameOrderedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export function recipientSnapshotConflict(
  stored: {
    recipientEmails: string[];
    recipientSnapshotState: string;
    recipientDeliveryMode?: string;
    primaryRecipientEmail?: string | null;
    fullTeamSend: boolean;
    festivalAllContactsSend?: boolean;
  },
  currentRecipients: string[],
  currentFullTeamSend: boolean,
  currentFestivalAllContactsSend = false,
  currentRecipientDeliveryMode: RecipientDeliveryMode =
    DEFAULT_RECIPIENT_DELIVERY_MODE,
  currentPrimaryRecipientEmail: string | null = null,
): string | null {
  if (stored.recipientSnapshotState !== "verified") {
    return "Outreach recipient snapshot is unverified";
  }
  if (
    stored.fullTeamSend !== currentFullTeamSend ||
    (stored.recipientDeliveryMode ?? DEFAULT_RECIPIENT_DELIVERY_MODE) !==
      currentRecipientDeliveryMode ||
    (stored.primaryRecipientEmail ?? null) !== currentPrimaryRecipientEmail ||
    (stored.festivalAllContactsSend ?? false) !==
      currentFestivalAllContactsSend ||
    !sameEmails(stored.recipientEmails, currentRecipients)
  ) {
    return MANUAL_REVIEW_SNAPSHOT;
  }
  return null;
}

export interface DeliveryPolicyContact {
  id: string;
  artistId: string;
  email: string | null;
  state: "active" | "quarantined";
  isFullTeam?: boolean;
}

export interface DeliveryPolicySnapshot {
  id: string;
  idempotencyKey: string;
  recipientEmails: string[];
  recipientSnapshotState: string;
  recipientDeliveryMode?: string;
  primaryRecipientEmail?: string | null;
  fullTeamSend: boolean;
  festivalAllContactsSend?: boolean;
  finalHtml: string;
}

export interface DeliveryPolicyAttempt {
  id: string;
  idempotencyKey: string;
  providerRequest: Prisma.JsonValue | null;
  requestHash: string | null;
  testSend: boolean | null;
}

export interface EvaluateOutreachDeliveryPolicyInput {
  showSyncStatus: string | null;
  associationExists: boolean;
  artistId: string;
  contactId: string | null;
  subject: string;
  contact: DeliveryPolicyContact | null;
  artistContacts: readonly DeliveryPolicyContact[];
  stored: DeliveryPolicySnapshot | null;
  attempt: DeliveryPolicyAttempt | null;
  from: string | undefined;
  testOverride: string | null;
  bccEmails: string[];
  sentMailCopyRequested?: boolean;
  sentMailboxTargetScope?: string | null;
  sentMailCopyConfigurationError?: string | null;
  suppressedEmails: readonly string[];
  configurationError?: string | null;
  allowMissingFrom?: boolean;
  requestedFullTeamSend?: boolean;
  requestedFestivalAllContactsSend?: boolean;
  requestedRecipientEmails?: readonly string[];
  requestedRecipientDeliveryMode?: RecipientDeliveryMode;
  requireSelectedRecipient?: boolean;
  allowUnmarkedFullTeamSend?: boolean;
  preserveFestivalAllContactsSend?: boolean;
}

export type OutreachDeliveryPolicyDecision =
  | {
      ok: true;
      currentRecipients: string[];
      recipientDeliveryMode: RecipientDeliveryMode;
      primaryRecipientEmail: string | null;
      fullTeamSend: boolean;
      festivalAllContactsSend: boolean;
      policy: ResendDeliveryPolicy;
      requestBatch: ResendRequestBatchSnapshot | null;
      request: ResendRequestSnapshot | null;
    }
  | {
      ok: false;
      state: "cancelled" | "manual_review" | "configuration";
      error: string;
    };

function resolvedProviderLayouts(
  decision: Extract<OutreachDeliveryPolicyDecision, { ok: true }>,
): Array<{ to: string[]; cc: string[] }> {
  if (
    decision.policy.testSend ||
    decision.recipientDeliveryMode === "to_thread" ||
    decision.recipientDeliveryMode === "cc_thread" ||
    decision.recipientDeliveryMode === "legacy_multi_to"
  ) {
    return [{ to: decision.policy.to, cc: decision.policy.cc }];
  }
  return decision.currentRecipients.map((email) => ({
    to: [email],
    cc: [],
  }));
}

function deliveryPolicyConfigurationError(error: string): boolean {
  return (
    error === "Missing RESEND_FROM_EMAIL" ||
    error.startsWith("Invalid RESEND_FROM_EMAIL;") ||
    error === "Test override email is invalid" ||
    error === "Test override email is suppressed"
  );
}

export function evaluateOutreachDeliveryPolicy({
  showSyncStatus,
  associationExists,
  artistId,
  contactId,
  subject,
  contact,
  artistContacts,
  stored,
  attempt,
  from,
  testOverride,
  bccEmails,
  sentMailCopyRequested = false,
  sentMailboxTargetScope = null,
  sentMailCopyConfigurationError = null,
  suppressedEmails,
  configurationError = null,
  allowMissingFrom = false,
  requestedFullTeamSend,
  requestedFestivalAllContactsSend,
  requestedRecipientEmails,
  requestedRecipientDeliveryMode,
  requireSelectedRecipient = false,
  preserveFestivalAllContactsSend = false,
}: EvaluateOutreachDeliveryPolicyInput): OutreachDeliveryPolicyDecision {
  if (showSyncStatus === null) {
    return { ok: false, state: "cancelled", error: "Show not found" };
  }
  if (showSyncStatus !== "active") {
    return {
      ok: false,
      state: "cancelled",
      error: showInactiveError(showSyncStatus),
    };
  }
  if (!associationExists) {
    return {
      ok: false,
      state: "cancelled",
      error: artistNotOnShowError(),
    };
  }
  if (!contactId || !contact || contact.id !== contactId) {
    return {
      ok: false,
      state: "cancelled",
      error: "Selected contact is no longer available",
    };
  }
  if (contact.state !== "active") {
    return {
      ok: false,
      state: "cancelled",
      error: "Selected contact is quarantined",
    };
  }
  if (contact.artistId !== artistId) {
    return {
      ok: false,
      state: "cancelled",
      error: "Selected contact no longer belongs to the outreach artist",
    };
  }
  if (!normalizeEmails(contact.email ? [contact.email] : []).length) {
    return {
      ok: false,
      state: "cancelled",
      error: "Selected contact has no valid active recipient address",
    };
  }

  const festivalAllContactsSend =
    stored?.festivalAllContactsSend ??
    (preserveFestivalAllContactsSend
      ? requestedFestivalAllContactsSend === true
      : requestedFestivalAllContactsSend
      ? activeContactRecipientEmails(artistContacts).length > 1
      : false);
  const fullTeamSend =
    stored?.fullTeamSend ??
    (festivalAllContactsSend
      ? true
      : requestedRecipientEmails
      ? normalizeEmails([...requestedRecipientEmails]).length > 1
      : requestedFestivalAllContactsSend
      ? festivalAllContactsSend
      : requestedFullTeamSend ?? false);
  if (festivalAllContactsSend && !fullTeamSend) {
    return {
      ok: false,
      state: stored ? "manual_review" : "cancelled",
      error: "Festival all-contacts mode requires an all-recipient snapshot",
    };
  }
  const intendedRecipients = requestedRecipientEmails
    ? normalizeEmails([...requestedRecipientEmails])
    : fullTeamSend
      ? activeContactRecipientEmails(artistContacts)
      : activeContactRecipientEmails([contact]);
  if (intendedRecipients.length === 0) {
    return {
      ok: false,
      state: "cancelled",
      error: "Selected contact has no valid active recipient addresses",
    };
  }
  const selectedRecipient = normalizeEmails([contact.email ?? ""])[0];
  if (
    requireSelectedRecipient &&
    normalizeEmails([...suppressedEmails]).includes(selectedRecipient)
  ) {
    return {
      ok: false,
      state: stored ? "manual_review" : "cancelled",
      error: "Selected primary recipient is no longer eligible",
    };
  }

  const recipientDeliveryMode = stored
    ? isRecipientDeliveryMode(stored.recipientDeliveryMode)
      ? stored.recipientDeliveryMode
      : DEFAULT_RECIPIENT_DELIVERY_MODE
    : requestedRecipientDeliveryMode ?? DEFAULT_RECIPIENT_DELIVERY_MODE;
  const parsedRequestBatch = attempt
    ? parseResendRequestBatchSnapshot(attempt.providerRequest)
    : null;
  const parsedRequest = parsedRequestBatch?.requests[0] ?? null;
  const resolved = buildResendDeliveryPolicy({
    from: from ?? (configurationError ? parsedRequest?.from : undefined),
    intendedRecipients,
    subject,
    testOverride,
    bccEmails,
    suppressedEmails,
    recipientDeliveryMode,
    primaryRecipientEmail:
      stored?.primaryRecipientEmail ?? normalizeEmails([contact.email ?? ""])[0],
    allowMissingFrom: allowMissingFrom || !!configurationError,
    sentMailCopyRequested,
    sentMailboxTargetScope,
    sentMailCopyConfigurationError,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      state: deliveryPolicyConfigurationError(resolved.error)
        ? "configuration"
        : "cancelled",
      error: resolved.error,
    };
  }

  if (stored) {
    const snapshotConflict = recipientSnapshotConflict(
      stored,
      resolved.policy.intendedRecipients,
      fullTeamSend,
      festivalAllContactsSend,
      recipientDeliveryMode,
      recipientDeliveryMode === "cc_thread"
        ? resolved.policy.primaryIntendedRecipient
        : null,
    );
    if (snapshotConflict) {
      return {
        ok: false,
        state: "manual_review",
        error: snapshotConflict,
      };
    }
  }

  let requestBatch: ResendRequestBatchSnapshot | null = null;
  if (attempt) {
    if (!stored) {
      return {
        ok: false,
        state: "manual_review",
        error: "Immutable provider attempt has no outreach snapshot",
      };
    }
    requestBatch = parsedRequestBatch;
    if (
      !requestBatch ||
      !attempt.requestHash ||
      (hashResendRequestBatchSnapshot(requestBatch) !== attempt.requestHash &&
        !(
          requestBatch.requests.length === 1 &&
          hashResendRequestSnapshot(requestBatch.requests[0]) ===
            attempt.requestHash
        )) ||
      !requestBatchIdentityMatches(stored, attempt, requestBatch)
    ) {
      return {
        ok: false,
        state: "manual_review",
        error: "Stored Resend request failed its identity or integrity check",
      };
    }
    if (
      requestBatch.requests.some(
        (request) => request.html !== stored.finalHtml,
      )
    ) {
      return {
        ok: false,
        state: "manual_review",
        error: "Stored Resend request body conflicts with the outreach snapshot",
      };
    }
    if (attempt.testSend === null) {
      return {
        ok: false,
        state: "manual_review",
        error:
          "Legacy provider attempt has no verified real/test classification",
      };
    }
    const policyConflict = compareResendRequestBatchToPolicy(
      requestBatch,
      attempt.testSend,
      resolved.policy,
      recipientDeliveryMode,
    );
    if (policyConflict) {
      return {
        ok: false,
        state: "manual_review",
        error: `Current send policy conflicts with the immutable request: ${policyConflict}`,
      };
    }
  }

  if (configurationError) {
    return {
      ok: false,
      state: "configuration",
      error: configurationError,
    };
  }

  return {
    ok: true,
    currentRecipients: resolved.policy.intendedRecipients,
    recipientDeliveryMode,
    primaryRecipientEmail:
      recipientDeliveryMode === "cc_thread"
        ? resolved.policy.primaryIntendedRecipient
        : null,
    fullTeamSend,
    festivalAllContactsSend,
    policy: resolved.policy,
    requestBatch,
    request: requestBatch?.requests[0] ?? null,
  };
}

function showInactiveError(syncStatus: string): string {
  return `Show is not active (${syncStatus})`;
}

export function festivalOutreachBlockingReason(
  show:
    | {
        isFestival: boolean;
        dismissedAt: Date | null;
        date: Date;
        festivalNycStatus: string | null;
    }
    | null
    | undefined,
  kind: OutreachKindValue,
  now: Date = new Date(),
): string | null {
  if (!show?.isFestival) return null;
  const leadTimeExclusion = festivalLeadTimeExclusion(show, now);
  if (leadTimeExclusion) return festivalLeadTimeError(leadTimeExclusion);
  if (show.dismissedAt === null) return null;
  return kind === "follow_up"
    ? "Restore this festival before sending follow-up"
    : "Restore this festival before sending outreach";
}

function artistNotOnShowError(): string {
  return "The selected contact's artist is not on this show";
}

function newAttemptIdentity(outreachId: string): {
  attemptId: string;
  idempotencyKey: string;
} {
  const attemptId = randomUUID();
  return {
    attemptId,
    idempotencyKey: `outreach/${outreachId}/${attemptId}`,
  };
}

function attemptIdFromKey(outreachId: string, idempotencyKey: string): string | null {
  const prefix = `outreach/${outreachId}/`;
  if (!idempotencyKey.startsWith(prefix)) return null;
  const attemptId = idempotencyKey.slice(prefix.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    attemptId,
  )
    ? attemptId
    : null;
}

function resetDeliveryState() {
  return {
    providerMessageId: null,
    providerMessageIds: [],
    sentAt: null,
    deliveredAt: null,
    firstOpenedAt: null,
    lastOpenedAt: null,
    openCount: 0,
    firstClickedAt: null,
    lastClickedAt: null,
    clickCount: 0,
    bouncedAt: null,
    complainedAt: null,
  };
}

export function getAcceptedDeliveryFailureOutreachState(
  testSend: boolean,
  error: string,
  providerMessageId: string,
  sentAt: Date,
  providerMessageIds: string[] = [providerMessageId],
) {
  return {
    status: testSend ? "test" : "failed",
    error: testSend ? null : error,
    providerMessageId,
    providerMessageIds,
    sentAt,
    scheduledFor: null,
    nextAttemptAt: null,
    claimedAt: null,
    claimToken: null,
  };
}

export interface BouncedOutreachResetState {
  status: string;
  kind: OutreachKindValue;
  bouncedAt: Date | null;
  recipientEmails: string[];
  currentRecipients: string[];
  bouncedRecipients: string[];
  contactMatchesArtist: boolean;
  replacementContactSuppressed: boolean;
  deliverableRecipientCount: number;
  releasedBouncedRecipients?: string[];
  attempt: {
    status: string;
    testSend: boolean | null;
    providerMessageId: string | null;
    acceptedAt: Date | null;
  } | null;
}

export function bouncedOutreachResetError(
  state: BouncedOutreachResetState,
): string | null {
  if (
    state.status !== "failed" ||
    !state.bouncedAt
  ) {
    return "Only a bounced outreach can be marked unsent";
  }
  if (
    !state.attempt ||
    state.attempt.status !== "delivery_failed" ||
    state.attempt.testSend !== false ||
    !isNonemptyProviderMessageId(state.attempt.providerMessageId) ||
    !state.attempt.acceptedAt
  ) {
    return "The bounced provider attempt is not conclusively verified";
  }
  if (!state.contactMatchesArtist || state.currentRecipients.length === 0) {
    return "Choose a current active email contact for this artist";
  }
  if (state.bouncedRecipients.length === 0) {
    return "The bounced recipient could not be verified from webhook evidence";
  }
  if (
    state.bouncedRecipients.some((email) =>
      normalizeEmails(state.currentRecipients).includes(email) &&
      !state.releasedBouncedRecipients?.includes(email),
    )
  ) {
    return "Fix the bounced recipient before marking this outreach unsent";
  }
  if (state.replacementContactSuppressed) {
    return "The corrected recipient is still suppressed";
  }
  if (state.deliverableRecipientCount === 0) {
    return "All current recipients are suppressed";
  }
  if (
    sameEmails(state.recipientEmails, state.currentRecipients) &&
    !state.bouncedRecipients.every((email) =>
      state.releasedBouncedRecipients?.includes(email),
    )
  ) {
    return "The intended recipient snapshot has not changed";
  }
  return null;
}

async function withSerializableRetry<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < OUTREACH_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await db.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: OUTREACH_TRANSACTION_MAX_WAIT_MS,
        timeout: OUTREACH_TRANSACTION_TIMEOUT_MS,
      });
    } catch (error) {
      if (
        isRetryableOutreachTransactionError(error) &&
        attempt < OUTREACH_TRANSACTION_ATTEMPTS - 1
      ) {
        await sleep(outreachTransactionRetryDelayMs(attempt, Math.random()));
        continue;
      }

      throw error;
    }
  }
  throw new Error("Unable to complete outreach transaction");
}

export async function resetBouncedOutreachForResend(
  outreachId: string,
  replacementContactId: string,
  review?: { expectedIdempotencyKey: string; allowReleasedRecipients: boolean },
): Promise<{ ok: true } | { ok: false; error: string }> {
  return withSerializableRetry(async (tx) => {
    const outreach = await tx.outreach.findUnique({
      where: { id: outreachId },
      select: {
        id: true,
        kind: true,
        artistId: true,
        status: true,
        idempotencyKey: true,
        bouncedAt: true,
        recipientEmails: true,
        contactId: true,
        parentOutreachId: true,
        festivalRecipientPartition: true,
        recipientSnapshotState: true,
        fullTeamSend: true,
        festivalAllContactsSend: true,
        coveredArtists: { select: { artistId: true } },
      },
    });
    if (!outreach) return { ok: false, error: "Outreach not found" };
    if (review && review.expectedIdempotencyKey !== outreach.idempotencyKey) {
      return { ok: false, error: "This outreach changed. Refresh and review the current attempt." };
    }
    const coveredArtistIds = outreach.coveredArtists.length
      ? outreach.coveredArtists.map((row) => row.artistId)
      : [outreach.artistId];
    const [attempt, replacementContact, activeContacts] = await Promise.all([
      tx.outreachSendAttempt.findUnique({
        where: { idempotencyKey: outreach.idempotencyKey },
        select: {
          id: true,
          status: true,
          testSend: true,
          providerMessageId: true,
          acceptedAt: true,
          webhookEvents: {
            where: { type: "email.bounced" },
            select: { recipientEmails: true },
          },
        },
      }),
      tx.contact.findUnique({
        where: { id: replacementContactId },
        select: {
          artistId: true,
          email: true,
          state: true,
        },
      }),
      tx.contact.findMany({
        where: {
          artistId: { in: outreach.festivalRecipientPartition || outreach.kind === "follow_up" ? coveredArtistIds : [outreach.artistId] },
          state: "active",
          email: { not: null },
        },
        select: { email: true, artistId: true, state: true },
      }),
    ]);
    const replacementEmail =
      replacementContact?.state === "active"
        ? normalizeEmails([replacementContact.email ?? ""])[0] ?? null
        : null;
    if (outreach.festivalRecipientPartition) {
      if (outreach.recipientSnapshotState !== "verified") {
        return { ok: false, error: "Partitioned resend requires a verified original recipient snapshot" };
      }
      const parent = outreach.kind === "follow_up" && outreach.parentOutreachId
        ? await tx.outreach.findUnique({
            where: { id: outreach.parentOutreachId },
            select: { recipientEmails: true, festivalRecipientPartition: true },
          })
        : null;
      if (outreach.kind === "follow_up" && !parent?.festivalRecipientPartition) {
        return { ok: false, error: "Partitioned follow-up has no matching original outreach" };
      }
      const partitionError = partitionedBounceResendError({
        kind: outreach.kind,
        originalContactId: outreach.contactId,
        replacementContactId,
        recipientEmails: outreach.recipientEmails,
        replacementEmail,
        coveredArtistIds,
        activeContacts,
        parentRecipientEmails: parent?.recipientEmails,
      });
      if (partitionError) return { ok: false, error: partitionError };
    }
    const currentRecipients =
      outreach.festivalRecipientPartition
        ? replacementEmail ? [replacementEmail] : []
      : outreach.kind === "follow_up"
        ? currentFollowUpRecipientEmails(coveredArtistIds, activeContacts)
        : outreach.fullTeamSend || outreach.festivalAllContactsSend
        ? normalizeEmails(
            activeContacts.flatMap((contact) =>
              contact.email ? [contact.email] : [],
            ),
          )
        : replacementEmail
          ? [replacementEmail]
          : [];
    await acquireOutreachRecipientPolicyLocks(tx, currentRecipients);
    const suppressions =
      currentRecipients.length === 0
        ? []
        : await tx.emailSuppression.findMany({
            where: { normalizedEmail: { in: currentRecipients } },
            select: { normalizedEmail: true },
          });
    const suppressedEmails = new Set(
      suppressions.map((suppression) => suppression.normalizedEmail),
    );
    const bouncedRecipients = normalizeEmails(
      attempt?.webhookEvents.flatMap((event) => event.recipientEmails) ?? [],
    );
    const releases = review?.allowReleasedRecipients && outreach.bouncedAt
      ? await tx.emailSuppressionRelease.findMany({
          where: {
            normalizedEmail: { in: bouncedRecipients },
            suppressedAt: { gte: outreach.bouncedAt },
            createdAt: { gte: outreach.bouncedAt },
          },
          select: { normalizedEmail: true },
        })
      : [];
    const error = bouncedOutreachResetError({
      status: outreach.status,
      kind: outreach.kind,
      bouncedAt: outreach.bouncedAt,
      recipientEmails: outreach.recipientEmails,
      currentRecipients,
      bouncedRecipients,
      releasedBouncedRecipients: releases
        .map((row) => row.normalizedEmail)
        .filter((email) => !suppressedEmails.has(email)),
      contactMatchesArtist:
        replacementContact?.state === "active" &&
        replacementContact.artistId === outreach.artistId &&
        replacementEmail !== null &&
        currentRecipients.includes(replacementEmail),
      replacementContactSuppressed:
        replacementEmail !== null && suppressedEmails.has(replacementEmail),
      deliverableRecipientCount: currentRecipients.filter(
        (email) => !suppressedEmails.has(email),
      ).length,
      attempt,
    });
    if (error) return { ok: false, error };

    const identity = newAttemptIdentity(outreach.id);
    const reset = await tx.outreach.updateMany({
      where: {
        id: outreach.id,
        status: "failed",
        idempotencyKey: outreach.idempotencyKey,
      },
      data: {
        status: "cancelled",
        error: "Operator reviewed bounced outreach for resend",
        contactId: replacementContactId,
        idempotencyKey: identity.idempotencyKey,
        attemptCount: 0,
        lastAttemptAt: null,
        scheduledFor: null,
        nextAttemptAt: null,
        claimedAt: null,
        claimToken: null,
        ...resetDeliveryState(),
      },
    });
    return reset.count === 1
      ? { ok: true }
      : {
          ok: false,
          error: "Bounced outreach changed before it could be reset",
        };
  });
}

function isRetryableOutreachTransactionError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return (
    error.code === "P2034" ||
    error.code === "P2002" ||
    error.code === "P2028"
  );
}

export interface OutreachSendabilityInput {
  showId: string;
  contactId: string;
  singleRecipient?: boolean;
  allContacts?: boolean;
  festivalAllContacts?: boolean;
  festivalRecipientPartition?: boolean;
  recipientDeliveryMode?: RecipientDeliveryMode;
}

export interface OutreachSendability {
  showId: string;
  contactId: string;
  artistId: string | null;
  sendable: boolean;
  mode: "new" | "retry" | null;
  reason: string | null;
  recipients: string[];
  recipientDeliveryMode?: RecipientDeliveryMode;
  primaryRecipientEmail?: string | null;
  toRecipients?: string[];
  ccRecipients?: string[];
  providerLayouts?: Array<{ to: string[]; cc: string[] }>;
  testSend?: boolean;
  fullTeamSend: boolean;
  festivalAllContactsSend?: boolean;
  blockingOutreachId?: string;
  blockingStatus?: string;
  blockingNextAttemptAt?: Date;
}

export function festivalRecipientCovers(
  outreach: {
    recipientEmails: readonly string[];
    recipientSnapshotState: string;
    festivalRecipientPartition: boolean;
  },
  recipientEmail: string,
): boolean {
  if (!outreach.festivalRecipientPartition) return true;
  if (outreach.recipientSnapshotState !== "verified") return true;
  const recipients = normalizeEmails([...outreach.recipientEmails]);
  if (!recipients.length) return true;
  return recipients.includes(recipientEmail);
}

function requestBatchIdentityMatches(
  outreach: { id: string; idempotencyKey: string },
  attempt: { id: string; idempotencyKey: string },
  batch: ResendRequestBatchSnapshot,
): boolean {
  if (attempt.idempotencyKey !== outreach.idempotencyKey) return false;
  return batch.requests.every((request, index) => {
    const tags = new Map(request.tags.map((tag) => [tag.name, tag.value]));
    return (
      request.idempotencyKey ===
        `${attempt.idempotencyKey}/message/${index}` ||
      (batch.requests.length === 1 &&
        request.idempotencyKey === attempt.idempotencyKey)
    ) && (
      request.headers["X-Outreach-Id"] === outreach.id &&
      request.headers["X-Outreach-Attempt-Id"] === attempt.id &&
      tags.get("outreach_id") === outreach.id &&
      tags.get("outreach_attempt_id") === attempt.id
    );
  });
}

interface LockedPolicyOutreach extends DeliveryPolicySnapshot {
  kind: OutreachKindValue;
  parentOutreachId: string | null;
  showId: string;
  artistId: string;
  contactId: string | null;
  finalSubject: string;
  festivalRecipientPartition: boolean;
  expectedRecipientIdentity?: CustomizeRecipientIdentity | null;
}

interface LockedOutreachDeliveryPolicy {
  decision: OutreachDeliveryPolicyDecision;
  submissionCredential: ResendSubmissionCredential | null;
}

async function evaluateLockedOutreachDeliveryPolicy(
  tx: Prisma.TransactionClient,
  outreach: LockedPolicyOutreach,
  attempt: StoredAttempt,
): Promise<LockedOutreachDeliveryPolicy> {
  if (outreach.kind === "follow_up") {
    await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT "id"
        FROM "Outreach"
        WHERE "id" = ${outreach.parentOutreachId}
        FOR UPDATE
      `,
    );
    const followUpBlocked = await preparedFollowUpBlockingReason(
      tx,
      outreach,
    );
    if (followUpBlocked) {
      return {
        decision: {
          ok: false,
          state: "cancelled",
          error: followUpBlocked,
        },
        submissionCredential: null,
      };
    }
  }
  const [show] = await tx.$queryRaw<
    Array<{
      syncStatus: string;
      isFestival: boolean;
      dismissedAt: Date | null;
      date: Date;
      festivalNycStatus: string | null;
    }>
  >(
    Prisma.sql`
      SELECT
        show."syncStatus",
        show."isFestival",
        show."dismissedAt",
        show."date",
        show."festivalNycStatus"
      FROM "Show" show
      WHERE show."id" = ${outreach.showId}
      FOR UPDATE OF show
    `,
  );
  const festivalBlocked = festivalOutreachBlockingReason(show, outreach.kind);
  if (festivalBlocked) {
    return {
      decision: {
        ok: false,
        state: "cancelled",
        error: festivalBlocked,
      },
      submissionCredential: null,
    };
  }
  const storedCoverage = await tx.outreachCoveredArtist.findMany({
    where: { outreachId: outreach.id },
    orderBy: { artistId: "asc" },
    select: { artistId: true },
  });
  const coveredArtistIds =
    storedCoverage.length > 0
      ? storedCoverage.map((row) => row.artistId)
      : [outreach.artistId];
  await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`
      SELECT "id"
      FROM "Artist"
      WHERE "id" IN (${Prisma.join(coveredArtistIds)})
      ORDER BY "id"
      FOR UPDATE
    `,
  );
  const associations = await tx.$queryRaw<
    Array<{ showId: string; artistId: string }>
  >(
    Prisma.sql`
      SELECT "showId", "artistId"
      FROM "ShowArtist"
      WHERE "showId" = ${outreach.showId}
        AND "artistId" IN (${Prisma.join(coveredArtistIds)})
        AND "rejectedAt" IS NULL
      ORDER BY "artistId"
      FOR UPDATE
    `,
  );
  const coveredContacts = await tx.$queryRaw<
    Array<DeliveryPolicyContact & { updatedAt: Date }>
  >(
    Prisma.sql`
      SELECT
        "id",
        "artistId",
        "email",
        "state",
        "updatedAt"
      FROM "Contact"
      WHERE "artistId" IN (${Prisma.join(coveredArtistIds)})
      ORDER BY "id"
      FOR UPDATE
    `,
  );
  const artistContacts = coveredContacts.filter(
    (candidate) => candidate.artistId === outreach.artistId,
  );
  const currentFollowUpRecipients =
    outreach.kind === "follow_up"
      ? followUpRecipientsForSnapshot(coveredArtistIds, coveredContacts, outreach)
      : null;
  if (outreach.kind === "follow_up" &&
      outreach.festivalRecipientPartition &&
      currentFollowUpRecipients?.length !== 1) {
    return {
      decision: {
        ok: false,
        state: "manual_review",
        error: "Original festival recipient is no longer active for every covered artist",
      },
      submissionCredential: null,
    };
  }
  const contact =
    artistContacts.find((candidate) => candidate.id === outreach.contactId) ??
    null;
  const deliverySettings = await getResendDeliverySettingsSnapshot(tx);
  const { testOverride, bccEmails } = deliverySettings;
  const intendedRecipients =
    currentFollowUpRecipients ??
    (outreach.fullTeamSend
      ? activeContactRecipientEmails(artistContacts)
      : contact
        ? activeContactRecipientEmails([contact])
        : []);
  const storedRequestBatch = parseResendRequestBatchSnapshot(
    attempt.providerRequest,
  );
  const policyEmails = normalizeEmails([
    ...intendedRecipients,
    ...(outreach.expectedRecipientIdentity
      ? [outreach.expectedRecipientIdentity.normalizedEmail]
      : []),
    ...bccEmails,
    ...(testOverride ? [testOverride] : []),
    ...(storedRequestBatch?.requests.flatMap((request) => request.to) ?? []),
    ...(storedRequestBatch?.requests.flatMap((request) => request.cc) ?? []),
    ...(storedRequestBatch?.requests.flatMap((request) => request.bcc) ?? []),
    ...(storedRequestBatch?.requests.flatMap((request) => request.replyTo) ??
      []),
  ]);
  await acquireOutreachRecipientPolicyLocks(tx, policyEmails);
  const identityError = outreach.expectedRecipientIdentity
    ? outreach.kind === "follow_up"
      ? followUpRecipientIdentityError(
          contact,
          outreach.expectedRecipientIdentity,
        )
      : customizeRecipientIdentityError(
          contact,
          outreach.expectedRecipientIdentity,
        )
    : null;
  if (identityError) {
    return {
      decision: {
        ok: false,
        state: "manual_review",
        error: identityError,
      },
      submissionCredential: null,
    };
  }
  const suppressions =
    policyEmails.length === 0
      ? []
      : await tx.emailSuppression.findMany({
          where: { normalizedEmail: { in: policyEmails } },
          select: { normalizedEmail: true },
        });

  return {
    decision: evaluateOutreachDeliveryPolicy({
      showSyncStatus: show?.syncStatus ?? null,
      associationExists:
        associations.length === coveredArtistIds.length,
      artistId: outreach.artistId,
      contactId: outreach.contactId,
      subject: outreach.finalSubject,
      contact,
      artistContacts,
      stored: outreach,
      attempt,
      from: deliverySettings.from,
      testOverride,
      bccEmails,
      sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
      sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
      sentMailCopyConfigurationError:
        deliverySettings.sentMailCopyConfigurationError,
      suppressedEmails: suppressions.map(
        (suppression) => suppression.normalizedEmail,
      ),
      configurationError: getResendConfigurationError(
        deliverySettings.apiKey,
        deliverySettings.from,
      ),
      requestedRecipientEmails:
        currentFollowUpRecipients ?? undefined,
      preserveFestivalAllContactsSend: outreach.kind === "follow_up",
    }),
    submissionCredential: getResendSubmissionCredential(
      deliverySettings.apiKey,
    ),
  };
}

function blockedSendability(
  input: OutreachSendabilityInput,
  reason: string,
  details: {
    artistId?: string | null;
    recipients?: string[];
    recipientDeliveryMode?: RecipientDeliveryMode;
    primaryRecipientEmail?: string | null;
    toRecipients?: string[];
    ccRecipients?: string[];
    providerLayouts?: Array<{ to: string[]; cc: string[] }>;
    testSend?: boolean;
    fullTeamSend?: boolean;
    festivalAllContactsSend?: boolean;
    outreachId?: string;
    status?: string;
    nextAttemptAt?: Date | null;
  } = {},
): OutreachSendability {
  return {
    ...input,
    artistId: details.artistId ?? null,
    sendable: false,
    mode: null,
    reason,
    recipients: details.recipients ?? [],
    recipientDeliveryMode:
      details.recipientDeliveryMode ?? DEFAULT_RECIPIENT_DELIVERY_MODE,
    primaryRecipientEmail: details.primaryRecipientEmail ?? null,
    toRecipients: details.toRecipients ?? [],
    ccRecipients: details.ccRecipients ?? [],
    providerLayouts: details.providerLayouts ?? [],
    testSend: details.testSend ?? false,
    fullTeamSend: details.fullTeamSend ?? false,
    festivalAllContactsSend:
      details.festivalAllContactsSend ?? false,
    ...(details.outreachId ? { blockingOutreachId: details.outreachId } : {}),
    ...(details.status ? { blockingStatus: details.status } : {}),
    ...(details.nextAttemptAt
      ? { blockingNextAttemptAt: details.nextAttemptAt }
      : {}),
  };
}

export async function getOutreachSendabilityBatch(
  inputs: readonly OutreachSendabilityInput[],
  now: Date = new Date(),
): Promise<OutreachSendability[]> {
  if (inputs.length === 0) return [];

  const showIds = Array.from(new Set(inputs.map((input) => input.showId)));
  const contactIds = Array.from(new Set(inputs.map((input) => input.contactId)));
  const [shows, targetContacts, deliverySettings] = await Promise.all([
    db.show.findMany({
      where: { id: { in: showIds } },
      select: {
        id: true,
        syncStatus: true,
        isFestival: true,
        date: true,
        festivalNycStatus: true,
        dismissedAt: true,
        artists: {
          where: { rejectedAt: null },
          select: { artistId: true },
        },
      },
    }),
    db.contact.findMany({
      where: { id: { in: contactIds } },
      select: {
        id: true,
        artistId: true,
        email: true,
        state: true,
      },
    }),
    getResendDeliverySettingsSnapshot(),
  ]);
  const { testOverride, bccEmails } = deliverySettings;
  const showById = new Map(shows.map((show) => [show.id, show]));
  const targetById = new Map(
    targetContacts.map((contact) => [contact.id, contact]),
  );
  const artistIds = Array.from(
    new Set(targetContacts.map((contact) => contact.artistId)),
  );
  const allArtistContacts =
    artistIds.length === 0
      ? []
      : await db.contact.findMany({
          where: { artistId: { in: artistIds } },
          orderBy: { id: "asc" },
          select: {
            id: true,
            artistId: true,
            email: true,
            state: true,
          },
        });
  const contactsByArtist = new Map<string, DeliveryPolicyContact[]>();
  for (const contact of allArtistContacts) {
    const contacts = contactsByArtist.get(contact.artistId) ?? [];
    contacts.push(contact);
    contactsByArtist.set(contact.artistId, contacts);
  }
  const emailsByArtist = new Map<string, string[]>();
  for (const [artistId, contacts] of contactsByArtist) {
    emailsByArtist.set(artistId, activeContactRecipientEmails(contacts));
  }
  const suppressionCandidates = normalizeEmails([
    ...inputs.flatMap((input) => {
      const contact = targetById.get(input.contactId);
      if (!contact) return [];
      return input.festivalAllContacts || input.allContacts
        ? emailsByArtist.get(contact.artistId) ?? []
        : contact.state === "active" && contact.email
          ? [contact.email]
          : [];
    }),
    ...bccEmails,
    ...(testOverride ? [testOverride] : []),
  ]);
  const suppressions =
    suppressionCandidates.length === 0
      ? []
      : await db.emailSuppression.findMany({
          where: { normalizedEmail: { in: suppressionCandidates } },
          select: { normalizedEmail: true },
        });
  const suppressedEmails = suppressions.map((row) => row.normalizedEmail);

  const relevantOutreaches =
    showIds.length === 0 || artistIds.length === 0
      ? []
      : await db.outreach.findMany({
          where: {
            kind: "original",
            showId: { in: showIds },
            OR: [
              { artistId: { in: artistIds } },
              {
                coveredArtists: {
                  some: { artistId: { in: artistIds } },
                },
              },
            ],
            status: {
              in: [
                "sent",
                "scheduled",
                "retry_scheduled",
                "queued",
                "failed",
                "manual_review",
              ],
            },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: {
            coveredArtists: {
              orderBy: { artistId: "asc" },
              select: { artistId: true },
            },
          },
        });
  const attempts =
    relevantOutreaches.length === 0
      ? []
      : await db.outreachSendAttempt.findMany({
          where: {
            outreachId: { in: relevantOutreaches.map((row) => row.id) },
          },
        });
  const attemptByKey = new Map(
    attempts.map((attempt) => [attempt.idempotencyKey, attempt]),
  );
  const outreachesByTarget = new Map<string, typeof relevantOutreaches>();
  for (const outreach of relevantOutreaches) {
    const coveredIds = new Set([
      outreach.artistId,
      ...outreach.coveredArtists.map((row) => row.artistId),
    ]);
    for (const artistId of coveredIds) {
      const key = `${outreach.showId}\u0000${artistId}`;
      const rows = outreachesByTarget.get(key) ?? [];
      rows.push(outreach);
      outreachesByTarget.set(key, rows);
    }
  }

  return inputs.map((input) => {
    const show = showById.get(input.showId);
    if (!show) return blockedSendability(input, "Show not found");
    if (input.festivalRecipientPartition && !show.isFestival) {
      return blockedSendability(input, "Recipient partitions require a festival");
    }
    if (
      input.festivalRecipientPartition &&
      (input.festivalAllContacts || input.allContacts || !input.singleRecipient)
    ) {
      return blockedSendability(input, "Festival recipient partitions require one selected recipient");
    }
    if (show.syncStatus !== "active") {
      return blockedSendability(input, showInactiveError(show.syncStatus));
    }
    const festivalBlocked = festivalOutreachBlockingReason(show, "original");
    if (festivalBlocked) {
      return blockedSendability(input, festivalBlocked);
    }

    const contact = targetById.get(input.contactId);
    if (!contact) return blockedSendability(input, "Contact not found");
    const artistContacts = contactsByArtist.get(contact.artistId) ?? [];
    const initialPolicy = evaluateOutreachDeliveryPolicy({
      showSyncStatus: show.syncStatus,
      associationExists: show.artists.some(
        (artist) => artist.artistId === contact.artistId,
      ),
      artistId: contact.artistId,
      contactId: contact.id,
      subject: "",
      contact,
      artistContacts,
      stored: null,
      attempt: null,
      from: deliverySettings.from,
      testOverride,
      bccEmails,
      sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
      sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
      sentMailCopyConfigurationError:
        deliverySettings.sentMailCopyConfigurationError,
      suppressedEmails,
      allowMissingFrom: true,
      requestedFullTeamSend: input.singleRecipient
        ? false
        : input.festivalAllContacts || input.allContacts
          ? true
          : undefined,
      requestedFestivalAllContactsSend: input.festivalAllContacts,
      requestedRecipientDeliveryMode: input.recipientDeliveryMode,
      requireSelectedRecipient: input.allContacts === true,
    });
    if (!initialPolicy.ok) {
      return blockedSendability(input, initialPolicy.error, {
        artistId: contact.artistId,
        fullTeamSend:
          input.festivalAllContacts === true,
        festivalAllContactsSend:
          input.festivalAllContacts === true &&
          activeContactRecipientEmails(artistContacts).length > 1,
      });
    }
    const recipients = initialPolicy.currentRecipients;
    const allRows =
      outreachesByTarget.get(`${input.showId}\u0000${contact.artistId}`) ?? [];
    const recipientEmail = normalizeEmails([contact.email ?? ""])[0] ?? "";
    const existingOtherRecipient = input.festivalRecipientPartition
      ? allRows.find(
          (row) =>
            row.contactId === contact.id &&
            !festivalRecipientCovers(row, recipientEmail),
        )
      : null;
    if (existingOtherRecipient) {
      return blockedSendability(
        input,
        "This contact has an existing immutable outreach for a different recipient address",
        { artistId: contact.artistId, outreachId: existingOtherRecipient.id, status: existingOtherRecipient.status },
      );
    }
    const rows = allRows.filter(
      (row) =>
        !input.festivalRecipientPartition ||
        festivalRecipientCovers(row, recipientEmail),
    );
    const details = {
      artistId: contact.artistId,
      recipients,
      recipientDeliveryMode: initialPolicy.recipientDeliveryMode,
      primaryRecipientEmail: initialPolicy.primaryRecipientEmail,
      toRecipients: initialPolicy.policy.to,
      ccRecipients: initialPolicy.policy.cc,
      providerLayouts: resolvedProviderLayouts(initialPolicy),
      testSend: initialPolicy.policy.testSend,
      fullTeamSend: initialPolicy.fullTeamSend,
      festivalAllContactsSend:
        initialPolicy.festivalAllContactsSend,
    };

    const sent = rows.find((row) => row.status === "sent");
    if (sent) {
      return blockedSendability(input, "Already sent for this artist on this show", {
        ...details,
        outreachId: sent.id,
        status: sent.status,
      });
    }
    const scheduled = rows.find((row) => row.status === "scheduled");
    if (scheduled) {
      return blockedSendability(
        input,
        "Already scheduled for this artist on this show",
        {
          ...details,
          outreachId: scheduled.id,
          status: scheduled.status,
          nextAttemptAt: scheduled.nextAttemptAt ?? scheduled.scheduledFor,
        },
      );
    }
    const retryScheduled = rows.find(
      (row) => row.status === "retry_scheduled",
    );
    if (retryScheduled) {
      const retryAttempt = attemptByKey.get(retryScheduled.idempotencyKey);
      if (retryAttempt) {
        const retryDecision = evaluateAttemptRetryEligibility(
          retryAttempt,
          now,
          deliverySettings.credentialScope,
        );
        if (!retryDecision.ok) {
          return blockedSendability(input, retryDecision.error, {
            ...details,
            outreachId: retryScheduled.id,
            status: retryScheduled.status,
          });
        }
        const retryContact =
          artistContacts.find(
            (candidate) => candidate.id === retryScheduled.contactId,
          ) ?? null;
        const retryPolicy = evaluateOutreachDeliveryPolicy({
          showSyncStatus: show.syncStatus,
          associationExists: true,
          artistId: retryScheduled.artistId,
          contactId: retryScheduled.contactId,
          subject: retryScheduled.finalSubject,
          contact: retryContact,
          artistContacts,
          stored: retryScheduled,
          attempt: retryAttempt,
          from: deliverySettings.from,
          testOverride,
          bccEmails,
          sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
          sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
          sentMailCopyConfigurationError:
            deliverySettings.sentMailCopyConfigurationError,
          suppressedEmails,
          configurationError: getResendConfigurationError(
            deliverySettings.apiKey,
            deliverySettings.from,
          ),
        });
        if (!retryPolicy.ok) {
          return blockedSendability(input, retryPolicy.error, {
            ...details,
            outreachId: retryScheduled.id,
            status: retryScheduled.status,
          });
        }
      }
      return blockedSendability(input, "Automatic retry is already scheduled", {
        ...details,
        outreachId: retryScheduled.id,
        status: retryScheduled.status,
        nextAttemptAt: retryScheduled.nextAttemptAt,
      });
    }
    const manualReview = rows.find(
      (row) =>
        row.status === "manual_review" &&
        !isNonBlockingLegacyUnknownAttempt(
          attemptByKey.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          attemptByKey.get(row.idempotencyKey),
        ),
    );
    if (manualReview) {
      return blockedSendability(
        input,
        manualReview.error ?? "A previous send requires manual review",
        {
          ...details,
          outreachId: manualReview.id,
          status: manualReview.status,
        },
      );
    }

    const failedForAnotherContact = rows.find(
      (row) =>
        row.status === "failed" &&
        row.contactId !== contact.id &&
        !isNonBlockingLegacyUnknownAttempt(
          attemptByKey.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          attemptByKey.get(row.idempotencyKey),
        ) &&
        hasProtectedCurrentSendState(
          row,
          attemptByKey.has(row.idempotencyKey),
        ),
    );
    if (failedForAnotherContact) {
      return blockedSendability(
        input,
        "A previous failed send for this artist must be recovered with its original recipient snapshot",
        {
          ...details,
          outreachId: failedForAnotherContact.id,
          status: failedForAnotherContact.status,
        },
      );
    }

    const candidate =
      rows.find((row) => row.status === "queued") ??
      rows.find(
        (row) => row.status === "failed" && row.contactId === contact.id,
      ) ??
      rows.find(
        (row) =>
          row.status === "manual_review" &&
          row.contactId === contact.id &&
          (isNonBlockingLegacyUnknownAttempt(
            attemptByKey.get(row.idempotencyKey),
          ) ||
            isDefinitiveConfigurationRejection(
              attemptByKey.get(row.idempotencyKey),
            )),
      );
    if (!candidate) {
      return {
        ...input,
        ...details,
        sendable: true,
        mode: "new",
        reason: null,
      };
    }
    if (
      candidate.status === "queued" &&
      !isStaleOutreachClaim(candidate.claimedAt, now)
    ) {
      return blockedSendability(input, "Send already in progress", {
        ...details,
        outreachId: candidate.id,
        status: candidate.status,
      });
    }
    if (
      candidate.status === "queued" &&
      candidate.contactId !== contact.id
    ) {
      return blockedSendability(
        input,
        "A previous queued send must be recovered with its original contact",
        {
          ...details,
          outreachId: candidate.id,
          status: candidate.status,
        },
      );
    }

    const attempt = attemptByKey.get(candidate.idempotencyKey);
    if (isDefinitiveConfigurationRejection(attempt)) {
      return {
        ...input,
        ...details,
        sendable: true,
        mode: "new",
        reason: null,
      };
    }
    if (isNonBlockingLegacyUnknownAttempt(attempt)) {
      return {
        ...input,
        ...details,
        sendable: true,
        mode: "new",
        reason: null,
      };
    }
    if (!attempt) {
      if (!canReplaceUnattemptedOutreachSnapshot(candidate, false)) {
        return blockedSendability(input, MANUAL_REVIEW_LEGACY, {
          ...details,
          outreachId: candidate.id,
          status: candidate.status,
        });
      }
      return {
        ...input,
        ...details,
        sendable: true,
        mode: "new",
        reason: null,
      };
    }

    const retryDecision = evaluateAttemptRetryEligibility(
      attempt,
      now,
      deliverySettings.credentialScope,
    );
    if (!retryDecision.ok) {
      return blockedSendability(input, retryDecision.error, {
        ...details,
        outreachId: candidate.id,
        status: candidate.status,
      });
    }
    if (
      candidate.festivalAllContactsSend !==
      initialPolicy.festivalAllContactsSend
    ) {
      return blockedSendability(
        input,
        "Existing retry uses a different festival recipient mode",
        {
          ...details,
          outreachId: candidate.id,
          status: candidate.status,
        },
      );
    }
    if (
      input.festivalRecipientPartition &&
      !candidate.festivalRecipientPartition
    ) {
      return blockedSendability(
        input,
        "Existing recipient coverage has a different delivery mode",
        { ...details, outreachId: candidate.id, status: candidate.status },
      );
    }
    if (
      input.recipientDeliveryMode &&
      candidate.recipientDeliveryMode !== input.recipientDeliveryMode
    ) {
      return blockedSendability(
        input,
        "Existing retry uses a different recipient delivery mode",
        {
          ...details,
          outreachId: candidate.id,
          status: candidate.status,
        },
      );
    }
    const currentPolicy = evaluateOutreachDeliveryPolicy({
      showSyncStatus: show.syncStatus,
      associationExists: true,
      artistId: candidate.artistId,
      contactId: candidate.contactId,
      subject: candidate.finalSubject,
      contact,
      artistContacts,
      stored: candidate,
      attempt,
      from: deliverySettings.from,
      testOverride,
      bccEmails,
      sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
      sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
      sentMailCopyConfigurationError:
        deliverySettings.sentMailCopyConfigurationError,
      suppressedEmails,
    });
    if (!currentPolicy.ok) {
      return blockedSendability(input, currentPolicy.error, {
        ...details,
        outreachId: candidate.id,
        status: candidate.status,
      });
    }
    return {
      ...input,
      ...details,
      recipients: currentPolicy.currentRecipients,
      recipientDeliveryMode: currentPolicy.recipientDeliveryMode,
      primaryRecipientEmail: currentPolicy.primaryRecipientEmail,
      toRecipients: currentPolicy.policy.to,
      ccRecipients: currentPolicy.policy.cc,
      providerLayouts: resolvedProviderLayouts(currentPolicy),
      testSend: currentPolicy.policy.testSend,
      fullTeamSend: currentPolicy.fullTeamSend,
      festivalAllContactsSend:
        currentPolicy.festivalAllContactsSend,
      sendable: true,
      mode: "retry",
      reason: null,
      blockingOutreachId: candidate.id,
      blockingStatus: candidate.status,
    };
  });
}

function followUpResult(
  parentOutreachId: string,
  state: FollowUpEligibility["state"],
  reason: string | null,
  details: {
    mode?: FollowUpEligibility["mode"];
    followUpOutreachId?: string;
    followUpStatus?: string;
    nextAttemptAt?: Date | null;
    recipients?: string[];
    recipientDeliveryMode?: RecipientDeliveryMode;
    primaryRecipientEmail?: string | null;
    toRecipients?: string[];
    ccRecipients?: string[];
    providerLayouts?: Array<{ to: string[]; cc: string[] }>;
    testSend?: boolean;
    fullTeamSend?: boolean;
    contactId?: string | null;
  } = {},
): FollowUpEligibility {
  return {
    parentOutreachId,
    eligible: state === "eligible",
    state,
    mode: state === "eligible" ? (details.mode ?? "new") : null,
    reason,
    recipients: details.recipients ?? [],
    recipientDeliveryMode:
      details.recipientDeliveryMode ?? DEFAULT_RECIPIENT_DELIVERY_MODE,
    primaryRecipientEmail: details.primaryRecipientEmail ?? null,
    toRecipients: details.toRecipients ?? [],
    ccRecipients: details.ccRecipients ?? [],
    providerLayouts: details.providerLayouts ?? [],
    testSend: details.testSend ?? false,
    fullTeamSend: details.fullTeamSend ?? false,
    ...(details.contactId ? { contactId: details.contactId } : {}),
    ...(details.followUpOutreachId
      ? { followUpOutreachId: details.followUpOutreachId }
      : {}),
    ...(details.followUpStatus
      ? { followUpStatus: details.followUpStatus }
      : {}),
    ...(details.nextAttemptAt
      ? { nextAttemptAt: details.nextAttemptAt }
      : {}),
  };
}

export async function getFollowUpEligibilityBatch(
  parentOutreachIds: readonly string[],
  now: Date = new Date(),
): Promise<FollowUpEligibility[]> {
  if (parentOutreachIds.length === 0) return [];
  const ids = Array.from(new Set(parentOutreachIds));
  const [parents, deliverySettings] = await Promise.all([
    db.outreach.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        kind: true,
        parentOutreachId: true,
        idempotencyKey: true,
        providerMessageId: true,
        providerMessageIds: true,
        showId: true,
        artistId: true,
        contactId: true,
        festivalAllContactsSend: true,
        festivalRecipientPartition: true,
        recipientEmails: true,
        recipientDeliveryMode: true,
        primaryRecipientEmail: true,
        expectedRecipientContactId: true,
        expectedRecipientArtistId: true,
        expectedRecipientEmail: true,
        expectedRecipientUpdatedAt: true,
        coveredArtists: {
          orderBy: { artistId: "asc" },
          select: {
            artistId: true,
            artist: { select: { name: true, customName: true } },
          },
        },
        fullTeamSend: true,
        followUp: {
          select: {
            id: true,
            kind: true,
            parentOutreachId: true,
            idempotencyKey: true,
            providerMessageId: true,
            providerMessageIds: true,
            showId: true,
            artistId: true,
            contactId: true,
            festivalAllContactsSend: true,
            festivalRecipientPartition: true,
            recipientDeliveryMode: true,
            primaryRecipientEmail: true,
            expectedRecipientContactId: true,
            expectedRecipientArtistId: true,
            expectedRecipientEmail: true,
            expectedRecipientUpdatedAt: true,
            finalSubject: true,
            finalHtml: true,
            recipientEmails: true,
            recipientSnapshotState: true,
            fullTeamSend: true,
            status: true,
            error: true,
            scheduledFor: true,
            nextAttemptAt: true,
            claimedAt: true,
            attemptCount: true,
            coveredArtists: {
              orderBy: { artistId: "asc" },
              select: { artistId: true },
            },
          },
        },
      },
    }),
    getResendDeliverySettingsSnapshot(),
  ]);
  const parentById = new Map(parents.map((parent) => [parent.id, parent]));
  const allOutreaches = parents.flatMap((parent) =>
    parent.followUp ? [parent, parent.followUp] : [parent],
  );
  const attempts =
    allOutreaches.length === 0
      ? []
      : await db.outreachSendAttempt.findMany({
          where: {
            idempotencyKey: {
              in: allOutreaches.map((outreach) => outreach.idempotencyKey),
            },
          },
        });
  const attemptByKey = new Map(
    attempts.map((attempt) => [attempt.idempotencyKey, attempt]),
  );
  const artistIds = Array.from(
    new Set(
      parents.flatMap((parent) => [
        parent.artistId,
        ...parent.coveredArtists.map((covered) => covered.artistId),
      ]),
    ),
  );
  const showIds = Array.from(new Set(parents.map((parent) => parent.showId)));
  const [shows, contacts] = await Promise.all([
    db.show.findMany({
      where: { id: { in: showIds } },
      select: {
        id: true,
        syncStatus: true,
        isFestival: true,
        date: true,
        festivalNycStatus: true,
        dismissedAt: true,
        artists: {
          where: { rejectedAt: null },
          select: { artistId: true },
        },
      },
    }),
    db.contact.findMany({
      where: { artistId: { in: artistIds } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        artistId: true,
        email: true,
        state: true,
        updatedAt: true,
      },
    }),
  ]);
  const showById = new Map(shows.map((show) => [show.id, show]));
  const contactsByArtist = new Map<
    string,
    Array<DeliveryPolicyContact & { updatedAt: Date }>
  >();
  for (const contact of contacts) {
    const rows = contactsByArtist.get(contact.artistId) ?? [];
    rows.push(contact);
    contactsByArtist.set(contact.artistId, rows);
  }
  const suppressionCandidates = normalizeEmails([
    ...contacts.flatMap((contact) =>
      contact.state === "active" && contact.email ? [contact.email] : [],
    ),
    ...deliverySettings.bccEmails,
    ...(deliverySettings.testOverride
      ? [deliverySettings.testOverride]
      : []),
  ]);
  const suppressions =
    suppressionCandidates.length === 0
      ? []
      : await db.emailSuppression.findMany({
          where: { normalizedEmail: { in: suppressionCandidates } },
          select: { normalizedEmail: true },
        });
  const suppressedEmails = suppressions.map(
    (suppression) => suppression.normalizedEmail,
  );

  return parentOutreachIds.map((parentOutreachId) => {
    const parent = parentById.get(parentOutreachId);
    const parentAttempt = parent
      ? attemptByKey.get(parent.idempotencyKey)
      : null;
    const parentBlocked = followUpParentBlockingReason(parent, parentAttempt);
    if (parentBlocked) {
      return followUpResult(parentOutreachId, "blocked", parentBlocked);
    }
    if (!parent) {
      return followUpResult(
        parentOutreachId,
        "blocked",
        "Original outreach not found",
      );
    }

    const child = parent.followUp;
    const childAttempt = child
      ? attemptByKey.get(child.idempotencyKey)
      : null;
    let childRecipientIdentity: CustomizeRecipientIdentity | null = null;
    if (child) {
      try {
        childRecipientIdentity = storedExpectedRecipientIdentity(child);
      } catch (error) {
        return followUpResult(
          parent.id,
          "blocked",
          error instanceof Error ? error.message : String(error),
          {
            followUpOutreachId: child.id,
            followUpStatus: child.status,
          },
        );
      }
    }
    if (
      child &&
      (child.kind !== "follow_up" ||
        child.parentOutreachId !== parent.id ||
        child.showId !== parent.showId ||
        child.artistId !== parent.artistId ||
        child.contactId !== childRecipientIdentity?.contactId ||
        child.artistId !== childRecipientIdentity?.artistId ||
        child.festivalAllContactsSend !== parent.festivalAllContactsSend ||
        child.festivalRecipientPartition !== parent.festivalRecipientPartition ||
        (parent.festivalRecipientPartition &&
          !sameEmails(child.recipientEmails, parent.recipientEmails)) ||
        !sameOrderedStrings(
          child.coveredArtists.length > 0
            ? child.coveredArtists.map((covered) => covered.artistId)
            : [child.artistId],
          parent.coveredArtists.length > 0
            ? parent.coveredArtists.map((covered) => covered.artistId)
            : [parent.artistId],
        ))
    ) {
      return followUpResult(
        parent.id,
        "blocked",
        "Stored follow-up identity conflicts with its original outreach",
        {
          followUpOutreachId: child.id,
          followUpStatus: child.status,
        },
      );
    }
    if (
      child &&
      isConclusiveRealOutreachAcceptance(child, childAttempt)
    ) {
      const requestBatch = parseResendRequestBatchSnapshot(
        childAttempt?.providerRequest,
      );
      const deliveryMode = isRecipientDeliveryMode(
        child.recipientDeliveryMode,
      )
        ? child.recipientDeliveryMode
        : DEFAULT_RECIPIENT_DELIVERY_MODE;
      const layout = recipientDeliveryLayout(
        child.recipientEmails,
        child.primaryRecipientEmail,
        deliveryMode,
      );
      return followUpResult(parent.id, "sent", "Follow-up already sent", {
        contactId: child.contactId,
        followUpOutreachId: child.id,
        followUpStatus: child.status,
        recipients: child.recipientEmails,
        recipientDeliveryMode: deliveryMode,
        primaryRecipientEmail: child.primaryRecipientEmail,
        toRecipients: requestBatch?.requests[0]?.to ?? layout.to,
        ccRecipients: requestBatch?.requests[0]?.cc ?? layout.cc,
        providerLayouts:
          requestBatch?.requests.map((request) => ({
            to: request.to,
            cc: request.cc,
          })) ?? [layout],
        testSend: childAttempt?.testSend ?? false,
      });
    }
    if (child?.status === "sent") {
      return followUpResult(
        parent.id,
        "blocked",
        "Follow-up is marked sent without conclusive current provider proof",
        {
          contactId: child.contactId,
          followUpOutreachId: child.id,
          followUpStatus: child.status,
          recipients: child.recipientEmails,
          recipientDeliveryMode: isRecipientDeliveryMode(
            child.recipientDeliveryMode,
          )
            ? child.recipientDeliveryMode
            : DEFAULT_RECIPIENT_DELIVERY_MODE,
          primaryRecipientEmail: child.primaryRecipientEmail,
          providerLayouts:
            parseResendRequestBatchSnapshot(
              childAttempt?.providerRequest,
            )?.requests.map((request) => ({
              to: request.to,
              cc: request.cc,
            })) ?? [],
          testSend: childAttempt?.testSend ?? false,
        },
      );
    }
    if (
      child &&
      (child.status === "scheduled" ||
        child.status === "retry_scheduled" ||
        (child.status === "queued" &&
          !isStaleOutreachClaim(child.claimedAt, now)))
    ) {
      const deliveryMode = isRecipientDeliveryMode(
        child.recipientDeliveryMode,
      )
        ? child.recipientDeliveryMode
        : DEFAULT_RECIPIENT_DELIVERY_MODE;
      const layout = recipientDeliveryLayout(
        child.recipientEmails,
        child.primaryRecipientEmail,
        deliveryMode,
      );
      return followUpResult(
        parent.id,
        "pending",
        child.status === "queued"
          ? "Follow-up send is in progress"
          : child.status === "retry_scheduled"
            ? "Follow-up retry is scheduled"
            : "Follow-up is scheduled",
        {
          contactId: child.contactId,
          followUpOutreachId: child.id,
          followUpStatus: child.status,
          nextAttemptAt: child.nextAttemptAt ?? child.scheduledFor,
          recipients: child.recipientEmails,
          recipientDeliveryMode: deliveryMode,
          primaryRecipientEmail: child.primaryRecipientEmail,
          toRecipients: layout.to,
          ccRecipients: layout.cc,
          providerLayouts:
            deliveryMode === "individual_threads"
              ? child.recipientEmails.map((email) => ({
                  to: [email],
                  cc: [],
                }))
              : [layout],
          testSend: childAttempt?.testSend ?? false,
        },
      );
    }

    let mode: FollowUpEligibility["mode"] = "new";
    if (child) {
      if (
        childAttempt &&
        isNonemptyProviderMessageId(childAttempt.providerMessageId) &&
        childAttempt.testSend !== true
      ) {
        return followUpResult(
          parent.id,
          "blocked",
          "Follow-up provider acceptance requires review",
          {
            followUpOutreachId: child.id,
            followUpStatus: child.status,
          },
        );
      }
      if (
        child.status === "manual_review" &&
        !isNonBlockingLegacyUnknownAttempt(childAttempt) &&
        !isDefinitiveConfigurationRejection(childAttempt)
      ) {
        return followUpResult(
          parent.id,
          "blocked",
          child.error ?? "Follow-up requires manual review",
          {
            followUpOutreachId: child.id,
            followUpStatus: child.status,
          },
        );
      }
      if (
        isDefinitiveConfigurationRejection(childAttempt) ||
        isNonBlockingLegacyUnknownAttempt(childAttempt) ||
        (child.status === "cancelled" &&
          !!childAttempt &&
          isDefinitivelyUnsentOutreachAttempt(childAttempt)) ||
        (isNonemptyProviderMessageId(childAttempt?.providerMessageId) &&
          childAttempt.testSend === true &&
          ["accepted", "delivery_failed"].includes(childAttempt.status))
      ) {
        mode = "new";
      } else if (childAttempt) {
        const retry = evaluateAttemptRetryEligibility(
          childAttempt,
          now,
          deliverySettings.credentialScope,
        );
        if (!retry.ok) {
          return followUpResult(parent.id, "blocked", retry.error, {
            followUpOutreachId: child.id,
            followUpStatus: child.status,
          });
        }
        mode = "retry";
      } else if (!canReplaceUnattemptedOutreachSnapshot(child, false)) {
        return followUpResult(parent.id, "blocked", MANUAL_REVIEW_LEGACY, {
          followUpOutreachId: child.id,
          followUpStatus: child.status,
        });
      }
    }

    const show = showById.get(parent.showId);
    const festivalBlocked = festivalOutreachBlockingReason(
      show,
      "follow_up",
      now,
    );
    if (festivalBlocked) {
      return followUpResult(
        parent.id,
        "blocked",
        festivalBlocked,
        {
          followUpOutreachId: child?.id,
          followUpStatus: child?.status,
        },
      );
    }
    const coveredArtistIds =
      parent.coveredArtists.length > 0
        ? parent.coveredArtists.map((covered) => covered.artistId)
        : [parent.artistId];
    const currentRecipients = followUpRecipientsForSnapshot(
      coveredArtistIds,
      contacts,
      parent,
    );
    const unsuppressedRecipients = currentRecipients.filter(
      (email) => !suppressedEmails.includes(email),
    );
    const preferredContactId =
      mode === "retry" ||
      (child?.status === "cancelled" &&
        child.error === "Operator reviewed bounced outreach for resend")
        ? child?.contactId
        : parent.contactId;
    const contact = currentFollowUpContact(
      parent.artistId,
      unsuppressedRecipients,
      contacts,
      preferredContactId,
    );
    if (!contact) {
      return followUpResult(parent.id, "blocked", "No current active management email is available for follow-up", {
        followUpOutreachId: child?.id,
        followUpStatus: child?.status,
      });
    }
    const artistContacts = contactsByArtist.get(parent.artistId) ?? [];
    const policy = evaluateOutreachDeliveryPolicy({
      showSyncStatus: show?.syncStatus ?? null,
      associationExists:
        coveredArtistIds.every((artistId) =>
          show?.artists.some(
            (association) => association.artistId === artistId,
          ),
        ),
      artistId: parent.artistId,
      contactId: contact.id,
      subject: mode === "retry" && child ? child.finalSubject : "",
      contact,
      artistContacts,
      stored: mode === "retry" && child ? child : null,
      attempt: mode === "retry" && childAttempt ? childAttempt : null,
      from: deliverySettings.from,
      testOverride: deliverySettings.testOverride,
      bccEmails: deliverySettings.bccEmails,
      sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
      sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
      sentMailCopyConfigurationError:
        deliverySettings.sentMailCopyConfigurationError,
      suppressedEmails,
      allowMissingFrom: mode === "new",
      requestedRecipientEmails: currentRecipients,
      requestedFestivalAllContactsSend:
        parent.festivalAllContactsSend,
      requestedRecipientDeliveryMode:
        mode === "retry" && child
          ? isRecipientDeliveryMode(child.recipientDeliveryMode)
            ? child.recipientDeliveryMode
            : DEFAULT_RECIPIENT_DELIVERY_MODE
          : isRecipientDeliveryMode(parent.recipientDeliveryMode)
            ? parent.recipientDeliveryMode === "legacy_multi_to"
              ? DEFAULT_RECIPIENT_DELIVERY_MODE
              : parent.recipientDeliveryMode
            : DEFAULT_RECIPIENT_DELIVERY_MODE,
      preserveFestivalAllContactsSend: true,
    });
    if (!policy.ok) {
      return followUpResult(parent.id, "blocked", policy.error, {
        followUpOutreachId: child?.id,
        followUpStatus: child?.status,
      });
    }
    return followUpResult(parent.id, "eligible", null, {
      contactId: contact.id,
      mode,
      recipients: policy.currentRecipients,
      recipientDeliveryMode: policy.recipientDeliveryMode,
      primaryRecipientEmail: policy.primaryRecipientEmail,
      toRecipients: policy.policy.to,
      ccRecipients: policy.policy.cc,
      providerLayouts: resolvedProviderLayouts(policy),
      testSend: policy.policy.testSend,
      fullTeamSend: policy.fullTeamSend,
      followUpOutreachId: child?.id,
      followUpStatus: child?.status,
    });
  });
}

type CapturedTrajectoryPreparation<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

async function captureTrajectoryPreparation<T>(
  prepare: () => Promise<T>,
): Promise<CapturedTrajectoryPreparation<T>> {
  try {
    return { ok: true, value: await prepare() };
  } catch (error) {
    const message = trajectoryActionErrorMessage(error);
    if (!message) throw error;
    return { ok: false, error: message };
  }
}

async function prepareOriginalOutreach(
  input: SendOutreachInput,
): Promise<PreparedOutreach | { error: string; trajectoryError?: boolean }> {
  const {
    showId,
    contactId,
    subjectOverride,
    htmlOverride,
    singleRecipient,
    allContacts,
    expectedRecipientIdentity,
    trajectoryContext,
    festivalCoveredArtistIds,
    festivalAllContacts,
    festivalRecipientPartition,
    recipientDeliveryMode,
    expectedRecipientEmails,
  } = input;
  if (
    festivalRecipientPartition &&
    (!singleRecipient || allContacts || festivalAllContacts)
  ) {
    return { error: "Festival recipient partitions require one selected recipient" };
  }
  const [sendability] = await getOutreachSendabilityBatch([
    {
      showId,
      contactId,
      singleRecipient,
      allContacts,
      festivalAllContacts,
      festivalRecipientPartition,
      recipientDeliveryMode,
    },
  ]);
  if (!sendability.sendable) {
    return { error: sendability.reason ?? "Outreach is not sendable" };
  }
  if (
    expectedRecipientEmails &&
    !sameEmails(sendability.recipients, [...expectedRecipientEmails])
  ) {
    return { error: "Confirmed festival recipient changed; review outreach again" };
  }

  const [show, contact, utmSettings] = await Promise.all([
    db.show.findUnique({ where: { id: showId } }),
    db.contact.findUnique({
      where: { id: contactId },
      include: { artist: true },
    }),
    readEmailUtmSettingsSnapshot(),
  ]);
  if (!show) return { error: "Show not found" };
  if (show.syncStatus !== "active") {
    return { error: showInactiveError(show.syncStatus) };
  }
  const festivalBlocked = festivalOutreachBlockingReason(show, "original");
  if (festivalBlocked) return { error: festivalBlocked };
  if (!contact) return { error: "Contact not found" };
  if (contact.state !== "active") {
    return { error: "Selected contact is quarantined" };
  }
  const identityError = expectedRecipientIdentity
    ? customizeRecipientIdentityError(contact, expectedRecipientIdentity)
    : null;
  if (identityError) return { error: identityError };
  const currentRecipientIdentity = customizeRecipientIdentity(contact);
  if (!currentRecipientIdentity) {
    return { error: "Selected contact has no valid active recipient address" };
  }
  if (
    expectedRecipientEmails &&
    !sameEmails([currentRecipientIdentity.normalizedEmail], [...expectedRecipientEmails])
  ) {
    return { error: "Confirmed festival recipient changed; review outreach again" };
  }
  const coveredArtistIds = Array.from(
    new Set(
      (festivalCoveredArtistIds?.length
        ? festivalCoveredArtistIds
        : [contact.artistId]
      ).map((artistId) => artistId.trim()).filter(Boolean),
    ),
  ).sort();
  if (!coveredArtistIds.includes(contact.artistId)) {
    return { error: "Festival manager coverage must include the contact artist" };
  }
  const multiArtistFestival = coveredArtistIds.length > 1;
  const templatePurpose: EmailTemplatePurpose = multiArtistFestival
    ? "festival_multi_artist"
    : originalTemplatePurposeForShow(show);
  if (multiArtistFestival && !show.isFestival) {
    return { error: "Multi-artist manager outreach requires a festival" };
  }
  if (festivalRecipientPartition && !show.isFestival) {
    return { error: "Recipient partitions require a festival" };
  }
  const coveredAssociations = await db.showArtist.findMany({
    where: {
      showId,
      artistId: { in: coveredArtistIds },
      rejectedAt: null,
    },
    select: {
      artistId: true,
      artist: {
        select: {
          name: true,
          customName: true,
          contacts: {
            where: { state: "active", email: { not: null } },
            select: { email: true },
          },
        },
      },
    },
  });
  if (coveredAssociations.length !== coveredArtistIds.length) {
    return { error: "One or more covered artists are no longer on this festival" };
  }
  if (multiArtistFestival) {
    const managerEmail = normalizeEmails([contact.email ?? ""])[0];
    if (
      !managerEmail ||
      coveredAssociations.some(
        ({ artist }) =>
          !normalizeEmails(
            artist.contacts.flatMap((candidate) =>
              candidate.email ? [candidate.email] : [],
            ),
          ).includes(managerEmail),
      )
    ) {
      return {
        error:
          "Covered festival artists no longer share the selected manager email",
      };
    }
  }
  const association = await db.showArtist.findUnique({
    where: {
      showId_artistId: { showId, artistId: contact.artistId },
    },
    select: { showId: true, rejectedAt: true },
  });
  if (!association || association.rejectedAt) {
    return { error: artistNotOnShowError() };
  }
  const capturedTemplate = await captureTrajectoryPreparation(() =>
    runAfterActionableTrajectoryValidation(
      trajectoryContext,
      { showId, artistId: contact.artistId },
      () =>
        multiArtistFestival
          ? ensureFestivalMultiArtistTemplate()
          : ensureOriginalTemplateForShow(show),
    ),
  );
  if (!capturedTemplate.ok) {
    return {
      error: capturedTemplate.error,
      trajectoryError: true,
    };
  }
  const template = {
    ...capturedTemplate.value,
    ...(sendability.mode === "retry" ||
    (subjectOverride?.trim() && htmlOverride?.trim())
      ? {}
      : await readFestivalShowTemplate(show, capturedTemplate.value)),
  };
  if (template.purpose !== templatePurpose) {
    return { error: "The selected outreach template purpose is unavailable" };
  }

  const coveredArtistNames = coveredAssociations.map(({ artist }) =>
    artistDisplayName(artist),
  );
  const trackingArtistName = multiArtistFestival
    ? coveredArtistNames.join(", ")
    : artistDisplayName(contact.artist);
  const vars = await buildVarsForShow({
    artistName: trackingArtistName,
    venueName: show.venueName,
    showDate: show.date,
    managerName: contact.name,
    eventName: show.eventName,
    city: show.city,
    state: show.state,
    countryCode: show.countryCode,
    countryName: show.countryName,
  });
  const normalizedSubjectOverride = normalizeLegacyRateTemplateVariable(
    subjectOverride?.trim() ?? "",
  );
  const normalizedHtmlOverride = normalizeLegacyRateTemplateHtml(
    htmlOverride?.trim() ?? "",
  );

  return {
    kind: "original",
    parentOutreachId: null,
    trajectoryRecommendationId:
      trajectoryContext?.recommendationId ?? null,
    trajectoryContext: trajectoryContext ?? null,
    showId,
    artistId: contact.artistId,
    contactId,
    templateId: template.id,
    templatePurpose,
    recipients: sendability.recipients,
    recipientDeliveryMode:
      sendability.recipientDeliveryMode ??
      DEFAULT_RECIPIENT_DELIVERY_MODE,
    primaryRecipientEmail: sendability.primaryRecipientEmail ?? null,
    fullTeamSend: sendability.fullTeamSend,
    festivalAllContactsSend:
      sendability.festivalAllContactsSend ?? false,
    festivalRecipientPartition: festivalRecipientPartition === true,
    subject: normalizedSubjectOverride || applyTemplate(template.subject, vars),
    html: normalizedHtmlOverride
      ? appendEmailUtmToHtml(
          normalizedHtmlOverride,
          "original",
          trackingArtistName,
          utmSettings,
          show.isFestival ? show.festivalUtmCampaign : null,
        )
      : renderTrackedEmailHtml(
          template.htmlBody,
          vars,
          "original",
          trackingArtistName,
          utmSettings,
          show.isFestival ? show.festivalUtmCampaign : null,
        ),
    expectedRecipientIdentity:
      expectedRecipientIdentity ?? currentRecipientIdentity,
    coveredArtistIds,
  };
}

async function prepareFollowUpOutreach(
  parentOutreachId: string,
  trajectoryContext?: TrajectoryActionContext,
  overrides: FollowUpContentOverrides = {},
): Promise<PreparedOutreach | { error: string; trajectoryError?: boolean }> {
  const [eligibility] = await getFollowUpEligibilityBatch([
    parentOutreachId,
  ]);
  if (!eligibility?.eligible) {
    return {
      error:
        eligibility?.reason ?? "Original outreach is not eligible for follow-up",
    };
  }
  if (
    overrides.expectedRecipientEmails &&
    !sameEmails(eligibility.recipients, [...overrides.expectedRecipientEmails])
  ) {
    return { error: "Confirmed follow-up recipients changed; review outreach again" };
  }

  if (!eligibility.contactId) {
    return { error: "Current follow-up contact is unavailable" };
  }
  const [parent, selectedContact, utmSettings] = await Promise.all([
    db.outreach.findUnique({
      where: { id: parentOutreachId },
      select: {
        id: true,
        kind: true,
        parentOutreachId: true,
        trajectoryRecommendationId: true,
        showId: true,
        artistId: true,
        contactId: true,
        festivalAllContactsSend: true,
        festivalRecipientPartition: true,
        recipientEmails: true,
        recipientDeliveryMode: true,
        expectedRecipientContactId: true,
        expectedRecipientArtistId: true,
        expectedRecipientEmail: true,
        expectedRecipientUpdatedAt: true,
        coveredArtists: {
          orderBy: { artistId: "asc" },
          select: {
            artistId: true,
            artist: { select: { name: true, customName: true } },
          },
        },
        artist: { select: { name: true, customName: true } },
        show: {
          select: {
            venueName: true,
            date: true,
            eventName: true,
            city: true,
            state: true,
            countryCode: true,
            countryName: true,
            festivalUtmCampaign: true,
            syncStatus: true,
            isFestival: true,
            festivalNycStatus: true,
            dismissedAt: true,
          },
        },
      },
    }),
    db.contact.findUnique({
      where: { id: eligibility.contactId },
      select: {
        id: true,
        artistId: true,
        email: true,
        name: true,
        state: true,
        updatedAt: true,
      },
    }),
    readEmailUtmSettingsSnapshot(),
  ]);
  if (!parent || parent.kind !== "original") {
    return { error: "Original outreach not found" };
  }
  if (parent.show.syncStatus !== "active") {
    return { error: showInactiveError(parent.show.syncStatus) };
  }
  if (parent.show.isFestival && parent.show.dismissedAt) {
    return { error: "Restore this festival before sending follow-up" };
  }
  if (!selectedContact || selectedContact.state !== "active") {
    return { error: "Current follow-up contact is no longer available" };
  }
  if (selectedContact.artistId !== parent.artistId) {
    return {
      error: "Current follow-up contact does not belong to the outreach artist",
    };
  }
  const expectedRecipientIdentity =
    customizeRecipientIdentity(selectedContact);
  if (!expectedRecipientIdentity) {
    return { error: "Current follow-up contact has no valid email address" };
  }
  const coveredArtists =
    parent.coveredArtists.length > 0
      ? parent.coveredArtists
      : [
          {
            artistId: parent.artistId,
            artist: parent.artist,
          },
        ];
  if (
    overrides.expectedCoveredArtistIds &&
    !sameOrderedStrings(
      coveredArtists.map((covered) => covered.artistId).sort(),
      [...overrides.expectedCoveredArtistIds].sort(),
    )
  ) {
    return { error: "Confirmed follow-up artist coverage changed; review outreach again" };
  }
  const associations = await db.showArtist.findMany({
    where: {
      showId: parent.showId,
      artistId: { in: coveredArtists.map((covered) => covered.artistId) },
      rejectedAt: null,
    },
    select: { artistId: true },
  });
  if (associations.length !== coveredArtists.length) {
    return { error: artistNotOnShowError() };
  }
  const capturedTemplate = await captureTrajectoryPreparation(() =>
    runAfterActionableTrajectoryValidation(
      trajectoryContext,
      { showId: parent.showId, artistId: parent.artistId },
      () =>
        ensureFollowUpTemplateForShow(
          parent.show,
          coveredArtists.length,
        ),
    ),
  );
  if (!capturedTemplate.ok) {
    return {
      error: capturedTemplate.error,
      trajectoryError: true,
    };
  }
  const template = capturedTemplate.value;
  const templatePurpose = followUpTemplatePurposeForShow(
    parent.show,
    coveredArtists.length,
  );
  if (template.purpose !== templatePurpose) {
    return { error: "The follow-up template purpose is unavailable" };
  }
  const followUpTemplate = followUpTemplateContentForShow(
    parent.show,
    coveredArtists.length,
    template,
  );

  const trackingArtistName = coveredArtists
    .map((covered) => artistDisplayName(covered.artist))
    .join(", ");
  const vars = await buildVarsForShow({
    artistName: trackingArtistName,
    venueName: parent.show.venueName,
    showDate: parent.show.date,
    managerName: selectedContact.name,
    eventName: parent.show.eventName,
    city: parent.show.city,
    state: parent.show.state,
    countryCode: parent.show.countryCode,
    countryName: parent.show.countryName,
  });
  const normalizedSubjectOverride = normalizeLegacyRateTemplateVariable(
    overrides.subjectOverride?.trim() ?? "",
  );
  const normalizedHtmlOverride = normalizeLegacyRateTemplateHtml(
    overrides.htmlOverride?.trim() ?? "",
  );
  const deliveryMode = resolveFollowUpRecipientDeliveryMode(
    eligibility,
    overrides.recipientDeliveryMode,
  );
  if (!deliveryMode.ok) return { error: deliveryMode.error };
  const recipientDeliveryMode = deliveryMode.recipientDeliveryMode;
  const primaryRecipientEmail =
    recipientDeliveryMode === "cc_thread"
      ? eligibility.recipients.includes(expectedRecipientIdentity.normalizedEmail)
        ? expectedRecipientIdentity.normalizedEmail
        : eligibility.recipients[0] ?? null
      : null;
  return {
    kind: "follow_up",
    parentOutreachId: parent.id,
    trajectoryRecommendationId: parent.trajectoryRecommendationId,
    trajectoryContext: trajectoryContext ?? null,
    showId: parent.showId,
    artistId: parent.artistId,
    contactId: selectedContact.id,
    templateId: template.id,
    templatePurpose,
    recipients: eligibility.recipients,
    recipientDeliveryMode,
    primaryRecipientEmail,
    fullTeamSend: eligibility.fullTeamSend,
    festivalAllContactsSend: parent.festivalAllContactsSend,
    festivalRecipientPartition: parent.festivalRecipientPartition,
    subject:
      eligibility.mode === "new" && normalizedSubjectOverride
        ? normalizedSubjectOverride
        : applyTemplate(followUpTemplate.subject, vars),
    html:
      eligibility.mode === "new" && normalizedHtmlOverride
        ? appendEmailUtmToHtml(
            normalizedHtmlOverride,
            "follow_up",
            trackingArtistName,
            utmSettings,
            parent.show.isFestival
              ? parent.show.festivalUtmCampaign
              : null,
          )
        : renderTrackedEmailHtml(
            followUpTemplate.htmlBody,
            vars,
            "follow_up",
            trackingArtistName,
            utmSettings,
            parent.show.isFestival
              ? parent.show.festivalUtmCampaign
              : null,
          ),
    expectedRecipientIdentity,
    coveredArtistIds: coveredArtists.map((covered) => covered.artistId),
  };
}

async function currentAttempt(
  tx: Prisma.TransactionClient,
  idempotencyKey: string,
): Promise<StoredAttempt | null> {
  return tx.outreachSendAttempt.findUnique({ where: { idempotencyKey } });
}

function claimedOutreach(
  row: {
    id: string;
    kind: OutreachKindValue;
    parentOutreachId: string | null;
    showId: string;
    artistId: string;
    contactId: string | null;
    claimToken: string | null;
    finalSubject: string;
    finalHtml: string;
    recipientEmails: string[];
    recipientSnapshotState: string;
    recipientDeliveryMode: string;
    primaryRecipientEmail: string | null;
    fullTeamSend: boolean;
    festivalAllContactsSend: boolean;
    festivalRecipientPartition: boolean;
    idempotencyKey: string;
    providerMessageId: string | null;
    sentAt: Date | null;
    attemptCount: number;
    expectedRecipientContactId: string | null;
    expectedRecipientArtistId: string | null;
    expectedRecipientEmail: string | null;
    expectedRecipientUpdatedAt: Date | null;
    contact?: {
      id: string;
      artistId: string;
      email: string | null;
      state: "active" | "quarantined";
      isFullTeam?: boolean;
    } | null;
  },
  attempt: StoredAttempt | null,
  automaticRetry: boolean,
  claimRecovery: OutreachClaimRecoveryState,
  preparationRetryCount = 0,
): ClaimedOutreach {
  if (!row.claimToken) throw new Error("Claim token was not persisted");
  return {
    id: row.id,
    kind: row.kind,
    parentOutreachId: row.parentOutreachId,
    showId: row.showId,
    artistId: row.artistId,
    contactId: row.contactId,
    claimToken: row.claimToken,
    finalSubject: row.finalSubject,
    finalHtml: row.finalHtml,
    recipientEmails: row.recipientEmails,
    recipientSnapshotState: row.recipientSnapshotState,
    recipientDeliveryMode: row.recipientDeliveryMode,
    primaryRecipientEmail: row.primaryRecipientEmail,
    fullTeamSend: row.fullTeamSend,
    festivalAllContactsSend: row.festivalAllContactsSend,
    festivalRecipientPartition: row.festivalRecipientPartition,
    idempotencyKey: row.idempotencyKey,
    providerMessageId: row.providerMessageId,
    sentAt: row.sentAt,
    attemptCount: row.attemptCount,
    attempt,
    automaticRetry,
    preparationRetryCount,
    claimRecovery,
    expectedRecipientIdentity: storedExpectedRecipientIdentity(row),
    contact: row.contact ?? null,
  };
}

async function markManualReview(
  tx: Prisma.TransactionClient,
  outreachId: string,
  error: string,
  attemptId?: string,
): Promise<CompletedResult> {
  if (attemptId) {
    await tx.outreachSendAttempt.update({
      where: { id: attemptId },
      data: { status: "manual_review", error, nextAttemptAt: null },
    });
  }
  await tx.outreach.update({
    where: { id: outreachId },
    data: {
      status: "manual_review",
      error,
      scheduledFor: null,
      nextAttemptAt: null,
      claimedAt: null,
      claimToken: null,
    },
  });
  return {
    kind: "complete",
    result: { ok: false, outreachId, error },
  };
}

async function markPolicyCancelled(
  tx: Prisma.TransactionClient,
  outreachId: string,
  attempt: StoredAttempt,
  error: string,
): Promise<CompletedResult> {
  if (!isDefinitivelyUnsentOutreachAttempt(attempt)) {
    return markProviderAcceptanceUncertain(
      tx,
      outreachId,
      attempt.id,
      `${MANUAL_REVIEW_UNCERTAIN}: current delivery policy blocks automatic retry (${error})`,
      attempt.failureDisposition === "in_flight" ? "in_flight" : "uncertain",
    );
  }
  await tx.outreachSendAttempt.updateMany({
    where: {
      id: attempt.id,
      providerMessageId: null,
      providerMessageIds: { equals: [] },
    },
    data: {
      status: "cancelled",
      error,
      failureDisposition: "policy",
      nextAttemptAt: null,
    },
  });
  await tx.outreach.update({
    where: { id: outreachId },
    data: {
      status: "cancelled",
      error,
      scheduledFor: null,
      nextAttemptAt: null,
      claimedAt: null,
      claimToken: null,
    },
  });
  return {
    kind: "complete",
    result: { ok: false, outreachId, error },
  };
}

async function retireDefinitiveConfigurationAttempt(
  tx: Prisma.TransactionClient,
  attempt: StoredAttempt,
): Promise<boolean> {
  if (!isDefinitiveConfigurationRejection(attempt)) return false;
  const retired = await tx.outreachSendAttempt.updateMany({
    where: {
      id: attempt.id,
      providerMessageId: null,
      providerMessageIds: { equals: [] },
      failureDisposition: "configuration",
      firstAttemptAt: { not: null },
      attemptCount: { gt: 0 },
      status: { in: ["request_failed", "manual_review", "cancelled"] },
    },
    data: {
      status: "cancelled",
      nextAttemptAt: null,
    },
  });
  return retired.count === 1;
}

async function applyDeliveryPolicyDecision(
  tx: Prisma.TransactionClient,
  outreach: Pick<ClaimedOutreach, "id" | "attemptCount" | "automaticRetry">,
  attempt: StoredAttempt,
  decision: Extract<OutreachDeliveryPolicyDecision, { ok: false }>,
  now: Date,
  configurationRecovery?: OutreachAttemptRecoveryState,
): Promise<CompletedResult> {
  if (isProviderAcceptanceUnresolvedAttempt(attempt)) {
    return markProviderAcceptanceUncertain(
      tx,
      outreach.id,
      attempt.id,
      `${MANUAL_REVIEW_UNCERTAIN}: current delivery policy blocks automatic retry (${decision.error})`,
      attempt.failureDisposition === "in_flight" ? "in_flight" : "uncertain",
    );
  }
  if (decision.state === "cancelled") {
    return markPolicyCancelled(tx, outreach.id, attempt, decision.error);
  }
  if (decision.state === "manual_review") {
    return markManualReview(tx, outreach.id, decision.error, attempt.id);
  }

  const outage = getOutreachConfigurationOutageState(
    outreach.automaticRetry,
    outreach.attemptCount,
    decision.error,
    now,
  );
  if (configurationRecovery) {
    await tx.outreachSendAttempt.update({
      where: { id: attempt.id },
      data: getOutreachConfigurationAttemptRecoveryData(
        configurationRecovery,
      ),
    });
  }
  await tx.outreach.update({
    where: { id: outreach.id },
    data: {
      status: outage.status,
      error: outage.error,
      nextAttemptAt: outage.nextAttemptAt,
      claimedAt: null,
      claimToken: null,
      ...(configurationRecovery
        ? { lastAttemptAt: configurationRecovery.lastAttemptAt }
        : {}),
    },
  });
  return {
    kind: "complete",
    result: {
      ok: false,
      outreachId: outreach.id,
      error: outage.error,
      ...(outage.retryScheduled
        ? {
            retryScheduled: true,
            nextAttemptAt: outage.nextAttemptAt,
          }
        : {}),
    },
  };
}

async function markProviderAcceptanceUncertain(
  tx: Prisma.TransactionClient,
  outreachId: string,
  attemptId: string,
  error: string,
  disposition: Extract<
    ResendFailureDisposition,
    "uncertain" | "in_flight"
  > = "uncertain",
): Promise<CompletedResult> {
  await tx.outreachSendAttempt.update({
    where: { id: attemptId },
    data: {
      status: "request_failed",
      error,
      failureDisposition: disposition,
      nextAttemptAt: null,
    },
  });
  await tx.outreach.update({
    where: { id: outreachId },
    data: {
      status: "manual_review",
      error,
      scheduledFor: null,
      nextAttemptAt: null,
      claimedAt: null,
      claimToken: null,
    },
  });
  return {
    kind: "complete",
    result: { ok: false, outreachId, error },
  };
}

async function markTerminalFailure(
  tx: Prisma.TransactionClient,
  outreachId: string,
  error: string,
  attemptId?: string,
): Promise<CompletedResult> {
  if (attemptId) {
    await tx.outreachSendAttempt.update({
      where: { id: attemptId },
      data: { error, nextAttemptAt: null },
    });
  }
  await tx.outreach.update({
    where: { id: outreachId },
    data: {
      status: "failed",
      error,
      nextAttemptAt: null,
      claimedAt: null,
      claimToken: null,
    },
  });
  return {
    kind: "complete",
    result: { ok: false, outreachId, error },
  };
}

async function applyRetryDecision(
  tx: Prisma.TransactionClient,
  outreachId: string,
  attempt: StoredAttempt,
  now: Date,
): Promise<CompletedResult | null> {
  const decision = evaluateAttemptRetryEligibility(
    attempt,
    now,
    getResendCredentialScope(process.env.RESEND_API_KEY),
  );
  if (decision.ok) return null;
  if (
    decision.state === "manual_review" &&
    (attempt.status === "sending" ||
      attempt.failureDisposition === "uncertain" ||
      attempt.failureDisposition === "in_flight" ||
      (attempt.status === "request_failed" &&
        attempt.failureDisposition === null))
  ) {
    return markProviderAcceptanceUncertain(
      tx,
      outreachId,
      attempt.id,
      decision.error,
      attempt.failureDisposition === "in_flight" ? "in_flight" : "uncertain",
    );
  }
  return decision.state === "manual_review"
    ? markManualReview(tx, outreachId, decision.error, attempt.id)
    : markTerminalFailure(tx, outreachId, decision.error, attempt.id);
}

async function finishAlreadyAccepted(
  tx: Prisma.TransactionClient,
  outreach: {
    id: string;
    idempotencyKey: string;
  },
  attempt: StoredAttempt,
): Promise<CompletedResult> {
  if (!isNonemptyProviderMessageId(attempt.providerMessageId)) {
    throw new Error("Accepted attempt has no provider message ID");
  }
  if (
    attempt.status === "manual_review" &&
    attempt.failureDisposition === "policy" &&
    isProviderMessageIdConflictError(attempt.error)
  ) {
    return {
      kind: "complete",
      result: {
        ok: false,
        outreachId: outreach.id,
        error: attempt.error ?? "Provider identity conflict requires review",
      },
    };
  }
  const deliveryState = await tx.outreach.findUnique({
    where: { id: outreach.id },
    select: { deliveredAt: true },
  });
  const deliveredAt = earliestDeliveryDate(
    deliveryState?.deliveredAt ?? null,
    attempt.deliveredAt,
  );
  const sentAt =
    earliestDeliveryDate(attempt.acceptedAt ?? new Date(), deliveredAt) ??
    attempt.acceptedAt ??
    new Date();
  if (attempt.testSend === null) {
    return markManualReview(
      tx,
      outreach.id,
      "Legacy provider attempt has no verified real/test classification",
      attempt.id,
    );
  }
  const deliveryFailure = parseResendRequestResultSnapshot(
    attempt.providerRequestResults,
    parseResendRequestBatchSnapshot(attempt.providerRequest)?.requests.length ??
      Math.max(attempt.providerMessageIds?.length ?? 0, 1),
    attempt.providerMessageIds ?? [attempt.providerMessageId],
  ).find((result) => result?.deliveryFailure)?.deliveryFailure;
  if (attempt.status === "delivery_failed" || deliveryFailure) {
    const error =
      deliveryFailure ??
      attempt.error ??
      "Resend accepted the request but later reported delivery failure; review manually";
    if (attempt.testSend) {
      await tx.outreach.updateMany({
        where: {
          id: outreach.id,
          idempotencyKey: attempt.idempotencyKey,
        },
        data: {
          ...getAcceptedDeliveryFailureOutreachState(
            true,
            error,
            attempt.providerMessageId,
            sentAt,
            attempt.providerMessageIds ?? [attempt.providerMessageId],
          ),
          bouncedAt: attempt.bouncedAt,
          complainedAt: attempt.complainedAt,
          deliveredAt,
        },
      });
      return {
        kind: "complete",
        result: { ok: false, outreachId: outreach.id, error },
      };
    }
    if (deliveredAt) {
      await tx.outreach.update({
        where: { id: outreach.id },
        data: { deliveredAt },
      });
    }
    return markManualReview(tx, outreach.id, error);
  }
  await tx.outreachSendAttempt.update({
    where: { id: attempt.id },
    data: {
      status: "accepted",
      error: null,
      failureDisposition: null,
      nextAttemptAt: null,
      acceptedAt: sentAt,
    },
  });
  await ensureOutreachSentMailCopiesQueued(tx, {
    id: attempt.id,
    providerMessageIds:
      attempt.providerMessageIds?.length
        ? attempt.providerMessageIds
        : [attempt.providerMessageId],
    requested: attempt.sentMailboxCopyRequested,
    targetScope: attempt.sentMailboxTargetScope,
    configurationError: attempt.sentMailboxCopyConfigurationError,
    testSend: attempt.testSend,
  });
  await tx.outreach.updateMany({
    where: { id: outreach.id, idempotencyKey: outreach.idempotencyKey },
    data: {
      status: attempt.testSend ? "test" : "sent",
      error: null,
      providerMessageId: attempt.providerMessageId,
      providerMessageIds:
        attempt.providerMessageIds ?? [attempt.providerMessageId],
      sentAt,
      deliveredAt,
      scheduledFor: null,
      nextAttemptAt: null,
      claimedAt: null,
      claimToken: null,
    },
  });
  return {
    kind: "complete",
    result: { ok: true, outreachId: outreach.id },
  };
}

function preparedOutreachScopeWhere(
  prep: PreparedOutreach,
): Prisma.OutreachWhereInput {
  const artistScope: Prisma.OutreachWhereInput = {
    OR: [
      { artistId: { in: prep.coveredArtistIds } },
      { coveredArtists: { some: { artistId: { in: prep.coveredArtistIds } } } },
    ],
  };
  return prep.kind === "follow_up"
    ? {
        kind: "follow_up",
        parentOutreachId: prep.parentOutreachId,
      }
    : {
        kind: "original",
        showId: prep.showId,
        AND: prep.festivalRecipientPartition
          ? [
              artistScope,
              {
                OR: [
                  { festivalRecipientPartition: false },
                  { recipientEmails: { has: prep.recipients[0] } },
                  { recipientEmails: { isEmpty: true } },
                  { recipientSnapshotState: { not: "verified" } },
                ],
              },
            ]
          : [artistScope],
      };
}

async function lockPreparedOutreachArtists(
  tx: Prisma.TransactionClient,
  prep: PreparedOutreach,
): Promise<void> {
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT artist."id"
    FROM "Artist" artist
    WHERE artist."id" IN (${Prisma.join(prep.coveredArtistIds)})
    ORDER BY artist."id"
    FOR UPDATE
  `);
}

function preparedOutreachUniqueWhere(
  prep: PreparedOutreach,
): Prisma.OutreachWhereUniqueInput {
  if (prep.kind === "follow_up") {
    if (!prep.parentOutreachId) {
      throw new Error("Follow-up preparation is missing its original outreach");
    }
    return { parentOutreachId: prep.parentOutreachId };
  }
  return {
    showId_contactId_kind: {
      showId: prep.showId,
      contactId: prep.contactId,
      kind: "original",
    },
  };
}

function preparedOutreachName(kind: OutreachKindValue): string {
  return kind === "follow_up" ? "Follow-up" : "Outreach";
}

async function preparedFollowUpBlockingReason(
  tx: Prisma.TransactionClient,
  prep: {
    kind: OutreachKindValue;
    parentOutreachId: string | null;
    showId: string;
    artistId: string;
    contactId: string | null;
    recipients?: readonly string[];
    recipientEmails?: readonly string[];
  },
): Promise<string | null> {
  if (prep.kind !== "follow_up") return null;
  if (!prep.parentOutreachId) {
    return "Follow-up preparation is missing its original outreach";
  }
  const parent = await tx.outreach.findUnique({
    where: { id: prep.parentOutreachId },
    select: {
      id: true,
      kind: true,
      parentOutreachId: true,
      idempotencyKey: true,
      providerMessageId: true,
      providerMessageIds: true,
      showId: true,
      artistId: true,
      contactId: true,
      festivalRecipientPartition: true,
      recipientEmails: true,
      show: {
        select: {
          isFestival: true,
          date: true,
          festivalNycStatus: true,
          dismissedAt: true,
        },
      },
    },
  });
  const attempt = parent
    ? await currentAttempt(tx, parent.idempotencyKey)
    : null;
  const proofError = followUpParentBlockingReason(parent, attempt);
  if (proofError) return proofError;
  if (parent?.show.isFestival && parent.show.dismissedAt) {
    return "Restore this festival before sending follow-up";
  }
  if (
    !parent ||
    parent.showId !== prep.showId ||
    parent.artistId !== prep.artistId
  ) {
    return "Follow-up identity no longer matches its original outreach";
  }
  if (parent.festivalRecipientPartition) {
    const recipients = prep.recipients ?? prep.recipientEmails;
    if (!recipients || !sameEmails([...recipients], parent.recipientEmails)) {
      return "Follow-up recipient coverage differs from its original festival outreach";
    }
  }
  return null;
}

async function preparedTrajectoryBlockingReason(
  tx: Prisma.TransactionClient,
  prep: PreparedOutreach,
  now: Date,
): Promise<{ error: string; trajectoryError: true } | null> {
  if (!prep.trajectoryContext) return null;
  if (
    prep.trajectoryContext.showId !== prep.showId ||
    prep.trajectoryContext.artistId !== prep.artistId
  ) {
    return {
      error: "Trajectory recommendation outreach target changed",
      trajectoryError: true,
    };
  }
  try {
    await requireActionableTrajectoryRecommendationInTransaction(
      tx,
      prep.trajectoryContext,
      now,
    );
    return null;
  } catch (error) {
    const message = trajectoryActionErrorMessage(error);
    if (!message) throw error;
    return { error: message, trajectoryError: true };
  }
}

async function preparedDeliveryPolicyBlockingReason(
  tx: Prisma.TransactionClient,
  prep: PreparedOutreach,
): Promise<string | null> {
  const [show, associations] = await Promise.all([
      tx.show.findUnique({
        where: { id: prep.showId },
        select: {
          syncStatus: true,
          isFestival: true,
          date: true,
          festivalNycStatus: true,
          dismissedAt: true,
        },
      }),
      tx.showArtist.findMany({
        where: {
          showId: prep.showId,
          artistId: { in: prep.coveredArtistIds },
          rejectedAt: null,
        },
        select: { artistId: true },
      }),
    ]);
  const coveredContacts = await tx.$queryRaw<
    Array<DeliveryPolicyContact & { updatedAt: Date }>
  >(
    Prisma.sql`
      SELECT
        "id",
        "artistId",
        "email",
        "state",
        "updatedAt"
      FROM "Contact"
      WHERE "artistId" IN (${Prisma.join(prep.coveredArtistIds)})
      ORDER BY "id"
      FOR UPDATE
    `,
  );
  const artistContacts = coveredContacts.filter(
    (candidate) => candidate.artistId === prep.artistId,
  );
  const currentFollowUpRecipients =
    prep.kind === "follow_up"
      ? followUpRecipientsForSnapshot(prep.coveredArtistIds, coveredContacts, {
          festivalRecipientPartition: prep.festivalRecipientPartition,
          recipientEmails: prep.recipients,
        })
      : null;
  if (prep.kind === "follow_up" && prep.festivalRecipientPartition &&
      currentFollowUpRecipients?.length !== 1) {
    return "Original festival recipient is no longer active for every covered artist";
  }
  const deliverySettings = await getResendDeliverySettingsSnapshot(tx);
  const festivalBlocked = festivalOutreachBlockingReason(show, prep.kind);
  if (festivalBlocked) return festivalBlocked;
  const contact =
    artistContacts.find((candidate) => candidate.id === prep.contactId) ?? null;
  if (!contact || contact.artistId !== prep.artistId) {
    return "Selected contact no longer belongs to the outreach artist";
  }
  const policyEmails = normalizeEmails([
    ...artistContacts.flatMap((candidate) =>
      candidate.state === "active" && candidate.email
        ? [candidate.email]
        : [],
    ),
    ...deliverySettings.bccEmails,
    ...(deliverySettings.testOverride
      ? [deliverySettings.testOverride]
      : []),
    ...(prep.expectedRecipientIdentity
      ? [prep.expectedRecipientIdentity.normalizedEmail]
      : []),
  ]);
  await acquireOutreachRecipientPolicyLocks(tx, policyEmails);
  const identityError = prep.expectedRecipientIdentity
    ? prep.kind === "follow_up"
      ? followUpRecipientIdentityError(
          contact,
          prep.expectedRecipientIdentity,
        )
      : customizeRecipientIdentityError(
          contact,
          prep.expectedRecipientIdentity,
        )
    : null;
  if (identityError) return identityError;
  const suppressions =
    policyEmails.length === 0
      ? []
      : await tx.emailSuppression.findMany({
          where: { normalizedEmail: { in: policyEmails } },
          select: { normalizedEmail: true },
        });
  const decision = evaluateOutreachDeliveryPolicy({
    showSyncStatus: show?.syncStatus ?? null,
    associationExists:
      associations.length === prep.coveredArtistIds.length,
    artistId: prep.artistId,
    contactId: prep.contactId,
    subject: prep.subject,
    contact,
    artistContacts,
    stored: null,
    attempt: null,
    from: deliverySettings.from,
    testOverride: deliverySettings.testOverride,
    bccEmails: deliverySettings.bccEmails,
    sentMailCopyRequested: deliverySettings.sentMailCopyRequested,
    sentMailboxTargetScope: deliverySettings.sentMailboxTargetScope,
    sentMailCopyConfigurationError:
      deliverySettings.sentMailCopyConfigurationError,
    suppressedEmails: suppressions.map(
      (suppression) => suppression.normalizedEmail,
    ),
    allowMissingFrom: true,
    requestedFullTeamSend: prep.fullTeamSend,
    requestedFestivalAllContactsSend:
      prep.festivalAllContactsSend,
    requestedRecipientEmails:
      currentFollowUpRecipients ?? undefined,
    requestedRecipientDeliveryMode: prep.recipientDeliveryMode,
    requireSelectedRecipient:
      prep.expectedRecipientIdentity !== null &&
      prep.fullTeamSend &&
      !prep.festivalAllContactsSend,
    preserveFestivalAllContactsSend: prep.kind === "follow_up",
  });
  if (!decision.ok) return decision.error;
  if (
    decision.fullTeamSend !== prep.fullTeamSend ||
    decision.recipientDeliveryMode !== prep.recipientDeliveryMode ||
    decision.primaryRecipientEmail !== prep.primaryRecipientEmail ||
    !sameEmails(decision.currentRecipients, prep.recipients)
  ) {
    return MANUAL_REVIEW_SNAPSHOT;
  }
  return null;
}

export function preparedTemplatePurposeBlockingReason(
  show: { isFestival: boolean },
  prep: {
    kind: OutreachKindValue;
    templatePurpose: EmailTemplatePurpose;
    coveredArtistIds?: readonly string[];
  },
): string | null {
  const expectedPurpose =
    prep.kind === "follow_up"
      ? followUpTemplatePurposeForShow(
          show,
          prep.coveredArtistIds?.length ?? 1,
        )
      : show.isFestival && (prep.coveredArtistIds?.length ?? 0) > 1
        ? "festival_multi_artist"
      : originalTemplatePurposeForShow(show);
  return prep.templatePurpose === expectedPurpose
    ? null
    : "Show festival classification changed while preparing outreach; retry to reprepare the correct template";
}

async function claimedOutreachResult(
  tx: Prisma.TransactionClient,
  row: Parameters<typeof claimedOutreach>[0],
  attempt: StoredAttempt | null,
  automaticRetry: boolean,
  recovery: OutreachClaimRecoveryState,
  prep: PreparedOutreach,
): Promise<ClaimResult> {
  const persistedAttempt =
    attempt ??
    (await tx.outreachSendAttempt.findFirst({
      where: { outreachId: row.id },
      select: { id: true },
    }));
  if (persistedAttempt) {
    await assertStoredOutreachCoverageMatches(tx, row.id, prep);
  }
  await syncOutreachCoveredArtists(tx, row.id, prep.coveredArtistIds);
  return {
    kind: "claimed",
    outreach: claimedOutreach(row, attempt, automaticRetry, recovery),
  };
}

async function claimImmediateOutreach(prep: PreparedOutreach): Promise<ClaimResult> {
  const now = new Date();
  return withSerializableRetry(async (tx) => {
    const [show, association] = await Promise.all([
      tx.show.findUnique({
        where: { id: prep.showId },
        select: {
          syncStatus: true,
          isFestival: true,
          date: true,
          festivalNycStatus: true,
          dismissedAt: true,
        },
      }),
      tx.showArtist.findUnique({
        where: {
          showId_artistId: {
            showId: prep.showId,
            artistId: prep.artistId,
          },
        },
        select: { showId: true, rejectedAt: true },
      }),
    ]);
    if (!show) {
      return { kind: "complete", result: { ok: false, error: "Show not found" } };
    }
    const templatePurposeBlocked = preparedTemplatePurposeBlockingReason(
      show,
      prep,
    );
    if (templatePurposeBlocked) {
      return {
        kind: "complete",
        result: { ok: false, error: templatePurposeBlocked },
      };
    }
    if (show.syncStatus !== "active") {
      return {
        kind: "complete",
        result: { ok: false, error: showInactiveError(show.syncStatus) },
      };
    }
    const festivalBlocked = festivalOutreachBlockingReason(show, prep.kind);
    if (festivalBlocked) {
      return {
        kind: "complete",
        result: { ok: false, error: festivalBlocked },
      };
    }
    if (!association || association.rejectedAt) {
      return {
        kind: "complete",
        result: { ok: false, error: artistNotOnShowError() },
      };
    }
    await lockPreparedOutreachArtists(tx, prep);
    const reviewedError = await reviewedBounceGuard(tx, prep);
    if (reviewedError) {
      return { kind: "complete", result: { ok: false, error: reviewedError } };
    }
    const followUpBlocked = await preparedFollowUpBlockingReason(tx, prep);
    if (followUpBlocked) {
      return {
        kind: "complete",
        result: { ok: false, error: followUpBlocked },
      };
    }
    const trajectoryBlocked = await preparedTrajectoryBlockingReason(
      tx,
      prep,
      now,
    );
    if (trajectoryBlocked) {
      return {
        kind: "complete",
        result: { ok: false, ...trajectoryBlocked },
      };
    }
    const policyBlocked = await preparedDeliveryPolicyBlockingReason(tx, prep);
    if (policyBlocked) {
      return {
        kind: "complete",
        result: { ok: false, error: policyBlocked },
      };
    }

    const active = await tx.outreach.findMany({
      where: {
        ...preparedOutreachScopeWhere(prep),
        status: {
          in: [
            "sent",
            "scheduled",
            "retry_scheduled",
            "queued",
            "failed",
            "manual_review",
          ],
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (prep.festivalRecipientPartition) {
      const conflictingMode = active.find(
        (row) =>
          row.contactId === prep.contactId &&
          row.festivalRecipientPartition !== prep.festivalRecipientPartition,
      );
      if (conflictingMode) {
        return {
          kind: "complete",
          result: {
            ok: false,
            error: "Existing outreach uses a different recipient coverage mode",
            outreachId: conflictingMode.id,
          },
        };
      }
    }
    const currentAttempts = new Map(
      (
        await tx.outreachSendAttempt.findMany({
          where: {
            idempotencyKey: {
              in: active.map((row) => row.idempotencyKey),
            },
          },
        })
      ).map((attempt) => [attempt.idempotencyKey, attempt]),
    );
    const sent = active.find((row) => row.status === "sent");
    if (sent) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error: `${preparedOutreachName(prep.kind)} already sent`,
          outreachId: sent.id,
        },
      };
    }
    const scheduled = active.find((row) => row.status === "scheduled");
    if (scheduled) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error: `${preparedOutreachName(prep.kind)} already scheduled`,
          outreachId: scheduled.id,
        },
      };
    }
    const retryScheduled = active.find(
      (row) => row.status === "retry_scheduled",
    );
    if (retryScheduled) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error: "Automatic retry is already scheduled",
          outreachId: retryScheduled.id,
        },
      };
    }
    const manualReview = active.find(
      (row) =>
        row.status === "manual_review" &&
        !isNonBlockingLegacyUnknownAttempt(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          currentAttempts.get(row.idempotencyKey),
        ),
    );
    if (manualReview) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error: manualReview.error ?? "A previous send requires manual review",
          outreachId: manualReview.id,
        },
      };
    }
    const queued = active.find((row) => row.status === "queued");
    if (queued) {
      if (!isStaleOutreachClaim(queued.claimedAt, now)) {
        return {
          kind: "complete",
          result: {
            ok: false,
            error: "Send already in progress",
            outreachId: queued.id,
          },
        };
      }
      const attempt = await currentAttempt(tx, queued.idempotencyKey);
      if (attempt && queued.contactId !== prep.contactId) {
        return {
          kind: "complete",
          result: {
            ok: false,
            error:
              "An attempted queued send must be recovered with its immutable contact",
            outreachId: queued.id,
          },
        };
      }
      if (attempt) {
        await assertStoredOutreachCoverageMatches(tx, queued.id, prep);
      }
      if (isNonemptyProviderMessageId(attempt?.providerMessageId)) {
        return finishAlreadyAccepted(tx, queued, attempt);
      }
      if (attempt) {
        const snapshotConflict = recipientSnapshotConflict(
          queued,
          prep.recipients,
          prep.fullTeamSend,
          prep.festivalAllContactsSend,
          prep.recipientDeliveryMode,
          prep.primaryRecipientEmail,
        );
        if (snapshotConflict) {
          if (
            attempt.status === "sending" ||
            attempt.failureDisposition === "uncertain" ||
            attempt.failureDisposition === "in_flight"
          ) {
            return markProviderAcceptanceUncertain(
              tx,
              queued.id,
              attempt.id,
              `${MANUAL_REVIEW_UNCERTAIN}: ${snapshotConflict}`,
              attempt.failureDisposition === "in_flight"
                ? "in_flight"
                : "uncertain",
            );
          }
          return markManualReview(
            tx,
            queued.id,
            snapshotConflict,
            attempt.id,
          );
        }
        const blocked = await applyRetryDecision(tx, queued.id, attempt, now);
        if (blocked) return blocked;
      } else if (!canReplaceUnattemptedOutreachSnapshot(queued, false)) {
        return markManualReview(tx, queued.id, MANUAL_REVIEW_LEGACY);
      }

      const claimToken = randomUUID();
      let idempotencyKey = queued.idempotencyKey;
      if (!attempt && !attemptIdFromKey(queued.id, idempotencyKey)) {
        idempotencyKey = newAttemptIdentity(queued.id).idempotencyKey;
      }
      const recovered = await tx.outreach.update({
        where: { id: queued.id },
        data: {
          claimToken,
          claimedAt: now,
          lastAttemptAt: now,
          error: null,
          idempotencyKey,
          ...trajectoryAttributionData(
            prep,
            queued.trajectoryRecommendationId,
          ),
          exactSchedule: false,
          ...(!attempt
            ? {
               contactId: prep.contactId,
               finalSubject: prep.subject,
                finalHtml: prep.html,
                recipientEmails: prep.recipients,
                recipientSnapshotState: "verified",
                recipientDeliveryMode: prep.recipientDeliveryMode,
                primaryRecipientEmail: prep.primaryRecipientEmail,
                fullTeamSend: prep.fullTeamSend,
                festivalAllContactsSend: prep.festivalAllContactsSend,
                festivalRecipientPartition: prep.festivalRecipientPartition,
                templateId: prep.templateId,
                ...expectedRecipientIdentityData(
                  prep.expectedRecipientIdentity,
                ),
              }
            : {}),
        },
      });
      return claimedOutreachResult(
        tx,
        recovered,
        attempt,
        false,
        outreachClaimRecoveryState(queued),
        prep,
      );
    }
    const failedForAnotherContact = active.find(
      (row) =>
        row.status === "failed" &&
        row.contactId !== prep.contactId &&
        !isNonBlockingLegacyUnknownAttempt(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        hasProtectedCurrentSendState(
          row,
          currentAttempts.has(row.idempotencyKey),
        ),
    );
    if (failedForAnotherContact) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error:
            "A previous failed send for this artist must be recovered with its original recipient snapshot",
          outreachId: failedForAnotherContact.id,
        },
      };
    }

    const existing = await tx.outreach.findUnique({
      where: preparedOutreachUniqueWhere(prep),
    });
    if (
      existing &&
      existing.festivalRecipientPartition !== prep.festivalRecipientPartition &&
      existing.status !== "test" &&
      existing.status !== "cancelled"
    ) {
      return {
        kind: "complete",
        result: {
          ok: false,
          error: "Existing outreach uses a different recipient coverage mode",
          outreachId: existing.id,
        },
      };
    }
    const attemptedScopeError = existing
      ? await existingAttemptedScopeError(tx, existing, prep) : null;
    if (attemptedScopeError) {
      return { kind: "complete", result: {
        ok: false, error: attemptedScopeError, outreachId: existing!.id,
      } };
    }
    const claimToken = randomUUID();
    const existingAttempt = existing
      ? await currentAttempt(tx, existing.idempotencyKey)
      : null;
    if (existing && existingAttempt) {
      await assertStoredOutreachCoverageMatches(tx, existing.id, prep);
    }
    if (existing && existingAttempt) {
      await assertStoredOutreachCoverageMatches(tx, existing.id, prep);
    }
    if (
      existing &&
      isNonemptyProviderMessageId(existingAttempt?.providerMessageId) &&
      existingAttempt.testSend !== true
    ) {
      return finishAlreadyAccepted(tx, existing, existingAttempt);
    }

    if (
      existing &&
      existingAttempt &&
      isDefinitiveConfigurationRejection(existingAttempt)
    ) {
      const retired = await retireDefinitiveConfigurationAttempt(
        tx,
        existingAttempt,
      );
      if (!retired) {
        const refreshed = await currentAttempt(tx, existing.idempotencyKey);
        if (isNonemptyProviderMessageId(refreshed?.providerMessageId)) {
          return finishAlreadyAccepted(tx, existing, refreshed);
        }
        return markManualReview(
          tx,
          existing.id,
          "Definitive configuration rejection changed before a fresh provider attempt could be created",
          existingAttempt.id,
        );
      }
      const identity = newAttemptIdentity(existing.id);
      const updated = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "queued",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor: null,
          nextAttemptAt: null,
          exactSchedule: false,
          claimToken,
          claimedAt: now,
          lastAttemptAt: now,
          attemptCount: 0,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return claimedOutreachResult(
        tx,
        updated,
        null,
        false,
        freshImmediateClaimRecoveryState(),
        prep,
      );
    }

    if (existing && isNonBlockingLegacyUnknownAttempt(existingAttempt)) {
      const identity = newAttemptIdentity(existing.id);
      const updated = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "queued",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor: null,
          nextAttemptAt: null,
          exactSchedule: false,
          claimToken,
          claimedAt: now,
          lastAttemptAt: now,
          attemptCount: 0,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return claimedOutreachResult(
        tx,
        updated,
        null,
        false,
        freshImmediateClaimRecoveryState(),
        prep,
      );
    }

    if (existing?.status === "failed") {
      const attempt = existingAttempt;
      if (attempt) {
        const snapshotConflict = recipientSnapshotConflict(
          existing,
          prep.recipients,
          prep.fullTeamSend,
          prep.festivalAllContactsSend,
          prep.recipientDeliveryMode,
          prep.primaryRecipientEmail,
        );
        if (snapshotConflict) {
          if (
            attempt.status === "sending" ||
            attempt.failureDisposition === "uncertain" ||
            attempt.failureDisposition === "in_flight"
          ) {
            return markProviderAcceptanceUncertain(
              tx,
              existing.id,
              attempt.id,
              `${MANUAL_REVIEW_UNCERTAIN}: ${snapshotConflict}`,
              attempt.failureDisposition === "in_flight"
                ? "in_flight"
                : "uncertain",
            );
          }
          return markManualReview(
            tx,
            existing.id,
            snapshotConflict,
            attempt.id,
          );
        }
        const blocked = await applyRetryDecision(tx, existing.id, attempt, now);
        if (blocked) return blocked;
        const updated = await tx.outreach.update({
          where: { id: existing.id },
          data: {
            status: "queued",
            error: null,
            scheduledFor: null,
            nextAttemptAt: null,
            exactSchedule: false,
            claimToken,
            claimedAt: now,
            lastAttemptAt: now,
            ...trajectoryAttributionData(
              prep,
              existing.trajectoryRecommendationId,
            ),
          },
        });
        return claimedOutreachResult(
          tx,
          updated,
          attempt,
          false,
          outreachClaimRecoveryState(existing),
          prep,
        );
      }
      if (!canReplaceUnattemptedOutreachSnapshot(existing, false)) {
        return markManualReview(tx, existing.id, MANUAL_REVIEW_LEGACY);
      }

      const identity = attemptIdFromKey(existing.id, existing.idempotencyKey)
        ? { idempotencyKey: existing.idempotencyKey }
        : newAttemptIdentity(existing.id);
      const updated = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "queued",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor: null,
          nextAttemptAt: null,
          exactSchedule: false,
          claimToken,
          claimedAt: now,
          lastAttemptAt: now,
          idempotencyKey: identity.idempotencyKey,
        },
      });
      return claimedOutreachResult(
        tx,
        updated,
        null,
        false,
        outreachClaimRecoveryState(existing),
        prep,
      );
    }

    if (existing) {
      if (existing.status !== "test" && existing.status !== "cancelled") {
        return {
          kind: "complete",
          result: {
            ok: false,
            outreachId: existing.id,
            error: `Outreach cannot be sent from state ${existing.status}`,
          },
        };
      }
      if (
        existing.status === "cancelled" &&
        isNonemptyProviderMessageId(existingAttempt?.providerMessageId)
      ) {
        return finishAlreadyAccepted(tx, existing, existingAttempt);
      }
      if (
        existing.status === "cancelled" &&
        existingAttempt &&
        !isDefinitivelyUnsentOutreachAttempt(existingAttempt)
      ) {
        return markProviderAcceptanceUncertain(
          tx,
          existing.id,
          existingAttempt.id,
          MANUAL_REVIEW_UNCERTAIN,
          existingAttempt.failureDisposition === "in_flight"
            ? "in_flight"
            : "uncertain",
        );
      }
      if (
        existing.status === "cancelled" &&
        !existingAttempt &&
        hasProtectedCurrentSendState(existing, false)
      ) {
        return markManualReview(tx, existing.id, MANUAL_REVIEW_LEGACY);
      }
      const identity = newAttemptIdentity(existing.id);
      const updated = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "queued",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor: null,
          nextAttemptAt: null,
          exactSchedule: false,
          claimToken,
          claimedAt: now,
          lastAttemptAt: now,
          attemptCount: 0,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return claimedOutreachResult(
        tx,
        updated,
        null,
        false,
        freshImmediateClaimRecoveryState(),
        prep,
      );
    }

    const id = randomUUID();
    const identity = newAttemptIdentity(id);
    const created = await tx.outreach.create({
      data: {
        id,
        kind: prep.kind,
        parentOutreachId: prep.parentOutreachId,
        showId: prep.showId,
        artistId: prep.artistId,
        contactId: prep.contactId,
        templateId: prep.templateId,
        finalSubject: prep.subject,
        finalHtml: prep.html,
        recipientEmails: prep.recipients,
        recipientSnapshotState: "verified",
        recipientDeliveryMode: prep.recipientDeliveryMode,
        primaryRecipientEmail: prep.primaryRecipientEmail,
        fullTeamSend: prep.fullTeamSend,
        festivalAllContactsSend: prep.festivalAllContactsSend,
        festivalRecipientPartition: prep.festivalRecipientPartition,
        ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
        ...trajectoryAttributionData(prep),
        status: "queued",
        idempotencyKey: identity.idempotencyKey,
        claimToken,
        claimedAt: now,
        lastAttemptAt: now,
        nextAttemptAt: null,
      },
    });
    return claimedOutreachResult(
      tx,
      created,
      null,
      false,
      freshImmediateClaimRecoveryState(),
      prep,
    );
  });
}

async function releasePreparationFailure(
  outreach: ClaimedOutreach,
  error: string,
  disposition: ResendPreparationDisposition = "permanent",
): Promise<AttemptResult> {
  const failure = getOutreachPreparationFailureState(
    outreach.automaticRetry,
    outreach.preparationRetryCount,
    disposition,
    error,
  );
  const released = await db.outreach.updateMany({
    where: {
      id: outreach.id,
      status: "queued",
      claimToken: outreach.claimToken,
      idempotencyKey: outreach.idempotencyKey,
    },
    data: {
      status: failure.status,
      error: failure.storedError,
      nextAttemptAt: failure.nextAttemptAt,
      claimedAt: null,
      claimToken: null,
    },
  });
  if (released.count === 0) {
    return {
      kind: "complete",
      result: {
        ok: false,
        outreachId: outreach.id,
        error: "Outreach claim changed during attachment preparation",
      },
    };
  }
  return {
    kind: "complete",
    result: {
      ok: false,
      outreachId: outreach.id,
      error,
      ...(failure.retryScheduled
        ? {
            retryScheduled: true,
            nextAttemptAt: failure.nextAttemptAt,
          }
        : {}),
    },
  };
}

async function releaseConfigurationOutage(
  outreach: ClaimedOutreach,
  error: string,
): Promise<CompletedResult> {
  const attempt = outreach.attempt;
  if (attempt && isProviderAcceptanceUnresolvedAttempt(attempt)) {
    return withSerializableRetry((tx) =>
      markProviderAcceptanceUncertain(
        tx,
        outreach.id,
        attempt.id,
        `${MANUAL_REVIEW_UNCERTAIN}: current delivery configuration blocks automatic retry (${error})`,
        attempt.failureDisposition === "in_flight" ? "in_flight" : "uncertain",
      ),
    );
  }
  const outage = getOutreachConfigurationOutageState(
    outreach.automaticRetry,
    outreach.attemptCount,
    error,
  );
  const released = await db.outreach.updateMany({
    where: {
      id: outreach.id,
      status: "queued",
      claimToken: outreach.claimToken,
      idempotencyKey: outreach.idempotencyKey,
    },
    data: {
      status: outage.status,
      error: outage.error,
      nextAttemptAt: outage.nextAttemptAt,
      claimedAt: null,
      claimToken: null,
    },
  });
  if (released.count === 0) {
    return {
      kind: "complete",
      result: {
        ok: false,
        outreachId: outreach.id,
        error: "Outreach claim changed during Resend configuration preflight",
      },
    };
  }
  return {
    kind: "complete",
    result: {
      ok: false,
      outreachId: outreach.id,
      error: outage.error,
      ...(outage.retryScheduled
        ? {
            retryScheduled: true,
            nextAttemptAt: outage.nextAttemptAt,
          }
        : {}),
    },
  };
}

async function releaseManualReview(
  outreach: ClaimedOutreach,
  error: string,
  attemptId?: string,
): Promise<AttemptResult> {
  return withSerializableRetry((tx) =>
    markManualReview(tx, outreach.id, error, attemptId),
  );
}

async function ensureAttempt(outreachInput: ClaimedOutreach): Promise<AttemptResult> {
  if (outreachInput.attempt) {
    return {
      kind: "ready",
      outreach: outreachInput,
      attempt: outreachInput.attempt,
      warnings: [],
    };
  }
  if (
    outreachInput.attemptCount > 0 ||
    isNonemptyProviderMessageId(outreachInput.providerMessageId)
  ) {
    return releaseManualReview(outreachInput, MANUAL_REVIEW_LEGACY);
  }
  if (outreachInput.recipientEmails.length === 0) {
    return releasePreparationFailure(
      outreachInput,
      "No unsuppressed valid recipient snapshot is available",
    );
  }
  if (!isRecipientDeliveryMode(outreachInput.recipientDeliveryMode)) {
    return releasePreparationFailure(
      outreachInput,
      "Outreach recipient delivery mode is invalid",
    );
  }
  const outreach = outreachInput;

  const attemptId = attemptIdFromKey(outreach.id, outreach.idempotencyKey);
  if (!attemptId) {
    return releasePreparationFailure(
      outreach,
      "Outreach idempotency key does not identify an immutable attempt",
    );
  }

  const prepared = await prepareResendRequestBatch({
    to: outreach.recipientEmails,
    recipientDeliveryMode:
      outreach.recipientDeliveryMode as RecipientDeliveryMode,
    primaryRecipientEmail: outreach.primaryRecipientEmail,
    subject: outreach.finalSubject,
    html: outreach.finalHtml,
    outreachId: outreach.id,
    attemptId,
    idempotencyKey: outreach.idempotencyKey,
  });
  if (!prepared.ok) {
    return releasePreparationFailure(
      outreach,
      prepared.error,
      prepared.preparationDisposition,
    );
  }

  return withSerializableRetry(async (tx) => {
    const current = await tx.outreach.findUnique({
      where: { id: outreach.id },
      include: { show: { select: { syncStatus: true } } },
    });
    if (
      !current ||
      current.status !== "queued" ||
      current.claimToken !== outreach.claimToken ||
      current.idempotencyKey !== outreach.idempotencyKey
    ) {
      return {
        kind: "complete",
        result: {
          ok: false,
          outreachId: outreach.id,
          error: "Outreach claim changed before the provider request was persisted",
        },
      };
    }
    if (current.show.syncStatus !== "active") {
      const error = showInactiveError(current.show.syncStatus);
      await tx.outreach.update({
        where: { id: current.id },
        data: {
          status: "cancelled",
          error,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: { ok: false, outreachId: current.id, error },
      };
    }
    const association = await tx.showArtist.findUnique({
      where: {
        showId_artistId: {
          showId: current.showId,
          artistId: current.artistId,
        },
      },
      select: { showId: true, rejectedAt: true },
    });
    if (!association || association.rejectedAt) {
      const error = artistNotOnShowError();
      await tx.outreach.update({
        where: { id: current.id },
        data: {
          status: "cancelled",
          error,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: { ok: false, outreachId: current.id, error },
      };
    }

    for (const blob of prepared.attachmentBlobs) {
      const existingBlob = await tx.outreachAttachmentBlob.findUnique({
        where: { sha256: blob.sha256 },
      });
      if (existingBlob) {
        if (
          existingBlob.byteLength !== blob.byteLength ||
          existingBlob.content.byteLength !== blob.byteLength ||
          hashAttachmentContent(existingBlob.content) !== blob.sha256
        ) {
          const error =
            "Stored attachment blob contradicts its content-addressed identity";
          await tx.outreach.update({
            where: { id: current.id },
            data: {
              status: "manual_review",
              error,
              nextAttemptAt: null,
              claimedAt: null,
              claimToken: null,
            },
          });
          return {
            kind: "complete",
            result: { ok: false, outreachId: current.id, error },
          };
        }
      } else {
        await tx.outreachAttachmentBlob.create({
          data: {
            sha256: blob.sha256,
            content: blob.content,
            byteLength: blob.byteLength,
          },
        });
      }
    }

    const existing = await currentAttempt(tx, outreach.idempotencyKey);
    const attempt =
      existing ??
      (await tx.outreachSendAttempt.create({
        data: {
          id: attemptId,
          outreachId: outreach.id,
          status: "prepared",
          idempotencyKey: outreach.idempotencyKey,
          providerRequest:
            prepared.requestBatch as unknown as Prisma.InputJsonValue,
          requestHash: prepared.requestHash,
          testSend: prepared.testSend,
          sentMailboxCopyRequested: prepared.sentMailboxCopyRequested,
          sentMailboxTargetScope: prepared.sentMailboxTargetScope,
          sentMailboxCopyConfigurationError:
            prepared.sentMailboxCopyConfigurationError,
        },
      }));
    return {
      kind: "ready",
      outreach: { ...outreach, attempt },
      attempt,
      warnings: prepared.warnings,
    };
  });
}

async function recoverUncertainProviderTransaction(
  outreach: ClaimedOutreach,
  attemptId: string,
  error: unknown,
): Promise<StartedAttempt> {
  const detail = error instanceof Error ? error.message : String(error);
  const reviewError = `${MANUAL_REVIEW_UNCERTAIN}: provider submission transaction did not complete cleanly (${detail})`;
  return withSerializableRetry(async (tx) => {
    const attempt = await tx.outreachSendAttempt.findUnique({
      where: { id: attemptId },
    });
    if (!attempt) {
      return {
        kind: "complete",
        result: {
          ok: false,
          outreachId: outreach.id,
          error: reviewError,
        },
      };
    }
    if (isNonemptyProviderMessageId(attempt.providerMessageId)) {
      return finishAlreadyAccepted(tx, outreach, attempt);
    }
    const expectedMessages =
      parseResendRequestBatchSnapshot(attempt.providerRequest)?.requests
        .length ?? 1;
    const acceptedMessageIds = (attempt.providerMessageIds ?? []).filter(
      Boolean,
    );
    if (acceptedMessageIds.length === expectedMessages) {
      const accepted = await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          providerMessageId: acceptedMessageIds[0],
          providerMessageIds: acceptedMessageIds,
          status: "accepted",
          acceptedAt: attempt.acceptedAt ?? new Date(),
        },
      });
      return finishAlreadyAccepted(tx, outreach, accepted);
    }
    return markProviderAcceptanceUncertain(
      tx,
      outreach.id,
      attempt.id,
      reviewError,
      attempt.failureDisposition === "in_flight" ? "in_flight" : "uncertain",
    );
  });
}

async function claimAttemptForSending(
  outreach: ClaimedOutreach,
  attemptInput: StoredAttempt,
): Promise<SendingClaimResult> {
  for (let transactionAttempt = 0; transactionAttempt < 4; transactionAttempt += 1) {
    try {
      return await db.$transaction(
        async (tx): Promise<SendingClaimResult> => {
          const now = new Date();
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`
              SELECT "id"
              FROM "Outreach"
              WHERE "id" = ${outreach.id}
              FOR UPDATE
            `,
          );
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`
              SELECT "id"
              FROM "OutreachSendAttempt"
              WHERE "id" = ${attemptInput.id}
              FOR UPDATE
            `,
          );
          const current = await tx.outreach.findUnique({
            where: { id: outreach.id },
          });
          const attempt = await tx.outreachSendAttempt.findUnique({
            where: { id: attemptInput.id },
          });
          if (
            !current ||
            !attempt ||
            current.status !== "queued" ||
            current.claimToken !== outreach.claimToken ||
            current.idempotencyKey !== attempt.idempotencyKey
          ) {
            return {
              kind: "complete",
              result: {
                ok: false,
                outreachId: outreach.id,
                error:
                  "Outreach claim changed before the provider request started",
              },
            };
          }
          if (isNonemptyProviderMessageId(attempt.providerMessageId)) {
            return finishAlreadyAccepted(tx, current, attempt);
          }
          const retryBlocked = await applyRetryDecision(
            tx,
            current.id,
            attempt,
            now,
          );
          if (retryBlocked) return retryBlocked;

          const lockedPolicy = await evaluateLockedOutreachDeliveryPolicy(
            tx,
            {
              ...current,
              expectedRecipientIdentity: outreach.expectedRecipientIdentity,
            },
            attempt,
          );
          const policy = lockedPolicy.decision;
          if (!policy.ok) {
            return applyDeliveryPolicyDecision(
              tx,
              {
                id: current.id,
                attemptCount: current.attemptCount,
                automaticRetry: outreach.automaticRetry,
              },
              attempt,
              policy,
              now,
            );
          }
          const submissionCredential = lockedPolicy.submissionCredential;
          if (!submissionCredential) {
            return applyDeliveryPolicyDecision(
              tx,
              {
                id: current.id,
                attemptCount: current.attemptCount,
                automaticRetry: outreach.automaticRetry,
              },
              attempt,
              {
                ok: false,
                state: "configuration",
                error: RESEND_CONFIGURATION_ERROR,
              },
              now,
            );
          }
          const credentialScopeConflict = getResendCredentialScopeConflict(
            attempt,
            submissionCredential.scope,
          );
          if (credentialScopeConflict) {
            return isProviderAcceptanceUnresolvedAttempt(attempt)
              ? markProviderAcceptanceUncertain(
                  tx,
                  current.id,
                  attempt.id,
                  credentialScopeConflict,
                  attempt.failureDisposition === "in_flight"
                    ? "in_flight"
                    : "uncertain",
                )
              : markManualReview(
                  tx,
                  current.id,
                  credentialScopeConflict,
                  attempt.id,
                );
          }
          if (!policy.requestBatch || !attempt.requestHash) {
            return markManualReview(
              tx,
              current.id,
              "Stored Resend request failed its identity or integrity check",
              attempt.id,
            );
          }

          const configurationRecovery = attemptRecoveryState(attempt);
          // This transaction commits the credential binding before the
          // separate submission transaction can call Resend.
          const claimedAttempt = await tx.outreachSendAttempt.update({
            where: { id: attempt.id },
            data: {
              ...(canRefreshSentMailboxTargetBeforeSubmission(attempt)
                ? {
                    sentMailboxCopyRequested:
                      policy.policy.sentMailCopyRequested,
                    sentMailboxTargetScope:
                      policy.policy.sentMailboxTargetScope,
                    sentMailboxCopyConfigurationError:
                      policy.policy.sentMailboxCopyConfigurationError,
                  }
                : {}),
              status: "sending",
              nextAttemptAt: null,
              lastAttemptAt: now,
              providerCredentialScope:
                attempt.providerCredentialScope ?? submissionCredential.scope,
            },
          });
          await tx.outreach.update({
            where: { id: current.id },
            data: {
              error: null,
              lastAttemptAt: now,
            },
          });
          return {
            kind: "ready",
            attempt: claimedAttempt,
            configurationRecovery,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          maxWait: 10_000,
          timeout: OUTREACH_PROVIDER_TRANSACTION_TIMEOUT_MS,
        },
      );
    } catch (error) {
      if (
        transactionAttempt < 3 &&
        isRetryableOutreachTransactionError(error)
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Unable to claim outreach provider attempt");
}

async function restoreUnsubmittedClaimFailure(
  outreach: ClaimedOutreach,
  attemptId: string,
  attemptRecovery: OutreachAttemptRecoveryState,
  error: unknown,
): Promise<StartedAttempt> {
  const detail = error instanceof Error ? error.message : String(error);
  const recoveryError = `Provider submission did not start after the sending claim: ${detail}`;
  return withSerializableRetry(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT "id"
        FROM "Outreach"
        WHERE "id" = ${outreach.id}
        FOR UPDATE
      `,
    );
    await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT "id"
        FROM "OutreachSendAttempt"
        WHERE "id" = ${attemptId}
        FOR UPDATE
      `,
    );
    const current = await tx.outreach.findUnique({
      where: { id: outreach.id },
    });
    const attempt = await tx.outreachSendAttempt.findUnique({
      where: { id: attemptId },
    });
    if (
      !current ||
      current.status !== "queued" ||
      current.claimToken !== outreach.claimToken ||
      current.idempotencyKey !== outreach.idempotencyKey ||
      (attempt !== null &&
        attempt.idempotencyKey !== outreach.idempotencyKey)
    ) {
      return {
        kind: "complete",
        result: {
          ok: false,
          outreachId: outreach.id,
          error:
            "Outreach claim changed before the unsubmitted provider attempt could be restored",
        },
      };
    }
    if (isNonemptyProviderMessageId(attempt?.providerMessageId)) {
      return finishAlreadyAccepted(tx, current, attempt);
    }

    if (attempt) {
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: getOutreachConfigurationAttemptRecoveryData(attemptRecovery),
      });
    }
    await tx.outreach.update({
      where: { id: current.id },
      data: getOutreachClaimRecoveryData(outreach.claimRecovery),
    });
    return {
      kind: "complete",
      result: {
        ok: false,
        outreachId: outreach.id,
        error: recoveryError,
        ...(outreach.automaticRetry
          ? {
              retryScheduled: true,
              ...(outreach.claimRecovery.nextAttemptAt
                ? { nextAttemptAt: outreach.claimRecovery.nextAttemptAt }
                : {}),
            }
          : {}),
      },
    };
  });
}

async function submitClaimedAttempt(
  outreach: ClaimedOutreach,
  attemptInput: StoredAttempt,
  configurationRecovery: OutreachAttemptRecoveryState,
): Promise<StartedAttempt> {
  for (let transactionAttempt = 0; transactionAttempt < 4; transactionAttempt += 1) {
    let providerSubmissionStarted = false;
    try {
      return await db.$transaction(
        async (tx): Promise<StartedAttempt> => {
          const now = new Date();
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`
              SELECT "id"
              FROM "Outreach"
              WHERE "id" = ${outreach.id}
              FOR UPDATE
            `,
          );
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`
              SELECT "id"
              FROM "OutreachSendAttempt"
              WHERE "id" = ${attemptInput.id}
              FOR UPDATE
            `,
          );
          const current = await tx.outreach.findUnique({
            where: { id: outreach.id },
          });
          const attempt = await tx.outreachSendAttempt.findUnique({
            where: { id: attemptInput.id },
          });
          if (
            !current ||
            !attempt ||
            current.status !== "queued" ||
            current.claimToken !== outreach.claimToken ||
            current.idempotencyKey !== attempt.idempotencyKey ||
            attempt.status !== "sending"
          ) {
            return {
              kind: "complete",
              result: {
                ok: false,
                outreachId: outreach.id,
                error:
                  "Outreach claim changed before the provider request started",
              },
            };
          }
          if (isNonemptyProviderMessageId(attempt.providerMessageId)) {
            return finishAlreadyAccepted(tx, current, attempt);
          }

          const lockedPolicy = await evaluateLockedOutreachDeliveryPolicy(
            tx,
            {
              ...current,
              expectedRecipientIdentity: outreach.expectedRecipientIdentity,
            },
            attempt,
          );
          const policy = lockedPolicy.decision;
          if (!policy.ok) {
            return applyDeliveryPolicyDecision(
              tx,
              {
                id: current.id,
                attemptCount: current.attemptCount,
                automaticRetry: outreach.automaticRetry,
              },
              attempt,
              policy,
              now,
              configurationRecovery,
            );
          }
          const submissionCredential = lockedPolicy.submissionCredential;
          if (!submissionCredential) {
            return applyDeliveryPolicyDecision(
              tx,
              {
                id: current.id,
                attemptCount: current.attemptCount,
                automaticRetry: outreach.automaticRetry,
              },
              attempt,
              {
                ok: false,
                state: "configuration",
                error: RESEND_CONFIGURATION_ERROR,
              },
              now,
              configurationRecovery,
            );
          }
          const credentialScopeConflict = getResendCredentialScopeConflict(
            attempt,
            submissionCredential.scope,
          );
          if (credentialScopeConflict) {
            return markProviderAcceptanceUncertain(
              tx,
              current.id,
              attempt.id,
              credentialScopeConflict,
              attempt.failureDisposition === "in_flight"
                ? "in_flight"
                : "uncertain",
            );
          }
          if (!policy.requestBatch || !attempt.requestHash) {
            return markManualReview(
              tx,
              current.id,
              "Stored Resend request failed its identity or integrity check",
              attempt.id,
            );
          }
          if (attempt.testSend === null) {
            return markManualReview(
              tx,
              current.id,
              "Legacy provider attempt has no verified real/test classification",
              attempt.id,
            );
          }

          const attachmentRows =
            policy.requestBatch.requests.every(
              (request) => request.attachments.length === 0,
            )
              ? []
              : await tx.outreachAttachmentBlob.findMany({
                  where: {
                    sha256: {
                      in: policy.requestBatch.requests.flatMap((request) =>
                        request.attachments.map(
                          (attachment) => attachment.contentSha256,
                        ),
                      ),
                    },
                  },
                });
          const blobsByHash = new Map(
            attachmentRows.map((blob) => [blob.sha256, blob]),
          );
          const attachmentBlobs: ResendAttachmentBlob[] = [];
          for (const attachment of policy.requestBatch.requests.flatMap(
            (request) => request.attachments,
          )) {
            const blob = blobsByHash.get(attachment.contentSha256);
            if (
              !blob ||
              blob.byteLength !== attachment.byteLength ||
              blob.content.byteLength !== attachment.byteLength ||
              hashAttachmentContent(blob.content) !== attachment.contentSha256
            ) {
              const error =
                "Stored Resend attachment failed its identity or integrity check";
              return markManualReview(tx, current.id, error, attempt.id);
            }
            attachmentBlobs.push(blob);
          }

          await tx.outreachSendAttempt.update({
            where: { id: attempt.id },
            data: {
              status: "sending",
              error: null,
              failureDisposition: null,
              nextAttemptAt: null,
              firstAttemptAt: attempt.firstAttemptAt ?? now,
              lastAttemptAt: now,
              attemptCount: { increment: 1 },
            },
          });
          await tx.outreach.update({
            where: { id: current.id },
            data: {
              error: null,
              lastAttemptAt: now,
              attemptCount: { increment: 1 },
            },
          });

          // Policy row/advisory locks remain held until the provider call
          // returns, so a suppression cannot commit and be acknowledged first.
          providerSubmissionStarted = true;
          const result = await sendPreparedEmailBatchViaResend(
            policy.requestBatch,
            attempt.requestHash,
            attachmentBlobs,
            submissionCredential,
            parseResendRequestResultSnapshot(
              attempt.providerRequestResults,
              policy.requestBatch.requests.length,
              attempt.providerMessageIds ?? [],
            ),
          );
          return {
            kind: "ready",
            requestBatch: policy.requestBatch,
            requestHash: attempt.requestHash,
            testSend: attempt.testSend,
            attachmentBlobs,
            result,
          };
        },
        {
          // A mutation that wins a policy lock first must be visible after
          // this transaction waits; transaction-wide snapshots would be stale.
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          maxWait: 10_000,
          timeout: OUTREACH_PROVIDER_TRANSACTION_TIMEOUT_MS,
        },
      );
    } catch (error) {
      if (
        !providerSubmissionStarted &&
        transactionAttempt < 3 &&
        isRetryableOutreachTransactionError(error)
      ) {
        continue;
      }
      if (providerSubmissionStarted) {
        return recoverUncertainProviderTransaction(
          outreach,
          attemptInput.id,
          error,
        );
      }
      return restoreUnsubmittedClaimFailure(
        outreach,
        attemptInput.id,
        configurationRecovery,
        error,
      );
    }
  }
  return restoreUnsubmittedClaimFailure(
    outreach,
    attemptInput.id,
    configurationRecovery,
    new Error("Unable to submit claimed outreach provider attempt"),
  );
}

async function startAttempt(
  outreach: ClaimedOutreach,
  attemptInput: StoredAttempt,
): Promise<StartedAttempt> {
  let claimed: SendingClaimResult;
  try {
    claimed = await claimAttemptForSending(outreach, attemptInput);
  } catch (error) {
    return restoreUnsubmittedClaimFailure(
      outreach,
      attemptInput.id,
      attemptRecoveryState(attemptInput),
      error,
    );
  }
  if (claimed.kind === "complete") return claimed;
  return submitClaimedAttempt(
    outreach,
    claimed.attempt,
    claimed.configurationRecovery,
  );
}

async function finishClaimedSend(
  outreach: ClaimedOutreach,
  attemptId: string,
  testSend: boolean,
  batchResult: Awaited<ReturnType<typeof sendPreparedEmailBatchViaResend>>,
  warnings: string[],
): Promise<SendOutreachOutput> {
  const completedAt = new Date();
  const outputMetadata = {
    ...(warnings.length > 0 ? { warnings } : {}),
  };
  return withSerializableRetry(async (tx) => {
    const [current, attempt] = await Promise.all([
      tx.outreach.findUnique({ where: { id: outreach.id } }),
      tx.outreachSendAttempt.findUnique({ where: { id: attemptId } }),
    ]);
    if (!current || !attempt) {
      return {
        ok: false,
        outreachId: outreach.id,
        error: "Provider attempt disappeared before completion",
        ...outputMetadata,
      };
    }
    if (
      attempt.status === "manual_review" &&
      attempt.failureDisposition === "policy" &&
      isProviderMessageIdConflictError(attempt.error)
    ) {
      return {
        ok: false,
        outreachId: current.id,
        error: attempt.error ?? "Provider identity conflict requires review",
        ...outputMetadata,
      };
    }
    const deliveredAt = earliestDeliveryDate(
      current.deliveredAt,
      attempt.deliveredAt,
    );
    const sentAt =
      earliestDeliveryDate(
        attempt.acceptedAt ?? completedAt,
        deliveredAt,
      ) ?? attempt.acceptedAt ?? completedAt;

    const mergedRequestResults = mergeResendRequestResults(
      parseResendRequestResultSnapshot(
        attempt.providerRequestResults,
        batchResult.results.length,
        attempt.providerMessageIds ?? [],
      ),
      batchResult.results,
    );
    const requestResults = mergedRequestResults.results;
    const providerMessageIds = requestResults.map(
      (result, index) => {
        if (isNonemptyProviderMessageId(result.providerMessageId)) {
          return result.providerMessageId;
        }
        const storedProviderMessageId =
          attempt.providerMessageIds?.[index];
        return isNonemptyProviderMessageId(storedProviderMessageId)
          ? storedProviderMessageId
          : "";
      },
    );
    const aggregateResult = summarizeResendRequestResults(
      requestResults,
    );
    const providerIdentityConflict =
      mergedRequestResults.conflict ??
      duplicateProviderMessageIdConflict(providerMessageIds);
    if (providerIdentityConflict) {
      const error = providerIdentityConflict;
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "manual_review",
          error,
          failureDisposition: "policy",
          nextAttemptAt: null,
        },
      });
      await tx.outreach.updateMany({
        where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
        data: {
          status: "manual_review",
          error,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return { ok: false, outreachId: current.id, error, ...outputMetadata };
    }
    const returnedProviderIds = nonemptyProviderMessageIds(
      providerMessageIds,
    );
    await acquireResendProviderMessageLocks(tx, returnedProviderIds);
    const providerOwners =
      returnedProviderIds.length === 0
        ? []
        : await tx.outreachSendAttempt.findMany({
            where: {
              OR: [
                { providerMessageId: { in: returnedProviderIds } },
                { providerMessageIds: { hasSome: returnedProviderIds } },
              ],
            },
            select: { id: true },
          });
    if (
      providerOwners.some((owner) => owner.id !== attempt.id)
    ) {
      const error =
        "Resend returned a provider message ID that contradicts the immutable attempt";
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "manual_review",
          error,
          failureDisposition: "policy",
          nextAttemptAt: null,
        },
      });
      await tx.outreach.updateMany({
        where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
        data: {
          status: "manual_review",
          error,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return { ok: false, outreachId: current.id, error, ...outputMetadata };
    }

    const failedResults = requestResults.filter(
      (result) => !isNonemptyProviderMessageId(result.providerMessageId),
    );
    const result = aggregateResult;
    const allRequestsAccepted =
      failedResults.length === 0 &&
      providerMessageIdsAreComplete(
        providerMessageIds,
        requestResults.length,
      );
    const deliveryFailure = requestResults.find(
      (requestResult) => requestResult.deliveryFailure,
    )?.deliveryFailure;
    const providerMessageId =
      (isNonemptyProviderMessageId(attempt.providerMessageId)
        ? attempt.providerMessageId
        : null) ??
      (allRequestsAccepted &&
      isNonemptyProviderMessageId(providerMessageIds[0])
        ? providerMessageIds[0]
        : null) ??
      (isNonemptyProviderMessageId(result.providerMessageId)
        ? result.providerMessageId
        : null);
    if (providerMessageIds.length > 0) {
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          ...(isNonemptyProviderMessageId(providerMessageId)
            ? { providerMessageId }
            : {}),
          providerMessageIds,
          providerRequestResults:
            requestResults as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.outreach.updateMany({
        where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
        data: {
          ...(isNonemptyProviderMessageId(providerMessageId)
            ? { providerMessageId }
            : {}),
          providerMessageIds,
        },
      });
      await ensureOutreachSentMailCopiesQueued(tx, {
        id: attempt.id,
        providerMessageIds,
        requested: attempt.sentMailboxCopyRequested,
        targetScope: attempt.sentMailboxTargetScope,
        configurationError: attempt.sentMailboxCopyConfigurationError,
        testSend: attempt.testSend,
      });
    }
    if (
      allRequestsAccepted &&
      isNonemptyProviderMessageId(providerMessageId)
    ) {
      if (attempt.status === "delivery_failed" || deliveryFailure) {
        const error =
          deliveryFailure ??
          attempt.error ??
          "Resend accepted the request but later reported delivery failure";
        await tx.outreachSendAttempt.update({
          where: { id: attempt.id },
          data: {
            status: "delivery_failed",
            error,
            failureDisposition: null,
            nextAttemptAt: null,
            providerMessageId,
            providerMessageIds,
            acceptedAt: sentAt,
          },
        });
        await tx.outreach.updateMany({
          where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
          data: {
            ...getAcceptedDeliveryFailureOutreachState(
              testSend,
              error,
              providerMessageId,
              sentAt,
              providerMessageIds,
            ),
            bouncedAt: attempt.bouncedAt,
            complainedAt: attempt.complainedAt,
            deliveredAt,
          },
        });
        return { ok: false, outreachId: current.id, error, ...outputMetadata };
      }
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "accepted",
          error: null,
          failureDisposition: null,
          nextAttemptAt: null,
          providerMessageId,
          providerMessageIds,
          acceptedAt: sentAt,
        },
      });
      await tx.outreach.updateMany({
        where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
        data: {
          status: testSend ? "test" : "sent",
          error: null,
          providerMessageId,
          providerMessageIds,
          sentAt,
          deliveredAt,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return { ok: true, outreachId: current.id, ...outputMetadata };
    }

    const error = result.error ?? "Resend request failed without an error";
    const disposition: ResendFailureDisposition =
      result.failureDisposition ?? "uncertain";
    if (disposition === "configuration") {
      const outage = getOutreachConfigurationOutageState(
        outreach.automaticRetry,
        attempt.attemptCount,
        error,
        completedAt,
      );
      const released = await tx.outreach.updateMany({
        where: {
          id: current.id,
          idempotencyKey: attempt.idempotencyKey,
          status: "queued",
          claimToken: outreach.claimToken,
        },
        data: {
          status: outage.status,
          error: outage.error,
          nextAttemptAt: outage.nextAttemptAt,
          claimedAt: null,
          claimToken: null,
        },
      });
      if (released.count === 0) {
        return {
          ok: false,
          outreachId: current.id,
          error: "Outreach claim changed while Resend configuration was unavailable",
          ...outputMetadata,
        };
      }
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "request_failed",
          error,
          failureDisposition: "configuration",
          nextAttemptAt: outage.nextAttemptAt,
        },
      });
      return {
        ok: false,
        outreachId: current.id,
        error: outage.error,
        ...(outage.retryScheduled
          ? {
              retryScheduled: true,
              nextAttemptAt: outage.nextAttemptAt,
            }
          : {}),
        ...outputMetadata,
      };
    }
    if (disposition === "in_flight") {
      const reachedAttemptCap =
        attempt.attemptCount >= OUTREACH_MAX_SEND_ATTEMPTS;
      const nextAttemptAt = new Date(
        completedAt.getTime() + getOutreachRetryDelayMs(attempt.attemptCount),
      );
      const retryWithinRetention = canRetryResendRequest(
        attempt.firstAttemptAt,
        nextAttemptAt,
      );
      const canScheduleRetry =
        outreach.automaticRetry &&
        !reachedAttemptCap &&
        retryWithinRetention;
      const inFlightError = reachedAttemptCap
        ? `${MANUAL_REVIEW_IN_FLIGHT}: automatic retry attempt cap reached (${OUTREACH_MAX_SEND_ATTEMPTS})`
        : !retryWithinRetention
          ? MANUAL_REVIEW_IN_FLIGHT_EXPIRED
          : `${MANUAL_REVIEW_IN_FLIGHT}: ${error}`;
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "request_failed",
          error: inFlightError,
          failureDisposition: "in_flight",
          nextAttemptAt: canScheduleRetry ? nextAttemptAt : null,
        },
      });
      const released = await tx.outreach.updateMany({
        where: {
          id: current.id,
          idempotencyKey: attempt.idempotencyKey,
          status: "queued",
          claimToken: outreach.claimToken,
        },
        data: {
          status: canScheduleRetry ? "retry_scheduled" : "manual_review",
          error: inFlightError,
          nextAttemptAt: canScheduleRetry ? nextAttemptAt : null,
          claimedAt: null,
          claimToken: null,
        },
      });
      if (released.count === 0) {
        return {
          ok: false,
          outreachId: current.id,
          error: "Outreach claim changed while provider acceptance was in flight",
          ...outputMetadata,
        };
      }
      return {
        ok: false,
        error: inFlightError,
        outreachId: current.id,
        ...(canScheduleRetry
          ? { retryScheduled: true, nextAttemptAt }
          : {}),
        ...outputMetadata,
      };
    }
    if (disposition === "uncertain" || disposition === "policy") {
      const reviewError =
        disposition === "uncertain"
          ? `${MANUAL_REVIEW_UNCERTAIN}: ${error}`
          : error;
      if (disposition === "uncertain") {
        const completed = await markProviderAcceptanceUncertain(
          tx,
          current.id,
          attempt.id,
          reviewError,
        );
        return { ...completed.result, ...outputMetadata };
      }
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "manual_review",
          error: reviewError,
          failureDisposition: disposition,
          nextAttemptAt: null,
        },
      });
      await tx.outreach.update({
        where: { id: current.id },
        data: {
          status: "manual_review",
          error: reviewError,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        ok: false,
        outreachId: current.id,
        error: reviewError,
        ...outputMetadata,
      };
    }

    const reachedAttemptCap =
      disposition === "retryable" &&
      attempt.attemptCount >= OUTREACH_MAX_SEND_ATTEMPTS;
    const nextAttemptAt = new Date(
      completedAt.getTime() + getOutreachRetryDelayMs(attempt.attemptCount),
    );
    const canScheduleRetry =
      disposition === "retryable" &&
      outreach.automaticRetry &&
      !reachedAttemptCap &&
      canRetryResendRequest(attempt.firstAttemptAt, nextAttemptAt);
    if (
      disposition === "retryable" &&
      outreach.automaticRetry &&
      !reachedAttemptCap &&
      !canScheduleRetry
    ) {
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "manual_review",
          error: MANUAL_REVIEW_EXPIRED,
          failureDisposition: "retryable",
          nextAttemptAt: null,
        },
      });
      await tx.outreach.updateMany({
        where: { id: current.id, idempotencyKey: attempt.idempotencyKey },
        data: {
          status: "manual_review",
          error: MANUAL_REVIEW_EXPIRED,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        ok: false,
        outreachId: current.id,
        error: MANUAL_REVIEW_EXPIRED,
        ...outputMetadata,
      };
    }

    const terminalError = reachedAttemptCap
      ? `Automatic retry attempt cap reached (${OUTREACH_MAX_SEND_ATTEMPTS}): ${error}`
      : error;
    await tx.outreachSendAttempt.update({
      where: { id: attempt.id },
      data: {
        status: "request_failed",
        error: terminalError,
        failureDisposition: disposition,
        nextAttemptAt: canScheduleRetry ? nextAttemptAt : null,
      },
    });
    const released = await tx.outreach.updateMany({
      where: {
        id: current.id,
        idempotencyKey: attempt.idempotencyKey,
        status: "queued",
        claimToken: outreach.claimToken,
      },
      data: {
        status: canScheduleRetry ? "retry_scheduled" : "failed",
        error: terminalError,
        nextAttemptAt: canScheduleRetry ? nextAttemptAt : null,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (released.count === 0) {
      return {
        ok: false,
        outreachId: current.id,
        error: "Outreach claim changed while the provider request was running",
        ...outputMetadata,
      };
    }
    return {
      ok: false,
      error: terminalError,
      outreachId: current.id,
      ...(canScheduleRetry
        ? { retryScheduled: true, nextAttemptAt }
        : {}),
      ...outputMetadata,
    };
  });
}

async function executeClaimedSend(
  outreach: ClaimedOutreach,
): Promise<SendOutreachOutput> {
  const configurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY,
    process.env.RESEND_FROM_EMAIL,
  );
  if (configurationError) {
    const released = await releaseConfigurationOutage(outreach, configurationError);
    return released.result;
  }

  const ensured = await ensureAttempt(outreach);
  if (ensured.kind === "complete") return ensured.result;

  const postPreparationConfigurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY,
    process.env.RESEND_FROM_EMAIL,
  );
  if (postPreparationConfigurationError) {
    const released = await releaseConfigurationOutage(
      ensured.outreach,
      postPreparationConfigurationError,
    );
    return released.result;
  }

  const started = await startAttempt(ensured.outreach, ensured.attempt);
  if (started.kind === "complete") return started.result;

  return finishClaimedSend(
    ensured.outreach,
    ensured.attempt.id,
    started.testSend,
    started.result,
    ensured.warnings,
  );
}

export async function sendOutreach(
  input: SendOutreachInput,
): Promise<SendOutreachOutput> {
  const configurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY,
    process.env.RESEND_FROM_EMAIL,
  );
  if (configurationError) return { ok: false, error: configurationError };

  const prep = await prepareOriginalOutreach(input);
  if ("error" in prep) return { ok: false, ...prep };
  const claim = await claimImmediateOutreach(prep);
  if (claim.kind === "complete") return claim.result;
  return executeClaimedSend(claim.outreach);
}

export async function sendFollowUp(
  parentOutreachId: string,
  trajectoryContext?: TrajectoryActionContext,
  overrides: FollowUpContentOverrides = {},
): Promise<SendOutreachOutput> {
  const configurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY,
    process.env.RESEND_FROM_EMAIL,
  );
  if (configurationError) return { ok: false, error: configurationError };

  const prep = await prepareFollowUpOutreach(
    parentOutreachId,
    trajectoryContext,
    overrides,
  );
  if ("error" in prep) return { ok: false, ...prep };
  const claim = await claimImmediateOutreach(prep);
  if (claim.kind === "complete") return claim.result;
  return executeClaimedSend(claim.outreach);
}

export async function prepareReviewedPartitionedBounceResend(
  outreachId: string,
  expectedIdempotencyKey: string,
): Promise<
  | { ok: false; error: string }
  | { ok: true; preview: {
      subject: string; html: string; recipients: string[];
      recipientDeliveryMode: RecipientDeliveryMode;
      coveredArtistIds: string[]; kind: OutreachKindValue;
    }; previewHash: string; prepared: PreparedOutreach }
> {
  const row = await db.outreach.findUnique({
    where: { id: outreachId },
    select: {
      id: true, status: true, error: true, kind: true, showId: true,
      contactId: true, parentOutreachId: true, artistId: true,
      festivalRecipientPartition: true, idempotencyKey: true,
      recipientEmails: true, recipientDeliveryMode: true,
      coveredArtists: { select: { artistId: true } },
    },
  });
  if (!row || !row.festivalRecipientPartition ||
      row.status !== "cancelled" ||
      row.error !== "Operator reviewed bounced outreach for resend" ||
      row.idempotencyKey !== expectedIdempotencyKey || !row.contactId) {
    return { ok: false, error: "Reviewed partitioned resend is no longer available. Refresh the bounce review." };
  }
  const coverage = (row.coveredArtists.length
    ? row.coveredArtists.map((covered) => covered.artistId)
    : [row.artistId]).sort();
  const prep = row.kind === "follow_up"
    ? row.parentOutreachId
      ? await prepareFollowUpOutreach(row.parentOutreachId, undefined, {
          recipientDeliveryMode: isRecipientDeliveryMode(row.recipientDeliveryMode)
            ? row.recipientDeliveryMode
            : undefined,
        })
      : { error: "Follow-up has no original outreach" }
    : await prepareOriginalOutreach({
        showId: row.showId,
        contactId: row.contactId,
        singleRecipient: true,
        festivalRecipientPartition: true,
        festivalCoveredArtistIds: coverage,
        recipientDeliveryMode: isRecipientDeliveryMode(row.recipientDeliveryMode)
          ? row.recipientDeliveryMode
          : undefined,
      });
  if ("error" in prep) return { ok: false, error: prep.error };
  if (prep.kind !== row.kind ||
      prep.contactId !== row.contactId ||
      prep.parentOutreachId !== row.parentOutreachId ||
      !prep.festivalRecipientPartition ||
      prep.recipientDeliveryMode !== row.recipientDeliveryMode ||
      !sameEmails(prep.recipients, row.recipientEmails) ||
      !sameOrderedStrings([...prep.coveredArtistIds].sort(), coverage)) {
    return { ok: false, error: "The recipient or artist coverage changed since the bounced attempt; resend was not prepared." };
  }
  prep.reviewedBounce = { outreachId, idempotencyKey: expectedIdempotencyKey };
  const preview = {
    subject: prep.subject, html: prep.html, recipients: prep.recipients,
    recipientDeliveryMode: prep.recipientDeliveryMode,
    coveredArtistIds: coverage, kind: prep.kind,
  };
  return {
    ok: true,
    preview,
    previewHash: createHash("sha256").update(JSON.stringify(preview)).digest("hex"),
    prepared: prep,
  };
}

export async function dispatchReviewedPartitionedBounceResend(
  outreachId: string,
  expectedIdempotencyKey: string,
  expectedPreviewHash: string,
  scheduledFor?: Date,
): Promise<SendOutreachOutput> {
  const reviewed = await prepareReviewedPartitionedBounceResend(
    outreachId, expectedIdempotencyKey,
  );
  if (!reviewed.ok) return reviewed;
  if (!expectedPreviewHash || reviewed.previewHash !== expectedPreviewHash) {
    return { ok: false, error: "Resend preview changed. Refresh and review the current recipient, artist scope and content." };
  }
  if (scheduledFor) return schedulePreparedOutreach(reviewed.prepared, scheduledFor);
  const configurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY, process.env.RESEND_FROM_EMAIL,
  );
  if (configurationError) return { ok: false, error: configurationError };
  const claim = await claimImmediateOutreach(reviewed.prepared);
  if (claim.kind === "complete") return claim.result;
  return executeClaimedSend(claim.outreach);
}

async function syncOutreachCoveredArtists(
  tx: Prisma.TransactionClient,
  outreachId: string,
  coveredArtistIds: readonly string[],
): Promise<void> {
  await tx.outreachCoveredArtist.deleteMany({
    where: {
      outreachId,
      artistId: { notIn: [...coveredArtistIds] },
    },
  });
  await tx.outreachCoveredArtist.createMany({
    data: coveredArtistIds.map((artistId) => ({ outreachId, artistId })),
    skipDuplicates: true,
  });
}

async function assertStoredOutreachCoverageMatches(
  tx: Prisma.TransactionClient,
  outreachId: string,
  prep: PreparedOutreach,
): Promise<void> {
  const stored = await tx.outreach.findUnique({
    where: { id: outreachId },
    select: {
      artistId: true,
      coveredArtists: {
        orderBy: { artistId: "asc" },
        select: { artistId: true },
      },
    },
  });
  const storedCoverage =
    stored?.coveredArtists.length
      ? stored.coveredArtists.map((row) => row.artistId)
      : stored
        ? [stored.artistId]
        : [];
  if (!sameOrderedStrings(storedCoverage, prep.coveredArtistIds)) {
    throw new Error(
      "Existing provider attempt has different festival artist coverage",
    );
  }
}

async function scheduledOutreachResult(
  tx: Prisma.TransactionClient,
  outreachId: string,
  prep: PreparedOutreach,
  scheduledFor: Date,
): Promise<SendOutreachOutput> {
  const existingAttempt = await tx.outreachSendAttempt.findFirst({
    where: { outreachId },
    select: { id: true },
  });
  if (existingAttempt) {
    await assertStoredOutreachCoverageMatches(tx, outreachId, prep);
  }
  await syncOutreachCoveredArtists(
    tx,
    outreachId,
    prep.coveredArtistIds,
  );
  return {
    ok: true,
    outreachId,
    scheduled: true,
    scheduledFor,
  };
}

async function schedulePreparedOutreach(
  prep: PreparedOutreach,
  scheduledFor: Date,
  exactSchedule = false,
): Promise<SendOutreachOutput> {
  const now = new Date();
  if (
    exactSchedule &&
    (!Number.isFinite(scheduledFor.getTime()) ||
      scheduledFor <= now || !isCustomEmailDispatchWindow(scheduledFor))
  ) {
    return { ok: false, error: "Choose a future weekday between 9:00 AM and 3:59 PM ET" };
  }

  return withSerializableRetry(async (tx): Promise<SendOutreachOutput> => {
    const [show, associations] = await Promise.all([
      tx.show.findUnique({
        where: { id: prep.showId },
        select: {
          syncStatus: true,
          isFestival: true,
          date: true,
          festivalNycStatus: true,
          dismissedAt: true,
        },
      }),
      tx.showArtist.findMany({
        where: {
          showId: prep.showId,
          artistId: { in: prep.coveredArtistIds },
          rejectedAt: null,
        },
        select: { artistId: true },
      }),
    ]);
    if (!show) return { ok: false, error: "Show not found" };
    if (exactSchedule && show.isFestival) {
      return { ok: false, error: "Specific scheduling is only available for standard outreach" };
    }
    const templatePurposeBlocked = preparedTemplatePurposeBlockingReason(
      show,
      prep,
    );
    if (templatePurposeBlocked) {
      return { ok: false, error: templatePurposeBlocked };
    }
    if (show.syncStatus !== "active") {
      return { ok: false, error: showInactiveError(show.syncStatus) };
    }
    const festivalBlocked = festivalOutreachBlockingReason(show, prep.kind);
    if (festivalBlocked) return { ok: false, error: festivalBlocked };
    if (associations.length !== prep.coveredArtistIds.length) {
      return { ok: false, error: artistNotOnShowError() };
    }
    await lockPreparedOutreachArtists(tx, prep);
    const reviewedError = await reviewedBounceGuard(tx, prep);
    if (reviewedError) return { ok: false, error: reviewedError };
    if (prep.coveredArtistIds.length > 1) {
      const managerEmail = prep.expectedRecipientIdentity?.normalizedEmail;
      const coveredContacts = await tx.contact.findMany({
        where: {
          artistId: { in: prep.coveredArtistIds },
          state: "active",
          email: { not: null },
        },
        select: { artistId: true, email: true },
      });
      if (
        !managerEmail ||
        prep.coveredArtistIds.some(
          (artistId) =>
            !coveredContacts.some(
              (candidate) =>
                candidate.artistId === artistId &&
                normalizeEmails([candidate.email ?? ""]).includes(
                  managerEmail,
                ),
            ),
        )
      ) {
        return {
          ok: false,
          error:
            "Covered festival artists no longer share the selected manager email",
        };
      }
    }
    const followUpBlocked = await preparedFollowUpBlockingReason(tx, prep);
    if (followUpBlocked) return { ok: false, error: followUpBlocked };
    const trajectoryBlocked = await preparedTrajectoryBlockingReason(
      tx,
      prep,
      now,
    );
    if (trajectoryBlocked) return { ok: false, ...trajectoryBlocked };
    const policyBlocked = await preparedDeliveryPolicyBlockingReason(tx, prep);
    if (policyBlocked) return { ok: false, error: policyBlocked };

    const active = await tx.outreach.findMany({
      where: {
        ...preparedOutreachScopeWhere(prep),
        status: {
          in: [
            "sent",
            "scheduled",
            "retry_scheduled",
            "queued",
            "failed",
            "manual_review",
          ],
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const currentAttempts = new Map(
      (
        await tx.outreachSendAttempt.findMany({
          where: {
            idempotencyKey: {
              in: active.map((row) => row.idempotencyKey),
            },
          },
        })
      ).map((attempt) => [attempt.idempotencyKey, attempt]),
    );
    const sent = active.find((row) => row.status === "sent");
    if (sent) {
      return {
        ok: false,
        error: `${preparedOutreachName(prep.kind)} already sent`,
        outreachId: sent.id,
      };
    }
    const scheduled = active.find((row) => row.status === "scheduled");
    if (scheduled) {
      const storedCoverage = (
        await tx.outreachCoveredArtist.findMany({
          where: { outreachId: scheduled.id },
          orderBy: { artistId: "asc" },
          select: { artistId: true },
        })
      ).map((row) => row.artistId);
      const scheduledCoverage =
        storedCoverage.length > 0 ? storedCoverage : [scheduled.artistId];
      if (
        scheduled.contactId === prep.contactId &&
        scheduled.templateId === prep.templateId &&
        scheduled.finalSubject === prep.subject &&
        scheduled.finalHtml === prep.html &&
        scheduled.recipientDeliveryMode === prep.recipientDeliveryMode &&
        scheduled.primaryRecipientEmail === prep.primaryRecipientEmail &&
        scheduled.fullTeamSend === prep.fullTeamSend &&
        scheduled.festivalAllContactsSend ===
          prep.festivalAllContactsSend &&
        scheduled.festivalRecipientPartition ===
          prep.festivalRecipientPartition &&
        scheduled.recipientSnapshotState === "verified" &&
        sameEmails(scheduled.recipientEmails, prep.recipients) &&
        sameExpectedRecipientIdentity(
          scheduled,
          prep.expectedRecipientIdentity,
        ) &&
        scheduled.scheduledFor?.getTime() === scheduledFor.getTime() &&
        scheduled.exactSchedule === exactSchedule &&
        sameOrderedStrings(scheduledCoverage, prep.coveredArtistIds)
      ) {
        const recommendationId = resolveTrajectoryRecommendationAttribution(
          prep.trajectoryContext?.recommendationId ?? null,
          prep.trajectoryRecommendationId,
          scheduled.trajectoryRecommendationId,
        );
        if (
          recommendationId &&
          recommendationId !== scheduled.trajectoryRecommendationId
        ) {
          await tx.outreach.update({
            where: { id: scheduled.id },
            data: { trajectoryRecommendationId: recommendationId },
          });
        }
        return scheduledOutreachResult(
          tx,
          scheduled.id,
          prep,
          scheduledFor,
        );
      }
      return {
        ok: false,
        error: `${preparedOutreachName(prep.kind)} already scheduled`,
        outreachId: scheduled.id,
      };
    }
    const retryScheduled = active.find(
      (row) => row.status === "retry_scheduled",
    );
    if (retryScheduled) {
      return {
        ok: false,
        error: "Automatic retry is already scheduled",
        outreachId: retryScheduled.id,
      };
    }
    const manualReview = active.find(
      (row) =>
        row.status === "manual_review" &&
        !isNonBlockingLegacyUnknownAttempt(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          currentAttempts.get(row.idempotencyKey),
        ),
    );
    if (manualReview) {
      return {
        ok: false,
        error: manualReview.error ?? "A previous send requires manual review",
        outreachId: manualReview.id,
      };
    }
    const queued = active.find((row) => row.status === "queued");
    if (queued) {
      if (!isStaleOutreachClaim(queued.claimedAt, now)) {
        return {
          ok: false,
          error: "Send already in progress",
          outreachId: queued.id,
        };
      }
      const attempt = await currentAttempt(tx, queued.idempotencyKey);
      if (attempt && queued.contactId !== prep.contactId) {
        return {
          ok: false,
          error:
            "An attempted queued send must be recovered with its immutable contact",
          outreachId: queued.id,
        };
      }
      if (attempt) {
        await assertStoredOutreachCoverageMatches(tx, queued.id, prep);
      }
      if (isNonemptyProviderMessageId(attempt?.providerMessageId)) {
        return (await finishAlreadyAccepted(tx, queued, attempt)).result;
      }
      if (attempt) {
        const snapshotConflict = recipientSnapshotConflict(
          queued,
          prep.recipients,
          prep.fullTeamSend,
          prep.festivalAllContactsSend,
          prep.recipientDeliveryMode,
          prep.primaryRecipientEmail,
        );
        if (snapshotConflict) {
          return (
            await markManualReview(
              tx,
              queued.id,
              snapshotConflict,
              attempt.id,
            )
          ).result;
        }
        const blocked = await applyRetryDecision(
          tx,
          queued.id,
          attempt,
          scheduledFor,
        );
        if (blocked) return blocked.result;
      } else if (!canReplaceUnattemptedOutreachSnapshot(queued, false)) {
        return (
          await markManualReview(tx, queued.id, MANUAL_REVIEW_LEGACY)
        ).result;
      }

      let idempotencyKey = queued.idempotencyKey;
      if (!attempt && !attemptIdFromKey(queued.id, idempotencyKey)) {
        idempotencyKey = newAttemptIdentity(queued.id).idempotencyKey;
      }
      const outreach = await tx.outreach.update({
        where: { id: queued.id },
        data: {
          status: attempt ? "retry_scheduled" : "scheduled",
          error: null,
          scheduledFor,
          nextAttemptAt: scheduledFor,
          exactSchedule,
          claimedAt: null,
          claimToken: null,
          idempotencyKey,
          ...trajectoryAttributionData(
            prep,
            queued.trajectoryRecommendationId,
          ),
          ...(!attempt
            ? {
               contactId: prep.contactId,
               finalSubject: prep.subject,
                finalHtml: prep.html,
                recipientEmails: prep.recipients,
                recipientSnapshotState: "verified",
                recipientDeliveryMode: prep.recipientDeliveryMode,
                primaryRecipientEmail: prep.primaryRecipientEmail,
                fullTeamSend: prep.fullTeamSend,
                festivalAllContactsSend: prep.festivalAllContactsSend,
                festivalRecipientPartition: prep.festivalRecipientPartition,
                templateId: prep.templateId,
                ...expectedRecipientIdentityData(
                  prep.expectedRecipientIdentity,
                ),
              }
            : {}),
        },
      });
      return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
    }
    const failedForAnotherContact = active.find(
      (row) =>
        row.status === "failed" &&
        row.contactId !== prep.contactId &&
        !isNonBlockingLegacyUnknownAttempt(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        !isDefinitiveConfigurationRejection(
          currentAttempts.get(row.idempotencyKey),
        ) &&
        hasProtectedCurrentSendState(
          row,
          currentAttempts.has(row.idempotencyKey),
        ),
    );
    if (failedForAnotherContact) {
      return {
        ok: false,
        error:
          "A previous failed send for this artist must be recovered with its original recipient snapshot",
        outreachId: failedForAnotherContact.id,
      };
    }

    const existing = await tx.outreach.findUnique({
      where: preparedOutreachUniqueWhere(prep),
    });
    if (
      existing &&
      existing.festivalRecipientPartition !== prep.festivalRecipientPartition &&
      existing.status !== "test" &&
      existing.status !== "cancelled"
    ) {
      return {
        ok: false,
        error: "Existing outreach uses a different recipient coverage mode",
        outreachId: existing.id,
      };
    }
    const attemptedScopeError = existing
      ? await existingAttemptedScopeError(tx, existing, prep) : null;
    if (attemptedScopeError) {
      return { ok: false, error: attemptedScopeError, outreachId: existing!.id };
    }
    const existingAttempt = existing
      ? await currentAttempt(tx, existing.idempotencyKey)
      : null;
    if (
      existing &&
      isNonemptyProviderMessageId(existingAttempt?.providerMessageId) &&
      existingAttempt.testSend !== true
    ) {
      return (await finishAlreadyAccepted(tx, existing, existingAttempt)).result;
    }
    if (
      existing &&
      existingAttempt &&
      isDefinitiveConfigurationRejection(existingAttempt)
    ) {
      const retired = await retireDefinitiveConfigurationAttempt(
        tx,
        existingAttempt,
      );
      if (!retired) {
        const refreshed = await currentAttempt(tx, existing.idempotencyKey);
        if (isNonemptyProviderMessageId(refreshed?.providerMessageId)) {
          return (await finishAlreadyAccepted(tx, existing, refreshed)).result;
        }
        return (
          await markManualReview(
            tx,
            existing.id,
            "Definitive configuration rejection changed before a fresh provider attempt could be scheduled",
            existingAttempt.id,
          )
        ).result;
      }
      const identity = newAttemptIdentity(existing.id);
      const outreach = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "scheduled",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor,
          nextAttemptAt: scheduledFor,
          exactSchedule,
          claimedAt: null,
          claimToken: null,
          attemptCount: 0,
          lastAttemptAt: null,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
    }
    if (existing && isNonBlockingLegacyUnknownAttempt(existingAttempt)) {
      const identity = newAttemptIdentity(existing.id);
      const outreach = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "scheduled",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor,
          nextAttemptAt: scheduledFor,
          exactSchedule,
          claimedAt: null,
          claimToken: null,
          attemptCount: 0,
          lastAttemptAt: null,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
    }
    if (existing?.status === "failed") {
      const attempt = existingAttempt;
      if (attempt) {
        const snapshotConflict = recipientSnapshotConflict(
          existing,
          prep.recipients,
          prep.fullTeamSend,
          prep.festivalAllContactsSend,
          prep.recipientDeliveryMode,
          prep.primaryRecipientEmail,
        );
        if (snapshotConflict) {
          const completed = await markManualReview(
            tx,
            existing.id,
            snapshotConflict,
            attempt.id,
          );
          return completed.result;
        }
        const blocked = await applyRetryDecision(
          tx,
          existing.id,
          attempt,
          scheduledFor,
        );
        if (blocked) return blocked.result;
        const outreach = await tx.outreach.update({
          where: { id: existing.id },
          data: {
            status: "retry_scheduled",
            error: null,
            scheduledFor,
            nextAttemptAt: scheduledFor,
            exactSchedule,
            claimedAt: null,
            claimToken: null,
            ...trajectoryAttributionData(
              prep,
              existing.trajectoryRecommendationId,
            ),
          },
        });
        return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
      }
      if (!canReplaceUnattemptedOutreachSnapshot(existing, false)) {
        await markManualReview(tx, existing.id, MANUAL_REVIEW_LEGACY);
        return {
          ok: false,
          outreachId: existing.id,
          error: MANUAL_REVIEW_LEGACY,
        };
      }

      const identity = attemptIdFromKey(existing.id, existing.idempotencyKey)
        ? { idempotencyKey: existing.idempotencyKey }
        : newAttemptIdentity(existing.id);
      const outreach = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "scheduled",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor,
          nextAttemptAt: scheduledFor,
          exactSchedule,
          claimedAt: null,
          claimToken: null,
          idempotencyKey: identity.idempotencyKey,
        },
      });
      return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
    }

    if (existing) {
      if (existing.status !== "test" && existing.status !== "cancelled") {
        return {
          ok: false,
          outreachId: existing.id,
          error: `Outreach cannot be scheduled from state ${existing.status}`,
        };
      }
      if (
        existing.status === "cancelled" &&
        isNonemptyProviderMessageId(existingAttempt?.providerMessageId)
      ) {
        return (await finishAlreadyAccepted(tx, existing, existingAttempt)).result;
      }
      if (
        existing.status === "cancelled" &&
        existingAttempt &&
        !isDefinitivelyUnsentOutreachAttempt(existingAttempt)
      ) {
        return (
          await markProviderAcceptanceUncertain(
            tx,
            existing.id,
            existingAttempt.id,
            MANUAL_REVIEW_UNCERTAIN,
            existingAttempt.failureDisposition === "in_flight"
              ? "in_flight"
              : "uncertain",
          )
        ).result;
      }
      if (
        existing.status === "cancelled" &&
        !existingAttempt &&
        hasProtectedCurrentSendState(existing, false)
      ) {
        return (
          await markManualReview(tx, existing.id, MANUAL_REVIEW_LEGACY)
        ).result;
      }
      const identity = newAttemptIdentity(existing.id);
      const outreach = await tx.outreach.update({
        where: { id: existing.id },
        data: {
          status: "scheduled",
          error: null,
          contactId: prep.contactId,
          finalSubject: prep.subject,
          finalHtml: prep.html,
          recipientEmails: prep.recipients,
          recipientSnapshotState: "verified",
          recipientDeliveryMode: prep.recipientDeliveryMode,
          primaryRecipientEmail: prep.primaryRecipientEmail,
          fullTeamSend: prep.fullTeamSend,
          festivalAllContactsSend: prep.festivalAllContactsSend,
          festivalRecipientPartition: prep.festivalRecipientPartition,
          templateId: prep.templateId,
          ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
          ...trajectoryAttributionData(
            prep,
            existing.trajectoryRecommendationId,
          ),
          scheduledFor,
          nextAttemptAt: scheduledFor,
          exactSchedule,
          claimedAt: null,
          claimToken: null,
          attemptCount: 0,
          lastAttemptAt: null,
          idempotencyKey: identity.idempotencyKey,
          ...resetDeliveryState(),
        },
      });
      return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
    }

    const id = randomUUID();
    const identity = newAttemptIdentity(id);
    const outreach = await tx.outreach.create({
      data: {
        id,
        kind: prep.kind,
        parentOutreachId: prep.parentOutreachId,
        showId: prep.showId,
        artistId: prep.artistId,
        contactId: prep.contactId,
        templateId: prep.templateId,
        finalSubject: prep.subject,
        finalHtml: prep.html,
        recipientEmails: prep.recipients,
        recipientSnapshotState: "verified",
        recipientDeliveryMode: prep.recipientDeliveryMode,
        primaryRecipientEmail: prep.primaryRecipientEmail,
        fullTeamSend: prep.fullTeamSend,
        festivalAllContactsSend: prep.festivalAllContactsSend,
        festivalRecipientPartition: prep.festivalRecipientPartition,
        ...expectedRecipientIdentityData(prep.expectedRecipientIdentity),
        ...trajectoryAttributionData(prep),
        status: "scheduled",
        scheduledFor,
        nextAttemptAt: scheduledFor,
        exactSchedule,
        idempotencyKey: identity.idempotencyKey,
      },
    });
    return scheduledOutreachResult(tx, outreach.id, prep, scheduledFor);
  });
}

export async function scheduleOutreach(
  input: SendOutreachInput,
  scheduledFor: Date,
  exactSchedule = false,
): Promise<SendOutreachOutput> {
  const prep = await prepareOriginalOutreach(input);
  if ("error" in prep) return { ok: false, ...prep };
  return schedulePreparedOutreach(prep, scheduledFor, exactSchedule);
}

export async function scheduleFestivalManagerOutreach(
  input: {
    showId: string;
    contactId: string;
    coveredArtistIds: string[];
    festivalRecipientPartition?: boolean;
    recipientDeliveryMode?: RecipientDeliveryMode;
    expectedRecipientEmails?: readonly string[];
  },
  scheduledFor: Date,
): Promise<SendOutreachOutput> {
  const prep = await prepareOriginalOutreach({
    showId: input.showId,
    contactId: input.contactId,
    singleRecipient: true,
    festivalRecipientPartition: input.festivalRecipientPartition,
    festivalCoveredArtistIds: input.coveredArtistIds,
    recipientDeliveryMode: input.recipientDeliveryMode,
    expectedRecipientEmails: input.expectedRecipientEmails,
  });
  if ("error" in prep) return { ok: false, ...prep };
  return schedulePreparedOutreach(prep, scheduledFor);
}

export async function sendFestivalManagerOutreach(input: {
  showId: string;
  contactId: string;
  coveredArtistIds: string[];
  festivalRecipientPartition?: boolean;
}): Promise<SendOutreachOutput> {
  const configurationError = getResendConfigurationError(
    process.env.RESEND_API_KEY,
    process.env.RESEND_FROM_EMAIL,
  );
  if (configurationError) return { ok: false, error: configurationError };
  const prep = await prepareOriginalOutreach({
    showId: input.showId,
    contactId: input.contactId,
    singleRecipient: true,
    festivalRecipientPartition: input.festivalRecipientPartition,
    festivalCoveredArtistIds: input.coveredArtistIds,
  });
  if ("error" in prep) return { ok: false, ...prep };
  const claim = await claimImmediateOutreach(prep);
  if (claim.kind === "complete") return claim.result;
  return executeClaimedSend(claim.outreach);
}

export async function scheduleFollowUp(
  parentOutreachId: string,
  scheduledFor: Date,
  trajectoryContext?: TrajectoryActionContext,
  overrides: FollowUpContentOverrides = {},
  exactSchedule = false,
): Promise<SendOutreachOutput> {
  const prep = await prepareFollowUpOutreach(
    parentOutreachId,
    trajectoryContext,
    overrides,
  );
  if ("error" in prep) return { ok: false, ...prep };
  return schedulePreparedOutreach(prep, scheduledFor, exactSchedule);
}

export interface CancelScheduledOutreachResult {
  cancelled: boolean;
  showId: string | null;
}

export async function cancelScheduledOutreach(
  outreachId: string,
  trajectoryContext?: TrajectoryActionContext,
): Promise<CancelScheduledOutreachResult> {
  return withSerializableRetry(async (tx) => {
    const outreach = await tx.outreach.findUnique({
      where: { id: outreachId },
      select: {
        id: true,
        showId: true,
        artistId: true,
        status: true,
        idempotencyKey: true,
      },
    });
    if (!outreach || !isCancellableOutreachStatus(outreach.status)) {
      return {
        cancelled: false,
        showId: outreach?.showId ?? null,
      };
    }
    if (trajectoryContext) {
      if (
        trajectoryContext.showId !== outreach.showId ||
        trajectoryContext.artistId !== outreach.artistId
      ) {
        throw trajectoryActionTargetMismatch();
      }
      await requireActionableTrajectoryRecommendationInTransaction(
        tx,
        trajectoryContext,
      );
    }

    const attempt = await currentAttempt(tx, outreach.idempotencyKey);
    if (isNonemptyProviderMessageId(attempt?.providerMessageId)) {
      await finishAlreadyAccepted(tx, outreach, attempt);
      return { cancelled: true, showId: outreach.showId };
    }
    if (attempt && !isDefinitivelyUnsentOutreachAttempt(attempt)) {
      await markProviderAcceptanceUncertain(
        tx,
        outreach.id,
        attempt.id,
        `${MANUAL_REVIEW_UNCERTAIN}: future retries were cancelled while provider acceptance remained unresolved`,
        attempt.failureDisposition === "in_flight"
          ? "in_flight"
          : "uncertain",
      );
      return { cancelled: true, showId: outreach.showId };
    }

    const cancelled = await tx.outreach.updateMany({
      where: {
        id: outreach.id,
        idempotencyKey: outreach.idempotencyKey,
        status: { in: [...CANCELLABLE_OUTREACH_STATUSES] },
      },
      data: {
        status: "cancelled",
        error: null,
        scheduledFor: null,
        nextAttemptAt: null,
        exactSchedule: false,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (cancelled.count !== 1) {
      return { cancelled: false, showId: outreach.showId };
    }

    if (attempt) {
      await tx.outreachSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "cancelled",
          nextAttemptAt: null,
          ...(attempt.failureDisposition === "configuration"
            ? {}
            : {
                error: DEFINITIVELY_UNSENT_CANCELLATION_ERROR,
                failureDisposition: "policy",
              }),
        },
      });
    }
    return { cancelled: true, showId: outreach.showId };
  });
}

async function claimScheduledOutreach(outreachId: string, exactOnly = false): Promise<ClaimResult> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - OUTREACH_CLAIM_TIMEOUT_MS);
  return withSerializableRetry(async (tx) => {
    const outreach = await tx.outreach.findUnique({
      where: { id: outreachId },
      include: {
        show: {
          select: {
            syncStatus: true,
            isFestival: true,
            date: true,
            festivalNycStatus: true,
            dismissedAt: true,
          },
        },
        contact: {
          select: {
            id: true,
            artistId: true,
            email: true,
            state: true,
          },
        },
        template: {
          select: {
            id: true,
            subject: true,
            htmlBody: true,
            updatedAt: true,
          },
        },
      },
    });
    if (!outreach) {
      return {
        kind: "complete",
        result: { ok: false, outreachId, error: "Outreach not found" },
      };
    }

    const dispatchAt = outreach.nextAttemptAt ?? outreach.scheduledFor;
    const due =
      (!exactOnly || outreach.exactSchedule) &&
      (!outreach.exactSchedule || isCustomEmailDispatchWindow(now)) &&
      !!dispatchAt &&
      dispatchAt <= now &&
      (outreach.status === "scheduled" ||
        outreach.status === "retry_scheduled" ||
        (outreach.status === "queued" &&
          (!outreach.claimedAt || outreach.claimedAt <= staleBefore)));
    if (!due) {
      return {
        kind: "complete",
        result: { ok: true, outreachId, skipped: true },
      };
    }

    const attempt = await currentAttempt(tx, outreach.idempotencyKey);
    if (isNonemptyProviderMessageId(attempt?.providerMessageId)) {
      return finishAlreadyAccepted(tx, outreach, attempt);
    }
    if (outreach.show.syncStatus !== "active") {
      const error = showInactiveError(outreach.show.syncStatus);
      if (attempt) {
        return applyDeliveryPolicyDecision(
          tx,
          {
            id: outreach.id,
            attemptCount: outreach.attemptCount,
            automaticRetry: true,
          },
          attempt,
          { ok: false, state: "cancelled", error },
          now,
        );
      }
      await tx.outreach.update({
        where: { id: outreach.id },
        data: {
          status: "cancelled",
          error,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: { ok: false, outreachId: outreach.id, error },
      };
    }
    const festivalBlocked = festivalOutreachBlockingReason(
      outreach.show,
      outreach.kind,
    );
    if (festivalBlocked) {
      if (attempt) {
        return applyDeliveryPolicyDecision(
          tx,
          {
            id: outreach.id,
            attemptCount: outreach.attemptCount,
            automaticRetry: true,
          },
          attempt,
          { ok: false, state: "cancelled", error: festivalBlocked },
          now,
        );
      }
      await tx.outreach.update({
        where: { id: outreach.id },
        data: {
          status: "cancelled",
          error: festivalBlocked,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: {
          ok: false,
          outreachId: outreach.id,
          error: festivalBlocked,
        },
      };
    }
    const association = await tx.showArtist.findUnique({
      where: {
        showId_artistId: {
          showId: outreach.showId,
          artistId: outreach.artistId,
        },
      },
      select: { showId: true, rejectedAt: true },
    });
    if (!association || association.rejectedAt) {
      const error = artistNotOnShowError();
      if (attempt) {
        return applyDeliveryPolicyDecision(
          tx,
          {
            id: outreach.id,
            attemptCount: outreach.attemptCount,
            automaticRetry: true,
          },
          attempt,
          { ok: false, state: "cancelled", error },
          now,
        );
      }
      await tx.outreach.update({
        where: { id: outreach.id },
        data: {
          status: "cancelled",
          error,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: { ok: false, outreachId: outreach.id, error },
      };
    }
    const followUpBlocked = await preparedFollowUpBlockingReason(
      tx,
      outreach,
    );
    if (followUpBlocked) {
      if (attempt) {
        return applyDeliveryPolicyDecision(
          tx,
          {
            id: outreach.id,
            attemptCount: outreach.attemptCount,
            automaticRetry: true,
          },
          attempt,
          { ok: false, state: "cancelled", error: followUpBlocked },
          now,
        );
      }
      await tx.outreach.update({
        where: { id: outreach.id },
        data: {
          status: "cancelled",
          error: followUpBlocked,
          scheduledFor: null,
          nextAttemptAt: null,
          claimedAt: null,
          claimToken: null,
        },
      });
      return {
        kind: "complete",
        result: {
          ok: false,
          outreachId: outreach.id,
          error: followUpBlocked,
        },
      };
    }
    if (outreach.recipientSnapshotState !== "verified") {
      if (attempt) {
        return applyDeliveryPolicyDecision(
          tx,
          {
            id: outreach.id,
            attemptCount: outreach.attemptCount,
            automaticRetry: true,
          },
          attempt,
          {
            ok: false,
            state: "manual_review",
            error: "Outreach recipient snapshot is unverified",
          },
          now,
        );
      }
      return markManualReview(
        tx,
        outreach.id,
        "Outreach recipient snapshot is unverified",
      );
    }

    const immutableRequest = attempt?.providerRequest
      ? parseResendRequestBatchSnapshot(attempt.providerRequest)?.requests[0] ??
        null
      : null;
    const trustedTemplate = schedulingTimeTemplateProvenance(
      outreach.createdAt,
      outreach.template,
    );
    const snapshotProtection = protectLegacyScheduledSnapshot({
      status: outreach.status,
      finalSubject: outreach.finalSubject,
      finalHtml: outreach.finalHtml,
      trustedTemplate,
      immutableRequest,
    });
    if (snapshotProtection.kind === "block") {
      return markManualReview(
        tx,
        outreach.id,
        snapshotProtection.error,
        attempt?.id,
      );
    }

    const preparationRetryCount =
      getOutreachPreparationRetryCount(outreach.error) ?? 0;
    if (attempt) {
      const blocked = await applyRetryDecision(tx, outreach.id, attempt, now);
      if (blocked) return blocked;
    } else if (
      outreach.attemptCount > 0 ||
      isNonemptyProviderMessageId(outreach.providerMessageId) ||
      (outreach.status === "retry_scheduled" &&
        !canRecoverConfigurationOutageWithoutAttempt(outreach) &&
        !canRecoverPreparationFailureWithoutAttempt(outreach))
    ) {
      return markManualReview(tx, outreach.id, MANUAL_REVIEW_LEGACY);
    }

    const claimToken = randomUUID();
    let idempotencyKey = outreach.idempotencyKey;
    if (!attempt && !attemptIdFromKey(outreach.id, idempotencyKey)) {
      idempotencyKey = newAttemptIdentity(outreach.id).idempotencyKey;
    }
    const claimed = await tx.outreach.update({
      where: { id: outreach.id },
      data: {
        status: "queued",
        claimToken,
        claimedAt: now,
        lastAttemptAt: now,
        error: null,
        idempotencyKey,
        ...(snapshotProtection.kind === "normalize"
          ? {
              finalSubject: snapshotProtection.subject,
              finalHtml: snapshotProtection.html,
            }
          : {}),
      },
      include: {
        contact: {
          select: {
            id: true,
            artistId: true,
            email: true,
            state: true,
          },
        },
      },
    });
    return {
      kind: "claimed",
      outreach: claimedOutreach(
        claimed,
        attempt,
        true,
        outreachClaimRecoveryState(outreach),
        preparationRetryCount,
      ),
    };
  });
}

export async function dispatchScheduledOutreach(
  outreachId: string,
  exactOnly = false,
): Promise<SendOutreachOutput> {
  const claim = await claimScheduledOutreach(outreachId, exactOnly);
  const result =
    claim.kind === "complete"
      ? claim.result
      : await executeClaimedSend(claim.outreach);
  return scheduledOutreachDispatchResult(result);
}
