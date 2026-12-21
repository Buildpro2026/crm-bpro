-- BuildPro CRM: delete and archive, merges, recruiting fields, jobs and
-- submissions, client agreement tracking, scoped agent keys, rate limits.
--
-- Lee, 2026-12-20: companies, contacts, candidates and deals could not be
-- deleted, because every audit_log row and every child row held an
-- ON DELETE RESTRICT foreign key to its parent. This migration:
--
--   * keeps the audit log append-only, but lets a delete null out its link
--     columns. Each row keeps a permanent copy of the ids in *_ref columns,
--     so history still says which record it was about.
--   * cascades or nulls child rows (contacts, deals, notes, tasks) cleanly.
--   * keeps legal records safe: a record with a signed agreement, a generated
--     or signed document, or a placement cannot be hard-deleted. It can be
--     archived instead.
--   * adds archive (soft delete), delete and merge functions that the CRM
--     screens and the agent API both call, so the rules live in one place.
--
-- Additive otherwise: nothing is renamed and no column is dropped.

-- ---------------------------------------------------------------------------
-- Normalization helpers. Mirrored in src/lib/normalize.ts; a test checks the
-- two agree.
-- ---------------------------------------------------------------------------

create or replace function public.normalize_email(p text)
returns text language sql immutable as $$
  select nullif(lower(btrim(p)), '')
$$;

create or replace function public.normalize_domain(p text)
returns text language plpgsql immutable as $$
declare
  s text;
begin
  if p is null then return null; end if;
  s := lower(btrim(p));
  s := regexp_replace(s, '^[a-z][a-z0-9+.-]*://', '');
  s := regexp_replace(s, '^www\.', '');
  s := regexp_replace(s, '[/?#].*$', '');
  s := regexp_replace(s, ':[0-9]+$', '');
  s := regexp_replace(s, '\.+$', '');
  return nullif(s, '');
end;
$$;

-- US numbers become 214-555-1212 (with " x123" for an extension). Anything
-- else (international, short codes) is kept as typed, trimmed.
create or replace function public.normalize_phone(p text)
returns text language plpgsql immutable as $$
declare
  main text;
  ext text;
  d text;
begin
  if p is null or btrim(p) = '' then return null; end if;
  main := btrim(p);
  ext := substring(main from '(?i)(?:x|ext\.?|extension)\s*([0-9]{1,6})\s*$');
  if ext is not null then
    main := regexp_replace(main, '(?i)\s*(?:x|ext\.?|extension)\s*[0-9]{1,6}\s*$', '');
  end if;
  d := regexp_replace(main, '[^0-9]', '', 'g');
  if length(d) = 11 and left(d, 1) = '1' then
    d := substr(d, 2);
  elsif left(main, 1) = '+' then
    return btrim(p);  -- international
  end if;
  if length(d) = 10 then
    return substr(d, 1, 3) || '-' || substr(d, 4, 3) || '-' || substr(d, 7, 4) || coalesce(' x' || ext, '');
  end if;
  return btrim(p);
end;
$$;

-- "Hanover Signature Homes, LLC" and "Hanover Signature Homes" share a key.
create or replace function public.company_name_key(p text)
returns text language plpgsql immutable as $$
declare
  s text;
  prev text;
begin
  if p is null then return null; end if;
  s := lower(p);
  s := replace(s, '&', ' and ');
  s := regexp_replace(s, '[^a-z0-9]+', ' ', 'g');
  s := btrim(s);
  s := regexp_replace(s, '^the ', '');
  loop
    prev := s;
    s := regexp_replace(s, ' (llc|inc|incorporated|corp|corporation|co|company|ltd|limited|lp|llp|pllc|pc|plc)$', '');
    exit when s = prev;
  end loop;
  s := replace(s, ' ', '');
  return nullif(s, '');
end;
$$;

-- ---------------------------------------------------------------------------
-- audit_log: permanent id copies, and deletes that null links instead of
-- failing.
-- ---------------------------------------------------------------------------

alter table public.audit_log
  add column company_ref uuid,
  add column candidate_ref uuid,
  add column signature_request_ref uuid;

alter table public.audit_log disable trigger audit_log_no_update_delete;
update public.audit_log
   set company_ref = company_id,
       candidate_ref = candidate_id,
       signature_request_ref = signature_request_id;
alter table public.audit_log enable trigger audit_log_no_update_delete;

create index audit_log_company_ref_idx on public.audit_log (company_ref, created_at);
create index audit_log_candidate_ref_idx on public.audit_log (candidate_ref, created_at);

