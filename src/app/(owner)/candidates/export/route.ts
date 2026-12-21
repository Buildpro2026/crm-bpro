import { NextResponse } from "next/server";
import { getOwnerContext } from "@/lib/owner";
import { toCsv } from "@/lib/csv";

export const dynamic = "force-dynamic";

const HEADERS = [
  "id", "full_name", "status", "email", "phone", "city", "state", "current_title", "current_employer", "desired_title",
  "desired_salary", "linkedin_url", "source", "contact_status", "last_contacted_at", "owner", "agreement_signed_at",
  "archived_at", "created_at", "updated_at",
] as const;

// Every candidate, archived ones included (archived_at is filled for those).
export async function GET() {
  const owner = await getOwnerContext();
  if (!owner) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { data, error } = await owner.supabase.from("candidates").select(HEADERS.join(", ")).order("full_name").limit(10000);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  return new NextResponse(toCsv(HEADERS, (data ?? []) as unknown as Record<string, unknown>[]), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="buildpro-candidates-${day}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
