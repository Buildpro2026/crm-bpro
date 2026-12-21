import Link from "next/link";
import { requireOwner } from "@/lib/owner";
import { formatCentralDate } from "@/lib/time";
import { CandidateStatusBadge, CompanyStatusBadge, StageBadge } from "@/components/crm/badges";

export const metadata = { title: "Search" };
export const dynamic = "force-dynamic";

// One search box across companies, contacts, candidates, deals, jobs and notes.
export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string; archived?: string }> }) {
  const { q: rawQ, archived } = await searchParams;
  const q = (rawQ ?? "").trim().slice(0, 100);
  const includeArchived = archived === "1";
  const { supabase } = await requireOwner();
  const t = q.replace(/[%,()*\\]/g, " ").trim();

  const live = <Q extends { is: (c: string, v: null) => Q }>(query: Q): Q => (includeArchived ? query : query.is("archived_at", null));

  const results = t
    ? await Promise.all([
        live(supabase.from("companies").select("id, name, status, hq_city, archived_at").or(`name.ilike.%${t}%,website.ilike.%${t}%,industry.ilike.%${t}%`).limit(25)),
        live(
          supabase
            .from("contacts")
            .select("id, name, title, email, company_id, archived_at, companies(name)")
            .or(`name.ilike.%${t}%,email.ilike.%${t}%,title.ilike.%${t}%,phone.ilike.%${t}%`)
            .limit(25),
        ),
        live(
          supabase
            .from("candidates")
            .select("id, full_name, status, current_title, email, archived_at")
            .or(`full_name.ilike.%${t}%,email.ilike.%${t}%,phone.ilike.%${t}%,current_title.ilike.%${t}%`)
            .limit(25),
        ),
        live(supabase.from("deals").select("id, name, stage, archived_at").or(`name.ilike.%${t}%,position_title.ilike.%${t}%`).limit(25)),
        live(supabase.from("jobs").select("id, title, status, company_id, archived_at, companies(name)").or(`title.ilike.%${t}%,location.ilike.%${t}%`).limit(25)),
        supabase
          .from("notes")
          .select("id, body, created_at, company_id, candidate_id")
          .ilike("body", `%${t}%`)
          .order("created_at", { ascending: false })
          .limit(25),
      ])
    : null;

  const [companies, contacts, candidates, deals, jobs, notes] = (results ?? []).map((r) => r.data ?? []) as [
    { id: string; name: string; status: string; hq_city: string | null; archived_at: string | null }[],
    { id: string; name: string; title: string | null; email: string | null; company_id: string; archived_at: string | null; companies: { name: string } | null }[],
    { id: string; full_name: string; status: string; current_title: string | null; email: string | null; archived_at: string | null }[],
    { id: string; name: string; stage: string; archived_at: string | null }[],
    { id: string; title: string; status: string; company_id: string; archived_at: string | null; companies: { name: string } | null }[],
    { id: string; body: string; created_at: string; company_id: string | null; candidate_id: string | null }[],
  ];
  const total = results ? [companies, contacts, candidates, deals, jobs, notes].reduce((n, l) => n + l.length, 0) : 0;
  const tag = (a: string | null) => (a ? <span className="ml-2 text-xs text-zinc-500">(archived)</span> : null);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold text-slate-900">Search</h1>
      <form role="search" className="flex flex-wrap gap-2">
        <label htmlFor="search-q" className="sr-only">
          Search everything
        </label>
        <input
          id="search-q"
          name="q"
          defaultValue={q}
          autoFocus
          placeholder="Name, email, phone, company, job title, or words in a note"
          className="w-full max-w-lg rounded-md border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm"
        />
        <label className="flex items-center gap-2 self-center text-sm text-slate-700">
          <input type="checkbox" name="archived" value="1" defaultChecked={includeArchived} />
          Include archived
        </label>
        <button type="submit" className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-100">
          Search
        </button>
      </form>

      {results && total === 0 ? <p className="text-sm text-slate-600">Nothing matches &ldquo;{q}&rdquo;.</p> : null}

      {results ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Group title="Companies" count={companies.length}>
            {companies.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2">
                <span>
                  <Link href={`/companies/${c.id}`} className="font-medium text-sky-900 hover:underline">{c.name}</Link>
                  {c.hq_city ? <span className="ml-2 text-xs text-slate-500">{c.hq_city}</span> : null}
                  {tag(c.archived_at)}
                </span>
                <CompanyStatusBadge status={c.status} />
              </li>
            ))}
          </Group>
          <Group title="Candidates" count={candidates.length}>
            {candidates.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2">
                <span>
                  <Link href={`/candidates/${c.id}`} className="font-medium text-sky-900 hover:underline">{c.full_name}</Link>
                  <span className="ml-2 text-xs text-slate-500">{[c.current_title, c.email].filter(Boolean).join("  |  ")}</span>
                  {tag(c.archived_at)}
                </span>
                <CandidateStatusBadge status={c.status} />
              </li>
            ))}
          </Group>
          <Group title="Contacts" count={contacts.length}>
            {contacts.map((c) => (
              <li key={c.id}>
                <Link href={`/companies/${c.company_id}`} className="font-medium text-sky-900 hover:underline">{c.name}</Link>
                <span className="ml-2 text-xs text-slate-500">
                  {[c.title, c.companies?.name, c.email].filter(Boolean).join("  |  ")}
                </span>
                {tag(c.archived_at)}
              </li>
            ))}
          </Group>
          <Group title="Deals" count={deals.length}>
            {deals.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2">
                <span>
                  <Link href={`/deals/${d.id}`} className="font-medium text-sky-900 hover:underline">{d.name}</Link>
                  {tag(d.archived_at)}
                </span>
                <StageBadge stage={d.stage} />
              </li>
            ))}
          </Group>
          <Group title="Open roles" count={jobs.length}>
            {jobs.map((j) => (
              <li key={j.id}>
                <Link href={`/companies/${j.company_id}`} className="font-medium text-sky-900 hover:underline">{j.title}</Link>
                <span className="ml-2 text-xs text-slate-500">{[j.companies?.name, j.status].filter(Boolean).join("  |  ")}</span>
                {tag(j.archived_at)}
              </li>
            ))}
          </Group>
          <Group title="Notes" count={notes.length}>
            {notes.map((n) => {
              const href = n.candidate_id ? `/candidates/${n.candidate_id}` : n.company_id ? `/companies/${n.company_id}` : "#";
              const i = n.body.toLowerCase().indexOf(t.toLowerCase());
              const snippet = n.body.slice(Math.max(0, i - 60), i + 140);
              return (
                <li key={n.id}>
                  <Link href={href} className="text-sky-900 hover:underline">
                    {formatCentralDate(n.created_at)}
                  </Link>
                  <span className="ml-2 text-slate-700">{i > 60 ? "..." : ""}{snippet}...</span>
                </li>
              );
            })}
          </Group>
        </div>
      ) : null}
    </div>
  );
}

function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  if (count === 0) return null;
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-600">
        {title} ({count})
      </h2>
      <ul className="mt-2 space-y-2 text-sm">{children}</ul>
    </section>
  );
}
