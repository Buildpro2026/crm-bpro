import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { writeAudit } from "@/lib/audit";
import {
  companyColumns,
  contactColumns,
  isUuid,
  validateCompanyInput,
  validateContactInput,
  COMPANY_FIELD_NAMES,
  CONTACT_FIELD_NAMES,
} from "@/lib/records";
import { CANDIDATE_FIELD_NAMES, isCandidateStatus, validateCandidateInput } from "@/lib/candidates";
import { DEAL_FIELD_NAMES, isCompanyStatus, isDealStage, validateDealInput, validateNoteBody, validateTaskInput } from "@/lib/crm";
import {
  CLIENT_AGREEMENT_FIELD_NAMES,
  CLIENT_AGREEMENT_STATUSES,
  JOB_FIELD_NAMES,
  JOB_STATUSES,
  OUTREACH_STATUSES,
  SUBMISSION_FIELD_NAMES,
  SUBMISSION_STATUSES,
  isOneOf,
  validateClientAgreementInput,
  validateJobInput,
  validateSubmissionInput,
} from "@/lib/recruiting";
import { companyNameKey, normalizeDomain, normalizeEmail } from "@/lib/normalize";
import { deleteRecord, mergeRecords, setArchived, type RecordKind } from "@/lib/record-lifecycle";
import type { Agent, Scope } from "@/lib/agent-api/keys";
import { sha256Hex } from "@/lib/crypto";
import { storeDocument } from "@/lib/documents/store";

export type ApiResult = { status: number; body: unknown };
type Ctx = { db: SupabaseClient; agent: Agent; query: URLSearchParams; body: Record<string, unknown> };

const ok = (body: unknown, status = 200): ApiResult => ({ status, body });
const fail = (status: number, error: string, fields?: Record<string, string>): ApiResult => ({
  status,
  body: fields ? { error, fields } : { error },
});

// Turns any JSON values into the trimmed strings the shared validators expect.
function strings(source: Record<string, unknown>, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = source[n];
    out[n] = v === null || v === undefined ? "" : String(v).trim();
  }
  return out;
}

// For PATCH: start from the stored row, then overlay only the fields sent.
function merged(row: Record<string, unknown>, patch: Record<string, unknown>, names: readonly string[]) {
  const base = strings(row, names);
  for (const n of names) if (n in patch) base[n] = patch[n] === null || patch[n] === undefined ? "" : String(patch[n]).trim();
  return base;
}

// ?since=2026-11-12T00:00:00Z limits a list to records created at or after it.
function sinceOf(q: URLSearchParams): string | null | false {
  const raw = q.get("since");
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? false : new Date(t).toISOString();
}

const limitOf = (q: URLSearchParams) => Math.min(Math.max(Number(q.get("limit")) || 50, 1), 200);
const offsetOf = (q: URLSearchParams) => Math.min(Math.max(Math.floor(Number(q.get("offset")) || 0), 0), 100_000);
const truthy = (v: unknown) => v === true || v === "true" || v === "1" || v === "yes";

// Page through any list with ?limit= and ?offset=. next_offset is null on the last page.
function page<T>(rows: T[] | null, q: URLSearchParams) {
  const limit = limitOf(q);
  const offset = offsetOf(q);
  const list = rows ?? [];
  return { offset, limit, next_offset: list.length === limit ? offset + limit : null };
}
function ranged<Q extends { range: (a: number, b: number) => Q }>(query: Q, q: URLSearchParams): Q {
  const offset = offsetOf(q);
  return query.range(offset, offset + limitOf(q) - 1);
}
// Archived records are hidden unless ?include_archived=true, or ?archived=only.
function archivedFilter<Q extends { is: (c: string, v: null) => Q; not: (c: string, o: string, v: null) => Q }>(
  query: Q,
  q: URLSearchParams,
): Q {
  if (q.get("archived") === "only") return query.not("archived_at", "is", null);
  if (truthy(q.get("include_archived"))) return query;
  return query.is("archived_at", null);
}
const term = (q: string) => q.replace(/[%,()*\\]/g, " ").trim().slice(0, 100);


// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

// Scope needed for each kind of request. Reads need "read"; creates and
// updates need "write"; archiving, deleting and merging need "delete", which a
// key only has if Lee ticked it when creating the key.
export function requiredScope(method: string, resource: string | undefined): Scope {
  if (method === "DELETE" || resource === "merges") return "delete";
  if (method === "GET") return "read";
  return "write";
}

const DELETABLE: Record<string, RecordKind> = {
  companies: "company",
  contacts: "contact",
  candidates: "candidate",
  deals: "deal",
  jobs: "job",
};

export async function routeAgentRequest(method: string, segments: string[], ctx: Ctx): Promise<ApiResult> {
  const [resource, id, extra] = segments;
  if (extra !== undefined) return fail(404, "Not found.");
  if (id !== undefined && !isUuid(id)) return fail(404, "Not found.");

  const key = `${method} ${resource ?? ""}${id ? "/:id" : ""}`;
  if (key === "GET health") return ok({ ok: true, agent: ctx.agent.name, scopes: ctx.agent.scopes ?? ["read", "write"] });

  const route = ROUTES[key];
  if (!route) return fail(404, "Not found.");
  const scopes = ctx.agent.scopes ?? ["read", "write"];
  const needed = requiredScope(method, resource);
  if (!scopes.includes(needed)) {
    return fail(403, `This API key does not have the "${needed}" scope. Lee can issue a key with it on the API keys page.`);
  }
  return route(ctx, id!);
}

// ---------------------------------------------------------------------------
// Archive, delete, restore and merge
// ---------------------------------------------------------------------------

