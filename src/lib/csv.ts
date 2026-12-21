import type { SupabaseClient } from "@supabase/supabase-js";
import { companyColumns, COMPANY_FIELD_NAMES, validateCompanyInput } from "@/lib/records";
import { CANDIDATE_FIELD_NAMES, validateCandidateInput } from "@/lib/candidates";
import { companyNameKey, normalizeDomain, normalizeEmail } from "@/lib/normalize";

// CSV for the Companies and Candidates screens: RFC 4180 parsing and writing,
// and an import that skips rows matching an existing record (same normalized
// company name or website domain, or same candidate email).

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

// Cells that start with = + - @ are prefixed with ' so a spreadsheet never runs them as formulas.
function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function toCsv(headers: readonly string[], rows: readonly Record<string, unknown>[]): string {
  return [headers.map(cell).join(","), ...rows.map((r) => headers.map((h) => cell(r[h])).join(","))].join("\r\n") + "\r\n";
}

export type ImportKind = "companies" | "candidates";
export type ImportSummary = {
  created: number;
  skipped: { row: number; reason: string }[];
  errors: { row: number; reason: string }[];
};

const HEADER_ALIASES: Record<string, string> = {
  company: "name",
  "company name": "name",
  "full name": "full_name",
  name_full: "full_name",
  "e-mail": "email",
  "email address": "email",
  "phone number": "phone",
  mobile: "phone",
  url: "website",
  domain: "website",
  city: "hq_city",
  state: "hq_state",
  "lead type": "lead_type",
  "contacted status": "contact_status",
  "last contacted": "last_contacted_at",
  rep: "owner",
  linkedin: "linkedin_url",
  title: "current_title",
  employer: "current_employer",
};

function columnName(header: string, kind: ImportKind, allowed: readonly string[]): string | null {
  const h = header.trim().toLowerCase();
  const direct = h.replace(/\s+/g, "_");
  if (allowed.includes(direct)) return direct;
  let alias = HEADER_ALIASES[h] ?? null;
  // "City"/"State" mean the candidate's own city/state on a candidate import.
  if (kind === "candidates" && (h === "city" || h === "state")) alias = h;
  if (kind === "companies" && h === "name") alias = "name";
  return alias && allowed.includes(alias) ? alias : null;
}

export async function importRows(
  db: SupabaseClient,
  ownerId: string,
  kind: ImportKind,
  rows: string[][],
): Promise<ImportSummary> {
  const allowed = kind === "companies" ? COMPANY_FIELD_NAMES : CANDIDATE_FIELD_NAMES;
  const map = rows[0].map((h) => columnName(h, kind, allowed));
  const summary: ImportSummary = { created: 0, skipped: [], errors: [] };
  const seen = new Set<string>();

  for (let i = 1; i < rows.length; i++) {
    const rowNumber = i + 1;
    const values: Record<string, string> = {};
    for (const n of allowed) values[n] = "";
    rows[i].forEach((v, idx) => {
      const col = map[idx];
      if (col) values[col] = v.trim();
    });

    if (kind === "companies") {
      const errors = validateCompanyInput(values);
      if (Object.keys(errors).length) {
        summary.errors.push({ row: rowNumber, reason: Object.values(errors).join(" ") });
        continue;
      }
      const nameKey = companyNameKey(values.name);
      const domain = normalizeDomain(values.website);
      const keys = [nameKey && `n:${nameKey}`, domain && `d:${domain}`].filter(Boolean) as string[];
      if (keys.some((k) => seen.has(k))) {
        summary.skipped.push({ row: rowNumber, reason: `${values.name} appears earlier in the file.` });
        continue;
      }
      keys.forEach((k) => seen.add(k));
      const filters = [nameKey ? `name_key.eq.${nameKey}` : "", domain ? `domain.eq.${domain}` : ""].filter(Boolean);
      const { data: existing } = await db.from("companies").select("id, name").is("archived_at", null).or(filters.join(",")).limit(1);
      if (existing && existing.length) {
        summary.skipped.push({ row: rowNumber, reason: `${values.name} matches existing company ${existing[0].name}.` });
        continue;
      }
      const { error } = await db.from("companies").insert({ ...companyColumns(values), created_by: ownerId });
      if (error) summary.errors.push({ row: rowNumber, reason: error.message });
      else summary.created += 1;
    } else {
      const result = validateCandidateInput(values);
      if (!result.ok) {
        summary.errors.push({ row: rowNumber, reason: Object.values(result.errors).join(" ") });
        continue;
      }
      const emailKey = normalizeEmail(result.data.email);
      if (emailKey) {
        if (seen.has(emailKey)) {
          summary.skipped.push({ row: rowNumber, reason: `${emailKey} appears earlier in the file.` });
          continue;
        }
        seen.add(emailKey);
        const { data: existing } = await db.from("candidates").select("id, full_name").eq("email_key", emailKey).is("archived_at", null).limit(1);
        if (existing && existing.length) {
          summary.skipped.push({ row: rowNumber, reason: `${emailKey} is already ${existing[0].full_name}.` });
          continue;
        }
      }
      const { error } = await db.from("candidates").insert({ ...result.data, created_by: ownerId });
      if (error) summary.errors.push({ row: rowNumber, reason: error.message });
      else summary.created += 1;
    }
  }
  return summary;
}
