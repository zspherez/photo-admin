import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { Card, CardBody } from "@/components/ui/card";
import { formatFestivalRunDates, groupFestivalRunAppearances, loadFestivalRuns } from "@/lib/festivalRuns";
import { readFestivalRunPitchTemplate, renderFestivalRunPitch } from "@/lib/festivalRunPitch";
import { formatCustomEmailScheduleInput, getNextNormalOutreachDispatch } from "@/lib/schedule";
import { ComposeEmailForm } from "@/app/emails/new/compose-email-form";
import { getSessionAccess, SESSION_COOKIE } from "@/lib/auth";
import { PastRelationshipBadge } from "@/components/past-relationship-badge";
import { pastRelationshipsByArtist } from "@/lib/pastRelationshipSettings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Compose festival run pitch" };

export default async function FestivalRunComposePage({
  params,
}: {
  params: Promise<{ artistId: string }>;
}) {
  const { artistId } = await params;
  const access = await getSessionAccess(
    (await cookies()).get(SESSION_COOKIE)?.value,
  );
  if (access === "read_only") notFound();
  const run = (await loadFestivalRuns()).find((item) => item.artistId === artistId);
  if (!run) notFound();
  const pastRelationships = (await pastRelationshipsByArtist([artistId])).get(artistId);
  const template = await readFestivalRunPitchTemplate();
  const { subject, html } = await renderFestivalRunPitch(
    template, run.artistName, run.shows,
  );
  const contact = run.shows
    .flatMap((show) => show.artists)
    .find((membership) => membership.artistId === artistId)
    ?.artist.contacts.find((row) => row.email?.trim());

  return (
    <main className="mx-auto max-w-4xl px-6 py-10">
      <Link href="/festival-runs" className="text-sm text-zinc-500 underline">
        Back to festival runs
      </Link>
      <h1 className="mt-3 text-2xl font-semibold">Pitch {run.artistName}</h1>
      <PastRelationshipBadge reasons={pastRelationships} />
      <p className="mt-1 text-sm text-zinc-500">
        Review the recipient and edit the pitch before sending or scheduling.
        This email uses the <Link href="/festival-runs/template" className="underline">festival run pitch template</Link>.
      </p>
      <ul className="mt-4 text-sm text-zinc-600 dark:text-zinc-400">
        {groupFestivalRunAppearances(run.shows).map((festival) => (
          <li key={festival.name}>
            {formatFestivalRunDates(festival.dates)} · {festival.locations.join(" / ")} · {festival.name}
          </li>
        ))}
      </ul>
      <Card className="mt-6">
        <CardBody>
          <ComposeEmailForm
            compositionId={randomUUID()}
            defaultScheduleTime={formatCustomEmailScheduleInput(getNextNormalOutreachDispatch())}
            initialRecipients={contact?.email ?? ""}
            initialSubject={subject}
            initialHtml={html}
          />
        </CardBody>
      </Card>
    </main>
  );
}
