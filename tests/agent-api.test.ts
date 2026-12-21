import { describe, expect, it } from "vitest";
import { bearerToken, generateApiKey } from "@/lib/agent-api/keys";
import { routeAgentRequest } from "@/lib/agent-api/handlers";
import { sha256Hex } from "@/lib/crypto";

// A database stub that fails the test if any query is attempted.
const noDb = new Proxy({}, { get: () => { throw new Error("database should not be touched"); } }) as never;
const agent = { keyId: "k", name: "Chad", actor: "agent:chad", scopes: ["read", "write"] as ("read" | "write" | "delete")[] };
const ctx = (body: Record<string, unknown> = {}) => ({ db: noDb, agent, query: new URLSearchParams(), body });

describe("agent API keys", () => {
  it("generates keys that parse back and hash consistently", () => {
    const { key, prefix, hash } = generateApiKey();
    expect(key).toMatch(/^bpcrm_[A-Za-z0-9_-]{43}$/);
    expect(prefix).toBe(key.slice(0, 12));
    expect(hash).toBe(sha256Hex(key));
    expect(bearerToken(`Bearer ${key}`)).toBe(key);
    expect(bearerToken(`bearer   ${key}`)).toBe(key);
  });

  it("rejects missing or malformed authorization headers", () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer bpcrm_short")).toBeNull();
    expect(bearerToken("Bearer pat-na1-abc123")).toBeNull(); // a HubSpot token is not a CRM key
  });
});

describe("agent API routing", () => {
  it("answers health without touching the database", async () => {
    expect(await routeAgentRequest("GET", ["health"], ctx())).toEqual({
      status: 200,
      body: { ok: true, agent: "Chad", scopes: ["read", "write"] },
    });
  });

  it("returns 404 for unknown paths, bad ids, deletes of things that cannot be deleted, and deep paths", async () => {
    for (const [method, path] of [
      ["GET", ["nope"]],
      ["GET", ["candidates", "not-a-uuid"]],
      ["DELETE", ["notes", "11111111-1111-4111-8111-111111111111"]],
      ["DELETE", ["candidates"]],
      ["GET", ["candidates", "11111111-1111-4111-8111-111111111111", "extra"]],
    ] as const) {
      expect((await routeAgentRequest(method, [...path], ctx())).status, `${method} ${path.join("/")}`).toBe(404);
    }
  });

  it("validates before writing", async () => {
    expect((await routeAgentRequest("POST", ["candidates"], ctx({ email: "x@example.com" }))).status).toBe(422);
    expect((await routeAgentRequest("POST", ["notes"], ctx({ body: "hello" }))).status).toBe(422);
    expect((await routeAgentRequest("POST", ["notes"], ctx({ body: " ", candidate_id: "11111111-1111-4111-8111-111111111111" }))).status).toBe(422);
    expect((await routeAgentRequest("POST", ["tasks"], ctx({ title: "" }))).status).toBe(422);
    expect((await routeAgentRequest("GET", ["people"], ctx())).status).toBe(400);
  });
});

describe("agent API query checks", () => {
  it("rejects a bad since date before querying", async () => {
    const c = { ...ctx(), query: new URLSearchParams("since=not-a-date") };
    // since is checked after the query is built, so give it a chainable stub that records nothing.
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit", "or", "eq", "gte", "is", "not", "range"]) chain[m] = () => chain;
    const db = { from: () => chain } as never;
    expect((await routeAgentRequest("GET", ["candidates"], { ...c, db })).status).toBe(400);
    expect((await routeAgentRequest("GET", ["contacts"], { ...c, db })).status).toBe(400);
  });
});

