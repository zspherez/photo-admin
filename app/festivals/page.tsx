import type { Metadata } from "next";
import Link from "next/link";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { syncEdmtrainFestivals } from "@/lib/edmtrain";
import { Card } from "@/components/ui/card";
import { LinkButton } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { SyncBanner } from "@/components/sync-banner";
import { SyncForm } from "@/components/sync-form";
import { pickEmailContact } from "@/lib/contactSelection";
import { countryLabel } from "@/lib/country";
import {
  festivalCountryCategory,
  festivalGroupKey,
  isFestivalInTargetRegion,
  festivalListPath,
  isFestivalVisible,
  parseFestivalListView,
  type FestivalListView,
} from "@/lib/festivalView";
import { formatShowDate } from "@/lib/formatDate";
import { pickTopListenSignal } from "@/lib/listenSignal";
import { festivalReturnPath } from "@/lib/dashboardReturnUrl";
import { canViewPastRelationships, pastRelationshipsByArtist } from "@/lib/pastRelationshipSettings";
import {
  firstSearchParam,
  type SearchParamValue,
} from "@/lib/searchParams";
import { activeFestivalWhere } from "@/lib/festivalEligibility";
import { festivalRunDaysAhead, festivalRunWindow } from "@/lib/festivalRuns";
import {
  dismissShowAction,
  restoreShowAction,
} from "@/app/dashboard/actions";
import { requireServerActionAuth } from "@/lib/auth";
import { artistDisplayName } from "@/lib/artistDisplayName";
import {
  createOperationDeadline,
  ROUTE_DEADLINE_SAFETY_MARGIN_MS,
} from "@/lib/integrationUtils";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
export const metadata: Metadata = {
  title: "Festivals",
  description: "Upcoming festivals in the Americas and Europe over the next 12 months.",
};

type FestivalRow = Awaited<ReturnType<typeof loadFestivals>>[number];

async function loadFestivals(now: Date) {
  const { start, end } = festivalRunWindow(now);
  return db.show.findMany({
    where: {
      ...activeFestivalWhere(now),
      date: { gte: start, lt: end },
    },
    orderBy: { date: "asc" },
    include: {
      b2bSets: {
        select: {
          name: true,
          members: { select: { artistId: true } },
        },
      },
      artists: {
        include: {
          artist: {
            include: {
              listenSignals: {
                select: { source: true, rank: true, expiresAt: true },
              },
              contacts: {
                where: { state: "active" },
                select: {
                  email: true,
                  phone: true,
                  state: true,
                },
              },
            },
          },
        },
      },
    },
  });
}

interface FestivalGroup {
  key: string;
  primary: FestivalRow;
  dates: Date[];
  showIds: string[];
}

function groupFestivals(rows: FestivalRow[]): FestivalGroup[] {
  const groups = new Map<string, FestivalGroup>();
  for (const festival of rows) {
    const key = festivalGroupKey(festival);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        key,
        primary: festival,
        dates: [festival.date],
        showIds: [festival.id],
      });
    } else {
      existing.dates.push(festival.date);
      existing.showIds.push(festival.id);
      if (festival.artists.length > existing.primary.artists.length) {
        existing.primary = festival;
      }
    }
  }
  return Array.from(groups.values()).sort(
    (a, b) =>
      Math.min(...a.dates.map((date) => date.getTime())) -
      Math.min(...b.dates.map((date) => date.getTime()))
  );
}

function dateRangeLabel(dates: Date[]): string {
  const sorted = [...dates].sort((a, b) => a.getTime() - b.getTime());
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const fmt = (date: Date, withYear: boolean) =>
    formatShowDate(date, {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(withYear ? { year: "numeric" } : {}),
    });
  if (sorted.length === 1) return fmt(first, true);
  if (first.getUTCFullYear() === last.getUTCFullYear()) {
    return `${fmt(first, false)} – ${fmt(last, true)}`;
  }
  return `${fmt(first, true)} – ${fmt(last, true)}`;
}

function visibleGroups(
  festivals: FestivalRow[],
  view: FestivalListView
): FestivalGroup[] {
  return groupFestivals(
    festivals.filter((festival) => isFestivalVisible(festival, view))
  ).filter((group) => group.primary.artists.length > 0);
}

