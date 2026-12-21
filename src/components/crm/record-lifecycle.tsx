"use client";

import { useState, useTransition, useActionState } from "react";
import { useRouter } from "next/navigation";
import {
  archiveRecordAction,
  bulkArchiveAction,
  deleteRecordAction,
  importCsvAction,
  mergeRecordAction,
  type ActionResult,
} from "@/app/(owner)/record-actions";

const btn = "rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-60";
const neutral = `${btn} border-slate-300 bg-white text-slate-800 hover:bg-slate-100`;
const danger = `${btn} border-red-300 bg-white text-red-800 hover:bg-red-50`;

function useRun() {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const run = (fn: () => Promise<ActionResult>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setMessage(r.ok ? { ok: true, text: r.message ?? "Done." } : { ok: false, text: r.error });
      if (r.ok) after?.();
    });
  return { pending, message, run };
}

function Message({ m }: { m: { ok: boolean; text: string } | null }) {
  if (!m) return null;
  return (
    <span role="status" className={`text-xs ${m.ok ? "text-emerald-700" : "text-red-700"}`}>
      {m.text}
    </span>
  );
}

// Archive (reversible) and delete (permanent, typed confirmation) for one record.
export function RecordLifecycle({
  kind,
  id,
  name,
  archived,
  afterDeleteHref,
}: {
  kind: "company" | "contact" | "candidate" | "deal" | "job";
  id: string;
  name: string;
  archived: boolean;
  afterDeleteHref: string;
}) {
  const router = useRouter();
  const { pending, message, run } = useRun();
  const what =
    kind === "company"
      ? "this company, its contacts, deals, jobs, notes and tasks, and its unsigned agreement links and uploaded files"
      : kind === "candidate"
        ? "this candidate, their notes, tasks, job submissions, unsigned agreement links and uploaded files"
        : kind === "contact"
          ? "this contact (notes and deals that mention them stay, without the link)"
          : kind === "deal"
            ? "this deal (its notes and tasks stay on the company)"
            : "this job and its submissions";

  return (
    <div className="flex flex-wrap items-center gap-2">
      {archived ? (
        <button type="button" disabled={pending} className={neutral} onClick={() => run(() => archiveRecordAction(kind, id, false), () => router.refresh())}>
          Restore
        </button>
      ) : (
        <button
          type="button"
          disabled={pending}
          className={neutral}
          onClick={() => {
            if (!window.confirm(`Archive ${name}? It leaves the lists and searches but nothing is lost. You can restore it later.`)) return;
            run(() => archiveRecordAction(kind, id, true), () => router.refresh());
          }}
        >
          Archive
        </button>
      )}
      <button
        type="button"
        disabled={pending}
        className={danger}
        onClick={() => {
          const typed = window.prompt(
            `Permanently delete ${what}?\n\nThis cannot be undone. The audit log keeps a record of what was deleted. ` +
              `Records with signed agreements, generated documents or placements cannot be deleted; archive those instead.\n\nType DELETE to confirm.`,
          );
          if (typed?.trim() !== "DELETE") return;
          run(() => deleteRecordAction(kind, id), () => router.push(afterDeleteHref));
        }}
      >
        Delete
      </button>
      {pending ? <span className="text-xs text-slate-500">Working...</span> : <Message m={message} />}
    </div>
  );
}

// "Merge a duplicate into this record": everything on the duplicate moves here, then the duplicate is removed.
export function MergeInto({
  kind,
  keepId,
  keepName,
  options,
}: {
  kind: "company" | "candidate";
  keepId: string;
  keepName: string;
  options: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [mergeId, setMergeId] = useState("");
  const { pending, message, run } = useRun();
  if (options.length === 0) return null;
  return (
    <details className="rounded-md border border-slate-200 bg-white px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium text-slate-800">Merge a duplicate into {keepName}</summary>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label htmlFor={`merge-${keepId}`} className="sr-only">
          Duplicate to merge
        </label>
        <select
          id={`merge-${keepId}`}
          value={mergeId}
          onChange={(e) => setMergeId(e.target.value)}
          className="max-w-md rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
        >
          <option value="">Choose the duplicate</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!mergeId || pending}
          className={neutral}
          onClick={() => {
            const label = options.find((o) => o.id === mergeId)?.label ?? "the duplicate";
            if (!window.confirm(`Move everything from ${label} onto ${keepName}, fill ${keepName}'s blank fields from it, then delete ${label}?`)) return;
            run(() => mergeRecordAction(kind, keepId, mergeId), () => {
              setMergeId("");
              router.refresh();
            });
          }}
        >
          Merge
        </button>
        <Message m={message} />
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Notes, contacts, deals, jobs, files and agreements move to this record. The audit log keeps the duplicate&apos;s history.
      </p>
    </details>
  );
}

