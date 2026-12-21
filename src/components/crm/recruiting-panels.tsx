import Link from "next/link";
import { FieldForm } from "@/components/field-form";
import { RecordLifecycle, StatusSelect } from "@/components/crm/record-lifecycle";
import {
  createClientAgreementAction,
  createJobAction,
  createSubmissionAction,
  removeSubmissionAction,
  setClientAgreementStatusAction,
  setJobStatusAction,
  setSubmissionStatusAction,
} from "@/app/(owner)/record-actions";
import {
  agreementIsCurrent,
  CLIENT_AGREEMENT_STATUSES,
  CLIENT_AGREEMENT_TYPES,
  JOB_STATUSES,
  labelOf,
  OUTREACH_STATUSES,
  SUBMISSION_STATUSES,
} from "@/lib/recruiting";
import { formatIsoDate, formatUsd } from "@/lib/crm";
import { formatCentralDate } from "@/lib/time";
import { RequestActionButton } from "@/components/request-action-button";

type Job = {
  id: string;
  title: string;
  location: string | null;
  status: string;
  salary_min: number | null;
  salary_max: number | null;
  fee_percent: number | null;
  posting_url: string | null;
  opened_on: string;
  deal_id: string | null;
  archived_at: string | null;
};
type Submission = {
  id: string;
  job_id: string;
  candidate_id: string;
  status: string;
  submitted_at: string;
  interview_at: string | null;
  candidates?: { full_name: string } | null;
  jobs?: { title: string; company_id: string; companies?: { name: string } | null } | null;
};
type ClientAgreement = {
  id: string;
  agreement_type: string;
  status: string;
  fee_percent: number | null;
  guarantee_days: number | null;
  renews_annually: boolean;
  sent_on: string | null;
  signed_on: string | null;
  expires_on: string | null;
  notes: string | null;
};