async function refreshFestivals(formData: FormData) {
  "use server";
  await requireServerActionAuth(formData.get("returnTo") ?? "/festivals");
  const view = parseFestivalListView({
    includeInternational: formData.get("includeInternational"),
    dismissed: formData.get("dismissed"),
    relationship: formData.get("relationship"),
  });
  const returnTo = festivalListPath(view);

  const destination = new URL(returnTo, "https://photo-admin.invalid");
  try {
    const deadline = createOperationDeadline(maxDuration * 1_000, {
      safetyMarginMs: ROUTE_DEADLINE_SAFETY_MARGIN_MS,
    });
    const result = await syncEdmtrainFestivals(festivalRunDaysAhead(), deadline);
    if (!result.ok) {
      const busy = "status" in result && result.status === "busy";
      const detail = busy
        ? `Another festival sync owns ${result.leaseKey}; retry after it finishes.`
        : "error" in result
          ? result.error
          : "Festival synchronization was deferred; retry shortly.";
      destination.searchParams.set("synced", busy ? "busy" : "error");
      destination.searchParams.set("detail", detail.slice(0, 200));
    } else {
      destination.searchParams.set("synced", "ok");
      destination.searchParams.set("fetched", String(result.data.fetched));
      destination.searchParams.set("upserted", String(result.data.upserted));
      destination.searchParams.set(
        "linked",
        String(result.data.artistsLinked)
      );
      destination.searchParams.set(
        "excluded",
        String(result.data.leadTimeExcluded)
      );
    }
  } catch (error) {
    destination.searchParams.set("synced", "error");
    destination.searchParams.set(
      "detail",
      (error instanceof Error ? error.message : String(error)).slice(0, 200)
    );
  }
  revalidatePath("/festivals");
  revalidatePath("/artists");
  revalidatePath("/research");
  redirect(`${destination.pathname}${destination.search}`);
}

