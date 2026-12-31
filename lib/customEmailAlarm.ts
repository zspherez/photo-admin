import { Schedules, SchedulesApiError } from "@vercel/schedules";

const TOPIC = "custom-email-dispatch";
const NAMESPACE = "custom-emails";

export async function createCustomEmailAlarm(id: string, scheduledFor: Date) {
  await createEmailAlarm(`email-${id}`, NAMESPACE, TOPIC, id, scheduledFor);
}

export async function createExactOutreachAlarm(id: string, scheduledFor: Date) {
  const minute = Math.floor(scheduledFor.getTime() / 60_000);
  await createEmailAlarm(`outreach-${id}-${minute}`, "exact-outreach", "outreach-dispatch", id, scheduledFor);
}

async function createEmailAlarm(
  name: string,
  namespace: string,
  topic: string,
  id: string,
  scheduledFor: Date,
) {
  const at = scheduledFor.toISOString().slice(0, 16);
  try {
    await Schedules.create({
      name,
      namespace,
      expression: { type: "single", at },
      timezone: "UTC",
      target: { topic },
      payload: { id },
    });
  } catch (error) {
    if (!(error instanceof SchedulesApiError) || error.code !== "schedule_already_exists") {
      throw error;
    }
    const existing = await Schedules.get({ name, namespace });
    if (
      existing.state !== "active" ||
      existing.expression.type !== "single" ||
      existing.expression.at !== at ||
      existing.timezone !== "UTC" ||
      existing.target.type !== "queue" ||
      existing.target.topic !== topic
    ) {
      throw new Error("Existing email alarm does not match the queued email");
    }
  }
}
