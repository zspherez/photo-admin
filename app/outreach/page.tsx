import type { Metadata } from "next";
import type { Prisma } from "@prisma/client";
import { appConfig } from "@/lib/appConfig";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { artistDisplayName } from "@/lib/artistDisplayName";
import { PastRelationshipBadge } from "@/components/past-relationship-badge";
import { pastRelationshipsByArtist } from "@/lib/pastRelationshipSettings";
import { Card } from "@/components/ui/card";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { EmailCenterHeader } from "@/components/email-center-header";
import { ArtistLink } from "@/components/artist-modal";
import { FollowUpButton } from "@/components/follow-up-button";
import { cn } from "@/lib/cn";
import { formatShowDate } from "@/lib/formatDate";
import { getPagination } from "@/lib/match";
import {
  firstSearchParam,
  positiveIntegerSearchParam,
  validatedTrimmedSearchParam,
  type SearchParamValue,
} from "@/lib/searchParams";
import { getFollowUpEligibilityBatch } from "@/lib/sendOutreach";
import { isWeekendET } from "@/lib/schedule";
import {
  cancelScheduledAction,
  sendFollowUpAction,
} from "@/app/dashboard/actions";
import {
  contactDisplayValue,
  directOutreachNoteValue,
  hasDirectOutreachNote,
  isDirectOutreachOnly,
} from "@/lib/contactDisplay";
import { outreachClickLabel } from "@/lib/outreachClickStream";
import { outreachHistoryTimestamp } from "@/lib/outreachHistoryTimestamp";
import { EmailBulkSelection } from "@/components/email-bulk-selection";
import { RecentLinkClicks } from "@/components/recent-link-clicks";
import { updateOutreachEmailVisibilityAction } from "@/app/outreach/actions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Outreach emails" };

const OUTREACH_PAGE_SIZE = 50;
type OutreachView = "active" | "dismissed";

type StatusFilter =
  | "all"
  | "sent"
  | "delivered"
  | "opened"
  | "clicked"
  | "test"
  | "failed"
  | "manual_review"
  | "retry_scheduled"
  | "scheduled";

const STATUS_OPTIONS: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "scheduled", label: "Scheduled" },
  { key: "retry_scheduled", label: "Retry scheduled" },
  { key: "sent", label: "Sent" },
  { key: "delivered", label: "Delivered" },
  { key: "opened", label: "Opened" },
  { key: "clicked", label: "Clicked" },
  { key: "test", label: "Test" },
  { key: "failed", label: "Failed" },
  { key: "manual_review", label: "Manual review" },
];

interface OutreachLike {
  status: string;
  sentAt: Date | null;
  deliveredAt: Date | null;
  openCount: number;
  clickCount: number;
}

function statusLabels(o: OutreachLike): string[] {
  if (o.status === "failed") return ["Failed"];
  if (o.status === "manual_review") return ["Manual review"];
  if (o.status === "queued") return ["Queued"];
  if (o.status === "scheduled") return ["Scheduled"];
  if (o.status === "retry_scheduled") return ["Retry scheduled"];
  if (o.status === "cancelled") return ["Cancelled"];
  const labels: string[] = [];
  if (o.status === "test") labels.push("Test sent");
  else if (o.sentAt) labels.push("Sent");
  if (o.deliveredAt) labels.push("Delivered");
  if (o.openCount > 0) labels.push(o.openCount > 1 ? `Opened (${o.openCount})` : "Opened");
  if (o.clickCount > 0) labels.push(o.clickCount > 1 ? `Clicked (${o.clickCount})` : "Clicked");
  return labels.length > 0 ? labels : [o.status];
}

function statusTone(o: OutreachLike): BadgeTone {
  if (o.status === "failed") return "danger";
  if (o.status === "manual_review") return "warning";
  if (o.status === "cancelled") return "default";
  if (o.status === "scheduled" || o.status === "retry_scheduled") {
    return "warning";
  }
  if (o.clickCount > 0) return "info";
  if (o.openCount > 0) return "info";
  if (o.deliveredAt) return "success";
  if (o.status === "test") return "warning";
  return "default";
}

