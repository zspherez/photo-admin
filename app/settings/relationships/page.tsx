import Link from "next/link";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";
import { requireServerActionAuth } from "@/lib/auth";
import { db } from "@/lib/db";
import { canViewPastRelationships, PAST_RELATIONSHIPS_KEY, readPastRelationships } from "@/lib/pastRelationshipSettings";
import { invalidRelationshipDomain, relationshipFields, relationshipSettings } from "@/lib/pastRelationships";
import { firstSearchParam, type SearchParamValue } from "@/lib/searchParams";

const path = "/settings/relationships";
export const metadata = { title: "Past relationships" };
export const dynamic = "force-dynamic";
const fields = Object.keys(relationshipFields) as (keyof typeof relationshipFields)[];

async function save(form: FormData) {
  "use server";
  await requireServerActionAuth(path);
  const parsed = relationshipSettings.safeParse(Object.fromEntries(
    fields.map((field) => [field, form.get(field)]),
  ));
  if (!parsed.success) redirect(`${path}?error=length`);
  if (invalidRelationshipDomain(parsed.data)) redirect(`${path}?error=domain`);
  const value = JSON.stringify(parsed.data);
  await db.setting.upsert({
    where: { key: PAST_RELATIONSHIPS_KEY },
    create: { key: PAST_RELATIONSHIPS_KEY, value },
    update: { value },
  });
  revalidatePath(path);
  redirect(`${path}?saved=1`);
}

export default async function RelationshipsPage({ searchParams }: {
  searchParams: Promise<{ saved?: SearchParamValue; error?: SearchParamValue }>;
}) {
  if (!(await canViewPastRelationships())) notFound();
  const [values, query] = await Promise.all([readPastRelationships(), searchParams]);
  const saved = firstSearchParam(query.saved);
  const error = firstSearchParam(query.error);
  return (
    <main className="mx-auto max-w-2xl px-6 py-10">
      <Link href="/settings" className="text-sm underline">Back to Settings</Link>
      <h1 className="mt-2 text-2xl font-semibold">Past relationships</h1>
      <p className="mt-2 text-sm text-zinc-500">
        Enter one entry per line. Listed artists&apos; current manager contacts automatically
        flag other artists who share a manager, management company, or business email
        domain. Shared providers like Gmail only match an exact manager email, not a company.
        The other fields are optional and add connections beyond the Artists list.
        These flags are informational and do not change sending.
      </p>
      {saved === "1" && <p role="status" className="mt-4 text-sm">Relationships saved.</p>}
      {error && <p role="alert" className="mt-4 text-sm">
        {error === "domain"
          ? "Enter only confirmed company domains (for example, company.com), not email addresses or shared providers."
          : "Each relationship list must be 40,000 characters or fewer."}
      </p>}
      <Card className="mt-5">
        <CardBody>
          <form action={save} className="space-y-4">
            {fields.map((field) => (
              <label key={field} className="block text-sm font-medium">
                {relationshipFields[field]}
                <textarea name={field} rows={field === "artists" ? 9 : 4} maxLength={40_000}
                  defaultValue={values[field]}
                  className="mt-1 block w-full rounded-md border border-zinc-300 bg-transparent p-2 dark:border-zinc-700"
                />
              </label>
            ))}
            <Button type="submit">Save relationships</Button>
          </form>
        </CardBody>
      </Card>
    </main>
  );
}