// DELETE /{resource}/{id} archives (reversible). ?permanent=true deletes for
// good, which the database refuses for records with signed agreements,
// generated documents or placements.
async function removeRecord({ db, agent, query }: Ctx, resource: string, id: string): Promise<ApiResult> {
  const kind = DELETABLE[resource];
  const permanent = truthy(query.get("permanent"));
  const result = permanent ? await deleteRecord(db, agent.actor, kind, id) : await setArchived(db, agent.actor, kind, id, true);
  if (!result.ok) return fail(result.status, result.error);
  return ok({ id, kind, name: result.name, [permanent ? "deleted" : "archived"]: true });
}

async function restoreRecord({ db, agent }: Ctx, kind: RecordKind, id: string): Promise<ApiResult | null> {
  const result = await setArchived(db, agent.actor, kind, id, false);
  return result.ok ? null : fail(result.status, result.error);
}

// PATCH bodies may carry "archived": false to restore an archived record.
// Archiving goes through DELETE so it needs the delete scope.
async function handleArchivedFlag(ctx: Ctx, kind: RecordKind, id: string): Promise<ApiResult | null> {
  if (!("archived" in ctx.body)) return null;
  const v = ctx.body.archived;
  delete ctx.body.archived;
  if (v === false || v === "false") return restoreRecord(ctx, kind, id);
  return fail(422, "To archive a record, send DELETE /{resource}/{id} with a key that has the delete scope.");
}

// POST /merges { kind: "company" | "candidate", keep_id, merge_id }
async function mergeHandler({ db, agent, body }: Ctx): Promise<ApiResult> {
  const kind = String(body.kind ?? "");
  const keep = String(body.keep_id ?? "");
  const merge = String(body.merge_id ?? "");
  const errors: Record<string, string> = {};
  if (kind !== "company" && kind !== "candidate") errors.kind = "kind must be company or candidate.";
  if (!isUuid(keep)) errors.keep_id = "keep_id must be an id.";
  if (!isUuid(merge)) errors.merge_id = "merge_id must be an id.";
  if (Object.keys(errors).length) return fail(422, "Invalid merge.", errors);
  const r = await mergeRecords(db, agent.actor, kind as "company" | "candidate", keep, merge);
  if (!r.ok) return fail(r.status, r.error);
  return ok({ kind, kept_id: keep, merged_id: merge, moved: r.moved });
}

const ROUTES: Record<string, (ctx: Ctx, id: string) => Promise<ApiResult>> = {
  "GET people": (c) => findPeople(c),
  "GET stats": (c) => stats(c),
  "GET candidates": (c) => listCandidates(c),
  "POST candidates": (c) => createCandidate(c),
  "GET candidates/:id": (c, id) => getCandidate(c, id),
  "PATCH candidates/:id": (c, id) => updateCandidate(c, id),
  "DELETE candidates/:id": (c, id) => removeRecord(c, "candidates", id),
  "GET companies": (c) => listCompanies(c),
  "POST companies": (c) => createCompany(c),
  "GET companies/:id": (c, id) => getCompany(c, id),
  "PATCH companies/:id": (c, id) => updateCompany(c, id),
  "DELETE companies/:id": (c, id) => removeRecord(c, "companies", id),
  "GET contacts": (c) => listContacts(c),
  "POST contacts": (c) => createContact(c),
  "GET contacts/:id": (c, id) => getContact(c, id),
  "PATCH contacts/:id": (c, id) => updateContact(c, id),
  "DELETE contacts/:id": (c, id) => removeRecord(c, "contacts", id),
  "GET notes/:id": (c, id) => getNote(c, id),
  "POST notes": (c) => createNote(c),
  "GET tasks": (c) => listTasks(c),
  "POST tasks": (c) => createTask(c),
  "PATCH tasks/:id": (c, id) => updateTask(c, id),
  "GET deals": (c) => listDeals(c),
  "POST deals": (c) => createDeal(c),
  "GET deals/:id": (c, id) => getDeal(c, id),
  "PATCH deals/:id": (c, id) => updateDeal(c, id),
  "DELETE deals/:id": (c, id) => removeRecord(c, "deals", id),
  "GET jobs": (c) => listJobs(c),
  "POST jobs": (c) => createJob(c),
  "GET jobs/:id": (c, id) => getJob(c, id),
  "PATCH jobs/:id": (c, id) => updateJob(c, id),
  "DELETE jobs/:id": (c, id) => removeRecord(c, "jobs", id),
  "GET submissions": (c) => listSubmissions(c),
  "POST submissions": (c) => createSubmission(c),
  "PATCH submissions/:id": (c, id) => updateSubmission(c, id),
  "POST documents": (c) => uploadCandidateDocument(c),
  "GET agreements": (c) => listAgreements(c),
  "POST agreements": (c) => createClientAgreement(c),
  "GET agreements/:id": (c, id) => getAgreement(c, id),
  "PATCH agreements/:id": (c, id) => updateClientAgreement(c, id),
  "POST merges": (c) => mergeHandler(c),
};

// ---------------------------------------------------------------------------
// People lookup: the replacement for HubSpot's "find contact by email".
// ---------------------------------------------------------------------------

