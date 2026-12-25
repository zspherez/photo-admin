import { load } from "cheerio";
import { normalizeArbitraryEmailContent } from "@/lib/arbitraryEmailContent";

export const arbitraryEmailFollowUpSource = {
  status: "sent",
  sentAt: { not: null },
  OR: [{ testSend: false }, { testSend: null }],
} as const satisfies import("@prisma/client").Prisma.ArbitraryEmailWhereInput;

export function canFollowUpArbitraryEmail(email: {
  status: string;
  sentAt: Date | null;
  testSend: boolean | null;
}) {
  return email.status === arbitraryEmailFollowUpSource.status &&
    email.sentAt !== null && email.testSend !== true;
}

export function arbitraryEmailFollowUpQuote(html: string) {
  const normalized = normalizeArbitraryEmailContent(html);
  if (!normalized.ok) return null;
  return load(normalized.content.html)("body").html() || null;
}

export function arbitraryEmailFollowUpSubject(subject: string) {
  const trimmed = subject.trim();
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}
