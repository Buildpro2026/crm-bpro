import { describe, expect, it } from "vitest";
import { parseCsv, toCsv } from "@/lib/csv";
import {
  agreementIsCurrent,
  parseTimestamp,
  validateClientAgreementInput,
  validateJobInput,
  validateOutreachFields,
  validateSubmissionInput,
  COMPANY_LEAD_TYPES,
} from "@/lib/recruiting";
import { validateCandidateInput } from "@/lib/candidates";
import { companyColumns, validateCompanyInput } from "@/lib/records";

const CO = "11111111-1111-4111-8111-111111111111";

describe("CSV", () => {
  it("round-trips quotes, commas and line breaks", () => {
    const csv = toCsv(["name", "notes"], [{ name: 'Rogers-O"Brien', notes: "line one\nline, two" }]);
    expect(parseCsv(csv)).toEqual([
      ["name", "notes"],
      ['Rogers-O"Brien', "line one\nline, two"],
    ]);
  });

  it("neutralizes spreadsheet formulas on export", () => {
    expect(toCsv(["a"], [{ a: "=HYPERLINK(1)" }])).toBe("a\r\n'=HYPERLINK(1)\r\n");
  });

  it("skips blank lines and a byte-order mark", () => {
    expect(parseCsv("\uFEFFname\r\n\r\nAcme\r\n")).toEqual([["name"], ["Acme"]]);
  });
});

describe("recruiting fields", () => {
  it("defaults and validates outreach fields", () => {
    expect(validateOutreachFields({}, COMPANY_LEAD_TYPES).data).toEqual({
      lead_type: "client",
      contact_status: "not contacted",
      owner: null,
      last_contacted_at: null,
    });
    expect(validateOutreachFields({ contact_status: "maybe", last_contacted_at: "soon" }, COMPANY_LEAD_TYPES).errors).toHaveProperty(
      "contact_status",
    );
    expect(companyColumns({ name: "Acme", lead_type: "client", contact_status: "contacted", last_contacted_at: "2026-12-20" })).toMatchObject({
      contact_status: "contacted",
      last_contacted_at: "2026-12-20T18:00:00.000Z",
    });
    expect(validateCompanyInput({ name: "Acme", lead_type: "nope" })).toHaveProperty("lead_type");
  });

  it("reads dates as noon Central and rejects junk", () => {
    expect(parseTimestamp("2026-11-20")).toBe("2026-11-20T18:00:00.000Z");
    expect(parseTimestamp("2026-11-20T14:52:00-06:00")).toBe("2026-11-20T20:52:00.000Z");
    expect(parseTimestamp("")).toBeNull();
    expect(parseTimestamp("Nov 20")).toBe(false);
  });

  it("lets a candidate's agreement date be set, and leaves it alone when not sent", () => {
    const set = validateCandidateInput({ full_name: "Mia Moore", agreement_signed_at: "2026-11-20" });
    expect(set.ok && set.data.agreement_signed_at).toBe("2026-11-20T18:00:00.000Z");
    const untouched = validateCandidateInput({ full_name: "Mia Moore" });
    expect(untouched.ok && "agreement_signed_at" in untouched.data).toBe(false);
  });

  it("validates jobs, submissions and client agreements", () => {
    expect(validateJobInput({ company_id: CO, title: "PM", salary_min: "90000", salary_max: "80000" }).ok).toBe(false);
    expect(validateJobInput({ company_id: CO, title: "Senior PM", posting_url: "https://hwgc.com/jobs/1" }).ok).toBe(true);
    expect(validateSubmissionInput({ job_id: CO, candidate_id: "nope" }).ok).toBe(false);
    expect(validateClientAgreementInput({ company_id: CO, status: "signed" }).ok).toBe(false);
    const a = validateClientAgreementInput({
      company_id: CO,
      agreement_type: "annual hr agency agreement",
      status: "signed",
      signed_on: "2026-01-05",
      expires_on: "2026-12-31",
      renews_annually: "true",
    });
    expect(a.ok && a.data.renews_annually).toBe(true);
  });

  it("treats a signed agreement past its expiry as not current", () => {
    expect(agreementIsCurrent({ status: "signed", expires_on: "2026-12-31" }, "2026-12-20")).toBe(true);
    expect(agreementIsCurrent({ status: "signed", expires_on: "2025-12-31" }, "2026-12-20")).toBe(false);
    expect(agreementIsCurrent({ status: "sent", expires_on: null }, "2026-12-20")).toBe(false);
  });
});