async function findPeople({ db, query }: Ctx): Promise<ApiResult> {
  const email = (query.get("email") ?? "").trim();
  if (!email) return fail(400, "Pass ?email=");
  const key = normalizeEmail(email);
  const [cands, contacts] = await Promise.all([
    db.from("candidates").select("id, full_name, email, phone, status, current_title, archived_at").eq("email_key", key),
    db.from("contacts").select("id, name, email, phone, title, company_id, archived_at").eq("email_key", key),
  ]);
  return ok({ candidates: cands.data ?? [], contacts: contacts.data ?? [] });
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

const CANDIDATE_LIST_COLUMNS =
  "id, full_name, email, phone, status, current_title, current_employer, city, state, agreement_signed_at, " +
  "contact_status, last_contacted_at, owner, archived_at, updated_at";

async function listCandidates({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("candidates").select(CANDIDATE_LIST_COLUMNS).order("updated_at", { ascending: false }).order("id");
  q = archivedFilter(q, query);
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`full_name.ilike.%${search}%,email.ilike.%${search}%,phone.ilike.%${search}%,current_title.ilike.%${search}%`);
  const status = query.get("status");
  if (status) {
    if (!isCandidateStatus(status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  const contacted = query.get("contact_status");
  if (contacted) {
    if (!isOneOf(OUTREACH_STATUSES, contacted)) return fail(400, "Unknown contact_status.");
    q = q.eq("contact_status", contacted);
  }
  const since = sinceOf(query);
  if (since === false) return fail(400, "since must be an ISO date-time.");
  if (since) q = q.gte("created_at", since);
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ candidates: data, ...page(data, query) });
}

async function createCandidate({ db, agent, body }: Ctx): Promise<ApiResult> {
  const values = strings(body, CANDIDATE_FIELD_NAMES);
  const result = validateCandidateInput(values);
  if (!result.ok) return fail(422, "Invalid candidate.", result.errors);

  // Same email means same person: return the existing live record instead of a duplicate.
  const emailKey = normalizeEmail(result.data.email);
  if (emailKey) {
    const { data: existing } = await db.from("candidates").select("*").eq("email_key", emailKey).is("archived_at", null).limit(1);
    if (existing && existing.length > 0) return ok({ candidate: existing[0], created: false });
  }
  const { data, error } = await db.from("candidates").insert(result.data).select("*").single();
  if (error || !data) return fail(error?.code === "23505" ? 409 : 500, error?.message ?? "Could not create the candidate.");
  await writeAudit(db, { actor: agent.actor, action: "candidate_created", candidateId: data.id, detail: { via: "agent_api" } });
  return ok({ candidate: data, created: true }, 201);
}

async function getCandidate({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data: candidate }, { data: notes }, { data: tasks }, { data: files }, { data: submissions }] = await Promise.all([
    db.from("candidates").select("*").eq("id", id).maybeSingle(),
    db.from("notes").select("id, body, created_at").eq("candidate_id", id).order("created_at", { ascending: false }).limit(50),
    db.from("tasks").select("id, title, due_date, priority, status").eq("candidate_id", id).order("due_date"),
    db.from("documents").select("id, file_name, folder, kind, created_at").eq("candidate_id", id),
    db.from("submissions").select("id, job_id, status, submitted_at, interview_at, placed_at").eq("candidate_id", id),
  ]);
  if (!candidate) return fail(404, "Candidate not found.");
  return ok({ candidate, notes, tasks, files, submissions });
}

async function updateCandidate(ctx: Ctx, id: string): Promise<ApiResult> {
  const { db, agent, body } = ctx;
  const restored = await handleArchivedFlag(ctx, "candidate", id);
  if (restored) return restored;
  const { data: row } = await db.from("candidates").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Candidate not found.");
  const result = validateCandidateInput(merged(row, body, CANDIDATE_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid candidate.", result.errors);
  const { data, error } = await db.from("candidates").update(result.data).eq("id", id).select("*").single();
  if (error) return fail(error.code === "23505" ? 409 : 500, error.code === "23505" ? "Another candidate already has that email." : error.message);
  if (Object.keys(body).length > 0) {
    await writeAudit(db, {
      actor: agent.actor,
      action: "candidate_updated",
      candidateId: id,
      detail: { via: "agent_api", fields: Object.keys(body) },
    });
  }
  return ok({ candidate: data });
}

// ---------------------------------------------------------------------------
// Candidate files (Lee, 2026-12-01: resumes from intake email land on the candidate's record)
// ---------------------------------------------------------------------------

// Vercel refuses request bodies over 4.5 MB; base64 adds a third, so files stop at 3 MB.
export const AGENT_UPLOAD_MAX_BYTES = 3 * 1024 * 1024;
export const AGENT_UPLOAD_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const AGENT_UPLOAD_FOLDERS = ["resumes"] as const;

// Adds a file to a candidate's folder. Same bytes on the same candidate (by SHA-256) return the existing row
// instead of a second copy. Never changes the candidate record itself.
async function uploadCandidateDocument({ db, agent, body }: Ctx): Promise<ApiResult> {
  const candidateId = String(body.candidate_id ?? "").trim();
  const folder = String(body.folder ?? "").trim();
  const fileName = String(body.file_name ?? "").trim();
  const errors: Record<string, string> = {};
  if (!isUuid(candidateId)) errors.candidate_id = "A candidate id is required.";
  if (!(AGENT_UPLOAD_FOLDERS as readonly string[]).includes(folder)) errors.folder = `Folder must be one of: ${AGENT_UPLOAD_FOLDERS.join(", ")}.`;
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const mime = AGENT_UPLOAD_TYPES[ext];
  if (!fileName || !mime) errors.file_name = "A PDF or Word file name is required.";
  const b64 = String(body.content_base64 ?? "");
  let bytes = new Uint8Array();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) errors.content_base64 = "Send the file as base64.";
  else bytes = new Uint8Array(Buffer.from(b64, "base64"));
  if (!errors.content_base64 && bytes.byteLength === 0) errors.content_base64 = "The file is empty.";
  if (bytes.byteLength > AGENT_UPLOAD_MAX_BYTES) errors.content_base64 = "Files are limited to 3 MB.";
  const sha256 = bytes.byteLength ? sha256Hex(bytes) : "";
  if (body.sha256 !== undefined && String(body.sha256) !== sha256) errors.sha256 = "The SHA-256 does not match the file.";
  if (Object.keys(errors).length) return fail(422, "Invalid file.", errors);

  const { data: candidate } = await db.from("candidates").select("id").eq("id", candidateId).maybeSingle();
  if (!candidate) return fail(404, "Candidate not found.");
  const { data: existing } = await db
    .from("documents")
    .select("id, file_name, folder, storage_path, sha256, created_at")
    .eq("candidate_id", candidateId)
    .eq("sha256", sha256)
    .limit(1);
  if (existing && existing.length > 0) return ok({ document: existing[0], created: false });

  const stored = await storeDocument({
    client: db,
    candidateId,
    folder,
    kind: "uploaded",
    fileName,
    bytes,
    contentType: mime,
    createdBy: null,
  });
  await writeAudit(db, {
    actor: agent.actor,
    action: "file_uploaded",
    candidateId,
    detail: { via: "agent_api", folder, file_name: fileName, sha256 },
  });
  const { data: row } = await db
    .from("documents")
    .select("id, file_name, folder, storage_path, sha256, created_at")
    .eq("id", stored.id)
    .single();
  return ok({ document: row ?? { id: stored.id, sha256 }, created: true }, 201);
}

// ---------------------------------------------------------------------------
// Companies and contacts
// ---------------------------------------------------------------------------

const COMPANY_LIST_COLUMNS =
  "id, name, status, industry, phone, website, domain, hq_city, hq_state, lead_type, contact_status, " +
  "last_contacted_at, owner, archived_at, updated_at";

async function listCompanies({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("companies").select(COMPANY_LIST_COLUMNS).order("name").order("id");
  q = archivedFilter(q, query);
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`name.ilike.%${search}%,website.ilike.%${search}%`);
  const status = query.get("status");
  if (status) {
    if (!isCompanyStatus(status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  const contacted = query.get("contact_status");
  if (contacted) {
    if (!isOneOf(OUTREACH_STATUSES, contacted)) return fail(400, "Unknown contact_status.");
    q = q.eq("contact_status", contacted);
  }
  const leadType = query.get("lead_type");
  if (leadType) q = q.eq("lead_type", leadType);
  // ?has_contacts=false lists companies nobody has been found at yet.
  const hasContacts = query.get("has_contacts");
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  let rows = (data ?? []) as unknown as { id: string }[];
  if (hasContacts === "false" || hasContacts === "true") {
    const ids = rows.map((r) => r.id);
    const { data: withContacts } = ids.length
      ? await db.from("contacts").select("company_id").in("company_id", ids).is("archived_at", null)
      : { data: [] as { company_id: string }[] };
    const have = new Set((withContacts ?? []).map((r) => r.company_id));
    rows = rows.filter((r) => have.has(r.id) === (hasContacts === "true"));
  }
  return ok({ companies: rows, ...page(data, query) });
}

// A live company with the same name (ignoring LLC, Inc., punctuation and case) or the same website domain.
async function findCompanyDuplicate(db: SupabaseClient, name: string, website: string, excludeId?: string) {
  const nameKey = companyNameKey(name);
  const domain = normalizeDomain(website);
  const filters = [nameKey ? `name_key.eq.${nameKey}` : "", domain ? `domain.eq.${domain}` : ""].filter(Boolean);
  if (filters.length === 0) return null;
  let q = db.from("companies").select("*").is("archived_at", null).or(filters.join(",")).limit(1);
  if (excludeId) q = q.neq("id", excludeId);
  const { data } = await q;
  return data && data.length > 0 ? data[0] : null;
}

async function createCompany({ db, agent, body }: Ctx): Promise<ApiResult> {
  const values = strings(body, COMPANY_FIELD_NAMES);
  const errors = validateCompanyInput(values);
  if (Object.keys(errors).length > 0) return fail(422, "Invalid company.", errors);
  const existing = await findCompanyDuplicate(db, values.name, values.website);
  if (existing) return ok({ company: existing, created: false });
  const { data, error } = await db.from("companies").insert(companyColumns(values)).select("*").single();
  if (error || !data) return fail(error?.code === "23505" ? 409 : 500, error?.message ?? "Could not create the company.");
  await writeAudit(db, { actor: agent.actor, action: "company_created", companyId: data.id, detail: { via: "agent_api" } });
  return ok({ company: data, created: true }, 201);
}

async function getCompany({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data: company }, { data: contacts }, { data: deals }, { data: notes }, { data: jobs }, { data: agreements }] =
    await Promise.all([
      db.from("companies").select("*").eq("id", id).maybeSingle(),
      db.from("contacts").select("*").eq("company_id", id).is("archived_at", null).order("name"),
      db.from("deals").select("*").eq("company_id", id).is("archived_at", null),
      db.from("notes").select("id, body, created_at, deal_id, contact_id").eq("company_id", id).order("created_at", { ascending: false }).limit(50),
      db.from("jobs").select("*").eq("company_id", id).is("archived_at", null),
      db.from("client_agreements").select("*").eq("company_id", id).is("archived_at", null),
    ]);
  if (!company) return fail(404, "Company not found.");
  return ok({ company, contacts, deals, notes, jobs, client_agreements: agreements });
}

async function updateCompany(ctx: Ctx, id: string): Promise<ApiResult> {
  const { db, agent, body } = ctx;
  const restored = await handleArchivedFlag(ctx, "company", id);
  if (restored) return restored;
  const { data: row } = await db.from("companies").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Company not found.");
  const values = merged(row, body, COMPANY_FIELD_NAMES);
  const errors = validateCompanyInput(values);
  if (Object.keys(errors).length > 0) return fail(422, "Invalid company.", errors);
  const dup = await findCompanyDuplicate(db, values.name, values.website, id);
  if (dup) return fail(409, "Another company already has that name or website.", { duplicate_id: dup.id });
  const { data, error } = await db.from("companies").update(companyColumns(values)).eq("id", id).select("*").single();
  if (error) return fail(error.code === "23505" ? 409 : 500, error.message);
  if (Object.keys(body).length > 0) {
    await writeAudit(db, { actor: agent.actor, action: "company_updated", companyId: id, detail: { via: "agent_api", fields: Object.keys(body) } });
  }
  return ok({ company: data });
}

const CONTACT_LIST_COLUMNS =
  "id, name, title, email, phone, linkedin_url, company_id, lead_type, contact_status, last_contacted_at, owner, archived_at, created_at, updated_at";

async function listContacts({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("contacts").select(CONTACT_LIST_COLUMNS).order("created_at", { ascending: false }).order("id");
  q = archivedFilter(q, query);
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`name.ilike.%${search}%,email.ilike.%${search}%,title.ilike.%${search}%`);
  const companyId = query.get("company_id");
  if (companyId) {
    if (!isUuid(companyId)) return fail(400, "Bad company_id.");
    q = q.eq("company_id", companyId);
  }
  const contacted = query.get("contact_status");
  if (contacted) {
    if (!isOneOf(OUTREACH_STATUSES, contacted)) return fail(400, "Unknown contact_status.");
    q = q.eq("contact_status", contacted);
  }
  const since = sinceOf(query);
  if (since === false) return fail(400, "since must be an ISO date-time.");
  if (since) q = q.gte("created_at", since);
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ contacts: data, ...page(data, query) });
}

async function getContact({ db }: Ctx, id: string): Promise<ApiResult> {
  const { data: contact } = await db.from("contacts").select("*").eq("id", id).maybeSingle();
  if (!contact) return fail(404, "Contact not found.");
  const { data: notes } = await db
    .from("notes")
    .select("id, body, created_at")
    .eq("contact_id", id)
    .order("created_at", { ascending: false })
    .limit(50);
  return ok({ contact, notes });
}

async function getNote({ db }: Ctx, id: string): Promise<ApiResult> {
  const { data } = await db.from("notes").select("*").eq("id", id).maybeSingle();
  return data ? ok({ note: data }) : fail(404, "Note not found.");
}

// Counts for an agent's scorecard: live totals and how many were added in the last 7 days.
async function stats({ db }: Ctx): Promise<ApiResult> {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const count = async (table: string, recent: boolean, archivable: boolean) => {
    let q = db.from(table).select("id", { count: "exact", head: true });
    if (archivable) q = q.is("archived_at", null);
    if (recent) q = q.gte("created_at", weekAgo);
    const { count: n, error } = await q;
    return error ? null : n;
  };
  const tables = [
    ["candidates", true],
    ["contacts", true],
    ["companies", true],
    ["deals", true],
    ["jobs", true],
    ["submissions", false],
    ["client_agreements", true],
  ] as const;
  const out: Record<string, number | null> = {};
  for (const [t, archivable] of tables) {
    out[`${t}_total`] = await count(t, false, archivable);
    out[`${t}_new_7d`] = await count(t, true, archivable);
  }
  return ok(out);
}

// Contact emails are unique across the CRM. A known email returns the existing
// contact with created: false, whichever company it is at.
async function createContact({ db, agent, body }: Ctx): Promise<ApiResult> {
  let companyId = typeof body.company_id === "string" ? body.company_id : "";
  if (!companyId && typeof body.company_name === "string" && body.company_name.trim()) {
    const made = await createCompany({ db, agent, body: { name: body.company_name }, query: new URLSearchParams() });
    if (made.status >= 400) return made;
    companyId = (made.body as { company: { id: string } }).company.id;
  }
  if (!isUuid(companyId)) return fail(422, "Pass company_id or company_name.");
  const values = strings(body, CONTACT_FIELD_NAMES);
  const errors = validateContactInput(values);
  if (Object.keys(errors).length > 0) return fail(422, "Invalid contact.", errors);
  const emailKey = normalizeEmail(values.email);
  if (emailKey) {
    const { data: existing } = await db.from("contacts").select("*").eq("email_key", emailKey).is("archived_at", null).limit(1);
    if (existing && existing.length > 0) return ok({ contact: existing[0], created: false });
  } else {
    // No email: the same name at the same company is the same person.
    const { data: existing } = await db
      .from("contacts")
      .select("*")
      .eq("company_id", companyId)
      .ilike("name", values.name.replace(/[\\%_]/g, (c) => `\\${c}`))
      .is("archived_at", null)
      .limit(1);
    if (existing && existing.length > 0) return ok({ contact: existing[0], created: false });
  }
  const { data, error } = await db
    .from("contacts")
    .insert({ company_id: companyId, ...contactColumns(values) })
    .select("*")
    .single();
  if (error || !data) {
    const status = error?.message.includes("foreign key") ? 422 : error?.code === "23505" ? 409 : 500;
    return fail(status, error?.message ?? "Could not create the contact.");
  }
  await writeAudit(db, { actor: agent.actor, action: "contact_created", companyId, detail: { via: "agent_api", contact_id: data.id } });
  return ok({ contact: data, created: true }, 201);
}

// Update or enrich a contact. Only the fields sent change. company_id moves the contact to another company.
async function updateContact(ctx: Ctx, id: string): Promise<ApiResult> {
  const { db, agent, body } = ctx;
  const restored = await handleArchivedFlag(ctx, "contact", id);
  if (restored) return restored;
  const { data: row } = await db.from("contacts").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Contact not found.");
  const values = merged(row, body, CONTACT_FIELD_NAMES);
  const errors = validateContactInput(values);
  let companyId = row.company_id as string;
  if ("company_id" in body) {
    if (typeof body.company_id !== "string" || !isUuid(body.company_id)) errors.company_id = "company_id must be an id.";
    else companyId = body.company_id;
  }
  if (Object.keys(errors).length > 0) return fail(422, "Invalid contact.", errors);
  const emailKey = normalizeEmail(values.email);
  if (emailKey) {
    const { data: dup } = await db.from("contacts").select("id").eq("email_key", emailKey).is("archived_at", null).neq("id", id).limit(1);
    if (dup && dup.length > 0) return fail(409, "Another contact already has that email.", { duplicate_id: dup[0].id });
  }
  const { data, error } = await db
    .from("contacts")
    .update({ ...contactColumns(values), company_id: companyId })
    .eq("id", id)
    .select("*")
    .single();
  if (error) return fail(error.message.includes("foreign key") ? 422 : 500, error.message);
  if (Object.keys(body).length > 0) {
    await writeAudit(db, {
      actor: agent.actor,
      action: "contact_updated",
      companyId,
      detail: { via: "agent_api", contact_id: id, fields: Object.keys(body) },
    });
  }
  return ok({ contact: data });
}

// ---------------------------------------------------------------------------
// Notes and tasks
// ---------------------------------------------------------------------------

function links(body: Record<string, unknown>) {
  const pick = (k: string) => (typeof body[k] === "string" && isUuid(body[k] as string) ? (body[k] as string) : null);
  return { company_id: pick("company_id"), contact_id: pick("contact_id"), deal_id: pick("deal_id"), candidate_id: pick("candidate_id") };
}

async function createNote({ db, agent, body }: Ctx): Promise<ApiResult> {
  const text = typeof body.body === "string" ? body.body.trim() : "";
  const problem = validateNoteBody(text);
  if (problem) return fail(422, problem);
  const l = links(body);
  if (!l.company_id && !l.contact_id && !l.deal_id && !l.candidate_id) {
    return fail(422, "Link the note to a candidate_id, company_id, contact_id or deal_id.");
  }
  const { data, error } = await db.from("notes").insert({ ...l, body: text }).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the note.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "note_added",
    companyId: data.company_id,
    candidateId: data.candidate_id,
    detail: { via: "agent_api", note_id: data.id },
  });
  return ok({ note: data }, 201);
}

