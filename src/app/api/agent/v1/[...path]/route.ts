import { NextResponse, type NextRequest } from "next/server";
import { authenticateAgent, checkRateLimit, KeyCheckError, redactSecrets } from "@/lib/agent-api/keys";
import { routeAgentRequest } from "@/lib/agent-api/handlers";
import { createAdminClient } from "@/lib/supabase/admin";

// Agent API for BuildPro's own agents (Chad, Muse). Every request needs
// "Authorization: Bearer bpcrm_..." from the owner's API keys page. Requests
// run with the service role after the key is checked, and every write is
// recorded in the audit log as "agent:<key name>". See docs/AGENT_API.md.

export const dynamic = "force-dynamic";

async function handle(request: NextRequest, params: Promise<{ path: string[] }>): Promise<NextResponse> {
  let agent;
  try {
    agent = await authenticateAgent(request.headers.get("authorization"));
  } catch (err) {
    // Details stay in the server log; the caller learns only that the server, not its key, failed.
    console.error("agent key check failed:", err instanceof KeyCheckError ? err.message : redactSecrets(String(err)));
    return NextResponse.json({ error: "Key check failed on the server. The key was not judged." }, { status: 503 });
  }
  if (!agent) return NextResponse.json({ error: "Missing or invalid API key." }, { status: 401 });

  const limit = await checkRateLimit(agent);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: `Rate limit reached (${agent.rateLimitPerMinute} requests a minute for this key). Retry after ${limit.retryAfter} seconds.` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfter) } },
    );
  }

  let body: Record<string, unknown> = {};
  if (request.method === "POST" || request.method === "PATCH") {
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Send a JSON object body." }, { status: 400 });
    }
  }

  try {
    const { path } = await params;
    const result = await routeAgentRequest(request.method, path, {
      db: createAdminClient(),
      agent,
      query: request.nextUrl.searchParams,
      body,
    });
    return NextResponse.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error(err);
    return NextResponse.json({ error: "Server error." }, { status: 500 });
  }
}

type Params = { params: Promise<{ path: string[] }> };
export const GET = (r: NextRequest, { params }: Params) => handle(r, params);
export const POST = (r: NextRequest, { params }: Params) => handle(r, params);
export const PATCH = (r: NextRequest, { params }: Params) => handle(r, params);
export const DELETE = (r: NextRequest, { params }: Params) => handle(r, params);
