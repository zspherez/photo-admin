"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  ARBITRARY_EMAIL_UTM_KEYS,
  parseArbitraryEmailInput,
  type ArbitraryEmailUtmValues,
} from "@/lib/arbitraryEmail";
import { normalizeArbitraryEmailContent } from "@/lib/arbitraryEmailContent";
import { arbitraryEmailFollowUpQuote, arbitraryEmailFollowUpSource } from "@/lib/arbitraryEmailFollowUp";
import { appendArbitraryEmailQuote } from "@/lib/arbitraryEmailQuote";
import { requireServerActionAuth } from "@/lib/auth";
import {
  cancelScheduledArbitraryEmail,
  queueArbitraryEmail,
  sendArbitraryEmail,
} from "@/lib/sendArbitraryEmail";
import { parseCustomEmailSchedule } from "@/lib/schedule";
import { createCustomEmailAlarm } from "@/lib/customEmailAlarm";
import { triggerScheduledOutreachWorkflow } from "@/lib/scheduledOutreachWorkflow";
import { db } from "@/lib/db";
import { readAndStoreEmailAttachments } from "@/lib/emailAttachments";

export interface ArbitraryEmailActionState {
  error: string | null;
}

export async function normalizeArbitraryEmailPreviewAction(
  html: string,
  values: Partial<ArbitraryEmailUtmValues>,
) {
  await requireServerActionAuth("/emails/new");
  const utm = Object.fromEntries(
    ARBITRARY_EMAIL_UTM_KEYS.map((key) => [key, (values[key] ?? "").trim()]),
  ) as ArbitraryEmailUtmValues;
  if (Object.values(utm).some((value) => value.length > 200)) {
    return { ok: false as const, error: "UTM values must be 200 characters or fewer" };
  }
  return normalizeArbitraryEmailContent(
    html,
    ARBITRARY_EMAIL_UTM_KEYS.map((key) => [key, utm[key]]),
  );
}

export async function sendArbitraryEmailAction(
  _previousState: ArbitraryEmailActionState,
  formData: FormData,
): Promise<ArbitraryEmailActionState> {
  await requireServerActionAuth("/emails/new");
  let html = String(formData.get("html") ?? "");
  const followUpId = formData.get("followUpId");
  if (followUpId !== null) {
    if (typeof followUpId !== "string" || !followUpId || followUpId.length > 128) {
      return { error: "The previous email is unavailable" };
    }
    const reply = arbitraryEmailFollowUpQuote(html);
    if (!reply) return { error: "Enter a valid follow-up message above the previous email" };
    const source = await db.arbitraryEmail.findFirst({
      where: { id: followUpId, ...arbitraryEmailFollowUpSource },
      select: { html: true },
    });
    const quote = source && arbitraryEmailFollowUpQuote(source.html);
    if (!quote) return { error: "The previous email is unavailable" };
    html = appendArbitraryEmailQuote(reply, quote);
  }
  const parsed = parseArbitraryEmailInput({
    recipients: String(formData.get("recipients") ?? ""),
    subject: String(formData.get("subject") ?? ""),
    html,
    utm_source: String(formData.get("utm_source") ?? ""),
    utm_medium: String(formData.get("utm_medium") ?? ""),
    utm_campaign: String(formData.get("utm_campaign") ?? ""),
    utm_content: String(formData.get("utm_content") ?? ""),
    utm_term: String(formData.get("utm_term") ?? ""),
  });
  if (!parsed.ok) {
    return { error: parsed.error };
  }

  const intent = String(formData.get("intent") ?? "send");
  if (intent !== "send" && intent !== "queue") {
    return { error: "Unknown email action" };
  }
  const compositionId = String(formData.get("compositionId") ?? "").trim();
  if (
    intent === "queue" &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      compositionId,
    )
  ) {
    return { error: "This composition identity is invalid; reload and retry" };
  }
  const schedule = intent === "queue"
    ? parseCustomEmailSchedule(String(formData.get("scheduledForET") ?? ""))
    : null;
  if (schedule && !schedule.ok) return { error: schedule.error };

  const upload = await readAndStoreEmailAttachments(formData);
  if (!upload.ok) return { error: upload.error };
  const input = { ...parsed.input, attachments: upload.attachments };
  const result = schedule?.ok
    ? await queueArbitraryEmail(input, schedule.date, compositionId)
    : await sendArbitraryEmail(input);
  revalidatePath("/emails");
  if (!result.ok) {
    return { error: result.error };
  }
  if (schedule?.ok) {
    try {
      await createCustomEmailAlarm(result.id, schedule.date);
    } catch (error) {
      console.error("Custom email alarm creation failed", result.id, error);
      return {
        error: "Email was saved, but its alarm could not be created. If the time is still upcoming, retry this composition; otherwise weekday recovery will pick it up.",
      };
    }
    redirect(`/emails?queued=${encodeURIComponent(result.id)}`);
  }
  redirect(`/emails?sent=${encodeURIComponent(result.id)}`);
}

export async function cancelArbitraryEmailAction(formData: FormData) {
  await requireServerActionAuth("/emails");
  const id = String(formData.get("id") ?? "").trim();
  if (!id) redirect("/emails?error=Missing%20email");
  const cancelled = await cancelScheduledArbitraryEmail(id);
  revalidatePath("/emails");
  if (!cancelled) {
    redirect(
      `/emails?error=${encodeURIComponent(
        "Queued email is no longer cancellable",
      )}`,
    );
  }
  redirect(`/emails?cancelled=${encodeURIComponent(id)}`);
}

export async function dispatchScheduledOutreachAction() {
  await requireServerActionAuth("/emails");
  const result = await triggerScheduledOutreachWorkflow();
  if (!result.ok) {
    redirect(`/emails?error=${encodeURIComponent(result.error)}`);
  }
  redirect("/emails?dispatch=requested");
}

function selectedEmailIds(formData: FormData): string[] {
  return Array.from(
    new Set(
      formData
        .getAll("emailIds")
        .map((value) => String(value).trim())
        .filter((value) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            value,
          ),
        ),
    ),
  ).slice(0, 100);
}

export async function updateArbitraryEmailVisibilityAction(
  formData: FormData,
) {
  await requireServerActionAuth("/emails");
  const view = formData.get("view") === "dismissed" ? "dismissed" : "active";
  const ids = selectedEmailIds(formData);
  if (ids.length === 0) {
    redirect(`/emails?view=${view}&error=Select%20at%20least%20one%20email`);
  }
  const result = await db.arbitraryEmail.updateMany({
    where: {
      id: { in: ids },
      dismissedAt: view === "dismissed" ? { not: null } : null,
    },
    data: {
      dismissedAt: view === "dismissed" ? null : new Date(),
    },
  });
  revalidatePath("/emails");
  const destinationView = view === "dismissed" ? "dismissed" : "active";
  const resultKey = view === "dismissed" ? "restored" : "dismissed";
  redirect(
    `/emails?view=${destinationView}&${resultKey}=${result.count}`,
  );
}