create or replace function public.audit_log_fill_refs()
returns trigger language plpgsql as $$
begin
  new.company_ref := coalesce(new.company_ref, new.company_id);
  new.candidate_ref := coalesce(new.candidate_ref, new.candidate_id);
  new.signature_request_ref := coalesce(new.signature_request_ref, new.signature_request_id);
  return new;
end;
$$;

create trigger audit_log_fill_refs
  before insert on public.audit_log
  for each row execute function public.audit_log_fill_refs();

-- Still append-only. The one update allowed is a link column going to null,
-- which is what ON DELETE SET NULL does when the linked record is deleted.
-- Everything else, the *_ref copies included, must stay as written.
create or replace function public.reject_audit_log_change()
returns trigger
language plpgsql
as $$
declare
  links constant text[] := array['company_id', 'candidate_id', 'signature_request_id'];
begin
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - links) = (to_jsonb(old) - links)
     and (new.company_id is null or new.company_id = old.company_id)
     and (new.candidate_id is null or new.candidate_id = old.candidate_id)
     and (new.signature_request_id is null or new.signature_request_id = old.signature_request_id)
  then
    return new;
  end if;
  raise exception 'audit_log is append-only';
end;
$$;

alter table public.audit_log
  drop constraint audit_log_company_id_fkey,
  drop constraint audit_log_candidate_id_fkey,
  drop constraint audit_log_signature_request_id_fkey;
alter table public.audit_log
  add constraint audit_log_company_id_fkey foreign key (company_id)
    references public.companies (id) on delete set null,
  add constraint audit_log_candidate_id_fkey foreign key (candidate_id)
    references public.candidates (id) on delete set null,
  add constraint audit_log_signature_request_id_fkey foreign key (signature_request_id)
    references public.signature_requests (id) on delete set null;

-- ---------------------------------------------------------------------------
-- Child records: cascade what belongs to the parent, null what only points
-- at it. Documents, signing requests and candidate agreements stay RESTRICT;
-- crm_delete_record removes the unsigned ones itself and refuses the rest.
-- ---------------------------------------------------------------------------

alter table public.contacts drop constraint contacts_company_id_fkey;
alter table public.contacts add constraint contacts_company_id_fkey
  foreign key (company_id) references public.companies (id) on delete cascade;

alter table public.deals drop constraint deals_company_id_fkey, drop constraint deals_contact_id_fkey;
alter table public.deals
  add constraint deals_company_id_fkey foreign key (company_id) references public.companies (id) on delete cascade,
  add constraint deals_contact_id_fkey foreign key (contact_id) references public.contacts (id) on delete set null;

alter table public.notes
  drop constraint notes_company_id_fkey,
  drop constraint notes_contact_id_fkey,
  drop constraint notes_deal_id_fkey,
  drop constraint notes_candidate_id_fkey;
alter table public.notes
  add constraint notes_company_id_fkey foreign key (company_id) references public.companies (id) on delete cascade,
  add constraint notes_contact_id_fkey foreign key (contact_id) references public.contacts (id) on delete set null,
  add constraint notes_deal_id_fkey foreign key (deal_id) references public.deals (id) on delete set null,
  add constraint notes_candidate_id_fkey foreign key (candidate_id) references public.candidates (id) on delete cascade;

alter table public.tasks
  drop constraint tasks_company_id_fkey,
  drop constraint tasks_contact_id_fkey,
  drop constraint tasks_deal_id_fkey,
  drop constraint tasks_candidate_id_fkey;
alter table public.tasks
  add constraint tasks_company_id_fkey foreign key (company_id) references public.companies (id) on delete cascade,
  add constraint tasks_contact_id_fkey foreign key (contact_id) references public.contacts (id) on delete set null,
  add constraint tasks_deal_id_fkey foreign key (deal_id) references public.deals (id) on delete set null,
  add constraint tasks_candidate_id_fkey foreign key (candidate_id) references public.candidates (id) on delete cascade;

-- The link check runs on every note, task and deal update, including the
-- ones a cascade makes. A link whose row is already gone mid-cascade is
-- skipped rather than failing the whole delete.
create or replace function public.enforce_company_links()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  link_company uuid;
  linked_deal uuid;
