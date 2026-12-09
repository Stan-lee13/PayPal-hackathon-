/** Wraps a handler from lib/api/handlers.ts as a Next.js route: rate limit, same-origin check, session, JSON in and out. */
import { requestScope, requirePermission } from "../auth/context";
import { getDb } from "../db";
import { UserFacingError } from "../errors";
import { clientIp, json, sameOrigin } from "../http";
import { rateLimit } from "../security/rate-limit";
import { handlers, run } from "./handlers";
import { policyFor } from "./route-policy";

const MAX_BODY_BYTES = 128 * 1024;
type Opts = { limit?: [name: string, max: number, windowSec: number]; global?: [name: string, max: number, windowSec: number]; sameOrigin?: boolean; /** Refuse callers that are not a browser page of this site (no Origin header). Not authentication: it keeps scripts off the shared demo buttons. */ browserOnly?: boolean };

export function route(key: keyof typeof handlers & string, opts: Opts = {}) {
  const handler = handlers[key]!;
  const policy = policyFor(key);
  const hasBody = key.startsWith("POST");
  return async (req: Request, ctx: { params: Promise<Record<string, string>> }) => {
    try {
      if (opts.sameOrigin && !sameOrigin(req)) return json({ error: "Cross-origin request refused." }, 403);
      if (opts.browserOnly && !req.headers.get("origin")) return json({ error: "This demo button works from the site itself." }, 403);
      if (opts.limit && !(await rateLimit(getDb(), `${opts.limit[0]}:${clientIp(req)}`, opts.limit[1], opts.limit[2]))) return json({ error: "Too many requests; try again later." }, 429);
      if (opts.global && !(await rateLimit(getDb(), `${opts.global[0]}:global`, opts.global[1], opts.global[2]))) return json({ error: "Too many requests; try again later." }, 429);
    } catch (e) {
      console.error("[envelope] database unavailable", e);
      return json({ error: "The gateway's database is not reachable." }, 503);
    }
    // Who is asking, if anyone. This is a server-validated session row, never a header or a body field. No cookie
    // means no organization: the signed-agent paths keep working exactly as before, and the routes that serve an
    // organization's records refuse (401) because their policy says `session: "required"`.
    let scope: Awaited<ReturnType<typeof requestScope>> = null;
    try {
      scope = await requestScope(req);
      const requirement = policyFor(key);
      if (requirement?.session === "required") {
        if (!scope) return json({ error: "This reads one organization's records. Sign in to continue." }, 401);
        // The permission named in the table is enforced here, in one place, so a route cannot be added to the
        // table and quietly skip the check the table says it performs.
        if (requirement.permission) requirePermission(scope, requirement.permission);
      }
    } catch (e) {
      if (e instanceof UserFacingError) return json({ error: e.message }, e.status);
      console.error("[envelope] session lookup failed", e);
      return json({ error: "The gateway's database is not reachable." }, 503);
    }
    let body: unknown = undefined;
    let raw: string | undefined;
    if (hasBody) {
      // A signed envelope with a full chain is a few kilobytes. Nothing legitimate is close to this.
      if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ error: "Request too large." }, 413);
      try { const text = await req.text(); if (text.length > MAX_BODY_BYTES) return json({ error: "Request too large." }, 413); raw = text; body = text ? JSON.parse(text) : {}; } catch { return json({ error: "Send JSON." }, 400); }
    }
    // Signature headers from whichever rail is configured, plus the bearer token for schedulers. The rail
    // decides which of these it needs; the HTTP layer does not guess.
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { if (k.startsWith("paypal-") || k.startsWith("mock-") || k.startsWith("x-rail-") || k === "x-payment" || k === "authorization") headers[k] = v; });
    const out = await run(handler, { params: (await ctx.params) ?? {}, body, headers, raw, scope });
    return json(out.body, out.status);
  };
}
