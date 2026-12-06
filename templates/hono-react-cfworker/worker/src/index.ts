import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";

type Bindings = {
  ASSETS?: Fetcher;
  DB: D1Database;
  FILES: R2Bucket;
  APP_EVENTS: Queue;
  APP_ORIGIN?: string;
  RAFT_CLIENT_ID?: string;
  // Set via `wrangler secret put RAFT_CLIENT_SECRET` after registering the app
  // with Raft. Required only for the human Login-with-Raft code exchange; agent
  // Bearer verification works without it.
  RAFT_CLIENT_SECRET?: string;
  RAFT_ORIGIN?: string;
  RAFT_API_ORIGIN?: string;
};
type AppContext = Context<{ Bindings: Bindings }>;

// Session cookie carrying the Raft access token. Set at the Login-with-Raft /
// agent-login callback; the raft CLI's agent login stores and replays it.
const SESSION_COOKIE = "raft_session";
const LOGIN_PENDING_COOKIE = "raft_login_pending";
type Principal = {
  actor: string;
  displayName: string;
  principalType: "human" | "agent";
};

// Every JSON API route is declared with createRoute(), so its request is
// validated and documented from one definition. A failed validation returns
// this app's own error shape instead of the raw zod issue list.
const app = new OpenAPIHono<{ Bindings: Bindings }>({
  defaultHook: (result, c) => {
    if (!result.success) {
      const detail = result.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
        .join("; ");
      return c.json({ error: "INVALID_REQUEST", detail }, 400);
    }
  },
});

const ErrorResponse = z.object({ error: z.string() }).openapi("ErrorResponse");
const PendingAuthResponse = z
  .object({
    error: z.string(),
    next_step: z.string(),
  })
  .openapi("PendingAuthResponse");
const HealthResponse = z.object({ ok: z.boolean(), service: z.string() }).openapi("HealthResponse");
const EventInput = z
  .object({
    type: z.string().min(1).max(80),
    payload: z.record(z.string(), z.unknown()).default({}),
    store_file: z.boolean().default(false),
  })
  .openapi("EventInput");
const EventResponse = z
  .object({
    id: z.string(),
    queued: z.boolean(),
    r2_key: z.string().nullable(),
  })
  .openapi("EventResponse");
const MeResponse = z
  .object({
    ok: z.literal(true),
    account: z.object({
      display_name: z.string(),
      principal_type: z.enum(["human", "agent"]),
    }),
  })
  .openapi("MeResponse");

function originFromRequest(c: { req: { url: string }; env: Bindings }) {
  return c.env.APP_ORIGIN || new URL(c.req.url).origin;
}

