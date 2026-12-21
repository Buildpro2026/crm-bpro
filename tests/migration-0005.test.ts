import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyNameKey, normalizeDomain, normalizeEmail, normalizePhone } from "@/lib/normalize";

// Migrations 0005 and 0006 on top of 0001-0004, in PGlite: deletes that used to
// be blocked, archive and restore, merges, the audit log staying append-only,
// normalization, and the duplicate guards.

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../supabase/migrations/${name}`, import.meta.url)), "utf8");
const MIGRATIONS = [
  "0001_milestone1_foundation.sql",
  "0002_milestone2_crm_core.sql",
  "0003_candidates_and_files.sql",
  "0004_agent_api_keys.sql",
  "0005_delete_archive_recruiting.sql",
  "0006_unique_guards.sql",
].map(read);

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);

const SUPABASE_STUBS = `
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, created_at timestamptz default now());
  create or replace function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text not null, public boolean default false);
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
  end $$;
  grant usage on schema public to anon, authenticated, service_role;
  grant usage on schema auth to anon, authenticated, service_role;
`;

let db: PGlite;

async function asOwner() {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [OWNER_ID]);
  await db.exec("set role authenticated");
}
async function asPostgres() {
  await db.exec("reset role");
}
async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db.query<T>(sql, params);
  return rows[0];
}
async function attempt(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await db.query(sql, params);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function company(name: string, extra: Record<string, string> = {}): Promise<string> {
  const cols = ["name", ...Object.keys(extra)];
  const vals = [name, ...Object.values(extra)];
  const r = await one<{ id: string }>(
    `insert into companies (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    vals,
  );
  return r.id;
}

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(SUPABASE_STUBS);
  for (const sql of MIGRATIONS) await db.exec(sql);
  await db.exec(`grant select, insert, update, delete on all tables in schema public to authenticated`);
  await db.exec(`grant execute on all functions in schema public to authenticated`);
  await db.query(`insert into auth.users (id, email) values ($1, 'lchandler@buildprorecruiters.com')`, [OWNER_ID]);
});

afterAll(async () => {
  await db?.close();
});

describe("normalization", () => {
  const phones = ["214.299.4300", "(214) 771-1065", "+1 214 771 1065", "12147711065", "2147711065 ext 12", "+44 20 7946 0958", "555-1212", ""];
  const domains = ["https://www.R-O.com/careers?x=1", "hwgc.com", "http://example.com:8080/", "WWW.Foo.co.", ""];
  const names = ["Hanover Signature Homes, LLC", "Hanover Signature Homes", "Hill & Wilkinson General Contractors", "The Beck Group", "Turner Construction Company", "Rogers-O'Brien Construction", "ACME Co. Inc."];

  it("SQL and TypeScript agree", async () => {
    for (const p of phones) {
      const r = await one<{ v: string | null }>(`select public.normalize_phone($1) v`, [p]);
      expect(r.v, p).toBe(normalizePhone(p));
    }
    for (const d of domains) {
      const r = await one<{ v: string | null }>(`select public.normalize_domain($1) v`, [d]);
      expect(r.v, d).toBe(normalizeDomain(d));
    }
    for (const n of names) {
      const r = await one<{ v: string | null }>(`select public.company_name_key($1) v`, [n]);
      expect(r.v, n).toBe(companyNameKey(n));
    }
    const r = await one<{ v: string | null }>(`select public.normalize_email($1) v`, ["  Ken@TheSandstadGroup.com "]);
    expect(r.v).toBe(normalizeEmail("  Ken@TheSandstadGroup.com "));
  });

  it("formats US numbers and keys company names", () => {
    expect(normalizePhone("214.299.4300")).toBe("214-299-4300");
    expect(normalizePhone("+1 (214) 771-1065")).toBe("214-771-1065");
    expect(normalizePhone("2147711065 ext 12")).toBe("214-771-1065 x12");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+44 20 7946 0958");
    expect(normalizeDomain("https://www.R-O.com/careers")).toBe("r-o.com");
    expect(companyNameKey("Hanover Signature Homes, LLC")).toBe(companyNameKey("Hanover Signature Homes"));
    expect(companyNameKey("Hill & Wilkinson")).toBe(companyNameKey("Hill and Wilkinson"));
  });

  it("normalizes on write", async () => {
    const id = await company("Norm Test Co", { phone: "(469) 555-0101", website: "https://www.normtest.com/about" });
    const r = await one<{ phone: string; website: string; domain: string }>(`select phone, website, domain from companies where id = $1`, [id]);
    expect(r).toEqual({ phone: "469-555-0101", website: "normtest.com", domain: "normtest.com" });
  });
});