// Toolbar for list pages. Rows carry <input type="checkbox" name="bulk-id" value={id}>.
export function BulkBar({ kind, showingArchived }: { kind: "company" | "candidate"; showingArchived: boolean }) {
  const router = useRouter();
  const { pending, message, run } = useRun();
  const selected = () =>
    Array.from(document.querySelectorAll<HTMLInputElement>('input[name="bulk-id"]:checked')).map((el) => el.value);
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <button
        type="button"
        className={neutral}
        onClick={() => {
          const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="bulk-id"]'));
          const all = boxes.every((b) => b.checked);
          boxes.forEach((b) => (b.checked = !all));
        }}
      >
        Select all
      </button>
      <button
        type="button"
        disabled={pending}
        className={neutral}
        onClick={() => {
          const ids = selected();
          if (ids.length === 0) return window.alert("Tick the rows first.");
          const verb = showingArchived ? "Restore" : "Archive";
          if (!window.confirm(`${verb} ${ids.length} selected?`)) return;
          run(() => bulkArchiveAction(kind, ids, !showingArchived), () => router.refresh());
        }}
      >
        {showingArchived ? "Restore selected" : "Archive selected"}
      </button>
      {pending ? <span className="text-xs text-slate-500">Working...</span> : <Message m={message} />}
    </div>
  );
}

export function CsvImport({ kind }: { kind: "companies" | "candidates" }) {
  const [state, action, pending] = useActionState(importCsvAction, undefined);
  const columns =
    kind === "companies"
      ? "name (required), status, industry, phone, website, hq_city, hq_state, source, lead_type, contact_status, last_contacted_at, owner, notes"
      : "full_name (required), email, phone, city, state, current_title, current_employer, desired_title, desired_salary, linkedin_url, source, status, contact_status, owner, background";
  return (
    <details className="rounded-md border border-slate-200 bg-white px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium text-slate-800">Import from CSV</summary>
      <form action={action} className="mt-3 space-y-2">
        <input type="hidden" name="kind" value={kind} />
        <p className="text-xs text-slate-600">Columns: {columns}. Rows matching an existing record are skipped, not duplicated.</p>
        <input type="file" name="file" accept=".csv,text/csv" className="block text-sm" />
        <button type="submit" disabled={pending} className={neutral}>
          {pending ? "Importing..." : "Import"}
        </button>
      </form>
      {state?.error ? <p className="mt-2 text-red-700">{state.error}</p> : null}
      {state?.summary ? (
        <div className="mt-2 space-y-1 text-slate-700">
          <p>
            Created {state.summary.created}. Skipped {state.summary.skipped.length}. Errors {state.summary.errors.length}.
          </p>
          <ul className="max-h-40 list-disc overflow-auto pl-5 text-xs text-slate-600">
            {[...state.summary.skipped, ...state.summary.errors].map((r) => (
              <li key={`${r.row}-${r.reason}`}>
                Row {r.row}: {r.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </details>
  );
}

// A select that saves on change, for job, submission and agreement statuses.
export function StatusSelect({
  value,
  options,
  onSave,
  label,
}: {
  value: string;
  options: readonly { value: string; label: string }[];
  onSave: (value: string) => Promise<ActionResult>;
  label: string;
}) {
  const router = useRouter();
  const { pending, message, run } = useRun();
  return (
    <span className="inline-flex items-center gap-2">
      <select
        aria-label={label}
        defaultValue={value}
        disabled={pending}
        onChange={(e) => {
          const v = e.target.value;
          run(() => onSave(v), () => router.refresh());
        }}
        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {message && !message.ok ? <Message m={message} /> : null}
    </span>
  );
}