// A fake Supabase client: records every call and answers from canned rows per table.
type Call = { table: string; op: string; args: unknown[] };
function fakeDb(rows: Record<string, Record<string, unknown>[]>, calls: Call[] = []) {
  const from = (table: string) => {
    let result: Record<string, unknown>[] = rows[table] ?? [];
    const chain: Record<string, unknown> = {};
    const rec = (op: string) => (...args: unknown[]) => { calls.push({ table, op, args }); return chain; };
    for (const op of ["select", "order", "limit", "ilike", "not", "eq", "or", "gte", "is", "in", "neq", "range", "update"]) chain[op] = rec(op);
    chain.insert = (row: Record<string, unknown>) => {
      calls.push({ table, op: "insert", args: [row] });
      result = [{ id: "22222222-2222-4222-8222-222222222222", ...row }];
      return chain;
    };
    chain.maybeSingle = async () => ({ data: result[0] ?? null });
    chain.single = async () => ({ data: result[0] ?? null, error: null });
    chain.then = (res: (v: unknown) => unknown) => res({ data: result, error: null });
    return chain;
  };
  return { from } as never;
}

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER_CO = "33333333-3333-4333-8333-333333333333";
const CONTACT = "44444444-4444-4444-8444-444444444444";

describe("agent API deals", () => {
  it("creates a deal, audits it as the agent, and reports created", async () => {
    const calls: Call[] = [];
    const db = fakeDb({ companies: [{ id: CO }], deals: [] }, calls);
    const r = await routeAgentRequest("POST", ["deals"], { ...ctx({ name: "Hanover EA search", company_id: CO, stage: "agreement sent", fee_percent: "20" }), db });
    expect(r.status).toBe(201);
    expect((r.body as { created: boolean }).created).toBe(true);
    const insert = calls.find((c) => c.table === "deals" && c.op === "insert");
    expect(insert?.args[0]).toMatchObject({ name: "Hanover EA search", company_id: CO, stage: "agreement sent", fee_percent: 20 });
    const audit = calls.find((c) => c.table === "audit_log" && c.op === "insert");
    expect(audit?.args[0]).toMatchObject({ actor: "agent:chad", action: "deal_created" });
  });

  it("returns the open deal with the same name instead of a duplicate", async () => {
    const calls: Call[] = [];
    const db = fakeDb({ companies: [{ id: CO }], deals: [{ id: "d1", name: "Hanover EA search", company_id: CO, stage: "contacted" }] }, calls);
    const r = await routeAgentRequest("POST", ["deals"], { ...ctx({ name: "hanover ea search", company_id: CO }), db });
    expect(r.status).toBe(200);
    expect((r.body as { created: boolean }).created).toBe(false);
    expect(calls.some((c) => c.op === "insert")).toBe(false);
  });

  it("rejects a bad deal, an unknown company and a contact from another company before inserting", async () => {
    expect((await routeAgentRequest("POST", ["deals"], ctx({ name: "x" }))).status).toBe(422);
    expect((await routeAgentRequest("POST", ["deals"], ctx({ name: "x", company_id: CO, fee_percent: "150" }))).status).toBe(422);
    const calls: Call[] = [];
    const none = fakeDb({ companies: [] }, calls);
    expect((await routeAgentRequest("POST", ["deals"], { ...ctx({ name: "x", company_id: CO }), db: none })).status).toBe(422);
    const elsewhere = fakeDb({ companies: [{ id: CO }], contacts: [{ id: CONTACT, company_id: OTHER_CO }] }, calls);
    expect((await routeAgentRequest("POST", ["deals"], { ...ctx({ name: "x", company_id: CO, contact_id: CONTACT }), db: elsewhere })).status).toBe(422);
    expect(calls.some((c) => c.op === "insert")).toBe(false);
  });
});

