// Recruiting fields, jobs, submissions and client agreement tracking. Pure
// module shared by the CRM screens, the agent API and tests. The lists mirror
// the check constraints in 0005_delete_archive_recruiting.sql.

import { isIsoDate, parseMoney } from "@/lib/crm";

export const OUTREACH_STATUSES = [
  { value: "not contacted", label: "Not contacted" },
  { value: "contacted", label: "Contacted" },
  { value: "responded", label: "Responded" },
  { value: "meeting set", label: "Meeting set" },
  { value: "not interested", label: "Not interested" },
  { value: "do not contact", label: "Do not contact" },
] as const;

export const COMPANY_LEAD_TYPES = [
  { value: "client", label: "Client (employer)" },
  { value: "candidate source", label: "Candidate source" },
  { value: "partner", label: "Partner" },
  { value: "vendor", label: "Vendor" },
  { value: "other", label: "Other" },
] as const;

export const CONTACT_LEAD_TYPES = [
  { value: "client", label: "Client (hiring contact)" },
  { value: "candidate", label: "Candidate lead" },
  { value: "referral", label: "Referral source" },
  { value: "vendor", label: "Vendor" },
  { value: "other", label: "Other" },
] as const;

export const JOB_STATUSES = [
  { value: "open", label: "Open" },
  { value: "on hold", label: "On hold" },
  { value: "filled", label: "Filled" },
  { value: "closed", label: "Closed" },
] as const;

export const SUBMISSION_STATUSES = [
  { value: "shortlisted", label: "Shortlisted" },
  { value: "submitted", label: "Submitted" },
  { value: "client review", label: "Client review" },
  { value: "interviewing", label: "Interviewing" },
  { value: "offer", label: "Offer" },
  { value: "placed", label: "Placed" },
  { value: "rejected", label: "Rejected" },
  { value: "withdrawn", label: "Withdrawn" },
] as const;

export const CLIENT_AGREEMENT_TYPES = [
  { value: "buildpro client agreement", label: "BuildPro client agreement" },
  { value: "client vendor agreement", label: "Client's vendor agreement" },
  { value: "annual hr agency agreement", label: "Annual HR agency agreement" },
  { value: "other", label: "Other" },
] as const;

export const CLIENT_AGREEMENT_STATUSES = [
  { value: "needed", label: "Needed" },
  { value: "sent", label: "Sent" },
  { value: "signed", label: "Signed" },
  { value: "expired", label: "Expired" },
  { value: "declined", label: "Declined" },
] as const;

type Options = readonly { value: string; label: string }[];
export const isOneOf = (list: Options, v: string) => list.some((o) => o.value === v);
export const labelOf = (list: Options, v: string | null | undefined) => list.find((o) => o.value === v)?.label ?? v ?? "";

// "2026-11-20" (taken as noon Central) or a full ISO date-time. Returns an ISO
// string, null for blank, or false for junk.
export function parseTimestamp(value: string): string | null | false {
  const v = value.trim();
  if (!v) return null;
  if (isIsoDate(v)) return new Date(`${v}T12:00:00-06:00`).toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(v)) return false;
  const t = Date.parse(v);
  return Number.isNaN(t) ? false : new Date(t).toISOString();
}

// The calendar day (Central Time) of a stored timestamp, for date inputs.
export function centralDay(value: string | null | undefined): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// lead_type, contact_status, owner and last_contacted_at, shared by companies,
// contacts and candidates. leadTypes is null for candidates, which have none.
export function validateOutreachFields(
  values: Record<string, string>,
  leadTypes: Options | null,
): { errors: Record<string, string>; data: Record<string, string | null> } {
  const errors: Record<string, string> = {};
  const data: Record<string, string | null> = {};
  if (leadTypes) {
    const lt = values.lead_type || "";
    if (lt && !isOneOf(leadTypes, lt)) errors.lead_type = "Choose a lead type from the list.";
    else data.lead_type = lt || leadTypes[0].value;
  }
  const cs = values.contact_status || "";
  if (cs && !isOneOf(OUTREACH_STATUSES, cs)) errors.contact_status = "Choose a contacted status from the list.";
  else data.contact_status = cs || "not contacted";
  const owner = values.owner ?? "";
  if (owner.length > 100) errors.owner = "Please keep this under 100 characters.";
  else data.owner = owner || null;
  const last = parseTimestamp(values.last_contacted_at ?? "");
  if (last === false) errors.last_contacted_at = "Enter a date such as 2026-12-20.";
  else data.last_contacted_at = last;
  return { errors, data };
}

export const OUTREACH_FIELD_NAMES = ["lead_type", "contact_status", "owner", "last_contacted_at"] as const;

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export const JOB_FIELD_NAMES = [
  "company_id", "deal_id", "contact_id", "title", "location", "status", "salary_min", "salary_max",
  "fee_percent", "posting_url", "description", "opened_on",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function percent(v: string, errors: Record<string, string>, key: string): number | null {
  if (!v) return null;
  const n = Number(v.replace("%", "").trim());
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    errors[key] = "Enter a percentage from 0 to 100.";
    return null;
  }
  return n;
}

function money(v: string, errors: Record<string, string>, key: string): number | null {
  const n = parseMoney(v ?? "");
  if (Number.isNaN(n)) {
    errors[key] = "Enter an amount such as 85000.";
    return null;
  }
  return n;
}

