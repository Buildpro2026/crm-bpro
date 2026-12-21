import Link from "next/link";
import { notFound } from "next/navigation";
import { requireOwner } from "@/lib/owner";
import { CONTACT_FIELDS, fieldDefaults, isUuid } from "@/lib/records";
import { RecordLifecycle } from "@/components/crm/record-lifecycle";
import { FieldForm } from "@/components/field-form";
import { updateContactAction } from "../../../../actions";

export const metadata = { title: "Edit contact" };

export default async function EditContactPage({
  params,
}: {
  params: Promise<{ id: string; contactId: string }>;
}) {
  const { id, contactId } = await params;
  if (!isUuid(id) || !isUuid(contactId)) notFound();
  const { supabase } = await requireOwner();
  const { data: contact } = await supabase
    .from("contacts")
    .select("*")
    .eq("id", contactId)
    .eq("company_id", id)
    .maybeSingle();
  if (!contact) notFound();

  const defaults = fieldDefaults(CONTACT_FIELDS, contact);

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href={`/companies/${id}`} className="text-sm text-slate-600 hover:text-slate-900">
          Back to company
        </Link>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold text-slate-900">
            Edit contact{contact.archived_at ? <span className="ml-2 text-sm font-normal text-zinc-600">(archived)</span> : null}
          </h1>
          <RecordLifecycle kind="contact" id={contactId} name={contact.name} archived={!!contact.archived_at} afterDeleteHref={`/companies/${id}`} />
        </div>
      </div>
      <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <FieldForm
          action={updateContactAction}
          fields={CONTACT_FIELDS}
          defaults={defaults}
          hidden={{ company_id: id, contact_id: contactId }}
          submitLabel="Save changes"
          cancelHref={`/companies/${id}`}
        />
      </div>
    </div>
  );
}
