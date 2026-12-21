// Normalization for duplicate checks. Pure module. Mirrors the SQL functions
// in 0005_delete_archive_recruiting.sql (normalize_email, normalize_domain,
// normalize_phone, company_name_key); tests/migration-0005.test.ts checks
// that the two agree.

export function normalizeEmail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = value.trim().toLowerCase();
  return s || null;
}

export function normalizeDomain(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  let s = value.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.replace(/^www\./, "");
  s = s.replace(/[/?#].*$/, "");
  s = s.replace(/:[0-9]+$/, "");
  s = s.replace(/\.+$/, "");
  return s || null;
}

// US numbers become 214-555-1212 (" x123" for an extension). Others are kept as typed.
export function normalizePhone(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  let main = value.trim();
  const extPattern = /(?:x|ext\.?|extension)\s*([0-9]{1,6})\s*$/i;
  const extMatch = extPattern.exec(main);
  const ext = extMatch ? extMatch[1] : null;
  if (ext) main = main.replace(/\s*(?:x|ext\.?|extension)\s*[0-9]{1,6}\s*$/i, "");
  let d = main.replace(/[^0-9]/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  else if (main.startsWith("+")) return value.trim();
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}${ext ? ` x${ext}` : ""}`;
  return value.trim();
}

const LEGAL_SUFFIX = / (llc|inc|incorporated|corp|corporation|co|company|ltd|limited|lp|llp|pllc|pc|plc)$/;

// "Hanover Signature Homes, LLC" and "Hanover Signature Homes" share a key.
export function companyNameKey(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  let s = value.toLowerCase().replaceAll("&", " and ");
  s = s.replace(/[^a-z0-9]+/g, " ").trim();
  s = s.replace(/^the /, "");
  for (;;) {
    const next = s.replace(LEGAL_SUFFIX, "");
    if (next === s) break;
    s = next;
  }
  s = s.replaceAll(" ", "");
  return s || null;
}