begin
  linked_deal := (to_jsonb(new) ->> 'deal_id')::uuid;
  if linked_deal is not null then
    select company_id into link_company from public.deals where id = linked_deal;
    if not found then
      if tg_op = 'UPDATE' and linked_deal = (to_jsonb(old) ->> 'deal_id')::uuid then
        link_company := null;
      else
        raise exception 'linked deal not found';
      end if;
    elsif new.company_id is null then
      new.company_id := link_company;
    elsif new.company_id <> link_company then
      raise exception 'linked deal belongs to a different company';
    end if;
  end if;

  if new.contact_id is not null then
    select company_id into link_company from public.contacts where id = new.contact_id;
    if not found then
      if not (tg_op = 'UPDATE' and new.contact_id = old.contact_id) then
        raise exception 'linked contact not found';
      end if;
    elsif new.company_id is null then
      new.company_id := link_company;
    elsif new.company_id <> link_company then
      raise exception 'linked contact belongs to a different company';
    end if;
  end if;

  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Archive (soft delete) and recruiting fields
-- ---------------------------------------------------------------------------

alter table public.companies
  add column archived_at timestamptz,
  add column lead_type text not null default 'client'
    check (lead_type in ('client', 'candidate source', 'partner', 'vendor', 'other')),
  add column contact_status text not null default 'not contacted'
    check (contact_status in ('not contacted', 'contacted', 'responded', 'meeting set', 'not interested', 'do not contact')),
  add column last_contacted_at timestamptz,
  add column owner text check (owner is null or length(owner) <= 100),
  add column name_key text generated always as (public.company_name_key(name)) stored,
  add column domain text generated always as (public.normalize_domain(website)) stored;

alter table public.contacts
  add column archived_at timestamptz,
  add column lead_type text not null default 'client'
    check (lead_type in ('client', 'candidate', 'referral', 'vendor', 'other')),
  add column contact_status text not null default 'not contacted'
    check (contact_status in ('not contacted', 'contacted', 'responded', 'meeting set', 'not interested', 'do not contact')),
  add column last_contacted_at timestamptz,
  add column owner text check (owner is null or length(owner) <= 100),
  add column linkedin_url text,
  add column email_key text generated always as (public.normalize_email(email)) stored;

alter table public.candidates
  add column archived_at timestamptz,
  add column contact_status text not null default 'not contacted'
    check (contact_status in ('not contacted', 'contacted', 'responded', 'meeting set', 'not interested', 'do not contact')),
  add column last_contacted_at timestamptz,
  add column owner text check (owner is null or length(owner) <= 100),
  add column email_key text generated always as (public.normalize_email(email)) stored;

alter table public.deals add column archived_at timestamptz;

create index companies_archived_idx on public.companies (archived_at);
create index companies_name_key_idx on public.companies (name_key);
create index companies_domain_idx on public.companies (domain);
create index contacts_archived_idx on public.contacts (archived_at);
create index contacts_email_key_idx on public.contacts (email_key);
create index candidates_archived_idx on public.candidates (archived_at);
create index candidates_email_key_idx on public.candidates (email_key);
create index deals_archived_idx on public.deals (archived_at);

-- Normalize phones, emails and websites on every write, whoever the writer is.
create or replace function public.normalize_record_fields()
returns trigger language plpgsql as $$
begin
  if tg_table_name = 'companies' then
    new.phone := public.normalize_phone(new.phone);
    new.website := public.normalize_domain(new.website);
  else
    new.phone := public.normalize_phone(new.phone);
    new.email := public.normalize_email(new.email);
  end if;
  return new;
end;
$$;

create trigger companies_normalize before insert or update on public.companies
  for each row execute function public.normalize_record_fields();
create trigger contacts_normalize before insert or update on public.contacts
  for each row execute function public.normalize_record_fields();
create trigger candidates_normalize before insert or update on public.candidates
  for each row execute function public.normalize_record_fields();

-- Existing rows, without touching updated_at.
alter table public.companies disable trigger companies_set_updated_at;
alter table public.contacts disable trigger contacts_set_updated_at;
alter table public.candidates disable trigger candidates_set_updated_at;
update public.companies set phone = phone
  where phone is distinct from public.normalize_phone(phone) or website is distinct from public.normalize_domain(website);
update public.contacts set phone = phone
  where phone is distinct from public.normalize_phone(phone) or email is distinct from public.normalize_email(email);
update public.candidates set phone = phone
  where phone is distinct from public.normalize_phone(phone) or email is distinct from public.normalize_email(email);
alter table public.companies enable trigger companies_set_updated_at;
alter table public.contacts enable trigger contacts_set_updated_at;
alter table public.candidates enable trigger candidates_set_updated_at;

-- ---------------------------------------------------------------------------
-- jobs: open client roles. submissions: candidates presented to a job.
-- ---------------------------------------------------------------------------

