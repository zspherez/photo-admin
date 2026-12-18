import { z } from "zod";
import { normalizeContactEmail } from "@/lib/contactEmail";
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
type RelationshipArtist = {
  name: string;
  customName?: string | null;
  contacts: RelationshipContact[];
};
export type RelationshipReason = { kind: "Artist" | "Manager" | "Company"; label: string };

function managerIdentity(contact: RelationshipContact) {
  const role = contact.role?.trim().toLowerCase();
  if (contact.state !== "active" || (role !== "manager" && role !== "management")) return null;
  const email = contact.email ? normalizeContactEmail(contact.email) : null;
  return {
    names: [contact.name, contact.directOutreachManagerName].flatMap((name) =>
      name?.trim() ? [name.trim()] : [],
    ),
    email,
    company: contact.directOutreachManagerCompany?.trim(),
    domain: email ? businessDomain(email.split("@").at(-1) ?? "") : null,
  };
}

export function addArtistManagerRelationships(
  index: ReturnType<typeof indexPastRelationships>,
  artists: readonly RelationshipArtist[],
) {
  for (const artist of artists) {
    const listedArtist = [artist.customName, artist.name].flatMap((name) =>
      name ? index.artists.get(normalizeArtistName(name)) ?? [] : [],
    )[0];
    if (!listedArtist) continue;

    const add = (map: Map<string, string>, key: string, label: string) => {
      if (key && !map.has(key)) map.set(key, `${label} (via ${listedArtist})`);
    };
    for (const contact of artist.contacts) {
      const identity = managerIdentity(contact);
      if (!identity) continue;
      const { names, email, company, domain } = identity;
      for (const name of names) {
        const key = normalizeArtistName(name);
        const words = key.split(" ");
        if (words.length >= 2 && !/\b(?:team|management|mgmt|booking)\b/.test(key)) {
          add(index.managers, key, name);
        }
      }
      if (email) add(index.managers, email, email);
      if (company) add(index.companies, normalizeArtistName(company), company);
      if (domain) add(index.domains, domain, domain);
    }
  }
}

export function matchPastRelationships(
  index: ReturnType<typeof indexPastRelationships>,
  artist: RelationshipArtist,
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
    const identity = managerIdentity(contact);
    if (!identity) continue;
    const { names, email, company, domain } = identity;
    for (const name of names) {
      add("Manager", index.managers.get(normalizeArtistName(name)));
    }
    if (email) add("Manager", index.managers.get(email));
    if (company) add("Company", index.companies.get(normalizeArtistName(company)));
    if (domain) add("Company", index.domains.get(domain));
  }
  return [...reasons.values()];
}
