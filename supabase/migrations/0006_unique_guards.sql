-- BuildPro CRM: duplicate guards.
--
-- Applied after the duplicate cleanup of 2026-12-20 (Hanover Signature Homes
-- merged). Archived records are left out, so archiving a duplicate frees its
-- name, domain or email. The agent API and the CRM screens check the same
-- keys first and answer with the existing record instead of an error.

create unique index companies_name_key_unique
  on public.companies (name_key) where archived_at is null and name_key is not null;

create unique index companies_domain_unique
  on public.companies (domain) where archived_at is null and domain is not null;

create unique index contacts_email_key_unique
  on public.contacts (email_key) where archived_at is null and email_key is not null;

create unique index candidates_email_key_unique
  on public.candidates (email_key) where archived_at is null and email_key is not null;
