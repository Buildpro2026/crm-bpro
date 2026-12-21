# BuildPro CRM agent API

BuildPro's own agents (Chad, Muse) use this API instead of HubSpot. It covers what the agents did in HubSpot:
find a person by email, create and update candidates, companies, contacts and deals, add notes and tasks, track
open roles, submissions and client agreements, and (with the delete scope) archive, delete and merge records.

## Access

- Base URL: `<APP_BASE_URL>/api/agent/v1`, for example `https://crm.buildprorecruiters.com/api/agent/v1`.
- Header on every request: `Authorization: Bearer bpcrm_...`. Lee creates one key per agent on the CRM's
  **API keys** page (`/settings/api-keys`). The key is shown once; only its hash is stored. Revoking a key stops
  that agent immediately.
- **Scopes.** Each key has permissions, set when it is created: `read` (GET), `write` (POST and PATCH) and
  `delete` (DELETE and `POST /merges`). Keys made before 2026-12-20 have `read` and `write` only. A request outside
  the key's scopes gets 403. `GET /health` returns the key's scopes.
- **Rate limit.** Each key has a per-minute limit (default 120). Past it, requests get 429 with a `Retry-After`
  header in seconds.
- Bodies are JSON. Responses are JSON. Errors are `{ "error": "...", "fields": { "field": "problem" } }` with
  status 400 (bad request), 401 (bad key), 403 (missing scope), 404 (not found), 409 (duplicate, or a delete the
  database refuses), 422 (failed validation), 429 (rate limit) or 500.
- Every write is recorded in the CRM's audit log as `agent:<key name>`, so Lee sees what each agent changed.

## Lists, paging and archived records

Every list takes `limit` (1 to 200, default 50) and `offset`, and returns `offset`, `limit` and `next_offset`
(null on the last page). To read the whole CRM, repeat with `offset=next_offset` until it is null.

Archived records are left out of lists unless `include_archived=true` (or `archived=only` for just those). A
record fetched by id is returned whether archived or not; its `archived_at` says which.

## Duplicates

Creates return an existing record with `created: false` instead of making a second one:

- **Company:** same name ignoring case, punctuation and endings such as LLC or Inc. ("Hanover Signature Homes, LLC"
  matches "Hanover Signature Homes"), or same website domain (`https://www.r-o.com/careers` matches `r-o.com`).
- **Contact:** same email anywhere in the CRM; with no email, same name at the same company.
- **Candidate:** same email, ignoring case and spaces.
- **Deal:** same name at the same company while open. **Job:** same title at the same company while open or on
  hold. **Submission:** same candidate on the same job.

The database enforces the company, contact and candidate rules too, so a PATCH that would create a duplicate gets
409. Phone numbers are stored as `214-555-1212` and websites as a bare domain, whatever the agent sends.

## Endpoints

