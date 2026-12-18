import { cookies } from "next/headers";
import { getSessionAccess, SESSION_COOKIE } from "@/lib/auth";
import { db } from "@/lib/db";
import {
  addArtistManagerRelationships, emptyRelationships, indexPastRelationships, matchPastRelationships,
  relationshipContactSelect, relationshipSettings, type RelationshipReason,
} from "@/lib/pastRelationships";

export const PAST_RELATIONSHIPS_KEY = "past_relationships";

export async function canViewPastRelationships() {
  return (await getSessionAccess((await cookies()).get(SESSION_COOKIE)?.value)) !== "read_only";
}

export async function readPastRelationships() {
  const row = await db.setting.findUnique({ where: { key: PAST_RELATIONSHIPS_KEY } });
  return row ? relationshipSettings.parse(JSON.parse(row.value)) : emptyRelationships;
}

export async function pastRelationshipsByArtist(artistIds: readonly string[]) {
  const matches = new Map<string, RelationshipReason[]>();
  if (!artistIds.length || !(await canViewPastRelationships())) return matches;
  const index = indexPastRelationships(await readPastRelationships());
  if (!Object.values(index).some((entries) => entries.size)) return matches;
  const select = {
    id: true, name: true, customName: true,
    contacts: { where: { state: "active" }, select: relationshipContactSelect },
  } as const;
  const seedArtists = index.artists.size ? db.artist.findMany({
    where: {
      OR: [
        { normalizedName: { in: [...index.artists.keys()] } },
        { customName: { not: null } },
      ],
      contacts: { some: { state: "active" } },
    },
    orderBy: { id: "asc" },
    select,
  }) : [];
  const [artists, sourceArtists] = await Promise.all([db.artist.findMany({
    where: { id: { in: [...new Set(artistIds)] } },
    select,
  }), seedArtists]);
  addArtistManagerRelationships(index, sourceArtists);
  for (const artist of artists) {
    const result = matchPastRelationships(index, artist);
    if (result.length) matches.set(artist.id, result);
  }
  return matches;
}