export function validateJobInput(values: Record<string, string>) {
  const errors: Record<string, string> = {};
  if (!UUID.test(values.company_id ?? "")) errors.company_id = "Choose a company.";
  for (const k of ["deal_id", "contact_id"]) if (values[k] && !UUID.test(values[k])) errors[k] = "Choose one from the list.";
  const title = values.title ?? "";
  if (!title) errors.title = "Job title is required.";
  else if (title.length > 200) errors.title = "Please keep this under 200 characters.";
  if ((values.location ?? "").length > 200) errors.location = "Please keep this under 200 characters.";
  const status = values.status || "open";
  if (!isOneOf(JOB_STATUSES, status)) errors.status = "Choose a status from the list.";
  const salaryMin = money(values.salary_min, errors, "salary_min");
  const salaryMax = money(values.salary_max, errors, "salary_max");
  if (salaryMin !== null && salaryMax !== null && salaryMax < salaryMin) errors.salary_max = "The top of the range is below the bottom.";
  const fee = percent(values.fee_percent ?? "", errors, "fee_percent");
  const url = values.posting_url ?? "";
  if (url && (!/^https?:\/\/\S+$/i.test(url) || url.length > 500)) errors.posting_url = "Enter a full link starting with https://";
  if ((values.description ?? "").length > 10000) errors.description = "Please keep this under 10,000 characters.";
  const opened = values.opened_on ?? "";
  if (opened && !isIsoDate(opened)) errors.opened_on = "Enter a valid date.";
  if (Object.keys(errors).length > 0) return { ok: false as const, errors };
  return {
    ok: true as const,
    data: {
      company_id: values.company_id,
      deal_id: values.deal_id || null,
      contact_id: values.contact_id || null,
      title,
      location: values.location || null,
      status,
      salary_min: salaryMin,
      salary_max: salaryMax,
      fee_percent: fee,
      posting_url: url || null,
      description: values.description || null,
      ...(opened ? { opened_on: opened } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export const SUBMISSION_FIELD_NAMES = ["job_id", "candidate_id", "status", "interview_at", "salary", "notes"] as const;

export function validateSubmissionInput(values: Record<string, string>) {
  const errors: Record<string, string> = {};
  if (!UUID.test(values.job_id ?? "")) errors.job_id = "Choose a job.";
  if (!UUID.test(values.candidate_id ?? "")) errors.candidate_id = "Choose a candidate.";
  const status = values.status || "submitted";
  if (!isOneOf(SUBMISSION_STATUSES, status)) errors.status = "Choose a status from the list.";
  const interview = parseTimestamp(values.interview_at ?? "");
  if (interview === false) errors.interview_at = "Enter a date or date-time.";
  const salary = money(values.salary, errors, "salary");
  if ((values.notes ?? "").length > 4000) errors.notes = "Please keep this under 4000 characters.";
  if (Object.keys(errors).length > 0) return { ok: false as const, errors };
  return {
    ok: true as const,
    data: {
      job_id: values.job_id,
      candidate_id: values.candidate_id,
      status,
      interview_at: interview || null,
      salary,
      notes: values.notes || null,
    },
  };
}

// ---------------------------------------------------------------------------
// Client agreement tracking
// ---------------------------------------------------------------------------

export const CLIENT_AGREEMENT_FIELD_NAMES = [
  "company_id", "contact_id", "agreement_type", "status", "fee_percent", "guarantee_days", "renews_annually",
  "sent_on", "signed_on", "expires_on", "notes",
] as const;

export function validateClientAgreementInput(values: Record<string, string>) {
  const errors: Record<string, string> = {};
  if (!UUID.test(values.company_id ?? "")) errors.company_id = "Choose a company.";
  if (values.contact_id && !UUID.test(values.contact_id)) errors.contact_id = "Choose a contact from the list.";
  const type = values.agreement_type || "buildpro client agreement";
  if (!isOneOf(CLIENT_AGREEMENT_TYPES, type)) errors.agreement_type = "Choose a type from the list.";
  const status = values.status || "needed";
  if (!isOneOf(CLIENT_AGREEMENT_STATUSES, status)) errors.status = "Choose a status from the list.";
  const fee = percent(values.fee_percent ?? "", errors, "fee_percent");
  let guarantee: number | null = null;
  if (values.guarantee_days) {
    guarantee = Number(values.guarantee_days);
    if (!Number.isInteger(guarantee) || guarantee < 0 || guarantee > 730) errors.guarantee_days = "Enter whole days from 0 to 730.";
  }
  const renews = ["true", "on", "yes", "1"].includes((values.renews_annually ?? "").toLowerCase());
  const dates: Record<string, string | null> = {};
  for (const k of ["sent_on", "signed_on", "expires_on"]) {
    const v = values[k] ?? "";
    if (v && !isIsoDate(v)) errors[k] = "Enter a valid date.";
    dates[k] = v || null;
  }
  if (status === "signed" && !dates.signed_on) errors.signed_on = "Enter the date it was signed.";
  if ((values.notes ?? "").length > 4000) errors.notes = "Please keep this under 4000 characters.";
  if (Object.keys(errors).length > 0) return { ok: false as const, errors };
  return {
    ok: true as const,
    data: {
      company_id: values.company_id,
      contact_id: values.contact_id || null,
      agreement_type: type,
      status,
      fee_percent: fee,
      guarantee_days: guarantee,
      renews_annually: renews,
      sent_on: dates.sent_on,
      signed_on: dates.signed_on,
      expires_on: dates.expires_on,
      notes: values.notes || null,
    },
  };
}

// An agreement that renews every year is only good through its expiry date.
export function agreementIsCurrent(a: { status: string; expires_on: string | null }, today: string): boolean {
  return a.status === "signed" && (!a.expires_on || a.expires_on >= today);
}
