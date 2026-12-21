"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/owner";
import { writeAudit } from "@/lib/audit";
import { isUuid } from "@/lib/records";
import { readStrings, type FormState } from "@/lib/form-state";
import { deleteRecord, isRecordKind, mergeRecords, setArchived, type RecordKind } from "@/lib/record-lifecycle";
import {
  CLIENT_AGREEMENT_FIELD_NAMES,
  JOB_FIELD_NAMES,
  SUBMISSION_FIELD_NAMES,
  isOneOf,
  CLIENT_AGREEMENT_STATUSES,
  JOB_STATUSES,
  SUBMISSION_STATUSES,
  validateClientAgreementInput,
  validateJobInput,
  validateSubmissionInput,
} from "@/lib/recruiting";
import { parseCsv, importRows, type ImportKind, type ImportSummary } from "@/lib/csv";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const LIST_PATH: Record<RecordKind, string> = {
  company: "/companies",
  contact: "/contacts",
  candidate: "/candidates",
  deal: "/deals",
  job: "/companies",
};

export async function archiveRecordAction(kind: string, id: string, archived: boolean): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isRecordKind(kind) || !isUuid(id)) return { ok: false, error: "That record was not found." };
  const r = await setArchived(owner.supabase, owner.actor, kind, id, archived);
  if (!r.ok) return { ok: false, error: r.error };
  revalidatePath(LIST_PATH[kind]);
  return { ok: true, message: archived ? `${r.name} archived.` : `${r.name} restored.` };
}

export async function deleteRecordAction(kind: string, id: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isRecordKind(kind) || !isUuid(id)) return { ok: false, error: "That record was not found." };
  const r = await deleteRecord(owner.supabase, owner.actor, kind, id);
  if (!r.ok) return { ok: false, error: r.error };
  revalidatePath(LIST_PATH[kind]);
  return { ok: true, message: `${r.name} deleted.` };
}

