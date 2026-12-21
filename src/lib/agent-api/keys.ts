import "server-only";
import { randomBytes } from "node:crypto";
import { sha256Hex } from "@/lib/crypto";
import { createAdminClient } from "@/lib/supabase/admin";

// Agent API keys look like "bpcrm_" + 43 base64url characters (256 bits).
// Only the SHA-256 hash is stored; the key itself is shown to Lee once.
export const KEY_PREFIX = "bpcrm_";
const KEY_SHAPE = /^bpcrm_[A-Za-z0-9_-]{43}$/;

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12), hash: sha256Hex(key) };
}

export function bearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match || !KEY_SHAPE.test(match[1])) return null;
  return match[1];
}

export const SCOPES = ["read", "write", "delete"] as const;
export type Scope = (typeof SCOPES)[number];
export function isScope(v: string): v is Scope {
  return (SCOPES as readonly string[]).includes(v);
}

// scopes and rateLimitPerMinute are optional so a database without migration
// 0005 still authenticates keys (as read and write, unlimited).
export type Agent = { keyId: string; name: string; actor: string; scopes?: Scope[]; rateLimitPerMinute?: number };

// The key could not be checked (database unreachable or server misconfigured).
// Distinct from a wrong key, so a server fault is never reported as "invalid API key".
export class KeyCheckError extends Error {
  name = "KeyCheckError";
}

// Errors from the HTTP layer can quote header values, which include the service key.
// Never let a key reach a log line.
export function redactSecrets(message: string): string {
  return message
    .replace(/sb_(secret|publishable)_[A-Za-z0-9_\-\s]*/g, "sb_$1_[redacted]")
    .replace(/eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g, "[redacted-jwt]")
    .replace(/bpcrm_[A-Za-z0-9_\-]+/g, "bpcrm_[redacted]");
}

// Returns the agent for a valid, unrevoked key, or null for a missing, malformed,
// unknown or revoked key. Throws KeyCheckError when the lookup itself fails.
export async function authenticateAgent(authorization: string | null): Promise<Agent | null> {
  const token = bearerToken(authorization);
  if (!token) return null;
  let result;
  try {
    result = await createAdminClient()
      .from("api_keys")
      .select("*")
      .eq("key_hash", sha256Hex(token))
      .maybeSingle();
  } catch (err) {
    throw new KeyCheckError(redactSecrets(err instanceof Error ? err.message : String(err)));
  }
  const { data, error } = result;
  if (error) throw new KeyCheckError(redactSecrets(error.message));
  if (!data || data.revoked_at) return null;
  const admin = createAdminClient();
  await admin.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  const slug = data.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
  const scopes = Array.isArray(data.scopes) ? (data.scopes as string[]).filter(isScope) : (["read", "write"] as Scope[]);
  return {
    keyId: data.id,
    name: data.name,
    actor: `agent:${slug}`,
    scopes,
    rateLimitPerMinute: typeof data.rate_limit_per_minute === "number" ? data.rate_limit_per_minute : undefined,
  };
}

// Counts this request against the key's per-minute limit. Fails open if the
// counter itself errors (for example before migration 0005), so a counter
// fault never locks the agents out; the fault is logged.
export async function checkRateLimit(agent: Agent): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  if (!agent.rateLimitPerMinute) return { allowed: true };
  const { data, error } = await createAdminClient().rpc("api_rate_hit", { p_key: agent.keyId, p_limit: agent.rateLimitPerMinute });
  if (error || !Array.isArray(data) || data.length === 0) {
    if (error) console.error("rate limit check failed:", redactSecrets(error.message));
    return { allowed: true };
  }
  const row = data[0] as { allowed: boolean; reset_at: string };
  if (row.allowed) return { allowed: true };
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((Date.parse(row.reset_at) - Date.now()) / 1000)) };
}
