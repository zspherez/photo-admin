import { easternDateOnly, parseDateOnly } from "@/lib/calendarDate";
import { db } from "@/lib/db";
import { formatShowDate } from "@/lib/formatDate";

export function festivalRunWindow(now: Date = new Date()): {
  start: Date;
  end: Date;
} {
  const start = parseDateOnly(easternDateOnly(now));
  const end = new Date(Date.UTC(
    start.getUTCFullYear() + 1,
    start.getUTCMonth(),
    start.getUTCDate(),
  ));
  return { start, end };
}

export function festivalRunDaysAhead(now: Date = new Date()): number {
  const { start, end } = festivalRunWindow(now);
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) - 1;
}

export function festivalRunName(name: string): string {
  return name.normalize("NFKC").trim().toLocaleLowerCase("en-US")
    .replace(/\s+/g, " ").replace(/\s+(festival|fest)$/, "");
}

export function groupFestivalRunAppearances(shows: Array<{
  date: Date;
  eventName: string | null;
  venueName: string;
  city: string;
  state: string | null;
  countryCode: string | null;
}>) {
  const groups = new Map<string, { name: string; dates: Date[]; locations: string[] }>();
  for (const show of shows) {
    const name = show.eventName || show.venueName;
    const key = festivalRunName(name);
    const group = groups.get(key) ?? { name, dates: [], locations: [] };
    group.dates.push(show.date);
    const location = `${show.city}${show.state ? `, ${show.state}` : ""}${show.countryCode ? ` (${show.countryCode})` : ""}`;
    if (!group.locations.includes(location)) group.locations.push(location);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    dates: [...new Map(group.dates.map((date) =>
      [date.toISOString().slice(0, 10), date],
    )).values()].sort((a, b) => a.getTime() - b.getTime()),
  })).sort((a, b) => a.dates[0].getTime() - b.dates[0].getTime());
}

export function formatFestivalRunDates(dates: Date[]): string {
  if (!dates.length) throw new Error("Festival appearance requires a date");
  if (dates.length === 1) return formatShowDate(dates[0]);
  const consecutive = dates.slice(1).every((date, index) =>
    date.getTime() - dates[index].getTime() === 86_400_000,
  );
  if (!consecutive) return dates.map((date) => formatShowDate(date)).join("; ");
  const first = dates[0];
  const last = dates[dates.length - 1];
  const startOptions: Intl.DateTimeFormatOptions | undefined =
    first.getUTCFullYear() === last.getUTCFullYear()
      ? { weekday: "short", month: "short", day: "numeric" }
      : undefined;
  return `${formatShowDate(first, startOptions)} – ${formatShowDate(last)}`;
}

export function groupFestivalRuns<
  T extends {
    id: string;
    date: Date;
    eventName: string | null;
    venueName: string;
    artists: Array<{
      artistId: string;
      rejectedAt: Date | null;
      artist: { name: string };
    }>;
  },
>(shows: T[]): Array<{ artistId: string; artistName: string; shows: T[] }> {
  const groups = new Map<string, { artistId: string; artistName: string; shows: T[] }>();
  for (const show of shows) {
    const name = festivalRunName(show.eventName || show.venueName);
    if (!name || name === "unknown") continue;
    for (const membership of show.artists) {
      if (membership.rejectedAt) continue;
      const group = groups.get(membership.artistId) ?? {
        artistId: membership.artistId,
        artistName: membership.artist.name,
        shows: [],
      };
      group.shows.push(show);
      groups.set(membership.artistId, group);
    }
  }
  return [...groups.values()]
    .filter((group) => new Set(group.shows.map((show) =>
      festivalRunName(show.eventName || show.venueName),
    )).size >= 2)
    .sort((a, b) => a.shows[0].date.getTime() - b.shows[0].date.getTime() ||
      a.artistName.localeCompare(b.artistName));
}

export async function loadFestivalRuns(now: Date = new Date()) {
  const { start, end } = festivalRunWindow(now);
  const shows = await db.show.findMany({
    where: {
      isFestival: true,
      syncStatus: "active",
      dismissedAt: null,
      date: { gte: start, lt: end },
    },
    include: {
      artists: {
        include: {
          artist: {
            include: {
              contacts: {
                where: { state: "active", email: { not: null } },
                orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
              },
            },
          },
        },
      },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  return groupFestivalRuns(shows);
}