async function listTasks({ db, query }: Ctx): Promise<ApiResult> {
  let q = db
    .from("tasks")
    .select("*")
    .order("due_date", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: false })
    .order("id");
  const status = query.get("status") ?? "open";
  if (status !== "all") {
    if (status !== "open" && status !== "done") return fail(400, "status must be open, done or all.");
    q = q.eq("status", status);
  }
  for (const k of ["company_id", "contact_id", "deal_id", "candidate_id"]) {
    const v = query.get(k);
    if (v) {
      if (!isUuid(v)) return fail(400, `Bad ${k}.`);
      q = q.eq(k, v);
    }
  }
  const dueBefore = query.get("due_before");
  if (dueBefore) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueBefore)) return fail(400, "due_before must be YYYY-MM-DD.");
    q = q.lte("due_date", dueBefore);
  }
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ tasks: data, ...page(data, query) });
}

async function createTask({ db, agent, body }: Ctx): Promise<ApiResult> {
  const result = validateTaskInput(strings(body, ["title", "details", "due_date", "priority"]));
  if (!result.ok) return fail(422, "Invalid task.", result.errors);
  const { data, error } = await db.from("tasks").insert({ ...result.data, ...links(body) }).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the task.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "task_created",
    companyId: data.company_id,
    candidateId: data.candidate_id,
    detail: { via: "agent_api", task_id: data.id, title: data.title },
  });
  return ok({ task: data }, 201);
}