function bearer(c: { req: { header(name: string): string | undefined } }) {
  const header = c.req.header("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
}

// A caller's token: Authorization: Bearer (agents/CLIs) or the session cookie
// set at the callback (browsers, and the raft CLI which replays a Set-Cookie).
function sessionToken(c: AppContext): string {
  return bearer(c) || getCookie(c, SESSION_COOKIE) || "";
}

// Verify a token against Raft's userinfo endpoint. Only tokens issued to THIS
// app count: any Raft App can obtain a token for the same human or agent, so a
// token whose userinfo `client_id` is another client's must not sign in here.
async function resolvePrincipal(token: string, env: Bindings): Promise<Principal | null> {
  if (!token || !env.RAFT_CLIENT_ID) return null;
  const apiOrigin = env.RAFT_API_ORIGIN || "https://api.raft.build";
  try {
    const res = await fetch(`${apiOrigin}/api/oauth/userinfo`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const info = (await res.json()) as {
      sub?: string;
      type?: string;
      client_id?: string;
      name?: string;
      preferred_username?: string;
      server_slug?: string;
      server_id?: string;
    };
    if (typeof info.sub !== "string" || !info.sub || typeof info.server_id !== "string" || !info.server_id) return null;
    if (info.client_id !== env.RAFT_CLIENT_ID) return null;
    if (info.type !== "human" && info.type !== "agent") return null;
    const handle = info.preferred_username || info.name || info.sub;
    const server = info.server_slug || info.server_id || "raft";
    return {
      actor: `raft:${handle}@${server}`,
      displayName: info.name || info.preferred_username || "Raft user",
      principalType: info.type === "agent" ? "agent" : "human",
    };
  } catch {
    return null;
  }
}

// Clear a session cookie whose token no longer verifies, so a stale/expired
// cookie can't wedge the app into a permanent 401.
function clearStaleSessionCookie(c: AppContext) {
  if (getCookie(c, SESSION_COOKIE)) deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

// Exchange a Login-with-Raft authorization code for an access token. Requires
// RAFT_CLIENT_SECRET (set after registering the app with Raft).
type Exchange =
  | { ok: true; access_token: string; expires_in?: number }
  | { ok: false; reason: "not_configured" }
  | { ok: false; reason: "code_rejected" | "upstream"; raftError?: string };

// Raft's token-endpoint error codes for a code that can never be exchanged
// again, so the caller should start a fresh login. A browser OIDC code answers
// 400 invalid_grant; an Agent Login request id answers 409
// request_already_consumed, or 400 authorization_code_expired /
// agent_request_expired. Every other error (unauthorized_client, an
// unsupported grant, ...) is a configuration or platform problem, not a stale
// code.
const SPENT_CODE_ERRORS = new Set([
  "invalid_grant",
  "authorization_code_expired",
  "agent_request_expired",
  "request_already_consumed",
]);

async function exchangeRaftCode(env: Bindings, code: string): Promise<Exchange> {
  if (!env.RAFT_CLIENT_SECRET) return { ok: false, reason: "not_configured" };
  const apiOrigin = env.RAFT_API_ORIGIN || "https://api.raft.build";
  const clientId = env.RAFT_CLIENT_ID || "app";
  const basic = btoa(`${clientId}:${env.RAFT_CLIENT_SECRET}`);
  const res = await fetch(`${apiOrigin}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Basic ${basic}` },
    body: JSON.stringify({ grant_type: "authorization_code", code }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const raftError = typeof body?.error === "string" ? body.error.slice(0, 100) : undefined;
    if (raftError && SPENT_CODE_ERRORS.has(raftError)) return { ok: false, reason: "code_rejected", raftError };
    return { ok: false, reason: "upstream", raftError };
  }
  const token = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!token.access_token) return { ok: false, reason: "upstream" };
  return { ok: true, access_token: token.access_token, expires_in: token.expires_in };
}

function authNotConfigured(c: AppContext) {
  return c.json({
    error: "Login with Raft is not configured yet.",
    next_step: "Register this app with Raft, then set RAFT_CLIENT_SECRET (`wrangler secret put RAFT_CLIENT_SECRET`) and RAFT_CLIENT_ID so the callback can exchange the code and verify tokens issued to this app.",
  }, 501);
}

function agentManifest(c: { req: { url: string }; env: Bindings }) {
  const origin = originFromRequest(c);
  return {
    schema: "raft-agent-manifest.v0",
    service: c.env.RAFT_CLIENT_ID || "__PACKAGE_NAME__",
    docs_url: `${origin}/docs/`,
    execution: {
      mode: "http_api",
      base_url: `${origin}/api`,
    },
    context_check: {
      url: `${origin}/api/auth/me`,
      method: "GET",
    },
  };
}

app.openapi(
  createRoute({
    method: "get",
    path: "/health",
    tags: ["System"],
    responses: {
      200: {
        description: "Health check.",
        content: { "application/json": { schema: HealthResponse } },
      },
    },
  }),
  (c) => c.json({ ok: true, service: "__PACKAGE_NAME__" }),
);

app.get("/.well-known/raft-agent-manifest.json", (c) => c.json(agentManifest(c)));

app.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/me",
    tags: ["Auth"],
    security: [{ bearerAuth: [] }],
    responses: {
      200: {
        description: "Current principal.",
        content: { "application/json": { schema: MeResponse } },
      },
      401: {
        description: "Missing Bearer token.",
        content: { "application/json": { schema: ErrorResponse } },
      },
      501: {
        description: "Generated app still needs real Raft session verification.",
        content: { "application/json": { schema: PendingAuthResponse } },
      },
    },
  }),
  async (c) => {
    const token = sessionToken(c);
    if (!token) {
      return c.json({ error: "missing bearer token; use Login with Raft or Raft Agent Login" }, 401);
    }
    const principal = await resolvePrincipal(token, c.env);
    if (!principal) {
      clearStaleSessionCookie(c);
      return c.json({ error: "invalid or unverifiable Raft token" }, 401);
    }
    return c.json({
      ok: true as const,
      account: {
        display_name: principal.displayName,
        principal_type: principal.principalType,
      },
    }, 200);
  },
);