| Method and path | Scope | Purpose |
| --- | --- | --- |
| `GET /health` | any | Check the key works. Returns `{ ok, agent, scopes }`. |
| `GET /people?email=` | read | Candidates and company contacts with that email. |
| `GET /stats` | read | Live totals and records added in the last 7 days. |
| `GET /candidates?q=&status=&contact_status=&since=` | read | Search candidates. |
| `POST /candidates` | write | Create a candidate (see Duplicates). |
| `GET /candidates/{id}` | read | A candidate with recent notes, tasks, file names and job submissions. |
| `PATCH /candidates/{id}` | write | Update only the fields sent. `"archived": false` restores an archived candidate. |
| `DELETE /candidates/{id}` | delete | Archive. Add `?permanent=true` to delete for good (see Deleting). |
| `GET /companies?q=&status=&contact_status=&lead_type=&has_contacts=` | read | Search companies. `has_contacts=false` lists companies with no contacts yet (filtered within the page). |
| `POST /companies` | write | Create a company (see Duplicates). |
| `GET /companies/{id}` | read | A company with contacts, deals, recent notes, jobs and client agreements. |
| `PATCH /companies/{id}` | write | Update only the fields sent. |
| `DELETE /companies/{id}` | delete | Archive, with its contacts, deals and jobs. `?permanent=true` deletes. |
| `GET /contacts?q=&company_id=&contact_status=&since=` | read | Search company contacts. |
| `POST /contacts` | write | Add a contact to `company_id`, or to `company_name` (created if new). |
| `GET /contacts/{id}` | read | One contact with its notes. |
| `PATCH /contacts/{id}` | write | Update or enrich a contact. Only the fields sent change; `company_id` moves it. |
| `DELETE /contacts/{id}` | delete | Archive. `?permanent=true` deletes. |
| `POST /notes` | write | Add a note: `body` plus one or more of `candidate_id`, `company_id`, `contact_id`, `deal_id`. |
| `GET /notes/{id}` | read | One note. |
| `GET /tasks?status=&company_id=&contact_id=&deal_id=&candidate_id=&due_before=` | read | Tasks. `status` is `open` (default), `done` or `all`; `due_before` is YYYY-MM-DD. |
| `POST /tasks` | write | Add a task: `title`, optional `details`, `due_date`, `priority`, and links as for notes. |
| `PATCH /tasks/{id}` | write | Edit a task, or `{"status":"done"}` to complete it (`"open"` reopens). |
| `GET /deals?stage=&company_id=` | read | List deals. |
| `POST /deals` | write | Create a deal (`name`, `company_id`). |
| `GET /deals/{id}` | read | One deal with its jobs. |
| `PATCH /deals/{id}` | write | Update a deal, including `stage`. |
| `DELETE /deals/{id}` | delete | Archive. `?permanent=true` deletes; its notes and tasks stay on the company. |
| `GET /jobs?status=&company_id=&deal_id=&q=` | read | Open client roles. |
| `POST /jobs` | write | Create a role: `company_id`, `title`, optional `deal_id`, `contact_id`, `location`, `status`, `salary_min`, `salary_max`, `fee_percent`, `posting_url`, `description`, `opened_on`. |
| `GET /jobs/{id}` | read | A role with the candidates submitted to it. |
| `PATCH /jobs/{id}` | write | Update a role, including `status` (open, on hold, filled, closed). |
| `DELETE /jobs/{id}` | delete | Archive. `?permanent=true` deletes it and its submissions. |
| `GET /submissions?job_id=&candidate_id=&status=` | read | Candidates submitted to roles. |
| `POST /submissions` | write | Submit a candidate: `job_id`, `candidate_id`, optional `status`, `interview_at`, `salary`, `notes`. |
| `PATCH /submissions/{id}` | write | Move a submission: shortlisted, submitted, client review, interviewing, offer, placed, rejected, withdrawn. |
| `POST /documents` | write | Add a resume to a candidate's folder (`candidate_id`, `folder: "resumes"`, `file_name`, `content_base64` up to 3 MB, optional `sha256`). Same bytes return the existing file. |
| `GET /agreements?status=&company_id=` | read | `agreements`: e-sign packets (read-only). `client_agreements`: tracked agency agreements. |
| `GET /agreements/{id}` | read | One of either kind. |
| `POST /agreements` | write | Track a client agency agreement (see below). Does not send anything for signature. |
| `PATCH /agreements/{id}` | write | Update a tracked agreement. E-sign packets cannot be changed (403). |
| `POST /merges` | delete | `{ "kind": "company" or "candidate", "keep_id", "merge_id" }`. Moves everything from `merge_id` onto `keep_id`, fills its blank fields, then deletes `merge_id`. |

### Deleting

`DELETE` archives by default: the record leaves lists and searches and can be restored. `?permanent=true` deletes
it and what belongs only to it (a company's contacts, deals, jobs, notes and tasks; a candidate's notes, tasks and
submissions; unsigned agreement links; hand-uploaded files). Notes or deals that only pointed at a deleted contact or
deal keep their place with the link cleared. The audit log keeps every earlier entry and a `record_deleted` entry with
a snapshot of the record.