describe("agent API agreements", () => {
  it("lists agreements without secret columns", async () => {
    const calls: Call[] = [];
    const db = fakeDb({ signature_requests: [{ id: "a1", status: "client signed" }] }, calls);
    const r = await routeAgentRequest("GET", ["agreements"], { ...ctx(), query: new URLSearchParams("status=client signed"), db });
    expect(r.status).toBe(200);
    const cols = String(calls.find((c) => c.op === "select")?.args[0]);
    for (const secret of ["token_hash", "ip_address", "user_agent", "signature_storage_path", "form_answers", "signer_email", "*"]) {
      expect(cols).not.toContain(secret);
    }
  });

  it("rejects a bad status or company id, and cannot delete one", async () => {
    expect((await routeAgentRequest("GET", ["agreements"], { ...ctx(), query: new URLSearchParams("status=bogus") })).status).toBe(400);
    expect((await routeAgentRequest("GET", ["agreements"], { ...ctx(), query: new URLSearchParams("company_id=nope") })).status).toBe(400);
    const id = "55555555-5555-4555-8555-555555555555";
    expect((await routeAgentRequest("DELETE", ["agreements", id], ctx())).status).toBe(404);
  });

  it("records a client agreement for tracking, but never changes a signing request", async () => {
    expect((await routeAgentRequest("POST", ["agreements"], ctx({ company_id: CO, status: "signed" }))).status).toBe(422);
    const calls: Call[] = [];
    const db = fakeDb({ companies: [{ id: CO }], client_agreements: [] }, calls);
    const r = await routeAgentRequest("POST", ["agreements"], {
      ...ctx({ company_id: CO, agreement_type: "annual hr agency agreement", status: "needed", renews_annually: true }),
      db,
    });
    expect(r.status).toBe(201);
    expect(calls.find((c) => c.table === "client_agreements" && c.op === "insert")?.args[0]).toMatchObject({
      agreement_type: "annual hr agency agreement",
      status: "needed",
      renews_annually: true,
    });
    const signing = fakeDb({ client_agreements: [], signature_requests: [{ id: "s1" }] });
    const id = "55555555-5555-4555-8555-555555555555";
    expect((await routeAgentRequest("PATCH", ["agreements", id], { ...ctx({ status: "signed" }), db: signing })).status).toBe(403);
  });
});

describe("agent API candidate files", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const pdf = Buffer.from("%PDF-1.4 resume").toString("base64");

  it("validates the file before touching the database", async () => {
    const bad: Record<string, unknown>[] = [
      { candidate_id: "nope", folder: "resumes", file_name: "cv.pdf", content_base64: pdf },
      { candidate_id: id, folder: "invoices", file_name: "cv.pdf", content_base64: pdf },
      { candidate_id: id, folder: "resumes", file_name: "cv.exe", content_base64: pdf },
      { candidate_id: id, folder: "resumes", file_name: "cv.pdf", content_base64: "not base64!" },
      { candidate_id: id, folder: "resumes", file_name: "cv.pdf", content_base64: pdf, sha256: "0".repeat(64) },
      { candidate_id: id, folder: "resumes", file_name: "cv.pdf",
        content_base64: Buffer.alloc(3 * 1024 * 1024 + 1).toString("base64") },
    ];
    for (const b of bad) expect((await routeAgentRequest("POST", ["documents"], ctx(b))).status).toBe(422);
  });

  it("returns the existing file instead of a second copy of the same bytes", async () => {
    const existing = { id: "d1", file_name: "cv.pdf", folder: "resumes", sha256: sha256Hex(Buffer.from("%PDF-1.4 resume")) };
    const seen: string[] = [];
    const chain = (rows: unknown) => {
      const c: Record<string, unknown> = {};
      for (const m of ["select", "eq", "limit"]) c[m] = (...a: unknown[]) => { seen.push(`${m}:${a.join(",")}`); return c; };
      c.maybeSingle = async () => ({ data: { id } });
      c.then = (r: (v: unknown) => unknown) => r({ data: rows });
      return c;
    };
    const db = { from: (t: string) => { seen.push(`from:${t}`); return chain(t === "documents" ? [existing] : []); } } as never;
    const res = await routeAgentRequest("POST", ["documents"], { db, agent, query: new URLSearchParams(),
      body: { candidate_id: id, folder: "resumes", file_name: "cv.pdf", content_base64: pdf } });
    expect(res).toEqual({ status: 200, body: { document: existing, created: false } });
    expect(seen).toContain(`eq:sha256,${existing.sha256}`);
  });
});