// Edit a task or complete it: { "status": "done" }. Reopen with "open".
async function updateTask({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
  const { data: row } = await db.from("tasks").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Task not found.");
  const result = validateTaskInput(merged(row, body, ["title", "details", "due_date", "priority"]));
  if (!result.ok) return fail(422, "Invalid task.", result.errors);
  let status = row.status as string;
  if ("status" in body) {
    if (body.status !== "open" && body.status !== "done") return fail(422, "Invalid task.", { status: "status must be open or done." });
    status = body.status;
  }
  const { data, error } = await db.from("tasks").update({ ...result.data, status }).eq("id", id).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the task.");
  const action = row.status !== status ? (status === "done" ? "task_completed" : "task_reopened") : "task_updated";
  await writeAudit(db, {
    actor: agent.actor,
    action,
    companyId: data.company_id,
    candidateId: data.candidate_id,
    detail: { via: "agent_api", task_id: id, fields: Object.keys(body) },
  });
  return ok({ task: data });
}

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

async function listDeals({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("deals").select("*").order("updated_at", { ascending: false }).order("id");
  q = archivedFilter(q, query);
  const stage = query.get("stage");
  if (stage) {
    if (!isDealStage(stage)) return fail(400, "Unknown stage.");
    q = q.eq("stage", stage);
  }
  const companyId = query.get("company_id");
  if (companyId) {
    if (!isUuid(companyId)) return fail(400, "Bad company_id.");
    q = q.eq("company_id", companyId);
  }
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ deals: data, ...page(data, query) });
}

