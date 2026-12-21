"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/owner";
import { writeAudit } from "@/lib/audit";
import { readStrings, type FormState } from "@/lib/form-state";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  companyColumns,
  contactColumns,
  COMPANY_FIELD_NAMES,
  CONTACT_FIELD_NAMES,
  isUuid,
  validateCompanyInput,
  validateContactInput,
} from "@/lib/records";
import { companyNameKey, normalizeDomain, normalizeEmail } from "@/lib/normalize";

// A live company with the same normalized name or website domain.
async function companyDuplicate(db: SupabaseClient, values: Record<string, string>, excludeId?: string) {
  const nameKey = companyNameKey(values.name);
  const domain = normalizeDomain(values.website);
  const filters = [nameKey ? `name_key.eq.${nameKey}` : "", domain ? `domain.eq.${domain}` : ""].filter(Boolean);
  if (!filters.length) return null;
  let q = db.from("companies").select("id, name").is("archived_at", null).or(filters.join(",")).limit(1);
  if (excludeId) q = q.neq("id", excludeId);
  const { data } = await q;
  return data?.[0] ?? null;
}

async function contactDuplicate(db: SupabaseClient, email: string, excludeId?: string) {
  const key = normalizeEmail(email);
  if (!key) return null;
  let q = db.from("contacts").select("id, name, company_id, companies(name)").eq("email_key", key).is("archived_at", null).limit(1);
  if (excludeId) q = q.neq("id", excludeId);
  const { data } = await q;
  const row = data?.[0] as unknown as { name: string; companies: { name: string } | null } | undefined;
  return row ? `${row.name}${row.companies ? ` at ${row.companies.name}` : ""}` : null;
}

export async function createCompanyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const values = readStrings(formData, COMPANY_FIELD_NAMES);
  const fieldErrors = validateCompanyInput(values);
  if (Object.keys(fieldErrors).length > 0) {
    return { error: "Please fix the highlighted fields.", fieldErrors, values };
  }
  const dup = await companyDuplicate(owner.supabase, values);
  if (dup) {
    return { error: `${dup.name} is already in the CRM (same name or website). Open it instead of adding a duplicate.`, values };
  }

  const { data, error } = await owner.supabase
    .from("companies")
    .insert({
      ...companyColumns(values),
      created_by: owner.profile.id,
    })
    .select("id")
    .single();
  if (error || !data) {
    return { error: `The company could not be saved. ${error?.message ?? ""}`.trim(), values };
  }

  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "company_created",
    companyId: data.id,
    detail: { name: values.name },
  });
  revalidatePath("/companies");
  redirect(`/companies/${data.id}`);
}

export async function updateCompanyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const id = String(formData.get("id") ?? "");
  if (!isUuid(id)) return { error: "That company was not found." };

  const values = readStrings(formData, COMPANY_FIELD_NAMES);
  const fieldErrors = validateCompanyInput(values);
  if (Object.keys(fieldErrors).length > 0) {
    return { error: "Please fix the highlighted fields.", fieldErrors, values };
  }
  const dup = await companyDuplicate(owner.supabase, values, id);
  if (dup) return { error: `${dup.name} already has that name or website. Merge the two instead.`, values };

  const { data, error } = await owner.supabase
    .from("companies")
    .update(companyColumns(values))
    .eq("id", id)
    .select("id")
    .maybeSingle();
  if (error || !data) return { error: "The company could not be saved. Refresh and try again.", values };

  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "company_updated",
    companyId: id,
    detail: { fields: COMPANY_FIELD_NAMES },
  });
  revalidatePath(`/companies/${id}`);
  redirect(`/companies/${id}`);
}

export async function createContactAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const companyId = String(formData.get("company_id") ?? "");
  if (!isUuid(companyId)) return { error: "That company was not found." };

  const values = readStrings(formData, CONTACT_FIELD_NAMES);
  const fieldErrors = validateContactInput(values);
  if (Object.keys(fieldErrors).length > 0) {
    return { error: "Please fix the highlighted fields.", fieldErrors, values };
  }

  const dup = await contactDuplicate(owner.supabase, values.email);
  if (dup) return { error: `That email already belongs to ${dup}.`, values };

  const { data, error } = await owner.supabase
    .from("contacts")
    .insert({ company_id: companyId, ...contactColumns(values) })
    .select("id")
    .single();
  if (error || !data) {
    return { error: `The contact could not be saved. ${error?.message ?? ""}`.trim(), values };
  }

  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "contact_created",
    companyId,
    detail: { contact_id: data.id, name: values.name },
  });
  revalidatePath(`/companies/${companyId}`);
  redirect(`/companies/${companyId}`);
}

export async function updateContactAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const companyId = String(formData.get("company_id") ?? "");
  const contactId = String(formData.get("contact_id") ?? "");
  if (!isUuid(companyId) || !isUuid(contactId)) return { error: "That contact was not found." };

  const values = readStrings(formData, CONTACT_FIELD_NAMES);
  const fieldErrors = validateContactInput(values);
  if (Object.keys(fieldErrors).length > 0) {
    return { error: "Please fix the highlighted fields.", fieldErrors, values };
  }

  const dup = await contactDuplicate(owner.supabase, values.email, contactId);
  if (dup) return { error: `That email already belongs to ${dup}.`, values };

  const { data, error } = await owner.supabase
    .from("contacts")
    .update(contactColumns(values))
    .eq("id", contactId)
    .eq("company_id", companyId)
    .select("id")
    .maybeSingle();
  if (error || !data) return { error: "The contact could not be saved. Refresh and try again.", values };

  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "contact_updated",
    companyId,
    detail: { contact_id: contactId },
  });
  revalidatePath(`/companies/${companyId}`);
  redirect(`/companies/${companyId}`);
}