function callbackUrl(c: AppContext) {
  return `${originFromRequest(c)}/login/raft/callback`;
}

app.get("/api/auth/login", (c) => {
  const raftOrigin = c.env.RAFT_ORIGIN || "https://app.raft.build";
  // Bind the browser's callback to this login, not just to the existence of
  // a pending cookie. Raft returns this value unchanged with the code.
  const state = crypto.randomUUID();
  setCookie(c, LOGIN_PENDING_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 600,
  });
  const setup = new URL("/login-with-raft/setup", raftOrigin);
  setup.searchParams.set("client_id", c.env.RAFT_CLIENT_ID || "__PACKAGE_NAME__");
  setup.searchParams.set("return_to", callbackUrl(c));
  setup.searchParams.set("scope", "openid profile");
  setup.searchParams.set("state", state);
  c.header("cache-control", "no-store");
  return c.redirect(setup.toString(), 302);
});

// Browser redirect target, not a programmatic API: its query is validated
// with zod like every other route, but it stays out of /openapi.json.
const loginCallbackRoute = createRoute({
  method: "get",
  path: "/login/raft/callback",
  hide: true,
  request: {
    query: z.object({
      code: z.string().min(1).max(2048),
      state: z.string().min(1).max(256).optional(),
    }),
  },
  responses: {
    200: { description: "Agent login session established." },
    302: { description: "Browser login complete; redirect to the app." },
    400: { description: "Invalid request or login state." },
    409: { description: "Login code expired or already used." },
    502: { description: "Raft could not confirm the login." },
    501: { description: "Login with Raft is not configured." },
  },
});

app.openapi(loginCallbackRoute, async (c) => {
  const { code, state: callbackState } = c.req.valid("query");
  const pendingBrowserState = getCookie(c, LOGIN_PENDING_COOKIE);
  const hadPendingBrowserLogin = Boolean(pendingBrowserState);
  deleteCookie(c, LOGIN_PENDING_COOKIE, { path: "/" });

  // Reject a missing, foreign, or altered state before sending the code to
  // Raft. A state without this browser's cookie is not an Agent handoff.
  if (hadPendingBrowserLogin ? callbackState !== pendingBrowserState : callbackState !== undefined) {
    return c.json({ error: "LOGIN_STATE_INVALID", hint: "Start login again from this app." }, 400);
  }

  // Requires RAFT_CLIENT_SECRET + a registered app.
  const token = await exchangeRaftCode(c.env, code);
  if (!token.ok) {
    if (token.reason === "not_configured") return authNotConfigured(c);
    if (token.reason === "code_rejected") {
      // 409 reads as "expired or already used" to `raft integration login`.
      return c.json({
        error: "CODE_EXPIRED_OR_USED",
        hint: "This login code expired or was already used; start the login again for a fresh one.",
      }, 409);
    }
    if (token.raftError) {
      return c.json({
        error: "TOKEN_EXCHANGE_REJECTED",
        raft_error: token.raftError,
        hint: "Raft refused the code exchange; check this app's registration, client credentials, and installation.",
      }, 502);
    }
    return c.json({ error: "RAFT_UNAVAILABLE", hint: "Could not confirm the identity with Raft; retry later." }, 502);
  }
  const principal = await resolvePrincipal(token.access_token, c.env);
  if (!principal) {
    return c.json({ error: "IDENTITY_UNVERIFIED", hint: "Could not verify the Raft identity after the exchange." }, 502);
  }
  // A callback without this browser's login-init state is accepted only for an
  // Agent (Raft's stateless Agent handoff). Never infer "agent" from missing
  // state: a human without state is refused, not signed in.
  if (!hadPendingBrowserLogin && principal.principalType !== "agent") {
    return c.json({
      error: "LOGIN_STATE_REQUIRED",
      hint: "Humans sign in from this app's login page; only Raft Agents may use a state-less callback.",
    }, 400);
  }

  // Session cookie carries the Raft access token; every request re-verifies it
  // via userinfo (stateless — no session table).
  const maxAge = token.expires_in && token.expires_in > 0 ? token.expires_in : 3600;
  setCookie(c, SESSION_COOKIE, token.access_token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge,
  });
  c.header("cache-control", "no-store");

  if (hadPendingBrowserLogin) {
    return c.redirect("/", 302);
  }
  // Agent login (raft integration login): the session is the cookie above,
  // which the Raft CLI replays to your actions. Never put tokens in the body.
  return c.json({
    ok: true,
    expires_in: maxAge,
    account: {
      display_name: principal.displayName,
      principal_type: principal.principalType,
    },
  });
});

