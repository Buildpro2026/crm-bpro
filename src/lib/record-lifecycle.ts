import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";

// Archive, delete and merge for CRM records. The rules live in the database
// functions crm_set_archived, crm_delete_record and crm_merge_* (migration
// 0005), which also write the audit row in the same transaction. This module
// calls them and turns their errors into plain messages.

export const RECORD_KINDS = ["company", "contact", "candidate", "deal", "job"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export function isRecordKind(v: string): v is RecordKind {
  return (RECORD_KINDS as readonly string[]).includes(v);
}

export type LifecycleResult =
  | { ok: true; name: string; changed?: boolean }
  | { ok: false; status: 404 | 409 | 422 | 500; error: string };

function mapError(message: string): LifecycleResult {
  if (message.includes("crm_not_found")) return { ok: false, status: 404, error: "Record not found." };
  if (message.includes("crm_blocked:")) return { ok: false, status: 409, error: message.replace(/^.*crm_blocked:\s*/, "") };
  if (message.includes("crm_merge_same")) return { ok: false, status: 422, error: "Pick two different records to merge." };
  if (message.includes("_unique")) {
    return { ok: false, status: 409, error: "Another live record already uses that name, website or email." };
  }
  return { ok: false, status: 500, error: message };
}

export async function setArchived(
  db: SupabaseClient,
  actor: string,
  kind: RecordKind,
  id: string,
  archived: boolean,
): Promise<LifecycleResult> {
  const { data, error } = await db.rpc("crm_set_archived", { p_kind: kind, p_id: id, p_archived: archived, p_actor: actor });
  if (error) return mapError(error.message);
  const r = data as { name: string; changed: boolean };
  return { ok: true, name: r.name, changed: r.changed };
}

// Permanent. Removes hand-uploaded files from storage after the rows are gone.
export async function deleteRecord(db: SupabaseClient, actor: string, kind: RecordKind, id: string): Promise<LifecycleResult> {
  const { data, error } = await db.rpc("crm_delete_record", { p_kind: kind, p_id: id, p_actor: actor });
  if (error) return mapError(error.message);
  const r = data as { name: string; storage_paths: string[] };
  if (r.storage_paths?.length) {
    const { error: storageError } = await createAdminClient().storage.from("documents").remove(r.storage_paths);
    // The rows are already deleted; a leftover file is harmless and only logged.
    if (storageError) console.error("record delete: stored files not removed:", r.storage_paths.length, storageError.message);
  }
  return { ok: true, name: r.name };
}

export async function mergeRecords(
  db: SupabaseClient,
  actor: string,
  kind: "company" | "candidate",
  keepId: string,
  mergeId: string,
): Promise<LifecycleResult & { moved?: Record<string, number> }> {
  const fn = kind === "company" ? "crm_merge_companies" : "crm_merge_candidates";
  const { data, error } = await db.rpc(fn, { p_keep: keepId, p_merge: mergeId, p_actor: actor });
  if (error) return mapError(error.message);
  const r = data as { moved: Record<string, number> };
  return { ok: true, name: "", moved: r.moved };
}