The database refuses a permanent delete (409) when the record has a signed agreement, a generated or signed document,
or a placement. Archive those instead.

### Agreements

- **E-sign packets** (`agreements`): BuildPro's Client Representation Agreement sent from the CRM. Read-only for
  agents: status (created, viewed, client signed, fully executed, expired, revoked), signer name and title, and
  signing times. The token hash, signer email, IP, signature image and form answers are never returned.
- **Client agreements** (`client_agreements`): whether a fee agreement is in place with a client, including the
  client's own paperwork. Fields: `company_id`, `contact_id`, `agreement_type` (buildpro client agreement, client
  vendor agreement, annual hr agency agreement, other), `status` (needed, sent, signed, expired, declined),
  `fee_percent`, `guarantee_days`, `renews_annually`, `sent_on`, `signed_on` (required when signed), `expires_on`,
  `notes`. Example: Hill & Wilkinson requires a signed current-year HR agency agreement before paying a placement, so
  it has an `annual hr agency agreement` with `renews_annually: true`.

### Fields

- **Candidate:** `full_name` (required), `status` (new, screening, active, submitted, interviewing, offer, placed,
  not a fit, do not contact), `email`, `phone`, `city`, `state`, `current_title`, `current_employer`,
  `desired_title`, `desired_salary`, `linkedin_url`, `source`, `background`, `contact_status`,
  `last_contacted_at`, `owner`, `agreement_signed_at` (date or date-time, for agreements signed outside the CRM).
- **Company:** `name` (required), `status` (prospect, active client, past client, inactive), `industry`, `phone`,
  `website`, `hq_city`, `hq_state`, `source`, `notes`, `lead_type` (client, candidate source, partner, vendor,
  other), `contact_status`, `last_contacted_at`, `owner`.
- **Contact:** `name` (required), `title`, `email`, `phone`, `linkedin_url`, `role_note`, `lead_type` (client,
  candidate, referral, vendor, other), `contact_status`, `last_contacted_at`, `owner`.
- **Deal:** `name`, `company_id`, `contact_id`, `stage` (new lead, contacted, discovery meeting, proposal sent,
  agreement sent, won, lost), `position_title`, `positions_count`, `estimated_value`, `fee_percent`,
  `expected_close_date`, `lost_reason`.
- `contact_status` is one of: not contacted, contacted, responded, meeting set, not interested, do not contact.
  `last_contacted_at` takes `YYYY-MM-DD` (read as noon Central) or a full ISO date-time. `owner` is the rep's name.

## HubSpot to CRM mapping for Chad

| Chad's HubSpot call | CRM call |
| --- | --- |
| `hubspot.find_contact(email)` | `GET /people?email=` |
| `hubspot.create_contact(...)` for a candidate | `POST /candidates` |
| `hubspot.create_contact(...)` for a client contact | `POST /contacts` with `company_name` |
| `hubspot.add_note(contact_id, body)` | `POST /notes` with `candidate_id` or `contact_id` |
| `PATCH /crm/v3/objects/{obj}/{id}` | `PATCH /candidates/{id}`, `/companies/{id}` or `/deals/{id}` |
| contacts or deals search | `GET /candidates`, `GET /companies`, `GET /deals` |
| `DELETE /crm/v3/objects/...` | `DELETE /{resource}/{id}` (archive) with a key that has the delete scope. |

## Example

```bash
curl -s -H "Authorization: Bearer $CRM_API_KEY" "$CRM_API_URL/people?email=jordan@example.com"
curl -s -X POST -H "Authorization: Bearer $CRM_API_KEY" -H "Content-Type: application/json" \
  -d '{"candidate_id":"<id>","body":"Chad intake: resume received by email."}' "$CRM_API_URL/notes"
```