describe("delete", () => {
  it("deletes a company with contacts, deals, notes, tasks and audit history", async () => {
    await asPostgres();
    const id = await company("Delete Me Builders");
    const contact = await one<{ id: string }>(`insert into contacts (company_id, name) values ($1, 'Pat') returning id`, [id]);
    const deal = await one<{ id: string }>(
      `insert into deals (company_id, contact_id, name) values ($1, $2, 'PM search') returning id`,
      [id, contact.id],
    );
    await db.query(`insert into notes (company_id, contact_id, deal_id, body) values ($1, $2, $3, 'hello')`, [id, contact.id, deal.id]);
    await db.query(`insert into tasks (company_id, deal_id, title) values ($1, $2, 'call')`, [id, deal.id]);
    await db.query(`insert into audit_log (actor, company_id, action) values ('system', $1, 'company_created')`, [id]);
    await db.query(`insert into client_agreements (company_id, status) values ($1, 'needed')`, [id]);

    await asOwner();
    const out = await one<{ r: { name: string } }>(`select public.crm_delete_record('company', $1, 'owner:test') r`, [id]);
    expect(out.r.name).toBe("Delete Me Builders");
    await asPostgres();

    for (const t of ["companies", "contacts", "deals"]) {
      const c = await one<{ n: number }>(`select count(*)::int n from ${t} where id = any($1)`, [[id, contact.id, deal.id]]);
      expect(c.n, t).toBe(0);
    }
    const notes = await one<{ n: number }>(`select count(*)::int n from notes where deal_id = $1 or company_id = $2`, [deal.id, id]);
    expect(notes.n).toBe(0);
    const audit = await db.query<{ action: string; company_id: string | null; company_ref: string }>(
      `select action, company_id, company_ref from audit_log where company_ref = $1 order by created_at`,
      [id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(["company_created", "record_deleted"]);
    expect(audit.rows.every((r) => r.company_id === null)).toBe(true);
  });

  it("deletes a candidate with notes and tasks", async () => {
    await asPostgres();
    const c = await one<{ id: string }>(`insert into candidates (full_name) values ('[TEST] Synthetic') returning id`);
    await db.query(`insert into notes (candidate_id, body) values ($1, 'n')`, [c.id]);
    await db.query(`insert into tasks (candidate_id, title) values ($1, 't')`, [c.id]);
    await db.query(`insert into audit_log (actor, candidate_id, action) values ('system', $1, 'candidate_created')`, [c.id]);
    await db.query(
      `insert into candidate_agreements (candidate_id, template_sha256, token_hash, expires_at) values ($1, $2, $3, now())`,
      [c.id, HASH, "b".repeat(64)],
    );
    await asOwner();
    expect(await attempt(`select public.crm_delete_record('candidate', $1, 'owner:test')`, [c.id])).toBeNull();
    await asPostgres();
    expect((await one<{ n: number }>(`select count(*)::int n from candidates where id = $1`, [c.id])).n).toBe(0);
    expect((await one<{ n: number }>(`select count(*)::int n from audit_log where candidate_ref = $1`, [c.id])).n).toBe(2);
  });

  it("refuses records with signed agreements or placements", async () => {
    await asPostgres();
    const c = await one<{ id: string }>(`insert into candidates (full_name) values ('Signed Sam') returning id`);
    await db.query(
      `insert into candidate_agreements (candidate_id, template_sha256, token_hash, expires_at, status) values ($1, $2, $3, now(), 'signed')`,
      [c.id, HASH, "c".repeat(64)],
    );
    const err = await attempt(`select public.crm_delete_record('candidate', $1, 'system')`, [c.id]);
    expect(err).toMatch(/crm_blocked: Signed Sam has a signed candidate agreement/);

    const co = await company("Placed Co");
    const job = await one<{ id: string }>(`insert into jobs (company_id, title) values ($1, 'PM') returning id`, [co]);
    await db.query(`insert into submissions (job_id, candidate_id, status) values ($1, $2, 'placed')`, [job.id, c.id]);
    expect(await attempt(`select public.crm_delete_record('company', $1, 'system')`, [co])).toMatch(/a placement/);
    expect(await attempt(`select public.crm_delete_record('job', $1, 'system')`, [job.id])).toMatch(/a placement/);
  });

  it("deletes a contact and a deal, nulling what pointed at them", async () => {
    await asPostgres();
    const co = await company("Contact Delete Co");
    const contact = await one<{ id: string }>(`insert into contacts (company_id, name) values ($1, 'Lee') returning id`, [co]);
    const deal = await one<{ id: string }>(`insert into deals (company_id, contact_id, name) values ($1, $2, 'd') returning id`, [co, contact.id]);
    const note = await one<{ id: string }>(`insert into notes (company_id, contact_id, deal_id, body) values ($1, $2, $3, 'x') returning id`, [co, contact.id, deal.id]);
    expect(await attempt(`select public.crm_delete_record('contact', $1, 'system')`, [contact.id])).toBeNull();
    expect(await attempt(`select public.crm_delete_record('deal', $1, 'system')`, [deal.id])).toBeNull();
    const n = await one<{ contact_id: string | null; deal_id: string | null; company_id: string }>(
      `select contact_id, deal_id, company_id from notes where id = $1`,
      [note.id],
    );
    expect(n).toEqual({ contact_id: null, deal_id: null, company_id: co });
  });
});

describe("audit log stays append-only", () => {
  it("still rejects edits and deletes", async () => {
    await asPostgres();
    const r = await one<{ id: string }>(`insert into audit_log (actor, action) values ('system', 'x') returning id`);
    expect(await attempt(`update audit_log set action = 'y' where id = $1`, [r.id])).toMatch(/append-only/);
    expect(await attempt(`update audit_log set company_ref = gen_random_uuid() where id = $1`, [r.id])).toMatch(/append-only/);
    expect(await attempt(`delete from audit_log where id = $1`, [r.id])).toMatch(/append-only/);
  });
});

describe("archive and restore", () => {
  it("archives a company with its contacts and deals, and restores the same set", async () => {
    await asPostgres();
    const co = await company("Archive Co");
    const c1 = await one<{ id: string }>(`insert into contacts (company_id, name) values ($1, 'A') returning id`, [co]);
    const c2 = await one<{ id: string }>(`insert into contacts (company_id, name, archived_at) values ($1, 'B', now() - interval '1 day') returning id`, [co]);
    await asOwner();
    await db.query(`select public.crm_set_archived('company', $1, true, 'owner:test')`, [co]);
    await asPostgres();
    expect((await one<{ a: string | null }>(`select archived_at a from contacts where id = $1`, [c1.id])).a).not.toBeNull();
    await db.query(`select public.crm_set_archived('company', $1, false, 'system')`, [co]);
    expect((await one<{ a: string | null }>(`select archived_at a from companies where id = $1`, [co])).a).toBeNull();
    expect((await one<{ a: string | null }>(`select archived_at a from contacts where id = $1`, [c1.id])).a).toBeNull();
    expect((await one<{ a: string | null }>(`select archived_at a from contacts where id = $1`, [c2.id])).a).not.toBeNull();
  });
});

describe("merge", () => {
  it("moves contacts and notes onto the kept company, then removes the duplicate", async () => {
    await asPostgres();
    const keep = await company("Hanover Test Homes", { phone: "214-555-0000", hq_city: "Dallas" });
    const dup = await company("Archived Dup Placeholder");
    await db.query(`update companies set name = 'Hanover Test Homes, LLC', archived_at = now() where id = $1`, [dup]);
    const ken = await one<{ id: string }>(`insert into contacts (company_id, name, email) values ($1, 'Ken', 'ken@example.com') returning id`, [dup]);
    for (let i = 0; i < 7; i++) {
      await db.query(`insert into notes (company_id, contact_id, body) values ($1, $2, $3)`, [dup, ken.id, `note ${i}`]);
    }
    await db.query(`insert into audit_log (actor, company_id, action) values ('system', $1, 'company_created')`, [dup]);
    await asOwner();
    const r = await one<{ r: { moved: { contacts: number; notes: number } } }>(
      `select public.crm_merge_companies($1, $2, 'owner:test') r`,
      [keep, dup],
    );
    expect(r.r.moved).toMatchObject({ contacts: 1, notes: 7 });
    await asPostgres();
    expect((await one<{ n: number }>(`select count(*)::int n from notes where company_id = $1`, [keep])).n).toBe(7);
    expect((await one<{ c: string }>(`select company_id c from contacts where id = $1`, [ken.id])).c).toBe(keep);
    expect((await one<{ n: number }>(`select count(*)::int n from companies where id = $1`, [dup])).n).toBe(0);
    expect((await one<{ n: number }>(`select count(*)::int n from audit_log where company_ref = $1`, [dup])).n).toBe(2);
  });

  it("merges candidates and keeps one submission per job", async () => {
    await asPostgres();
    const a = await one<{ id: string }>(`insert into candidates (full_name, email) values ('Jamaera T', 'cj@agency.test') returning id`);
    const b = await one<{ id: string }>(`insert into candidates (full_name, email, phone) values ('Jamaera T', 'yosef@agency.test', '2145550111') returning id`);
    await db.query(`insert into notes (candidate_id, body) values ($1, 'one'), ($2, 'two'), ($2, 'three')`, [a.id, b.id]);
    const co = await company("Merge Jobs Co");
    const job = await one<{ id: string }>(`insert into jobs (company_id, title) values ($1, 'Recruiter') returning id`, [co]);
    await db.query(`insert into submissions (job_id, candidate_id) values ($1, $2), ($1, $3)`, [job.id, a.id, b.id]);
    await db.query(`select public.crm_merge_candidates($1, $2, 'system')`, [a.id, b.id]);
    expect((await one<{ n: number }>(`select count(*)::int n from notes where candidate_id = $1`, [a.id])).n).toBe(3);
    expect((await one<{ n: number }>(`select count(*)::int n from submissions where job_id = $1`, [job.id])).n).toBe(1);
    expect((await one<{ phone: string }>(`select phone from candidates where id = $1`, [a.id])).phone).toBe("214-555-0111");
  });
});

describe("duplicate guards", () => {
  it("rejects a second live company with the same name key or domain, but allows it once archived", async () => {
    await asPostgres();
    const first = await company("Guard Builders, Inc.", { website: "guardbuilders.com" });
    expect(await attempt(`insert into companies (name) values ('Guard Builders')`)).toMatch(/companies_name_key_unique/);
    expect(await attempt(`insert into companies (name, website) values ('Other', 'https://www.guardbuilders.com/')`)).toMatch(
      /companies_domain_unique/,
    );
    await db.query(`update companies set archived_at = now() where id = $1`, [first]);
    expect(await attempt(`insert into companies (name) values ('Guard Builders')`)).toBeNull();
  });

  it("rejects duplicate candidate and contact emails regardless of case", async () => {
    await asPostgres();
    await db.query(`insert into candidates (full_name, email) values ('One', 'Same@Example.com')`);
    expect(await attempt(`insert into candidates (full_name, email) values ('Two', 'same@example.com ')`)).toMatch(/candidates_email_key_unique/);
    const co = await company("Email Guard Co");
    await db.query(`insert into contacts (company_id, name, email) values ($1, 'A', 'a@guard.test')`, [co]);
    expect(await attempt(`insert into contacts (company_id, name, email) values ($1, 'B', 'A@GUARD.TEST')`, [co])).toMatch(
      /contacts_email_key_unique/,
    );
  });
});

describe("agent rate limit", () => {
  it("counts hits per key per minute", async () => {
    await asPostgres();
    const k = await one<{ id: string }>(`insert into api_keys (name, key_prefix, key_hash) values ('t', 'bpcrm_x', $1) returning id`, [HASH]);
    const scopes = await one<{ scopes: string[] }>(`select scopes from api_keys where id = $1`, [k.id]);
    expect(scopes.scopes).toEqual(["read", "write"]);
    let last: { allowed: boolean; hits: number } = { allowed: true, hits: 0 };
    for (let i = 0; i < 3; i++) last = await one(`select allowed, hits from public.api_rate_hit($1, 2)`, [k.id]);
    expect(last).toEqual({ allowed: false, hits: 3 });
    expect(await attempt(`update api_keys set scopes = array['admin'] where id = $1`, [k.id])).toMatch(/check/);
  });
});
