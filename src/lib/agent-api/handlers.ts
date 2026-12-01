import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { writeAudit } from "@/lib/audit";
import { isUuid, validateCompanyInput, validateContactInput, COMPANY_FIELD_NAMES, CONTACT_FIELD_NAMES } from "@/lib/records";
import { CANDIDATE_FIELD_NAMES, isCandidateStatus, validateCandidateInput } from "@/lib/candidates";
import { DEAL_FIELD_NAMES, isCompanyStatus, isDealStage, validateDealInput, validateNoteBody, validateTaskInput } from "@/lib/crm";
import type { Agent } from "@/lib/agent-api/keys";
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
const term = (q: string) => q.replace(/[%,()*\\]/g, " ").trim().slice(0, 100);

function orNull(v: string) {
  return v ? v : null;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function routeAgentRequest(method: string, segments: string[], ctx: Ctx): Promise<ApiResult> {
  const [resource, id, extra] = segments;
  if (extra !== undefined) return fail(404, "Not found.");
  if (id !== undefined && !isUuid(id)) return fail(404, "Not found.");

  const key = `${method} ${resource ?? ""}${id ? "/:id" : ""}`;
  switch (key) {
    case "GET health":
      return ok({ ok: true, agent: ctx.agent.name });
    case "GET people":
      return findPeople(ctx);
    case "GET candidates":
      return listCandidates(ctx);
    case "POST candidates":
      return createCandidate(ctx);
    case "GET candidates/:id":
      return getCandidate(ctx, id!);
    case "PATCH candidates/:id":
      return updateCandidate(ctx, id!);
    case "GET companies":
      return listCompanies(ctx);
    case "POST companies":
      return createCompany(ctx);
    case "GET companies/:id":
      return getCompany(ctx, id!);
    case "PATCH companies/:id":
      return updateCompany(ctx, id!);
    case "GET contacts":
      return listContacts(ctx);
    case "POST contacts":
      return createContact(ctx);
    case "GET notes/:id":
      return getNote(ctx, id!);
    case "GET stats":
      return stats(ctx);
    case "POST notes":
      return createNote(ctx);
    case "POST tasks":
      return createTask(ctx);
    case "GET deals":
      return listDeals(ctx);
    case "POST deals":
      return createDeal(ctx);
    case "GET deals/:id":
      return getDeal(ctx, id!);
    case "PATCH deals/:id":
      return updateDeal(ctx, id!);
    case "POST documents":
      return uploadCandidateDocument(ctx);
    case "GET agreements":
      return listAgreements(ctx);
    case "GET agreements/:id":
      return getAgreement(ctx, id!);
    default:
      return fail(404, "Not found.");
  }
}

// ---------------------------------------------------------------------------
// People lookup: the replacement for HubSpot's "find contact by email".
// ---------------------------------------------------------------------------

async function findPeople({ db, query }: Ctx): Promise<ApiResult> {
  const email = (query.get("email") ?? "").trim();
  if (!email) return fail(400, "Pass ?email=");
  const [cands, contacts] = await Promise.all([
    db.from("candidates").select("id, full_name, email, phone, status, current_title").ilike("email", email),
    db.from("contacts").select("id, name, email, phone, title, company_id").ilike("email", email),
  ]);
  return ok({ candidates: cands.data ?? [], contacts: contacts.data ?? [] });
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

async function listCandidates({ db, query }: Ctx): Promise<ApiResult> {
  let q = db
    .from("candidates")
    .select("id, full_name, email, phone, status, current_title, current_employer, city, state, agreement_signed_at, updated_at")
    .order("updated_at", { ascending: false })
    .limit(limitOf(query));
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`full_name.ilike.%${search}%,email.ilike.%${search}%,phone.ilike.%${search}%,current_title.ilike.%${search}%`);
  const status = query.get("status");
  if (status) {
    if (!isCandidateStatus(status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  const since = sinceOf(query);
  if (since === false) return fail(400, "since must be an ISO date-time.");
  if (since) q = q.gte("created_at", since);
  const { data, error } = await q;
  if (error) return fail(500, error.message);
  return ok({ candidates: data });
}

async function createCandidate({ db, agent, body }: Ctx): Promise<ApiResult> {
  const values = strings(body, CANDIDATE_FIELD_NAMES);
  const result = validateCandidateInput(values);
  if (!result.ok) return fail(422, "Invalid candidate.", result.errors);

  // Same email means same person: return the existing record instead of a duplicate.
  if (result.data.email) {
    const { data: existing } = await db.from("candidates").select("*").ilike("email", result.data.email).limit(1);
    if (existing && existing.length > 0) return ok({ candidate: existing[0], created: false });
  }
  const { data, error } = await db.from("candidates").insert(result.data).select("*").single();
  if (error || !data) return fail(500, error?.message ?? "Could not create the candidate.");
  await writeAudit(db, { actor: agent.actor, action: "candidate_created", candidateId: data.id, detail: { via: "agent_api" } });
  return ok({ candidate: data, created: true }, 201);
}

async function getCandidate({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data: candidate }, { data: notes }, { data: tasks }, { data: files }] = await Promise.all([
    db.from("candidates").select("*").eq("id", id).maybeSingle(),
    db.from("notes").select("id, body, created_at").eq("candidate_id", id).order("created_at", { ascending: false }).limit(50),
    db.from("tasks").select("id, title, due_date, priority, status").eq("candidate_id", id).order("due_date"),
    db.from("documents").select("id, file_name, folder, kind, created_at").eq("candidate_id", id),
  ]);
  if (!candidate) return fail(404, "Candidate not found.");
  return ok({ candidate, notes, tasks, files });
}

async function updateCandidate({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
  const { data: row } = await db.from("candidates").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Candidate not found.");
  const result = validateCandidateInput(merged(row, body, CANDIDATE_FIELD_NAMES));
  if (!result.ok) return fail(422, "Invalid candidate.", result.errors);
  const { data, error } = await db.from("candidates").update(result.data).eq("id", id).select("*").single();
  if (error) return fail(500, error.message);
  await writeAudit(db, {
    actor: agent.actor,
    action: "candidate_updated",
    candidateId: id,
    detail: { via: "agent_api", fields: Object.keys(body) },
  });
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

function companyColumns(v: Record<string, string>) {
  return {
    name: v.name,
    status: v.status || "prospect",
    industry: orNull(v.industry),
    phone: orNull(v.phone),
    website: orNull(v.website),
    hq_city: orNull(v.hq_city),
    hq_state: orNull(v.hq_state),
    source: orNull(v.source),
    notes: orNull(v.notes),
  };
}

async function listCompanies({ db, query }: Ctx): Promise<ApiResult> {
  let q = db
    .from("companies")
    .select("id, name, status, industry, phone, website, hq_city, hq_state, updated_at")
    .order("name")
    .limit(limitOf(query));
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`name.ilike.%${search}%,website.ilike.%${search}%`);
  const status = query.get("status");
  if (status) {
    if (!isCompanyStatus(status)) return fail(400, "Unknown status.");
    q = q.eq("status", status);
  }
  const { data, error } = await q;
  if (error) return fail(500, error.message);
  return ok({ companies: data });
}

async function createCompany({ db, agent, body }: Ctx): Promise<ApiResult> {
  const values = strings(body, COMPANY_FIELD_NAMES);
  const errors = validateCompanyInput(values);
  if (Object.keys(errors).length > 0) return fail(422, "Invalid company.", errors);
  const { data: existing } = await db.from("companies").select("*").ilike("name", values.name).limit(1);
  if (existing && existing.length > 0) return ok({ company: existing[0], created: false });
  const { data, error } = await db.from("companies").insert(companyColumns(values)).select("*").single();
  if (error || !data) return fail(500, error?.message ?? "Could not create the company.");
  await writeAudit(db, { actor: agent.actor, action: "company_created", companyId: data.id, detail: { via: "agent_api" } });
  return ok({ company: data, created: true }, 201);
}

async function getCompany({ db }: Ctx, id: string): Promise<ApiResult> {
  const [{ data: company }, { data: contacts }, { data: deals }, { data: notes }] = await Promise.all([
    db.from("companies").select("*").eq("id", id).maybeSingle(),
    db.from("contacts").select("*").eq("company_id", id).order("name"),
    db.from("deals").select("*").eq("company_id", id),
    db.from("notes").select("id, body, created_at, deal_id, contact_id").eq("company_id", id).order("created_at", { ascending: false }).limit(50),
  ]);
  if (!company) return fail(404, "Company not found.");
  return ok({ company, contacts, deals, notes });
}

async function updateCompany({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
  const { data: row } = await db.from("companies").select("*").eq("id", id).maybeSingle();
  if (!row) return fail(404, "Company not found.");
  const values = merged(row, body, COMPANY_FIELD_NAMES);
  const errors = validateCompanyInput(values);
  if (Object.keys(errors).length > 0) return fail(422, "Invalid company.", errors);
  const { data, error } = await db.from("companies").update(companyColumns(values)).eq("id", id).select("*").single();
  if (error) return fail(500, error.message);
  await writeAudit(db, { actor: agent.actor, action: "company_updated", companyId: id, detail: { via: "agent_api", fields: Object.keys(body) } });
  return ok({ company: data });
}

async function listContacts({ db, query }: Ctx): Promise<ApiResult> {
  let q = db
    .from("contacts")
    .select("id, name, title, email, phone, company_id, created_at")
    .order("created_at", { ascending: false })
    .limit(limitOf(query));
  const search = term(query.get("q") ?? "");
  if (search) q = q.or(`name.ilike.%${search}%,email.ilike.%${search}%,title.ilike.%${search}%`);
  const since = sinceOf(query);
  if (since === false) return fail(400, "since must be an ISO date-time.");
  if (since) q = q.gte("created_at", since);
  const { data, error } = await q;
  if (error) return fail(500, error.message);
  return ok({ contacts: data });
}

async function getNote({ db }: Ctx, id: string): Promise<ApiResult> {
  const { data } = await db.from("notes").select("*").eq("id", id).maybeSingle();
  return data ? ok({ note: data }) : fail(404, "Note not found.");
}

// Counts for an agent's scorecard: totals and how many were added in the last 7 days.
async function stats({ db }: Ctx): Promise<ApiResult> {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const count = async (table: string, recent: boolean) => {
    let q = db.from(table).select("id", { count: "exact", head: true });
    if (recent) q = q.gte("created_at", weekAgo);
    const { count: n, error } = await q;
    return error ? null : n;
  };
  const tables = ["candidates", "contacts", "companies", "deals"] as const;
  const out: Record<string, number | null> = {};
  for (const t of tables) {
    out[`${t}_total`] = await count(t, false);
    out[`${t}_new_7d`] = await count(t, true);
  }
  return ok(out);
}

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
  if (values.email) {
    const { data: existing } = await db.from("contacts").select("*").eq("company_id", companyId).ilike("email", values.email).limit(1);
    if (existing && existing.length > 0) return ok({ contact: existing[0], created: false });
  }
  const { data, error } = await db
    .from("contacts")
    .insert({
      company_id: companyId,
      name: values.name,
      title: orNull(values.title),
      email: orNull(values.email),
      phone: orNull(values.phone),
      role_note: orNull(values.role_note),
    })
    .select("*")
    .single();
  if (error || !data) return fail(error?.message.includes("foreign key") ? 422 : 500, error?.message ?? "Could not create the contact.");
  await writeAudit(db, { actor: agent.actor, action: "contact_created", companyId, detail: { via: "agent_api", contact_id: data.id } });
  return ok({ contact: data, created: true }, 201);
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

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

async function listDeals({ db, query }: Ctx): Promise<ApiResult> {
  let q = db.from("deals").select("*").order("updated_at", { ascending: false }).limit(limitOf(query));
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
  const { data, error } = await q;
  if (error) return fail(500, error.message);
  return ok({ deals: data });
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
  const { data } = await db.from("deals").select("*").eq("id", id).maybeSingle();
  return data ? ok({ deal: data }) : fail(404, "Deal not found.");
}

async function updateDeal({ db, agent, body }: Ctx, id: string): Promise<ApiResult> {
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
// Agreements (read-only). Agents can see whether a client agreement was sent, viewed, signed or
// fully executed. They cannot create, send, sign, countersign or revoke one; Lee does that in the CRM.
// Columns are listed so the access token hash, signer IP, signature image and form answers never leave.
// ---------------------------------------------------------------------------

const AGREEMENT_COLUMNS =
  "id, company_id, contact_id, template_key, template_version, status, expires_at, revoked_at, " +
  "form_submitted_at, signer_name, signer_title, client_signed_at, countersigned_at, created_at, updated_at";
export const AGREEMENT_STATUSES = ["created", "viewed", "client signed", "fully executed", "expired", "revoked"] as const;

async function listAgreements({ db, query }: Ctx): Promise<ApiResult> {
  const status = query.get("status");
  if (status && !(AGREEMENT_STATUSES as readonly string[]).includes(status)) return fail(400, "Unknown status.");
  const companyId = query.get("company_id");
  if (companyId && !isUuid(companyId)) return fail(400, "company_id must be an id.");
  let q = db.from("signature_requests").select(AGREEMENT_COLUMNS).order("updated_at", { ascending: false }).limit(limitOf(query));
  if (status) q = q.eq("status", status);
  if (companyId) q = q.eq("company_id", companyId);
  const { data, error } = await q;
  if (error) return fail(500, error.message);
  return ok({ agreements: data });
}

async function getAgreement({ db }: Ctx, id: string): Promise<ApiResult> {
  const { data } = await db.from("signature_requests").select(AGREEMENT_COLUMNS).eq("id", id).maybeSingle();
  return data ? ok({ agreement: data }) : fail(404, "Agreement not found.");
}