// Create a deal. An open deal (not won or lost) with the same name at the same company is returned
// instead with created: false, so an agent that retries does not make duplicates.
async function createDeal({ db, agent, body }: Ctx): Promise<ApiResult> {
  const result = validateDealInput(strings(body, DEAL_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid deal.", result.errors);
  const d = result.data;
  const { data: company } = await db.from("companies").select("id").eq("id", d.company_id).maybeSingle();
  if (!company) return fail(422, "Invalid deal.", { company_id: "That company was not found." });
  if (d.contact_id) {
    const { data: contact } = await db.from("contacts").select("id, company_id").eq("id", d.contact_id).maybeSingle();
    if (!contact || contact.company_id !== d.company_id) {
      return fail(422, "Invalid deal.", { contact_id: "That contact was not found at this company." });
    }
  }
  const { data: existing } = await db
    .from("deals")
    .select("*")
    .eq("company_id", d.company_id)
    .ilike("name", d.name.replace(/[\\%_]/g, (c) => `\\${c}`))
    .not("stage", "in", "(won,lost)")
    .is("archived_at", null)
    .limit(1);
  if (existing && existing.length > 0) return ok({ deal: existing[0], created: false });
  const { data, error } = await db.from("deals").insert(d).select("*").single();
  if (error || !data) return fail(500, error?.message ?? "Could not create the deal.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "deal_created",
    companyId: data.company_id,
    detail: { deal_id: data.id, name: data.name, stage: data.stage, via: "agent_api" },
  });
  return ok({ deal: data, created: true }, 201);
}

async function getDeal({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data }, { data: jobs }] = await Promise.all([
    db.from("deals").select("*").eq("id", id).maybeSingle(),
    db.from("jobs").select("*").eq("deal_id", id),
  ]);
  return data ? ok({ deal: data, jobs }) : fail(404, "Deal not found.");
}