export async function mergeRecordAction(kind: string, keepId: string, mergeId: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if ((kind !== "company" && kind !== "candidate") || !isUuid(keepId) || !isUuid(mergeId)) {
    return { ok: false, error: "Pick a record to merge." };
  }
  const r = await mergeRecords(owner.supabase, owner.actor, kind, keepId, mergeId);
  if (!r.ok) return { ok: false, error: r.error };
  revalidatePath(LIST_PATH[kind]);
  const moved = Object.entries(r.moved ?? {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k.replaceAll("_", " ")}`)
    .join(", ");
  return { ok: true, message: moved ? `Merged. Moved ${moved}.` : "Merged." };
}

// Archives (or restores) up to 200 records at once. Stops at the first error.
export async function bulkArchiveAction(kind: string, ids: string[], archived: boolean): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isRecordKind(kind)) return { ok: false, error: "Unknown record type." };
  const clean = ids.filter(isUuid).slice(0, 200);
  let done = 0;
  for (const id of clean) {
    const r = await setArchived(owner.supabase, owner.actor, kind, id, archived);
    if (!r.ok) return { ok: false, error: `Stopped after ${done} of ${clean.length}: ${r.error}` };
    done += 1;
  }
  revalidatePath(LIST_PATH[kind]);
  return { ok: true, message: `${done} ${archived ? "archived" : "restored"}.` };
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export async function createJobAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const values = readStrings(formData, JOB_FIELD_NAMES);
  const result = validateJobInput(values);
  if (!result.ok) return { error: "Please fix the highlighted fields.", fieldErrors: result.errors, values };
  const { data, error } = await owner.supabase
    .from("jobs")
    .insert({ ...result.data, created_by: owner.profile.id })
    .select("id, title")
    .single();
  if (error || !data) return { error: `The job could not be saved. ${error?.message ?? ""}`.trim(), values };
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "job_created",
    companyId: result.data.company_id,
    detail: { job_id: data.id, title: data.title },
  });
  revalidatePath(`/companies/${result.data.company_id}`);
  return { ok: true, savedAt: Date.now() };
}

export async function setJobStatusAction(id: string, status: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isUuid(id) || !isOneOf(JOB_STATUSES, status)) return { ok: false, error: "Pick a status." };
  const { data, error } = await owner.supabase.from("jobs").update({ status }).eq("id", id).select("company_id").maybeSingle();
  if (error || !data) return { ok: false, error: "The job could not be updated." };
  await writeAudit(owner.supabase, { actor: owner.actor, action: "job_updated", companyId: data.company_id, detail: { job_id: id, status } });
  revalidatePath(`/companies/${data.company_id}`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export async function createSubmissionAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const values = readStrings(formData, SUBMISSION_FIELD_NAMES);
  const result = validateSubmissionInput(values);
  if (!result.ok) return { error: "Please fix the highlighted fields.", fieldErrors: result.errors, values };
  const { data: job } = await owner.supabase.from("jobs").select("id, company_id, title").eq("id", result.data.job_id).maybeSingle();
  if (!job) return { error: "That job was not found.", values };
  const { data, error } = await owner.supabase
    .from("submissions")
    .insert({ ...result.data, created_by: owner.profile.id })
    .select("id")
    .single();
  if (error || !data) {
    const dup = error?.code === "23505";
    return { error: dup ? "This candidate is already on that job." : `The submission could not be saved. ${error?.message ?? ""}`, values };
  }
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "candidate_submitted",
    companyId: job.company_id,
    candidateId: result.data.candidate_id,
    detail: { submission_id: data.id, job_id: job.id, job_title: job.title },
  });
  revalidatePath(`/candidates/${result.data.candidate_id}`);
  revalidatePath(`/companies/${job.company_id}`);
  return { ok: true, savedAt: Date.now() };
}

export async function setSubmissionStatusAction(id: string, status: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isUuid(id) || !isOneOf(SUBMISSION_STATUSES, status)) return { ok: false, error: "Pick a status." };
  const { data: row } = await owner.supabase.from("submissions").select("status, candidate_id, job_id, jobs(company_id)").eq("id", id).maybeSingle();
  if (!row) return { ok: false, error: "That submission was not found." };
  const { error } = await owner.supabase.from("submissions").update({ status }).eq("id", id);
  if (error) return { ok: false, error: "The submission could not be updated." };
  const companyId = (row.jobs as unknown as { company_id: string } | null)?.company_id ?? null;
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "submission_updated",
    companyId,
    candidateId: row.candidate_id,
    detail: { submission_id: id, from: row.status, to: status },
  });
  revalidatePath(`/candidates/${row.candidate_id}`);
  if (companyId) revalidatePath(`/companies/${companyId}`);
  return { ok: true };
}

export async function removeSubmissionAction(id: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isUuid(id)) return { ok: false, error: "That submission was not found." };
  const { data: row } = await owner.supabase.from("submissions").select("status, candidate_id, job_id").eq("id", id).maybeSingle();
  if (!row) return { ok: false, error: "That submission was not found." };
  if (row.status === "placed") return { ok: false, error: "A placement stays on record. Change its status instead." };
  const { error } = await owner.supabase.from("submissions").delete().eq("id", id);
  if (error) return { ok: false, error: "The submission could not be removed." };
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "submission_updated",
    candidateId: row.candidate_id,
    detail: { submission_id: id, removed: true, job_id: row.job_id },
  });
  revalidatePath(`/candidates/${row.candidate_id}`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Client agreement tracking
// ---------------------------------------------------------------------------

export async function createClientAgreementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  const values = readStrings(formData, CLIENT_AGREEMENT_FIELD_NAMES);
  const result = validateClientAgreementInput(values);
  if (!result.ok) return { error: "Please fix the highlighted fields.", fieldErrors: result.errors, values };
  const { data, error } = await owner.supabase
    .from("client_agreements")
    .insert({ ...result.data, created_by: owner.profile.id })
    .select("id")
    .single();
  if (error || !data) return { error: `The agreement could not be saved. ${error?.message ?? ""}`.trim(), values };
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "client_agreement_created",
    companyId: result.data.company_id,
    detail: { client_agreement_id: data.id, type: result.data.agreement_type, status: result.data.status },
  });
  revalidatePath(`/companies/${result.data.company_id}`);
  return { ok: true, savedAt: Date.now() };
}

// Status change from the company page. Marking it signed stamps today's date if none is set.
export async function setClientAgreementStatusAction(id: string, status: string): Promise<ActionResult> {
  const owner = await requireOwner();
  if (!isUuid(id) || !isOneOf(CLIENT_AGREEMENT_STATUSES, status)) return { ok: false, error: "Pick a status." };
  const { data: row } = await owner.supabase.from("client_agreements").select("*").eq("id", id).maybeSingle();
  if (!row) return { ok: false, error: "That agreement was not found." };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  const patch: Record<string, unknown> = { status };
  if (status === "signed" && !row.signed_on) patch.signed_on = today;
  if (status === "sent" && !row.sent_on) patch.sent_on = today;
  const { error } = await owner.supabase.from("client_agreements").update(patch).eq("id", id);
  if (error) return { ok: false, error: "The agreement could not be updated." };
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "client_agreement_updated",
    companyId: row.company_id,
    detail: { client_agreement_id: id, from: row.status, to: status },
  });
  revalidatePath(`/companies/${row.company_id}`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

export type ImportState = { error?: string; summary?: ImportSummary } | undefined;

export async function importCsvAction(_prev: ImportState, formData: FormData): Promise<ImportState> {
  const owner = await requireOwner();
  const kind = String(formData.get("kind") ?? "") as ImportKind;
  if (kind !== "companies" && kind !== "candidates") return { error: "Unknown import type." };
  const file = formData.get("file");
  let text = "";
  if (file && typeof file === "object" && "text" in file && (file as File).size > 0) {
    if ((file as File).size > 2 * 1024 * 1024) return { error: "CSV files are limited to 2 MB." };
    text = await (file as File).text();
  } else {
    text = String(formData.get("csv") ?? "");
  }
  if (!text.trim()) return { error: "Choose a CSV file or paste CSV text." };
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: "The CSV needs a header row and at least one data row." };
  if (rows.length > 1001) return { error: "Import up to 1,000 rows at a time." };
  const summary = await importRows(owner.supabase, owner.profile.id, kind, rows);
  await writeAudit(owner.supabase, {
    actor: owner.actor,
    action: "records_imported",
    detail: { kind, created: summary.created, skipped: summary.skipped.length, errors: summary.errors.length },
  });
  revalidatePath(`/${kind}`);
  return { summary };
}