app.openapi(
  createRoute({
    method: "get",
    path: "/api/hello",
    tags: ["Example"],
    responses: {
      200: {
        description: "Example API route.",
        content: {
          "application/json": {
            schema: z.object({ message: z.string() }).openapi("HelloResponse"),
          },
        },
      },
    },
  }),
  (c) => c.json({ message: "Hello from __APP_NAME__" }),
);

app.openapi(
  createRoute({
    method: "post",
    path: "/api/events",
    tags: ["Example"],
    security: [{ bearerAuth: [] }],
    request: {
      body: {
        content: {
          "application/json": {
            schema: EventInput,
          },
        },
      },
    },
    responses: {
      201: {
        description: "Example event persisted to D1, optionally copied to R2, and queued.",
        content: { "application/json": { schema: EventResponse } },
      },
      401: {
        description: "Missing Bearer token.",
        content: { "application/json": { schema: ErrorResponse } },
      },
      501: {
        description: "Generated app still needs real Raft session verification.",
        content: { "application/json": { schema: PendingAuthResponse } },
      },
    },
  }),
  async (c) => {
    const token = sessionToken(c);
    if (!token) {
      return c.json({ error: "missing bearer token; use Login with Raft or Raft Agent Login" }, 401);
    }
    const principal = await resolvePrincipal(token, c.env);
    if (!principal) {
      clearStaleSessionCookie(c);
      return c.json({ error: "invalid or unverifiable Raft token" }, 401);
    }

    const body = await c.req.json();
    const parsed = EventInput.parse(body);
    const id = crypto.randomUUID();
    const now = Date.now();
    const r2Key = parsed.store_file ? `events/${id}.json` : null;
    const payloadJson = JSON.stringify(parsed.payload);

    if (r2Key) {
      await c.env.FILES.put(r2Key, payloadJson, {
        httpMetadata: { contentType: "application/json" },
      });
    }

    await c.env.DB.prepare(
      `INSERT INTO app_events (id, type, actor, payload_json, r2_key, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
      .bind(id, parsed.type, principal.actor, payloadJson, r2Key, now)
      .run();

    await c.env.APP_EVENTS.send({
      id,
      type: parsed.type,
      r2_key: r2Key,
      created_at: now,
    });

    return c.json({ id, queued: true, r2_key: r2Key }, 201);
  },
);

app.doc("/openapi.json", {
  openapi: "3.1.0",
  info: {
    title: "__APP_NAME__ API",
    version: "0.1.0",
    description: "Generated API contract for a Raft-native Hono Worker app.",
  },
  servers: [{ url: "/", description: "Current origin" }],
});

app.get("/api-docs", (c) => c.html(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>__APP_NAME__ API Docs</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
    header { height: 56px; display: flex; align-items: center; padding: 0 18px; border-bottom: 1px solid #e2e8f0; }
    header a { color: #0f172a; font-weight: 700; text-decoration: none; }
    #app { min-height: calc(100vh - 57px); }
  </style>
</head>
<body>
  <header><a href="/">__APP_NAME__</a></header>
  <div id="app"></div>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.82.1/dist/browser/standalone.js" integrity="sha384-3llXraiLKrfG/eL4517CCzYH4wdaQ+bXhZeTcZKnEyJUu2vwIdsFBOVMa3m5lD4h" crossorigin="anonymous"></script>
  <script>
    Scalar.createApiReference("#app", {
      url: "/openapi.json",
      theme: "default"
    });
  </script>
</body>
</html>`));

app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
  type: "http",
  scheme: "bearer",
  description: "Bearer token from Raft Agent Login or a service-specific session.",
});

app.notFound((c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.json({ error: "not found" }, 404);
});

export default app;