async function updateDeal(ctx: Ctx, id: string): Promise<ApiResult> {
  const { db, agent, body } = ctx;
  const restored = await handleArchivedFlag(ctx, "deal", id);
  if (restored) return restored;
  const { data: row } = await db.from("deals").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Deal not found.");
  const result = validateDealInput(merged(row, body, DEAL_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid deal.", result.errors);
  const { data, error } = await db.from("deals").update(result.data).eq("id", id).select("*").single();
  if (error) return fail(422, error.message);
  await writeAudit(db, { actor: agent.actor, action: "deal_updated", companyId: data.company_id, detail: { deal_id: id, via: "agent_api" } });
  if (row.stage !== data.stage) {
    await writeAudit(db, {
      actor: agent.actor,
      action: "deal_stage_changed",
      companyId: data.company_id,
      detail: { deal_id: id, from: row.stage, to: data.stage, via: "agent_api" },
    });
  }
  return ok({ deal: data });
}

// ---------------------------------------------------------------------------
// Jobs (open client roles) and submissions (candidates presented to a job)
// ---------------------------------------------------------------------------

async function listJobs({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("jobs").select("*").order("opened_on", { ascending: false }).order("id");
  q = archivedFilter(q, query);
  const status = query.get("status");
  if (status) {
    if (!isOneOf(JOB_STATUSES, status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  for (const k of ["company_id", "deal_id"]) {
    const v = query.get(k);
    if (v) {
      if (!isUuid(v)) return fail(400, `Bad ${k}.`);
      q = q.eq(k, v);
    }
  }
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`title.ilike.%${search}%,location.ilike.%${search}%`);
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ jobs: data, ...page(data, query) });
}

// Same title at the same company while the job is open or on hold returns the existing job.
async function createJob({ db, agent, body }: Ctx): Promise<ApiResult> {
  const result = validateJobInput(strings(body, JOB_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid job.", result.errors);
  const j = result.data;
  const { data: existing } = await db
    .from("jobs")
    .select("*")
    .eq("company_id", j.company_id)
    .ilike("title", j.title.replace(/[\\%_]/g, (c) => `\\${c}`))
    .in("status", ["open", "on hold"])
    .is("archived_at", null)
    .limit(1);
  if (existing && existing.length > 0) return ok({ job: existing[0], created: false });
  const { data, error } = await db.from("jobs").insert(j).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not create the job.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "job_created",
    companyId: data.company_id,
    detail: { via: "agent_api", job_id: data.id, title: data.title },
  });
  return ok({ job: data, created: true }, 201);
}

async function getJob({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data: job }, { data: submissions }] = await Promise.all([
    db.from("jobs").select("*").eq("id", id).maybeSingle(),
    db
      .from("submissions")
      .select("id, candidate_id, status, submitted_at, interview_at, placed_at, salary, notes, candidates(full_name, email)")
      .eq("job_id", id)
      .order("submitted_at", { ascending: false }),
  ]);
  return job ? ok({ job, submissions }) : fail(404, "Job not found.");
}

async function updateJob(ctx: Ctx, id: string): Promise<ApiResult> {
  const { db, agent, body } = ctx;
  const restored = await handleArchivedFlag(ctx, "job", id);
  if (restored) return restored;
  const { data: row } = await db.from("jobs").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Job not found.");
  const result = validateJobInput(merged(row, body, JOB_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid job.", result.errors);
  const { data, error } = await db.from("jobs").update(result.data).eq("id", id).select("*").single();
  if (error) return fail(422, error.message);
  if (Object.keys(body).length > 0) {
    await writeAudit(db, {
      actor: agent.actor,
      action: "job_updated",
      companyId: data.company_id,
      detail: { via: "agent_api", job_id: id, fields: Object.keys(body) },
    });
  }
  return ok({ job: data });
}

async function listSubmissions({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("submissions").select("*").order("submitted_at", { ascending: false }).order("id");
  for (const k of ["job_id", "candidate_id"]) {
    const v = query.get(k);
    if (v) {
      if (!isUuid(v)) return fail(400, `Bad ${k}.`);
      q = q.eq(k, v);
    }
  }
  const status = query.get("status");
  if (status) {
    if (!isOneOf(SUBMISSION_STATUSES, status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  const { data, error } = await ranged(q, query);
  if (error) return fail(500, error.message);
  return ok({ submissions: data, ...page(data, query) });
}

// One submission per candidate per job: a repeat returns the existing one with created: false.
async function createSubmission({ db, agent, body }: Ctx): Promise<ApiResult> {
  const result = validateSubmissionInput(strings(body, SUBMISSION_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid submission.", result.errors);
  const s = result.data;
  const { data: existing } = await db.from("submissions").select("*").eq("job_id", s.job_id).eq("candidate_id", s.candidate_id).limit(1);
  if (existing && existing.length > 0) return ok({ submission: existing[0], created: false });
  const { data: job } = await db.from("jobs").select("id, company_id, title").eq("id", s.job_id).maybeSingle();
  if (!job) return fail(422, "Invalid submission.", { job_id: "That job was not found." });
  const { data, error } = await db.from("submissions").insert(s).select("*").single();
  if (error || !data) {
    return fail(error?.message.includes("foreign key") ? 422 : 500, error?.message ?? "Could not save the submission.");
  }
  await writeAudit(db, {
    actor: agent.actor,
    action: "candidate_submitted",
    companyId: job.company_id,
    candidateId: s.candidate_id,
    detail: { via: "agent_api", submission_id: data.id, job_id: job.id, job_title: job.title, status: data.status },
  });
  return ok({ submission: data, created: true }, 201);
}

async function updateSubmission({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
  const { data: row } = await db.from("submissions").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Submission not found.");
  const values = merged(row, body, SUBMISSION_FIELD_NAMES);
  values.job_id = row.job_id;
  values.candidate_id = row.candidate_id;
  const result = validateSubmissionInput(values);
  if (!result.ok) return fail(422, "Invalid submission.", result.errors);
  const { data, error } = await db.from("submissions").update(result.data).eq("id", id).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the submission.");
  const { data: job } = await db.from("jobs").select("company_id").eq("id", row.job_id).maybeSingle();
  await writeAudit(db, {
    actor: agent.actor,
    action: "submission_updated",
    companyId: job?.company_id ?? null,
    candidateId: row.candidate_id,
    detail: { via: "agent_api", submission_id: id, from: row.status, to: data.status },
  });
  return ok({ submission: data });
}

// ---------------------------------------------------------------------------
// Agreements. Two kinds:
//  * signing requests: the CRM's own e-sign packet. Read-only for agents;
//    Lee sends, countersigns and revokes them in the CRM. Columns are listed so
//    the access token hash, signer IP, signature image and form answers never
//    leave.
//  * client agreements: tracking rows for agency agreement status, including a
//    client's own paperwork (for example an annual HR agency agreement that must
//    be current before a fee is paid). Agents can create and update these.
// ---------------------------------------------------------------------------

const AGREEMENT_COLUMNS =
  "id, company_id, contact_id, template_key, template_version, status, expires_at, revoked_at, " +
  "form_submitted_at, signer_name, signer_title, client_signed_at, countersigned_at, created_at, updated_at";
export const AGREEMENT_STATUSES = ["created", "viewed", "client signed", "fully executed", "expired", "revoked"] as const;

async function listAgreements({ db, query }: Ctx): Promise<ApiResult> {
  const status = query.get("status");
  const companyId = query.get("company_id");
  if (companyId && !isUuid(companyId)) return fail(400, "company_id must be an id.");
  const signingStatus = status && (AGREEMENT_STATUSES as readonly string[]).includes(status) ? status : null;
  const trackingStatus = status && isOneOf(CLIENT_AGREEMENT_STATUSES, status) ? status : null;
  if (status && !signingStatus && !trackingStatus) return fail(400, "Unknown status.");

  let sq = db.from("signature_requests").select(AGREEMENT_COLUMNS).order("updated_at", { ascending: false }).order("id");
  if (signingStatus) sq = sq.eq("status", signingStatus);
  if (companyId) sq = sq.eq("company_id", companyId);
  let tq = db.from("client_agreements").select("*").is("archived_at", null).order("updated_at", { ascending: false }).order("id");
  if (trackingStatus) tq = tq.eq("status", trackingStatus);
  if (companyId) tq = tq.eq("company_id", companyId);

  const [signing, tracking] = await Promise.all([
    status && !signingStatus ? { data: [], error: null } : ranged(sq, query),
    status && !trackingStatus ? { data: [], error: null } : ranged(tq, query),
  ]);
  if (signing.error) return fail(500, signing.error.message);
  if (tracking.error) return fail(500, tracking.error.message);
  return ok({ agreements: signing.data, client_agreements: tracking.data });
}

async function getAgreement({ db }: Ctx, id: string): Promise<ApiResult> {
  const { data } = await db.from("signature_requests").select(AGREEMENT_COLUMNS).eq("id", id).maybeSingle();
  if (data) return ok({ agreement: data });
  const { data: tracked } = await db.from("client_agreements").select("*").eq("id", id).maybeSingle();
  return tracked ? ok({ client_agreement: tracked }) : fail(404, "Agreement not found.");
}

// Records agency agreement status for a client. It does not send anything for
// signature; Lee sends BuildPro's agreement from the company page.
async function createClientAgreement({ db, agent, body }: Ctx): Promise<ApiResult> {
  const result = validateClientAgreementInput(strings(body, CLIENT_AGREEMENT_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid agreement.", result.errors);
  const a = result.data;
  const { data: company } = await db.from("companies").select("id").eq("id", a.company_id).maybeSingle();
  if (!company) return fail(422, "Invalid agreement.", { company_id: "That company was not found." });
  // One live, unsigned agreement of a type per company; a repeat returns it.
  const { data: existing } = await db
    .from("client_agreements")
    .select("*")
    .eq("company_id", a.company_id)
    .eq("agreement_type", a.agreement_type)
    .in("status", ["needed", "sent"])
    .is("archived_at", null)
    .limit(1);
  if (existing && existing.length > 0 && (a.status === "needed" || a.status === "sent")) {
    return ok({ client_agreement: existing[0], created: false });
  }
  const { data, error } = await db.from("client_agreements").insert(a).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the agreement.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "client_agreement_created",
    companyId: a.company_id,
    detail: { via: "agent_api", client_agreement_id: data.id, type: data.agreement_type, status: data.status },
  });
  return ok({ client_agreement: data, created: true }, 201);
}

async function updateClientAgreement({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
  const { data: row } = await db.from("client_agreements").select("*").eq("id", id).maybeSingle();
  if (!row) {
    const { data: signing } = await db.from("signature_requests").select("id").eq("id", id).maybeSingle();
    return signing
      ? fail(403, "Signing requests are managed by Lee in the CRM and cannot be changed through the API.")
      : fail(404, "Agreement not found.");
  }
  const values = merged(row, body, CLIENT_AGREEMENT_FIELD_NAMES);
  values.company_id = row.company_id;
  const result = validateClientAgreementInput(values);
  if (!result.ok) return fail(422, "Invalid agreement.", result.errors);
  const { data, error } = await db.from("client_agreements").update(result.data).eq("id", id).select("*").single();
  if (error || !data) return fail(422, error?.message ?? "Could not save the agreement.");
  await writeAudit(db, {
    actor: agent.actor,
    action: "client_agreement_updated",
    companyId: row.company_id,
    detail: { via: "agent_api", client_agreement_id: id, from: row.status, to: data.status, fields: Object.keys(body) },
  });
  return ok({ client_agreement: data });
}
