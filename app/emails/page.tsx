import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { EmailCenterHeader } from "@/components/email-center-header";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import {
  cancelArbitraryEmailAction,
  dispatchScheduledOutreachAction,
  updateArbitraryEmailVisibilityAction,
} from "@/app/emails/actions";
import { EmailBulkSelection } from "@/components/email-bulk-selection";
import { db } from "@/lib/db";
import { canFollowUpArbitraryEmail } from "@/lib/arbitraryEmailFollowUp";
import { LinkButton } from "@/components/ui/button";
import { readAttachmentManifest } from "@/lib/emailAttachments";
import { getPagination } from "@/lib/match";
import { formatScheduledTime } from "@/lib/schedule";
import { workflowActionsUrl } from "@/lib/appConfig";
import {
  firstSearchParam,
  positiveIntegerSearchParam,
  type SearchParamValue,
} from "@/lib/searchParams";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Emails" };

const PAGE_SIZE = 50;
type EmailView = "active" | "dismissed";

function statusTone(status: string): BadgeTone {
  if (status === "failed") return "danger";
  if (status === "manual_review") return "warning";
  if (status === "test") return "warning";
  if (
    status === "scheduled" ||
    status === "retry_scheduled" ||
    status === "queued"
  ) {
    return "warning";
  }
  if (status === "sent") return "success";
  return "default";
}

function parseEmailView(value: SearchParamValue | undefined): EmailView {
  return firstSearchParam(value) === "dismissed" ? "dismissed" : "active";
}