function buildWhere(
  status: StatusFilter,
  search: string,
  view: OutreachView,
): Prisma.OutreachWhereInput {
  const where: Prisma.OutreachWhereInput = {
    dismissedAt: view === "dismissed" ? { not: null } : null,
  };
  if (status === "sent") where.status = "sent";
  else if (status === "scheduled") where.status = "scheduled";
  else if (status === "retry_scheduled") where.status = "retry_scheduled";
  else if (status === "test") where.status = "test";
  else if (status === "failed") where.status = "failed";
  else if (status === "manual_review") where.status = "manual_review";
  else if (status === "delivered") where.deliveredAt = { not: null };
  else if (status === "opened") where.openCount = { gt: 0 };
  else if (status === "clicked") where.clickCount = { gt: 0 };
  if (search) {
    where.artist = { name: { contains: search, mode: "insensitive" } };
  }
  return where;
}

function outreachHref(
  status: StatusFilter,
  search: string,
  view: OutreachView,
  page = 1
): string {
  const params = new URLSearchParams();
  if (view === "dismissed") params.set("view", "dismissed");
  if (status !== "all") params.set("status", status);
  if (search) params.set("search", search);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/outreach?${query}` : "/outreach";
}

export default async function OutreachLogPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: SearchParamValue;
    view?: SearchParamValue;
    search?: SearchParamValue;
    page?: SearchParamValue;
    followup_sent?: SearchParamValue;
    followup_scheduled?: SearchParamValue;
    cancelled?: SearchParamValue;
    error?: SearchParamValue;
    dismissed?: SearchParamValue;
    restored?: SearchParamValue;
  }>;
}) {
  const sp = await searchParams;
  const requestedStatus = firstSearchParam(sp.status);
  const view: OutreachView =
    firstSearchParam(sp.view) === "dismissed" ? "dismissed" : "active";
  const status = (STATUS_OPTIONS.find((s) => s.key === requestedStatus)?.key ??
    "all") as StatusFilter;
  const search =
    validatedTrimmedSearchParam(sp.search, { maxLength: 200 }) ?? "";
  const requestedPage = positiveIntegerSearchParam(sp.page);
  const followUpSent = firstSearchParam(sp.followup_sent);
  const followUpScheduled = firstSearchParam(sp.followup_scheduled);
  const cancelled = firstSearchParam(sp.cancelled);
  const actionError = firstSearchParam(sp.error);
  const dismissed = firstSearchParam(sp.dismissed);
  const restored = firstSearchParam(sp.restored);

  const where = buildWhere(status, search, view);

  const [
    filteredTotal,
    totalAll,
    totalSent,
    totalDelivered,
    totalOpened,
    totalClicked,
    totalFailed,
    dismissedCount,
    recentClicks,
  ] = await Promise.all([
    db.outreach.count({ where }),
    db.outreach.count({ where: { dismissedAt: null } }),
    db.outreach.count({ where: { dismissedAt: null, status: "sent" } }),
    db.outreach.count({
      where: { dismissedAt: null, deliveredAt: { not: null } },
    }),
    db.outreach.count({
      where: { dismissedAt: null, openCount: { gt: 0 } },
    }),
    db.outreach.count({
      where: { dismissedAt: null, clickCount: { gt: 0 } },
    }),
    db.outreach.count({
      where: { dismissedAt: null, status: "failed" },
    }),
    db.outreach.count({ where: { dismissedAt: { not: null } } }),
    db.resendWebhookEvent.findMany({
      where: {
        type: "email.clicked",
        correlationStatus: "matched",
        clickedLink: { not: null },
        outreachId: { not: null },
      },
      orderBy: [{ providerCreatedAt: "desc" }, { eventId: "desc" }],
      take: 50,
      select: {
        eventId: true,
        providerCreatedAt: true,
        clickedLink: true,
        clickUtmCampaign: true,
        clickUtmContent: true,
        outreach: {
          select: {
            kind: true,
            artist: {
              select: { name: true, customName: true },
            },
            show: {
              select: { isFestival: true },
            },
          },
        },
      },
    }),
  ]);
  const pagination = getPagination(
    filteredTotal,
    requestedPage,
    OUTREACH_PAGE_SIZE
  );
  if (pagination.page !== requestedPage) {
    redirect(outreachHref(status, search, view, pagination.page));
  }
  const outreach = await db.outreach.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (pagination.page - 1) * OUTREACH_PAGE_SIZE,
    take: OUTREACH_PAGE_SIZE,
    select: {
      id: true,
      kind: true,
      parentOutreachId: true,
      artistId: true,
      status: true,
      sentAt: true,
      createdAt: true,
      scheduledFor: true,
      nextAttemptAt: true,
      deliveredAt: true,
      bouncedAt: true,
      openCount: true,
      clickCount: true,
      error: true,
      show: {
        select: {
          id: true,
          isFestival: true,
          eventName: true,
          venueName: true,
          date: true,
        },
      },
      artist: { select: { name: true, customName: true } },
      contact: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          directOutreachNote: true,
          state: true,
        },
      },
    },
  });
  const followUpEligibility = await getFollowUpEligibilityBatch(
    outreach.flatMap((row) => (row.kind === "original" ? [row.id] : [])),
  );
  const followUpByParent = new Map(
    followUpEligibility.map((row) => [row.parentOutreachId, row]),
  );
  const returnTo = outreachHref(status, search, view, pagination.page);
  const pastRelationships = await pastRelationshipsByArtist(outreach.map(({ artistId }) => artistId));
  const weekend = isWeekendET();

  const stats = [
    { label: "Total", value: totalAll },
    { label: "Sent", value: totalSent },
    { label: "Delivered", value: totalDelivered },
    { label: "Opened", value: totalOpened },
    { label: "Clicked", value: totalClicked },
    { label: "Failed", value: totalFailed },
  ];

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <EmailCenterHeader active="outreach" />

      {(followUpSent ||
        followUpScheduled ||
        cancelled ||
        dismissed ||
        restored ||
        actionError) && (
        <div
          className={`mt-4 rounded-lg border px-4 py-2 text-sm ${
            actionError
              ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
              : "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
          }`}
        >
          {actionError
            ? `Action failed: ${actionError}`
            : followUpSent
              ? "Follow-up sent."
              : followUpScheduled
                ? "Follow-up scheduled for Monday morning."
                : dismissed
                  ? `${dismissed} outreach email${dismissed === "1" ? "" : "s"} deleted from the active list.`
                  : restored
                    ? `${restored} outreach email${restored === "1" ? "" : "s"} restored.`
                : "Scheduled follow-up or retry cancelled."}
        </div>
      )}

      <nav
        aria-label="Outreach email visibility"
        className="mt-5 flex gap-2"
      >
        <Link
          href={outreachHref(status, search, "active")}
          aria-current={view === "active" ? "page" : undefined}
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            view === "active"
              ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
          }`}
        >
          Active {totalAll}
        </Link>
        <Link
          href={outreachHref(status, search, "dismissed")}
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

      <div className="mt-5 grid grid-cols-3 gap-3 sm:grid-cols-6">
        {stats.map((s) => (
          <Card key={s.label}>
            <div className="p-3">
              <div className="text-2xl font-semibold">{s.value.toLocaleString()}</div>
              <div className="text-xs text-zinc-500">{s.label}</div>
            </div>
          </Card>
        ))}
      </div>

      <Card className="mt-6">
        <div className="border-b border-zinc-100 px-4 py-3 dark:border-zinc-900">
          <h2 className="text-sm font-semibold">Recent link clicks</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Latest tracked outreach link clicks. New webhook events appear
            here as they arrive.
          </p>
        </div>
        {recentClicks.length === 0 ? (
          <p className="px-4 py-6 text-sm text-zinc-500">
            No tracked link clicks yet.
          </p>
        ) : (
          <RecentLinkClicks>
            {recentClicks.flatMap((click) => {
              if (!click.clickedLink || !click.outreach) return [];
              const label = outreachClickLabel({
                artistName: click.outreach.artist.name,
                artistCustomName: click.outreach.artist.customName,
                isFestival: click.outreach.show.isFestival,
                utmCampaign: click.clickUtmCampaign,
                utmContent: click.clickUtmContent,
              });
              return [
                <li
                  key={click.eventId}
                  className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm"
                >
                  <a
                    href={click.clickedLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 truncate font-medium hover:underline"
                    title={`${click.outreach.kind === "follow_up" ? "Follow-up" : "Original"} outreach · ${click.clickedLink}`}
                  >
                    {label} ↗
                  </a>
                  <time
                    dateTime={click.providerCreatedAt.toISOString()}
                    className="shrink-0 text-xs text-zinc-500"
                  >
                    {click.providerCreatedAt.toLocaleString("en-US", {
                      timeZone: appConfig.timeZone,
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </time>
                </li>,
              ];
            })}
          </RecentLinkClicks>
        )}
      </Card>

      <Card className="mt-6 p-3">
        <form className="flex gap-2" action="/outreach" method="get">
          {status !== "all" && <input type="hidden" name="status" value={status} />}
          {view === "dismissed" && (
            <input type="hidden" name="view" value="dismissed" />
          )}
          <input
            type="text"
            name="search"
            defaultValue={search}
            placeholder="Search by artist name…"
            className="h-9 flex-1 rounded-md border border-zinc-200 bg-white px-3 text-sm placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none dark:border-zinc-800 dark:bg-zinc-950"
          />
          <button
            type="submit"
            className="rounded-md border border-zinc-200 px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
          >
            Search
          </button>
        </form>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Status</span>
          {STATUS_OPTIONS.map((opt) => {
            return (
              <Link
                key={opt.key}
                href={outreachHref(opt.key, search, view)}
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-xs font-medium transition",
                  status === opt.key
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "border border-zinc-200 text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:border-zinc-700 dark:hover:text-zinc-100"
                )}
              >
                {opt.label}
              </Link>
            );
          })}
        </div>
      </Card>

      {outreach.length === 0 ? (
        <div className="mt-8 rounded-xl border border-dashed border-zinc-300 p-12 text-center text-sm text-zinc-500 dark:border-zinc-700">
          {totalAll === 0 ? "No outreach yet. Send your first one from the dashboard." : "No outreach matches this filter."}
        </div>
      ) : (
        <>
          <EmailBulkSelection
            key={`${view}:${pagination.page}:${outreach.map((row) => row.id).join(",")}`}
            action={updateOutreachEmailVisibilityAction}
            formId="outreach-email-bulk-selection"
            emailIds={outreach.map((row) => row.id)}
            view={view}
            returnTo={returnTo}
          />
          <div className="mt-5 flex items-center justify-between gap-3 text-xs text-zinc-500">
            <span>
              {pagination.start}–{pagination.end} of {pagination.total}
            </span>
            <span>
              Page {pagination.page} of {pagination.pageCount}
            </span>
          </div>
          <Card className="mt-3">
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-900">
            {outreach.map((o) => {
              const timestamp = outreachHistoryTimestamp(o, appConfig.timeZone);
              const activeContact =
                o.contact?.state === "active" ? o.contact : null;
              const showLabel = (
                <>
                  {o.show.eventName || o.show.venueName}
                  {" · "}
                  {formatShowDate(o.show.date, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </>
              );
              const followUpEligibility =
                o.kind === "original"
                  ? followUpByParent.get(o.id)
                  : undefined;
              return (
                <li key={o.id} className="flex gap-3 px-4 py-3">
                  <input
                    type="checkbox"
                    name="emailIds"
                    value={o.id}
                    form="outreach-email-bulk-selection"
                    aria-label={`Select outreach for ${artistDisplayName(o.artist)}`}
                    className="mt-1 h-4 w-4 shrink-0 accent-zinc-900 dark:accent-zinc-100"
                  />
                  <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <ArtistLink artistId={o.artistId} className="text-sm font-medium">
                          {artistDisplayName(o.artist)}
                        </ArtistLink>
                        <PastRelationshipBadge reasons={pastRelationships.get(o.artistId)} />
                        <Badge tone={statusTone(o)}>{statusLabels(o).join(" · ")}</Badge>
                        <Badge
                          tone={o.kind === "follow_up" ? "accent" : "muted"}
                          size="xs"
                        >
                          {o.kind === "follow_up" ? "Follow-up" : "Original"}
                        </Badge>
                        {o.show.isFestival && <Badge tone="accent" size="xs">Festival</Badge>}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-zinc-500">
                        {o.show.isFestival ? (
                          <Link
                            href={`/festivals/${o.show.id}`}
                            className="hover:underline"
                          >
                            {showLabel}
                          </Link>
                        ) : (
                          <span>{showLabel}</span>
                        )}
                        {" · "}
                        {activeContact ? (
                          <Link href={`/dashboard/contact/${activeContact.id}`} className="hover:underline">
                            {activeContact.name
                              ? `${activeContact.name} · ${contactDisplayValue(
                                  activeContact,
                                  "no contact address",
                                )}`
                              : contactDisplayValue(
                                  activeContact,
                                  "no contact address",
                                )}
                            {isDirectOutreachOnly(activeContact)
                              ? " · direct outreach"
                              : ""}
                            {hasDirectOutreachNote(activeContact) &&
                            !isDirectOutreachOnly(activeContact)
                              ? ` · ${directOutreachNoteValue(
                                  activeContact,
                                )} · direct outreach`
                              : ""}
                          </Link>
                        ) : (
                          <span className="italic text-zinc-400">
                            no active contact
                          </span>
                        )}
                      </p>
                      {o.error && (
                        <p className="mt-0.5 truncate text-xs text-red-700 dark:text-red-400">
                          Error: {o.error}
                        </p>
                      )}
                      {o.status === "retry_scheduled" && o.nextAttemptAt && (
                        <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">
                          Next attempt:{" "}
                          {o.nextAttemptAt.toLocaleString("en-US", {
                            timeZone: appConfig.timeZone,
                            weekday: "short",
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                            hour12: true,
                          })}
                        </p>
                      )}
                    </div>
                    <div className="ml-auto flex shrink-0 flex-col items-end gap-1.5">
                      <time
                        dateTime={timestamp.date.toISOString()}
                        className="text-xs text-zinc-400"
                        title={appConfig.timeZone}
                      >
                        {timestamp.label}: {timestamp.text}
                      </time>
                      {o.status === "failed" && o.bouncedAt && (
                        <Link href={`/outreach/${o.id}/resend`} className="rounded border px-3 py-1.5 text-xs font-medium">
                          Review &amp; resend
                        </Link>
                      )}
                      {followUpEligibility && (
                        <FollowUpButton
                          eligibility={followUpEligibility}
                          returnTo={returnTo}
                          isWeekend={weekend}
                          action={sendFollowUpAction}
                          cancelAction={cancelScheduledAction}
                          showId={o.show.id}
                        />
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
            </ul>
          </Card>
          {pagination.pageCount > 1 && (
            <nav
              aria-label="Outreach log pages"
              className="mt-5 flex items-center justify-between gap-3"
            >
              {pagination.hasPrevious ? (
                <Link
                  href={outreachHref(status, search, view, pagination.page - 1)}
                  className="inline-flex h-9 items-center justify-center rounded-md border border-zinc-200 bg-white px-4 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-900"
                >
                  ← Previous
                </Link>
              ) : (
                <span />
              )}
              <span className="text-xs text-zinc-500">
                Page {pagination.page} of {pagination.pageCount}
              </span>
              {pagination.hasNext ? (
                <Link
                  href={outreachHref(status, search, view, pagination.page + 1)}
                  className="inline-flex h-9 items-center justify-center rounded-md border border-zinc-200 bg-white px-4 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-900"
                >
                  Next →
                </Link>
              ) : (
                <span />
              )}
            </nav>
          )}
        </>
      )}
    </main>
  );
}
