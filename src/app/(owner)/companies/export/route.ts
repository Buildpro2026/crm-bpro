import { NextResponse } from "next/server";
import { getOwnerContext } from "@/lib/owner";
import { toCsv } from "@/lib/csv";

export const dynamic = "force-dynamic";

const HEADERS = [
  "id", "name", "status", "lead_type", "contact_status", "last_contacted_at", "owner", "industry", "phone", "website",
  "hq_city", "hq_state", "source", "notes", "archived_at", "created_at", "updated_at",
] as const;

// Every company, archived ones included (archived_at is filled for those).
export async function GET() {
  const owner = await getOwnerContext();
  if (!owner) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { data, error } = await owner.supabase.from("companies").select(HEADERS.join(", ")).order("name").limit(10000);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  return new NextResponse(toCsv(HEADERS, (data ?? []) as unknown as Record<string, unknown>[]), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="buildpro-companies-${day}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