export function OutreachLine({
  leadType,
  status,
  lastContacted,
  owner,
  leadTypes,
}: {
  leadType?: string | null;
  status?: string | null;
  lastContacted?: string | null;
  owner?: string | null;
  leadTypes?: readonly { value: string; label: string }[];
}) {
  const parts = [
    leadType && leadTypes ? `Lead: ${labelOf(leadTypes, leadType)}` : "",
    status ? labelOf(OUTREACH_STATUSES, status) : "",
    lastContacted ? `Last contacted ${formatCentralDate(lastContacted)}` : "",
    owner ? `Owner: ${owner}` : "",
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return <p className="text-sm text-slate-600">{parts.join("  |  ")}</p>;
}

export function JobsPanel({
  companyId,
  jobs,
  submissions,
  deals,
}: {
  companyId: string;
  jobs: Job[];
  submissions: Submission[];
  deals: { id: string; name: string }[];
}) {
  const byJob = new Map<string, Submission[]>();
  for (const s of submissions) byJob.set(s.job_id, [...(byJob.get(s.job_id) ?? []), s]);
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">Open roles</h2>
        <p className="text-sm text-slate-600">Jobs this client is hiring for, and the candidates submitted to each.</p>
      </div>
      {jobs.length === 0 ? <p className="text-sm text-slate-600">No roles yet.</p> : null}
      <div className="space-y-3">
        {jobs.map((j) => {
          const subs = byJob.get(j.id) ?? [];
          return (
            <article key={j.id} className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-semibold text-slate-900">{j.title}</p>
                  <p className="text-sm text-slate-600">
                    {[
                      j.location,
                      j.salary_min || j.salary_max ? [formatUsd(j.salary_min), formatUsd(j.salary_max)].filter(Boolean).join(" to ") : "",
                      j.fee_percent !== null ? `${j.fee_percent}% fee` : "",
                      `Opened ${formatIsoDate(j.opened_on)}`,
                      j.deal_id ? `Deal: ${deals.find((d) => d.id === j.deal_id)?.name ?? "linked"}` : "",
                    ]
                      .filter(Boolean)
                      .join("  |  ")}
                  </p>
                  {j.posting_url ? (
                    <a href={j.posting_url} target="_blank" rel="noreferrer" className="text-xs text-sky-900 hover:underline">
                      Job posting
                    </a>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusSelect label={`Status of ${j.title}`} value={j.status} options={JOB_STATUSES} onSave={setJobStatusAction.bind(null, j.id)} />
                  <RecordLifecycle kind="job" id={j.id} name={j.title} archived={!!j.archived_at} afterDeleteHref={`/companies/${companyId}`} />
                </div>
              </div>
              <div className="mt-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Submitted candidates ({subs.length})</p>
                {subs.length === 0 ? (
                  <p className="text-sm text-slate-500">None yet. Submit from a candidate&apos;s page.</p>
                ) : (
                  <ul className="mt-1 divide-y divide-slate-100 text-sm">
                    {subs.map((s) => (
                      <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                        <Link href={`/candidates/${s.candidate_id}`} className="text-sky-900 hover:underline">
                          {s.candidates?.full_name ?? "Candidate"}
                        </Link>
                        <span className="flex items-center gap-2 text-xs text-slate-500">
                          {formatCentralDate(s.submitted_at)}
                          <StatusSelect
                            label="Submission status"
                            value={s.status}
                            options={SUBMISSION_STATUSES}
                            onSave={setSubmissionStatusAction.bind(null, s.id)}
                          />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </article>
          );
        })}
      </div>
      <details className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Add a role</summary>
        <div className="mt-4">
          <FieldForm
            action={createJobAction}
            hidden={{ company_id: companyId }}
            submitLabel="Save role"
            fields={[
              { name: "title", label: "Job title", required: true, maxLength: 200 },
              { name: "location", label: "Location", maxLength: 200 },
              { name: "status", label: "Status", type: "select", options: JOB_STATUSES, hint: "Defaults to Open" },
              { name: "deal_id", label: "Deal", type: "select", options: deals.map((d) => ({ value: d.id, label: d.name })) },
              { name: "salary_min", label: "Salary from (USD)", maxLength: 20 },
              { name: "salary_max", label: "Salary to (USD)", maxLength: 20 },
              { name: "fee_percent", label: "Fee %", maxLength: 6 },
              { name: "opened_on", label: "Opened on", type: "date" },
              { name: "posting_url", label: "Posting link", type: "url", maxLength: 500, full: true },
              { name: "description", label: "Description", type: "textarea", maxLength: 10000 },
            ]}
          />
        </div>
      </details>
    </section>
  );
}

export function ClientAgreementsPanel({
  companyId,
  agreements,
  contacts,
  today,
}: {
  companyId: string;
  agreements: ClientAgreement[];
  contacts: { id: string; name: string }[];
  today: string;
}) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">Agency agreements</h2>
        <p className="text-sm text-slate-600">
          Track whether a fee agreement is in place, including the client&apos;s own paperwork, such as an annual HR agency
          agreement that must be current before they pay a placement fee. The e-sign packet below sends BuildPro&apos;s own agreement.
        </p>
      </div>
      {agreements.length === 0 ? <p className="text-sm text-slate-600">None tracked yet.</p> : null}
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white shadow-sm">
        {agreements.map((a) => {
          const current = agreementIsCurrent(a, today);
          const expired = a.status === "signed" && !current;
          return (
            <li key={a.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
              <div>
                <p className="font-medium text-slate-900">
                  {labelOf(CLIENT_AGREEMENT_TYPES, a.agreement_type)}
                  {a.renews_annually ? <span className="ml-2 text-xs text-slate-500">renews annually</span> : null}
                </p>
                <p className="text-slate-600">
                  {[
                    a.fee_percent !== null ? `${a.fee_percent}% fee` : "",
                    a.guarantee_days !== null ? `${a.guarantee_days}-day guarantee` : "",
                    a.sent_on ? `Sent ${formatIsoDate(a.sent_on)}` : "",
                    a.signed_on ? `Signed ${formatIsoDate(a.signed_on)}` : "",
                    a.expires_on ? `Expires ${formatIsoDate(a.expires_on)}` : "",
                  ]
                    .filter(Boolean)
                    .join("  |  ") || "No dates yet"}
                </p>
                {a.notes ? <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600">{a.notes}</p> : null}
                {expired ? <p className="mt-1 text-xs font-semibold text-red-700">Expired. Renew before invoicing a placement.</p> : null}
              </div>
              <StatusSelect
                label="Agreement status"
                value={a.status}
                options={CLIENT_AGREEMENT_STATUSES}
                onSave={setClientAgreementStatusAction.bind(null, a.id)}
              />
            </li>
          );
        })}
      </ul>
      <details className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Track an agreement</summary>
        <div className="mt-4">
          <FieldForm
            action={createClientAgreementAction}
            hidden={{ company_id: companyId }}
            submitLabel="Save agreement"
            fields={[
              { name: "agreement_type", label: "Type", type: "select", options: CLIENT_AGREEMENT_TYPES, hint: "Defaults to BuildPro client agreement" },
              { name: "status", label: "Status", type: "select", options: CLIENT_AGREEMENT_STATUSES, hint: "Defaults to Needed" },
              { name: "contact_id", label: "Contact", type: "select", options: contacts.map((c) => ({ value: c.id, label: c.name })) },
              { name: "fee_percent", label: "Fee %", maxLength: 6 },
              { name: "guarantee_days", label: "Guarantee (days)", maxLength: 3 },
              {
                name: "renews_annually",
                label: "Renews every year",
                type: "select",
                options: [
                  { value: "false", label: "No" },
                  { value: "true", label: "Yes" },
                ],
              },
              { name: "sent_on", label: "Sent on", type: "date" },
              { name: "signed_on", label: "Signed on", type: "date" },
              { name: "expires_on", label: "Expires on", type: "date" },
              { name: "notes", label: "Notes", type: "textarea", maxLength: 4000 },
            ]}
          />
        </div>
      </details>
    </section>
  );
}

export function SubmissionsPanel({
  candidateId,
  submissions,
  openJobs,
}: {
  candidateId: string;
  submissions: Submission[];
  openJobs: { id: string; title: string; company: string }[];
}) {
  const taken = new Set(submissions.map((s) => s.job_id));
  const choices = openJobs.filter((j) => !taken.has(j.id));
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold text-slate-900">Submitted to</h2>
      {submissions.length === 0 ? <p className="text-sm text-slate-600">Not submitted to any role yet.</p> : null}
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white shadow-sm">
        {submissions.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <div>
              <Link href={`/companies/${s.jobs?.company_id ?? ""}`} className="font-medium text-sky-900 hover:underline">
                {s.jobs?.title ?? "Role"}
              </Link>
              <p className="text-slate-600">
                {s.jobs?.companies?.name ?? ""}  |  Submitted {formatCentralDate(s.submitted_at)}
                {s.interview_at ? `  |  Interview ${formatCentralDate(s.interview_at)}` : ""}
              </p>
            </div>
            <span className="flex items-center gap-2">
              <StatusSelect label="Submission status" value={s.status} options={SUBMISSION_STATUSES} onSave={setSubmissionStatusAction.bind(null, s.id)} />
              {s.status !== "placed" ? (
                <RequestActionButton
                  requestId={s.id}
                  label="Remove"
                  confirmText="Remove this submission? The audit log keeps a record."
                  action={removeSubmissionAction}
                />
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {choices.length > 0 ? (
        <details className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <summary className="cursor-pointer text-sm font-semibold text-slate-800">Submit to a role</summary>
          <div className="mt-4">
            <FieldForm
              action={createSubmissionAction}
              hidden={{ candidate_id: candidateId }}
              submitLabel="Save submission"
              fields={[
                {
                  name: "job_id",
                  label: "Role",
                  type: "select",
                  required: true,
                  full: true,
                  options: choices.map((j) => ({ value: j.id, label: `${j.title} at ${j.company}` })),
                },
                { name: "status", label: "Status", type: "select", options: SUBMISSION_STATUSES, hint: "Defaults to Submitted" },
                { name: "interview_at", label: "Interview date", type: "date" },
                { name: "notes", label: "Notes", type: "textarea", maxLength: 4000 },
              ]}
            />
          </div>
        </details>
      ) : openJobs.length === 0 ? (
        <p className="text-xs text-slate-500">Add an open role on a client&apos;s company page to submit candidates to it.</p>
      ) : null}
    </section>
  );
}
