import type { MatchedShow } from "@/lib/match";
import { pickEmailContact } from "@/lib/contactSelection";
import {
  getFollowUpEligibilityBatch,
  getOutreachSendabilityBatch,
  type FollowUpEligibility,
  type OutreachSendability,
} from "@/lib/sendOutreach";
import {
  getDashboardRecommendationBadges,
  type DashboardRecommendationBadge,
} from "@/lib/dashboardTrajectoryRecommendations";
import type { DashboardAppendPayload } from "@/lib/dashboardTransport";
import { pastRelationshipsByArtist } from "@/lib/pastRelationshipSettings";

export interface DashboardInteractionState {
  sendabilityRows: OutreachSendability[];
  followUpEligibilityRows: FollowUpEligibility[];
  recommendationBadges: DashboardRecommendationBadge[];
  pastRelationships?: DashboardAppendPayload["pastRelationships"];
}

export async function getDashboardInteractionState(
  shows: readonly MatchedShow[],
  now: Date
): Promise<DashboardInteractionState> {
  const [sendabilityRows, followUpEligibilityRows, recommendationBadges, pastRelationships] =
    await Promise.all([
    getOutreachSendabilityBatch(
      shows.flatMap((show) =>
        show.matchedArtists.flatMap((artist) => {
          if (!artist.outreachEligible) return [];
          const contact = pickEmailContact(artist.contacts);
          return contact ? [{ showId: show.id, contactId: contact.id }] : [];
        })
      ),
      now
    ),
    getFollowUpEligibilityBatch(
      shows.flatMap((show) =>
        show.outreach.flatMap((outreach) =>
          outreach.kind === "original" ? [outreach.id] : []
        )
      ),
      now
    ),
    getDashboardRecommendationBadges(shows, now),
    pastRelationshipsByArtist(shows.flatMap((show) =>
      [...show.matchedArtists, ...show.otherArtists].map(({ id }) => id),
    )),
  ]);
  return {
    sendabilityRows,
    followUpEligibilityRows,
    recommendationBadges,
    ...(pastRelationships.size && { pastRelationships: Object.fromEntries(pastRelationships) }),
  };
}