function emailsHref(view: EmailView, page: number): string {
  const params = new URLSearchParams();
  if (view === "dismissed") params.set("view", "dismissed");
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/emails?${query}` : "/emails";
}

export default async function EmailsPage({
  searchParams,
}: {
  searchParams: Promise<{
    page?: SearchParamValue;
    view?: SearchParamValue;
    sent?: SearchParamValue;
    queued?: SearchParamValue;
    cancelled?: SearchParamValue;
    error?: SearchParamValue;
    dismissed?: SearchParamValue;
    restored?: SearchParamValue;
    dispatch?: SearchParamValue;
  }>;
}) {
  const sp = await searchParams;
  const view = parseEmailView(sp.view);
  const requestedPage = positiveIntegerSearchParam(sp.page);
  const sent = firstSearchParam(sp.sent);
  const queued = firstSearchParam(sp.queued);
  const cancelled = firstSearchParam(sp.cancelled);
  const error = firstSearchParam(sp.error);
  const dismissed = firstSearchParam(sp.dismissed);
  const restored = firstSearchParam(sp.restored);
  const dispatchRequested = firstSearchParam(sp.dispatch) === "requested";
  const visibilityWhere = {
    dismissedAt: view === "dismissed" ? { not: null } : null,
  } as const;
  const queuedEmail = queued
    ? await db.arbitraryEmail.findUnique({
        where: { id: queued },
        select: { scheduledFor: true },
      })
    : null;
  const [activeCount, dismissedCount, delivered, opened, clicked] =
    await Promise.all([
    db.arbitraryEmail.count({ where: { dismissedAt: null } }),
    db.arbitraryEmail.count({ where: { dismissedAt: { not: null } } }),
    db.arbitraryEmail.count({
      where: { dismissedAt: null, deliveredAt: { not: null } },
    }),
    db.arbitraryEmail.count({
      where: { dismissedAt: null, openCount: { gt: 0 } },
    }),
    db.arbitraryEmail.count({
      where: { dismissedAt: null, clickCount: { gt: 0 } },
    }),
  ]);
  const total = view === "dismissed" ? dismissedCount : activeCount;
  const pagination = getPagination(total, requestedPage, PAGE_SIZE);
  if (pagination.page !== requestedPage) {
    redirect(emailsHref(view, pagination.page));
  }

  const emails = await db.arbitraryEmail.findMany({
    where: visibilityWhere,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (pagination.page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    select: {
      id: true,
      recipientEmails: true,
      subject: true,
      html: true,
      attachmentManifest: true,
      text: true,
      status: true,
      error: true,
      sentAt: true,
      testSend: true,
      scheduledFor: true,
      nextAttemptAt: true,
      createdAt: true,
      deliveredAt: true,
      openCount: true,
      clickCount: true,
      dismissedAt: true,
    },
  });
  const selectionFormId = "custom-email-bulk-selection";
  const visibleEmailIds = emails.map((email) => email.id);
  const selectionKey = `${view}:${pagination.page}:${visibleEmailIds.join(",")}`;

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <EmailCenterHeader active="custom" />

      {(sent || queued || cancelled || dismissed || restored || dispatchRequested || error) && (
        <div className={`mt-5 rounded-lg border px-4 py-3 text-sm ${
          error
            ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
            : "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
        }`}>
          {error
            ? `Email action failed: ${error}`
            : dispatchRequested
              ? (
                <>
                  Scheduled outreach workflow requested. GitHub Actions will
                  process emails that are due, including queued custom emails.{" "}
                  <a className="underline" href={workflowActionsUrl("send-scheduled.yml")}>
                    View workflow
                  </a>
                </>
              )
              : queued
              ? queuedEmail?.scheduledFor
                ? `Email queued for ${formatScheduledTime(
                    queuedEmail.scheduledFor,
                  )} ET.`
                : "Email queued."
              : cancelled
                ? "Queued email cancelled."
                : dismissed
                  ? `${dismissed} email${dismissed === "1" ? "" : "s"} deleted from the active list.`
                  : restored
                    ? `${restored} email${restored === "1" ? "" : "s"} restored.`
                : "Email sent."}
        </div>
      )}

      <nav
        aria-label="Custom email visibility"
        className="mt-5 flex gap-2"
      >
        <Link
          href={emailsHref("active", 1)}
          aria-current={view === "active" ? "page" : undefined}
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            view === "active"
              ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
          }`}
        >
          Active {activeCount}
        </Link>
        <Link
          href={emailsHref("dismissed", 1)}
          aria-current={view === "dismissed" ? "page" : undefined}
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            view === "dismissed"
              ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
          }`}
        >
          Dismissed {dismissedCount}
        </Link>
      </nav>

      <form action={dispatchScheduledOutreachAction} className="mt-5 flex flex-wrap items-center gap-3">
        <PendingSubmitButton pendingLabel="Requesting dispatch…" size="sm">
          Dispatch due outreach
        </PendingSubmitButton>
        <span className="text-xs text-zinc-500">
          Runs the GitHub workflow in manual mode; future scheduled emails stay queued.
        </span>
      </form>

      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Active", activeCount],
          ["Delivered", delivered],
          ["Opened", opened],
          ["Clicked links", clicked],
        ].map(([label, value]) => (
          <Card key={label} className="p-3">
            <div className="text-2xl font-semibold">{Number(value).toLocaleString()}</div>
            <div className="text-xs text-zinc-500">{label}</div>
          </Card>
        ))}
      </div>

      {emails.length > 0 && (
        <EmailBulkSelection
          key={selectionKey}
          action={updateArbitraryEmailVisibilityAction}
          formId={selectionFormId}
          emailIds={visibleEmailIds}
          view={view}
        />
      )}

      {emails.length === 0 ? (
        <div className="mt-8 rounded-xl border border-dashed border-zinc-300 p-12 text-center text-sm text-zinc-500 dark:border-zinc-700">
          {view === "dismissed"
            ? "No dismissed custom emails."
            : "No active custom emails yet."}
        </div>
      ) : (
        <div className="mt-6 sm:overflow-hidden sm:rounded-xl sm:border sm:border-zinc-200 sm:dark:border-zinc-800">
          <div className="sm:overflow-x-auto">
            <table className="mobile-stack w-full text-left text-sm">
              <thead className="bg-zinc-50 text-xs uppercase tracking-wide text-zinc-500 dark:bg-zinc-900">
                <tr>
                  <th className="w-10 px-4 py-3">
                    <span className="sr-only">Select</span>
                  </th>
                  <th className="px-4 py-3">Email</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Delivered</th>
                  <th className="px-4 py-3">Opens</th>
                  <th className="px-4 py-3">Clicks</th>
                  <th className="px-4 py-3">Target / sent</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {emails.map((email) => (
                  <tr key={email.id}>
                    <td data-label="Select" className="px-4 py-3">
                      <input
                        type="checkbox"
                        name="emailIds"
                        value={email.id}
                        form={selectionFormId}
                        aria-label={`Select ${email.subject}`}
                        className="h-4 w-4 accent-zinc-900 dark:accent-zinc-100"
                      />
                    </td>
                    <td data-label="Email" className="max-w-md px-4 py-3">
                      <div className="truncate font-medium">{email.subject}</div>
                      <div className="truncate text-xs text-zinc-500">
                        {email.recipientEmails.join(", ")}
                      </div>
                      {email.error && (
                        <div className="mt-1 text-xs text-red-600 dark:text-red-400">
                          {email.error}
                        </div>
                      )}
                      {readAttachmentManifest(email.attachmentManifest).length > 0 && (
                        <p className="mt-1 break-all text-xs text-zinc-500">
                          Attachments: {readAttachmentManifest(email.attachmentManifest).map((file) => file.filename).join(", ")}
                        </p>
                      )}
                      <details className="mt-2 text-xs">
                        <summary className="cursor-pointer text-zinc-500">
                          Canonical content
                        </summary>
                        <div className="mt-2 space-y-2">
                          <div>
                            <div className="font-medium text-zinc-700 dark:text-zinc-300">
                              Plain text
                            </div>
                            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-zinc-50 p-2 text-[11px] dark:bg-zinc-900">
                              {email.text ??
                                "Plain-text snapshot unavailable for this legacy email."}
                            </pre>
                          </div>
                          <div>
                            <div className="font-medium text-zinc-700 dark:text-zinc-300">
                              Canonical HTML source
                            </div>
                            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-50 p-2 text-[11px] dark:bg-zinc-900">
                              {email.html}
                            </pre>
                          </div>
                        </div>
                      </details>
                    </td>
                    <td data-label="Status" className="px-4 py-3">
                      <Badge tone={statusTone(email.status)}>{email.status.replace("_", " ")}</Badge>
                      {canFollowUpArbitraryEmail(email) && (
                        <div className="mt-2">
                          <LinkButton
                            href={`/emails/new?followUp=${encodeURIComponent(email.id)}`}
                            variant="secondary"
                            size="sm"
                          >
                            Follow up
                          </LinkButton>
                        </div>
                      )}
                      {["scheduled", "retry_scheduled"].includes(
                        email.status,
                      ) && (
                        <form
                          action={cancelArbitraryEmailAction}
                          className="mt-2"
                        >
                          <input type="hidden" name="id" value={email.id} />
                          <PendingSubmitButton
                            variant="ghost"
                            size="sm"
                            pendingLabel="Cancelling…"
                          >
                            Cancel
                          </PendingSubmitButton>
                        </form>
                      )}
                    </td>
                    <td data-label="Delivered" className="px-4 py-3">{email.deliveredAt ? "Yes" : "—"}</td>
                    <td data-label="Opens" className="px-4 py-3">{email.openCount}</td>
                    <td data-label="Clicks" className="px-4 py-3">{email.clickCount}</td>
                    <td data-label="Target / sent" className="whitespace-nowrap px-4 py-3 text-zinc-500">
                      {email.sentAt
                        ? email.sentAt.toLocaleString()
                        : email.nextAttemptAt
                          ? `${formatScheduledTime(email.nextAttemptAt)} ET`
                          : email.createdAt.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {pagination.pageCount > 1 && (
        <div className="mt-6 flex items-center justify-between text-sm">
          {pagination.page > 1 ? (
            <Link href={emailsHref(view, pagination.page - 1)}>Previous</Link>
          ) : <span />}
          <span className="text-zinc-500">
            Page {pagination.page} of {pagination.pageCount}
          </span>
          {pagination.hasNext ? (
            <Link href={emailsHref(view, pagination.page + 1)}>Next</Link>
          ) : <span />}
        </div>
      )}
    </main>
  );
}