describe("agent API scopes, delete and pagination", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("needs the delete scope to archive, delete or merge", async () => {
    for (const [method, path] of [
      ["DELETE", ["companies", id]],
      ["DELETE", ["candidates", id]],
      ["POST", ["merges"]],
    ] as const) {
      expect((await routeAgentRequest(method, [...path], ctx())).status, `${method} ${path.join("/")}`).toBe(403);
    }
  });

  it("a read-only key cannot write", async () => {
    const reader = { ...agent, scopes: ["read"] as ("read" | "write" | "delete")[] };
    const r = await routeAgentRequest("POST", ["notes"], { db: noDb, agent: reader, query: new URLSearchParams(), body: { body: "x" } });
    expect(r.status).toBe(403);
  });

  it("archives by default and deletes only with permanent=true", async () => {
    const deleter = { ...agent, scopes: ["read", "write", "delete"] as ("read" | "write" | "delete")[] };
    const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
    const db = {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcs.push({ fn, args });
        return fn === "crm_delete_record"
          ? { data: { name: "Test", storage_paths: [] }, error: null }
          : { data: { name: "Test", changed: true }, error: null };
      },
    } as never;
    const base = { db, agent: deleter, body: {} };
    const a = await routeAgentRequest("DELETE", ["candidates", id], { ...base, query: new URLSearchParams() });
    expect(a).toEqual({ status: 200, body: { id, kind: "candidate", name: "Test", archived: true } });
    const d = await routeAgentRequest("DELETE", ["candidates", id], { ...base, query: new URLSearchParams("permanent=true") });
    expect(d.body).toMatchObject({ deleted: true });
    expect(rpcs.map((r) => r.fn)).toEqual(["crm_set_archived", "crm_delete_record"]);
    expect(rpcs[1].args).toEqual({ p_kind: "candidate", p_id: id, p_actor: "agent:chad" });
  });

  it("passes the database's refusal through as 409", async () => {
    const deleter = { ...agent, scopes: ["read", "write", "delete"] as ("read" | "write" | "delete")[] };
    const db = {
      rpc: async () => ({ data: null, error: { message: "crm_blocked: Mia has a signed candidate agreement. Archive it instead." } }),
    } as never;
    const r = await routeAgentRequest("DELETE", ["candidates", id], { db, agent: deleter, body: {}, query: new URLSearchParams("permanent=true") });
    expect(r).toEqual({ status: 409, body: { error: "Mia has a signed candidate agreement. Archive it instead." } });
  });

  it("pages lists with offset and reports next_offset", async () => {
    const calls: Call[] = [];
    const rows = [{ id: "a" }, { id: "b" }];
    const db = fakeDb({ companies: rows }, calls);
    const r = await routeAgentRequest("GET", ["companies"], { ...ctx(), db, query: new URLSearchParams("limit=2&offset=4") });
    expect(r.body).toMatchObject({ offset: 4, limit: 2, next_offset: 6 });
    expect(calls.find((c) => c.op === "range")?.args).toEqual([4, 5]);
    expect(calls.find((c) => c.op === "is")?.args).toEqual(["archived_at", null]);
  });

  it("updates a contact, refusing an email another contact has", async () => {
    const contact = "66666666-6666-4666-8666-666666666666";
    const db = fakeDb({ contacts: [{ id: contact, company_id: CO, name: "Ken", email: "ken@example.com" }] });
    const r = await routeAgentRequest("PATCH", ["contacts", contact], { ...ctx({ email: "taken@example.com" }), db });
    expect(r.status).toBe(409);
  });
});
