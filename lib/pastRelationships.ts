import { z } from "zod";
import { normalizeArtistName } from "@/lib/normalize";

export const relationshipFields = {
  artists: "Artists",
  managers: "Managers (full name or email)",
  companies: "Management companies",
  domains: "Confirmed management email domains",
} as const;

const lines = z.string().max(40_000);
export const relationshipSettings = z.object({
  artists: lines,
  managers: lines,
  companies: lines,
  domains: lines,
});
export type RelationshipSettings = z.infer<typeof relationshipSettings>;
export const emptyRelationships: RelationshipSettings = {
  artists: "", managers: "", companies: "", domains: "",
};

const sharedDomains = new Set([
  "aol.com", "fastmail.com", "gmail.com", "googlemail.com", "hey.com",
  "hotmail.com", "icloud.com", "live.com", "mac.com", "me.com", "msn.com",
  "outlook.com", "pm.me", "proton.me", "protonmail.com", "yahoo.com",
  "ymail.com", "gmx.com", "mail.com",
]);
function businessDomain(value: string) {
  const domain = value.trim().toLowerCase();
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain) &&
    !sharedDomains.has(domain) &&
    !/^(?:hotmail|outlook|yahoo|gmx)\./.test(domain)
    ? domain : null;
}

function entries(value: string) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function billedActs(name: string) {
  return [name, ...name.split(/\s+b2b\s+/i)];
}

export function indexPastRelationships(settings: RelationshipSettings) {
  const keyed = (value: string, normalize: (line: string) => string | null) =>
    new Map(entries(value).flatMap((label) => {
      const key = normalize(label);
      return key ? [[key, label] as const] : [];
    }));
  return {
    artists: keyed(entries(settings.artists).flatMap(billedActs).join("\n"), normalizeArtistName),
    managers: keyed(settings.managers, (line) => line.includes("@")
      ? line.toLowerCase() : normalizeArtistName(line)),
    companies: keyed(settings.companies, normalizeArtistName),
    domains: keyed(settings.domains, businessDomain),
  };
}

export function invalidRelationshipDomain(settings: RelationshipSettings) {
  return entries(settings.domains).some((line) => !businessDomain(line));
}

export const relationshipContactSelect = {
  state: true, role: true, name: true, email: true,
  directOutreachManagerName: true, directOutreachManagerCompany: true,
} as const;

type RelationshipContact = {
  [K in keyof typeof relationshipContactSelect]: string | null;
};
export type RelationshipReason = { kind: "Artist" | "Manager" | "Company"; label: string };

export function matchPastRelationships(
  index: ReturnType<typeof indexPastRelationships>,
  artist: { name: string; customName?: string | null; contacts: RelationshipContact[] },
): RelationshipReason[] {
  const reasons = new Map<string, RelationshipReason>();
  const add = (kind: RelationshipReason["kind"], label?: string) => {
    if (label) reasons.set(`${kind}:${label}`, { kind, label });
  };
  for (const name of [artist.name, artist.customName]) {
    if (!name) continue;
    for (const act of billedActs(name)) {
      add("Artist", index.artists.get(normalizeArtistName(act)));
    }
  }
  for (const contact of artist.contacts) {
    if (contact.state !== "active") continue;
    const role = contact.role?.trim().toLowerCase();
    if (role !== "manager" && role !== "management") continue;
    for (const name of [contact.name, contact.directOutreachManagerName]) {
      if (name) add("Manager", index.managers.get(normalizeArtistName(name)));
    }
    const email = contact.email?.trim().toLowerCase();
    if (email) add("Manager", index.managers.get(email));
    const company = contact.directOutreachManagerCompany;
    if (company) add("Company", index.companies.get(normalizeArtistName(company)));
    const domain = email && businessDomain(email.split("@").at(-1) ?? "");
    if (domain) add("Company", index.domains.get(domain));
  }
  return [...reasons.values()];
}