export default async function FestivalsPage({
  searchParams,
}: {
  searchParams: Promise<{
    includeInternational?: SearchParamValue;
    dismissed?: SearchParamValue;
    relationship?: SearchParamValue;
    synced?: SearchParamValue;
    fetched?: SearchParamValue;
    upserted?: SearchParamValue;
    linked?: SearchParamValue;
    excluded?: SearchParamValue;
    detail?: SearchParamValue;
  }>;
}) {
  const rawSearchParams = await searchParams;
  const canViewRelationships = await canViewPastRelationships();
  const view = parseFestivalListView({
    ...rawSearchParams,
    relationship: canViewRelationships ? rawSearchParams.relationship : undefined,
  });
  const syncResult = {
    synced: firstSearchParam(rawSearchParams.synced),
    fetched: firstSearchParam(rawSearchParams.fetched),
    upserted: firstSearchParam(rawSearchParams.upserted),
    linked: firstSearchParam(rawSearchParams.linked),
    excluded: firstSearchParam(rawSearchParams.excluded),
    detail: firstSearchParam(rawSearchParams.detail),
  };
  const now = new Date();
  const festivals = await loadFestivals(now);
  const returnTo = festivalListPath(view);
  const stateRows = festivals.filter(
    (festival) => (festival.dismissedAt !== null) === view.dismissed
  );
  const stateGroups = groupFestivals(stateRows).filter(
    (group) => group.primary.artists.length > 0
  );
  const internationalCount = stateGroups.filter(
    (group) =>
      festivalCountryCategory(group.primary) === "international" &&
      isFestivalInTargetRegion(group.primary)
  ).length;
  const unknownCount = stateGroups.filter(
    (group) => festivalCountryCategory(group.primary) === "unknown"
  ).length;
  const relationshipShows = view.pastRelationship ? await (async () => {
    const candidates = festivals.filter((festival) =>
      isFestivalVisible(festival, { ...view, dismissed: festival.dismissedAt !== null }),
    );
    const artists = (festival: FestivalRow) =>
      festival.artists.filter(({ rejectedAt }) => !rejectedAt);
    const matches = await pastRelationshipsByArtist(
      candidates.flatMap((festival) => artists(festival).map(({ artistId }) => artistId)),
    );
    return new Set(candidates.filter((festival) =>
      artists(festival).some(({ artistId }) => matches.has(artistId)),
    ).map(({ id }) => id));
  })() : null;
  const filterRelationships = (groups: FestivalGroup[]) => relationshipShows
    ? groups.filter(({ showIds }) => showIds.some((id) => relationshipShows.has(id)))
    : groups;
  const visible = visibleGroups(festivals, view);
  const groups = filterRelationships(visible);
  const hiddenEmpty =
    groupFestivals(
      festivals.filter((festival) => isFestivalVisible(festival, view))
    ).length - visible.length;
  const activeCount = filterRelationships(visibleGroups(festivals, {
    ...view,
    dismissed: false,
  })).length;
  const dismissedCount = filterRelationships(visibleGroups(festivals, {
    ...view,
    dismissed: true,
  })).length;
  const hiddenCountryCount = stateGroups.filter(
    (group) => !isFestivalVisible(group.primary, view),
  ).length;

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Festivals</h1>
          <p className="mt-1 text-sm text-zinc-500">
            {groups.length} {view.dismissed ? "dismissed" : "upcoming"} · next 12 months
            {hiddenEmpty > 0 && ` · ${hiddenEmpty} empty-lineup hidden`}
            {hiddenCountryCount > 0 &&
              ` · ${hiddenCountryCount} outside selected regions or unknown hidden`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <SyncForm
            action={refreshFestivals}
            label="Refresh festivals"
            pendingLabel="Refreshing…"
            variant="secondary"
            size="sm"
            hiddenFields={{
              returnTo,
              includeInternational: view.includeInternational ? "1" : "0",
              dismissed: view.dismissed ? "1" : "0",
              ...(view.pastRelationship && { relationship: "past" }),
            }}
          />
          <LinkButton
            href={`/festivals/new?returnTo=${encodeURIComponent(returnTo)}`}
            variant="primary"
            size="sm"
          >
            + Add festival
          </LinkButton>
        </div>
      </div>

      {syncResult.synced === "ok" && (
        <SyncBanner
          tone="success"
          title="Festivals refreshed."
          detail={`${syncResult.fetched ?? "?"} fetched · ${syncResult.upserted ?? "?"} upserted · ${syncResult.linked ?? "?"} artists linked · ${syncResult.excluded ?? "?"} excluded by lead time`}
        />
      )}
      {syncResult.synced === "error" && (
        <SyncBanner
          tone="error"
          title="Festival refresh failed."
          detail={syncResult.detail ?? "Unknown error"}
        />
      )}
      {syncResult.synced === "busy" && (
        <SyncBanner
          tone="error"
          title="Festival refresh already running."
          detail={syncResult.detail ?? "Retry shortly."}
        />
      )}

      <nav
        aria-label="Festival visibility"
        className="mt-5 flex flex-wrap items-center gap-2"
      >
        <Link
          href={festivalListPath({ ...view, dismissed: false })}
          aria-current={!view.dismissed ? "page" : undefined}
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            !view.dismissed
              ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
          }`}
        >
          Upcoming {activeCount}
        </Link>
        <Link
          href={festivalListPath({ ...view, dismissed: true })}
          aria-current={view.dismissed ? "page" : undefined}
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            view.dismissed
              ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
          }`}
        >
          Dismissed {dismissedCount}
        </Link>
        <Link
          href={festivalListPath({
            ...view,
            includeInternational: !view.includeInternational,
          })}
          role="switch"
          aria-checked={view.includeInternational}
          aria-label={
            view.includeInternational
              ? "Show United States festivals only"
              : `Include ${internationalCount} festivals in the Americas and Europe`
          }
          className="rounded-full border border-zinc-200 px-3 py-1 text-xs font-medium text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
        >
          {view.includeInternational
            ? "✓ Americas + Europe"
            : `Include Americas + Europe (${internationalCount})`}
        </Link>
        {canViewRelationships && (
          <Link
            href={festivalListPath({ ...view, pastRelationship: !view.pastRelationship })}
            role="switch"
            aria-checked={Boolean(view.pastRelationship)}
            className={`rounded-full border px-3 py-1 text-xs font-medium ${
              view.pastRelationship
                ? "border-violet-500 text-violet-700 dark:text-violet-300"
                : "border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"
            }`}
          >
            Past relationship
          </Link>
        )}
      </nav>

      {unknownCount > 0 && (
        <p className="mt-2 text-xs text-zinc-500">
          {unknownCount} festival{unknownCount === 1 ? " has" : "s have"} no
          verified country code and {unknownCount === 1 ? "is" : "are"} hidden
          until reviewed. Festivals outside the Americas and Europe are hidden.
        </p>
      )}

      {groups.length === 0 ? (
        <div className="mt-10 rounded-xl border border-dashed border-zinc-300 p-12 text-center text-sm text-zinc-500 dark:border-zinc-700">
          {view.pastRelationship
            ? "No festivals in this view have an artist with a past relationship."
            : view.dismissed
            ? "No dismissed festivals match this country view."
            : "No upcoming festivals in this region yet. Refresh EDMTrain or add one manually."}
        </div>
      ) : (
        <ul className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {groups.map(({ key, primary: festival, dates, showIds }) => {
            const b2bMembers = new Set(
              festival.b2bSets.flatMap((set) => set.members.map((member) => member.artistId))
            );
            const b2bNames = new Set(festival.b2bSets.map((set) => set.name));
            const artists = festival.artists.filter(({ artist }) =>
              !b2bNames.has(artist.name) || b2bMembers.has(artist.id)
            );
            const matched = artists.filter(
              (showArtist) =>
                b2bMembers.has(showArtist.artist.id) ||
                pickTopListenSignal(showArtist.artist.listenSignals, now) !==
                null
            ).length;
            const withContact = artists.filter(
              (showArtist) =>
                pickEmailContact(showArtist.artist.contacts) !== null
            ).length;
            const headliners = artists
              .slice(0, 3)
              .map((showArtist) => artistDisplayName(showArtist.artist));
            const countryCategory = festivalCountryCategory(festival);
            return (
              <li key={key}>
                <Card className="relative h-full transition hover:border-zinc-300 hover:shadow-md dark:hover:border-zinc-700">
                  <Link
                    href={festivalReturnPath(
                      festival.id,
                      "all",
                      "all",
                      view
                    )}
                    className="block h-full p-5 pr-24"
                  >
                    <div className="flex items-start gap-2">
                      <p className="font-medium leading-tight">
                        {festival.eventName || festival.venueName}
                      </p>
                      {festival.source === "manual" && (
                        <Badge tone="muted" size="xs">
                          manual
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1.5 text-xs text-zinc-500">
                      {dateRangeLabel(dates)}
                      {dates.length > 1 && (
                        <span className="ml-1 text-zinc-400">
                          ({dates.length}d)
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-500">
                      {festival.venueName}
                      {festival.city ? ` · ${festival.city}` : ""}
                      {festival.state ? `, ${festival.state}` : ""}
                    </p>
                    <div className="mt-2">
                      <Badge
                        tone={
                          countryCategory === "unknown"
                            ? "warning"
                            : countryCategory === "international"
                              ? "info"
                              : "muted"
                        }
                        size="xs"
                      >
                        {countryLabel(festival)}
                      </Badge>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                      <Badge tone="default" size="xs">
                        {artists.length} artists
                      </Badge>
                      {matched > 0 && (
                        <Badge tone="success" size="xs">
                          {matched} matched
                        </Badge>
                      )}
                      {withContact > 0 && (
                        <Badge tone="info" size="xs">
                          {withContact} contact
                        </Badge>
                      )}
                    </div>
                    {headliners.length > 0 && (
                      <p className="mt-3 truncate text-xs text-zinc-500">
                        {headliners.join(", ")}
                        {artists.length > 3
                          ? ` +${artists.length - 3}`
                          : ""}
                      </p>
                    )}
                  </Link>
                  <form
                    action={
                      view.dismissed ? restoreShowAction : dismissShowAction
                    }
                    className="absolute right-3 top-3"
                  >
                    <input type="hidden" name="returnTo" value={returnTo} />
                    {showIds.map((showId) => (
                      <input
                        key={showId}
                        type="hidden"
                        name="showId"
                        value={showId}
                      />
                    ))}
                    <PendingSubmitButton
                      variant={view.dismissed ? "secondary" : "ghost"}
                      size="sm"
                      pendingLabel="…"
                      aria-label={`${
                        view.dismissed ? "Restore" : "Dismiss"
                      } ${festival.eventName || festival.venueName}`}
                    >
                      {view.dismissed ? "Restore" : "Dismiss"}
                    </PendingSubmitButton>
                  </form>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