create table public.jobs (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies (id) on delete cascade,
  deal_id       uuid references public.deals (id) on delete set null,
  contact_id    uuid references public.contacts (id) on delete set null,
  title         text not null check (length(btrim(title)) between 1 and 200),
  location      text check (location is null or length(location) <= 200),
  status        text not null default 'open' check (status in ('open', 'on hold', 'filled', 'closed')),
  salary_min    numeric(12, 2) check (salary_min is null or salary_min >= 0),
  salary_max    numeric(12, 2) check (salary_max is null or salary_max >= 0),
  fee_percent   numeric(5, 2) check (fee_percent is null or (fee_percent >= 0 and fee_percent <= 100)),
  posting_url   text check (posting_url is null or length(posting_url) <= 500),
  description   text check (description is null or length(description) <= 10000),
  opened_on     date not null default current_date,
  closed_at     timestamptz,
  archived_at   timestamptz,
  created_by    uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index jobs_company_idx on public.jobs (company_id);
create index jobs_status_idx on public.jobs (status);
create index jobs_deal_idx on public.jobs (deal_id);

create trigger jobs_set_updated_at before update on public.jobs
  for each row execute function public.set_updated_at();
create trigger jobs_enforce_company_links before insert or update on public.jobs
  for each row execute function public.enforce_company_links();

create or replace function public.jobs_track_closed()
returns trigger language plpgsql as $$
begin
  if new.status in ('filled', 'closed') then
    new.closed_at := coalesce(new.closed_at, now());
  else
    new.closed_at := null;
  end if;
  return new;
end;
$$;
create trigger jobs_track_closed before insert or update on public.jobs
  for each row execute function public.jobs_track_closed();

create table public.submissions (
  id            uuid primary key default gen_random_uuid(),
  job_id        uuid not null references public.jobs (id) on delete cascade,
  candidate_id  uuid not null references public.candidates (id) on delete cascade,
  status        text not null default 'submitted'
                  check (status in ('shortlisted', 'submitted', 'client review', 'interviewing', 'offer',
                                    'placed', 'rejected', 'withdrawn')),
  submitted_at  timestamptz not null default now(),
  interview_at  timestamptz,
  placed_at     timestamptz,
  salary        numeric(12, 2) check (salary is null or salary >= 0),
  notes         text check (notes is null or length(notes) <= 4000),
  created_by    uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (job_id, candidate_id)
);

create index submissions_candidate_idx on public.submissions (candidate_id);

create trigger submissions_set_updated_at before update on public.submissions
  for each row execute function public.set_updated_at();

create or replace function public.submissions_track_placed()
returns trigger language plpgsql as $$
begin
  if new.status = 'placed' then
    new.placed_at := coalesce(new.placed_at, now());
  else
    new.placed_at := null;
  end if;
  return new;
end;
$$;
create trigger submissions_track_placed before insert or update on public.submissions
  for each row execute function public.submissions_track_placed();

-- ---------------------------------------------------------------------------
-- client_agreements: agency agreement status per client, whether it is
-- BuildPro's own representation agreement (signed in the CRM or elsewhere)
-- or the client's own vendor paperwork, such as an annual HR agency
-- agreement that must be current before the client pays a fee.
-- ---------------------------------------------------------------------------

create table public.client_agreements (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references public.companies (id) on delete restrict,
  contact_id            uuid references public.contacts (id) on delete set null,
  agreement_type        text not null default 'buildpro client agreement'
                          check (agreement_type in ('buildpro client agreement', 'client vendor agreement',
                                                    'annual hr agency agreement', 'other')),
  status                text not null default 'needed'
                          check (status in ('needed', 'sent', 'signed', 'expired', 'declined')),
  fee_percent           numeric(5, 2) check (fee_percent is null or (fee_percent >= 0 and fee_percent <= 100)),
  guarantee_days        integer check (guarantee_days is null or guarantee_days between 0 and 730),
  renews_annually       boolean not null default false,
  sent_on               date,
  signed_on             date,
  expires_on            date,
  signature_request_id  uuid references public.signature_requests (id) on delete set null,
  document_id           uuid references public.documents (id) on delete set null,
  notes                 text check (notes is null or length(notes) <= 4000),
  archived_at           timestamptz,
  created_by            uuid references public.profiles (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index client_agreements_company_idx on public.client_agreements (company_id);
create index client_agreements_status_idx on public.client_agreements (status, expires_on);

create trigger client_agreements_set_updated_at before update on public.client_agreements
  for each row execute function public.set_updated_at();
create trigger client_agreements_enforce_company_links before insert or update on public.client_agreements
  for each row execute function public.enforce_company_links();

-- ---------------------------------------------------------------------------
-- Agent API keys: scopes and a per-key rate limit
-- ---------------------------------------------------------------------------

alter table public.api_keys
  add column scopes text[] not null default array['read', 'write']
    check (cardinality(scopes) >= 1 and scopes <@ array['read', 'write', 'delete']),
  add column rate_limit_per_minute integer not null default 120
    check (rate_limit_per_minute between 1 and 6000);

create table public.api_rate_limits (
  key_id        uuid not null references public.api_keys (id) on delete cascade,
  window_start  timestamptz not null,
  hits          integer not null default 0,
  primary key (key_id, window_start)
);

alter table public.api_rate_limits enable row level security;
-- No policies: only the service role (the agent API) reads or writes it.

create or replace function public.api_rate_hit(p_key uuid, p_limit integer)
returns table (allowed boolean, hits integer, reset_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  w timestamptz := date_trunc('minute', now());
  h integer;
begin
  insert into public.api_rate_limits as r (key_id, window_start, hits)
  values (p_key, w, 1)
  on conflict (key_id, window_start) do update set hits = r.hits + 1
  returning r.hits into h;
  -- Old windows are useless; drop them now and then.
  if h = 1 then
    delete from public.api_rate_limits where window_start < now() - interval '10 minutes';
  end if;
  return query select h <= p_limit, h, w + interval '1 minute';
end;
$$;

-- ---------------------------------------------------------------------------
-- Archive, delete and merge. security invoker: the owner's row level security
-- applies, and the agent API reaches them with the service role after its
-- own key and scope checks. Each writes its own audit row in the same
-- transaction as the change.
-- ---------------------------------------------------------------------------

create or replace function public.crm_set_archived(p_kind text, p_id uuid, p_archived boolean, p_actor text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_prev timestamptz;
  v_company uuid;
  v_candidate uuid;
  v_name text;
begin
  if p_kind = 'company' then
    select archived_at, id, name into v_prev, v_company, v_name from companies where id = p_id;
  elsif p_kind = 'contact' then
    select archived_at, company_id, name into v_prev, v_company, v_name from contacts where id = p_id;
  elsif p_kind = 'candidate' then
    select archived_at, id, full_name into v_prev, v_candidate, v_name from candidates where id = p_id;
  elsif p_kind = 'deal' then
    select archived_at, company_id, name into v_prev, v_company, v_name from deals where id = p_id;
  elsif p_kind = 'job' then
    select archived_at, company_id, title into v_prev, v_company, v_name from jobs where id = p_id;
  else
    raise exception 'crm_unknown_kind' using errcode = '22023';
  end if;
  if v_name is null then
    raise exception 'crm_not_found' using errcode = 'P0002';
  end if;

  if p_archived and v_prev is null then
    if p_kind = 'company' then
      update companies set archived_at = v_now where id = p_id;
      -- Its people, open deals and jobs go with it, stamped with the same
      -- time so a restore brings back exactly those.
      update contacts set archived_at = v_now where company_id = p_id and archived_at is null;
      update deals set archived_at = v_now where company_id = p_id and archived_at is null;
      update jobs set archived_at = v_now where company_id = p_id and archived_at is null;
    elsif p_kind = 'contact' then update contacts set archived_at = v_now where id = p_id;
    elsif p_kind = 'candidate' then update candidates set archived_at = v_now where id = p_id;
    elsif p_kind = 'deal' then update deals set archived_at = v_now where id = p_id;
    else update jobs set archived_at = v_now where id = p_id;
    end if;
  elsif not p_archived and v_prev is not null then
    if p_kind = 'company' then
      update companies set archived_at = null where id = p_id;
      update contacts set archived_at = null where company_id = p_id and archived_at = v_prev;
      update deals set archived_at = null where company_id = p_id and archived_at = v_prev;
      update jobs set archived_at = null where company_id = p_id and archived_at = v_prev;
    elsif p_kind = 'contact' then update contacts set archived_at = null where id = p_id;
    elsif p_kind = 'candidate' then update candidates set archived_at = null where id = p_id;
    elsif p_kind = 'deal' then update deals set archived_at = null where id = p_id;
    else update jobs set archived_at = null where id = p_id;
    end if;
  else
    return jsonb_build_object('kind', p_kind, 'id', p_id, 'name', v_name, 'changed', false,
                              'archived', v_prev is not null);
  end if;

  insert into audit_log (actor, company_id, candidate_id, action, detail)
  values (p_actor, v_company, v_candidate, case when p_archived then 'record_archived' else 'record_restored' end,
          jsonb_build_object('kind', p_kind, 'id', p_id, 'name', v_name));

  return jsonb_build_object('kind', p_kind, 'id', p_id, 'name', v_name, 'changed', true, 'archived', p_archived);
end;
$$;

-- Hard delete. Refuses when the record carries a signed agreement, a
-- generated or signed document, or a placement; archive those instead.
-- Hand-uploaded files are deleted with the record; their storage paths are
-- returned so the caller can remove the stored bytes.
create or replace function public.crm_delete_record(p_kind text, p_id uuid, p_actor text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_blockers text[] := '{}';
  v_paths text[] := '{}';
  v_name text;
  v_company uuid;
  v_candidate uuid;
  v_snapshot jsonb;
begin
  if p_kind = 'company' then
    select name, id, to_jsonb(c) into v_name, v_company, v_snapshot from companies c where id = p_id;
  elsif p_kind = 'contact' then
    select name, company_id, to_jsonb(c) into v_name, v_company, v_snapshot from contacts c where id = p_id;
  elsif p_kind = 'candidate' then
    select full_name, id, to_jsonb(c) into v_name, v_candidate, v_snapshot from candidates c where id = p_id;
  elsif p_kind = 'deal' then
    select name, company_id, to_jsonb(d) into v_name, v_company, v_snapshot from deals d where id = p_id;
  elsif p_kind = 'job' then
    select title, company_id, to_jsonb(j) into v_name, v_company, v_snapshot from jobs j where id = p_id;
  else
    raise exception 'crm_unknown_kind' using errcode = '22023';
  end if;
  if v_snapshot is null then
    raise exception 'crm_not_found' using errcode = 'P0002';
  end if;

  if p_kind = 'company' then
    if exists (select 1 from signature_requests where company_id = p_id and status in ('client signed', 'fully executed')) then
      v_blockers := array_append(v_blockers, 'a signed client agreement');
    end if;
    if exists (select 1 from client_agreements where company_id = p_id and status = 'signed') then
      v_blockers := array_append(v_blockers, 'a signed agency agreement');
    end if;
    if exists (select 1 from documents where company_id = p_id and kind <> 'uploaded') then
      v_blockers := array_append(v_blockers, 'generated or signed documents');
    end if;
    if exists (select 1 from submissions s join jobs j on j.id = s.job_id where j.company_id = p_id and s.status = 'placed') then
      v_blockers := array_append(v_blockers, 'a placement');
    end if;
  elsif p_kind = 'contact' then
    if exists (select 1 from signature_requests where contact_id = p_id and status in ('client signed', 'fully executed')) then
      v_blockers := array_append(v_blockers, 'a signed client agreement');
    end if;
  elsif p_kind = 'candidate' then
    if exists (select 1 from candidate_agreements where candidate_id = p_id and status = 'signed') then
      v_blockers := array_append(v_blockers, 'a signed candidate agreement');
    end if;
    if exists (select 1 from documents where candidate_id = p_id and kind <> 'uploaded') then
      v_blockers := array_append(v_blockers, 'generated or signed documents');
    end if;
    if exists (select 1 from submissions where candidate_id = p_id and status = 'placed') then
      v_blockers := array_append(v_blockers, 'a placement');
    end if;
  elsif p_kind = 'job' then
    if exists (select 1 from submissions where job_id = p_id and status = 'placed') then
      v_blockers := array_append(v_blockers, 'a placement');
    end if;
  end if;

  if cardinality(v_blockers) > 0 then
    raise exception 'crm_blocked: % has %. Archive it instead.', coalesce(v_name, 'This record'),
      array_to_string(v_blockers, ', ') using errcode = 'P0001';
  end if;

  -- Written first, while the links still resolve; the delete then nulls the
  -- links and the *_ref columns keep the ids.
  insert into audit_log (actor, company_id, candidate_id, action, detail)
  values (p_actor, v_company, v_candidate, 'record_deleted',
          jsonb_build_object('kind', p_kind, 'id', p_id, 'name', v_name, 'snapshot', v_snapshot));

  if p_kind = 'company' then
    select coalesce(array_agg(storage_path), '{}') into v_paths from documents where company_id = p_id;
    delete from client_agreements where company_id = p_id;
    delete from documents where company_id = p_id;
    delete from signature_requests where company_id = p_id;
    delete from companies where id = p_id;
  elsif p_kind = 'contact' then
    delete from signature_requests where contact_id = p_id;
    delete from contacts where id = p_id;
  elsif p_kind = 'candidate' then
    delete from candidate_agreements where candidate_id = p_id;
    select coalesce(array_agg(storage_path), '{}') into v_paths from documents where candidate_id = p_id;
    delete from documents where candidate_id = p_id;
    delete from candidates where id = p_id;
  elsif p_kind = 'deal' then
    delete from deals where id = p_id;
  else
    delete from jobs where id = p_id;
  end if;

  return jsonb_build_object('kind', p_kind, 'id', p_id, 'name', v_name, 'storage_paths', to_jsonb(v_paths));
end;
$$;

-- Moves everything from p_merge onto p_keep, fills p_keep's blank fields
-- from p_merge, then deletes p_merge. The merged record's audit rows keep
-- its id in company_ref.
create or replace function public.crm_merge_companies(p_keep uuid, p_merge uuid, p_actor text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  k companies%rowtype;
  m companies%rowtype;
  moved jsonb;
  n_contacts int; n_deals int; n_notes int; n_tasks int; n_docs int; n_reqs int; n_jobs int; n_agr int;
begin
  if p_keep = p_merge then raise exception 'crm_merge_same' using errcode = '22023'; end if;
  select * into k from companies where id = p_keep;
  select * into m from companies where id = p_merge;
  if k.id is null or m.id is null then raise exception 'crm_not_found' using errcode = 'P0002'; end if;

  update contacts set company_id = p_keep where company_id = p_merge;           get diagnostics n_contacts = row_count;
  update deals set company_id = p_keep where company_id = p_merge;              get diagnostics n_deals = row_count;
  update notes set company_id = p_keep where company_id = p_merge;              get diagnostics n_notes = row_count;
  update tasks set company_id = p_keep where company_id = p_merge;              get diagnostics n_tasks = row_count;
  update documents set company_id = p_keep where company_id = p_merge;          get diagnostics n_docs = row_count;
  update signature_requests set company_id = p_keep where company_id = p_merge; get diagnostics n_reqs = row_count;
  update jobs set company_id = p_keep where company_id = p_merge;               get diagnostics n_jobs = row_count;
  update client_agreements set company_id = p_keep where company_id = p_merge;  get diagnostics n_agr = row_count;

  moved := jsonb_build_object('contacts', n_contacts, 'deals', n_deals, 'notes', n_notes, 'tasks', n_tasks,
                              'documents', n_docs, 'signature_requests', n_reqs, 'jobs', n_jobs,
                              'client_agreements', n_agr);

  insert into audit_log (actor, company_id, action, detail)
  values (p_actor, p_keep, 'records_merged',
          jsonb_build_object('kind', 'company', 'kept_id', p_keep, 'kept_name', k.name,
                             'merged_id', p_merge, 'merged_name', m.name, 'moved', moved,
                             'merged_snapshot', to_jsonb(m)));
  insert into audit_log (actor, company_id, company_ref, action, detail)
  values (p_actor, p_merge, p_merge, 'records_merged',
          jsonb_build_object('kind', 'company', 'kept_id', p_keep, 'kept_name', k.name,
                             'merged_id', p_merge, 'merged_name', m.name));

  delete from companies where id = p_merge;

  update companies set
    industry = coalesce(k.industry, m.industry),
    website = coalesce(k.website, m.website),
    phone = coalesce(k.phone, m.phone),
    hq_city = coalesce(k.hq_city, m.hq_city),
    hq_state = coalesce(k.hq_state, m.hq_state),
    source = coalesce(k.source, m.source),
    owner = coalesce(k.owner, m.owner),
    last_contacted_at = greatest(k.last_contacted_at, m.last_contacted_at),
    notes = case
      when m.notes is null or btrim(m.notes) = '' then k.notes
      when k.notes is null or btrim(k.notes) = '' then m.notes
      else k.notes || E'\n\n[Merged from ' || m.name || '] ' || m.notes
    end
  where id = p_keep;

  return jsonb_build_object('kind', 'company', 'kept_id', p_keep, 'merged_id', p_merge, 'moved', moved);
end;
$$;

create or replace function public.crm_merge_candidates(p_keep uuid, p_merge uuid, p_actor text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  k candidates%rowtype;
  m candidates%rowtype;
  moved jsonb;
  n_notes int; n_tasks int; n_docs int; n_agr int; n_subs int;
begin
  if p_keep = p_merge then raise exception 'crm_merge_same' using errcode = '22023'; end if;
  select * into k from candidates where id = p_keep;
  select * into m from candidates where id = p_merge;
  if k.id is null or m.id is null then raise exception 'crm_not_found' using errcode = 'P0002'; end if;

  update notes set candidate_id = p_keep where candidate_id = p_merge;                get diagnostics n_notes = row_count;
  update tasks set candidate_id = p_keep where candidate_id = p_merge;                get diagnostics n_tasks = row_count;
  update documents set candidate_id = p_keep where candidate_id = p_merge;            get diagnostics n_docs = row_count;
  update candidate_agreements set candidate_id = p_keep where candidate_id = p_merge; get diagnostics n_agr = row_count;
  -- One submission per job: the kept record's wins.
  delete from submissions s where s.candidate_id = p_merge
    and exists (select 1 from submissions x where x.candidate_id = p_keep and x.job_id = s.job_id);
  update submissions set candidate_id = p_keep where candidate_id = p_merge;          get diagnostics n_subs = row_count;

  moved := jsonb_build_object('notes', n_notes, 'tasks', n_tasks, 'documents', n_docs,
                              'candidate_agreements', n_agr, 'submissions', n_subs);

  insert into audit_log (actor, candidate_id, action, detail)
  values (p_actor, p_keep, 'records_merged',
          jsonb_build_object('kind', 'candidate', 'kept_id', p_keep, 'kept_name', k.full_name,
                             'merged_id', p_merge, 'merged_name', m.full_name, 'moved', moved,
                             'merged_snapshot', to_jsonb(m)));
  insert into audit_log (actor, candidate_id, candidate_ref, action, detail)
  values (p_actor, p_merge, p_merge, 'records_merged',
          jsonb_build_object('kind', 'candidate', 'kept_id', p_keep, 'kept_name', k.full_name,
                             'merged_id', p_merge, 'merged_name', m.full_name));

  delete from candidates where id = p_merge;

  update candidates set
    email = coalesce(k.email, m.email),
    phone = coalesce(k.phone, m.phone),
    city = coalesce(k.city, m.city),
    state = coalesce(k.state, m.state),
    current_title = coalesce(k.current_title, m.current_title),
    current_employer = coalesce(k.current_employer, m.current_employer),
    desired_title = coalesce(k.desired_title, m.desired_title),
    desired_salary = coalesce(k.desired_salary, m.desired_salary),
    linkedin_url = coalesce(k.linkedin_url, m.linkedin_url),
    source = coalesce(k.source, m.source),
    text_opt_in = coalesce(k.text_opt_in, m.text_opt_in),
    recent_submissions = coalesce(k.recent_submissions, m.recent_submissions),
    agreement_signed_at = coalesce(k.agreement_signed_at, m.agreement_signed_at),
    owner = coalesce(k.owner, m.owner),
    last_contacted_at = greatest(k.last_contacted_at, m.last_contacted_at),
    background = case
      when m.background is null or btrim(m.background) = '' then k.background
      when k.background is null or btrim(k.background) = '' then m.background
      else k.background || E'\n\n[Merged record] ' || m.background
    end
  where id = p_keep;

  return jsonb_build_object('kind', 'candidate', 'kept_id', p_keep, 'merged_id', p_merge, 'moved', moved);
end;
$$;

-- ---------------------------------------------------------------------------
-- Row level security and grants
-- ---------------------------------------------------------------------------

alter table public.jobs enable row level security;
alter table public.submissions enable row level security;
alter table public.client_agreements enable row level security;

create policy jobs_owner_all on public.jobs
  for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy submissions_owner_all on public.submissions
  for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy client_agreements_owner_all on public.client_agreements
  for all to authenticated using (public.is_owner()) with check (public.is_owner());

revoke all on public.jobs, public.submissions, public.client_agreements, public.api_rate_limits from anon;
revoke all on public.api_rate_limits from authenticated;
revoke all on function public.api_rate_hit(uuid, integer) from public, anon, authenticated;
revoke all on function public.crm_set_archived(text, uuid, boolean, text) from public, anon;
revoke all on function public.crm_delete_record(text, uuid, text) from public, anon;
revoke all on function public.crm_merge_companies(uuid, uuid, text) from public, anon;
revoke all on function public.crm_merge_candidates(uuid, uuid, text) from public, anon;
grant execute on function public.crm_set_archived(text, uuid, boolean, text) to authenticated;
grant execute on function public.crm_delete_record(text, uuid, text) to authenticated;
grant execute on function public.crm_merge_companies(uuid, uuid, text) to authenticated;
grant execute on function public.crm_merge_candidates(uuid, uuid, text) to authenticated;
revoke all on function public.audit_log_fill_refs() from anon;
revoke all on function public.normalize_record_fields() from anon;
revoke all on function public.jobs_track_closed() from anon;
revoke all on function public.submissions_track_placed() from anon;
