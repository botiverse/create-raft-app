import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const exec = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");
const token = "synthetic-session-token";
const env = {
  RAFT_CLIENT_ID: "fixture-app",
  RAFT_CLIENT_SECRET: "synthetic-test-secret",
  RAFT_API_ORIGIN: "https://raft.example.test",
};
let tempRoot;
let app;

// Exercise the generated Worker's actual Hono routes, not strings in its source.
// Only the remote identity provider is mocked; no live credentials or API calls.
before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "raft-auth-behavior-"));
  await exec(process.execPath, [
    path.join(repoRoot, "bin/create-raft-app.mjs"), "fixture-app",
    "--template", "hono-react-cfworker", "--yes", "--no-install",
  ], { cwd: tempRoot });
  const appRoot = path.join(tempRoot, "fixture-app");
  await exec("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: appRoot, maxBuffer: 4 * 1024 * 1024,
  });
  const ts = createRequire(path.join(appRoot, "package.json"))("typescript");
  const source = await readFile(path.join(appRoot, "worker/src/index.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const compiledPath = path.join(appRoot, "worker/src/auth-test.mjs");
  await writeFile(compiledPath, compiled.outputText);
  app = (await import(pathToFileURL(compiledPath).href)).default;
});

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

// Raft token-endpoint refusals, as packages/server/src/routes/oauth.ts sends them.
const raftTokenErrors = {
  // Browser OIDC code reused, expired, or not ours.
  oidcCodeSpent: { status: 400, body: { error: "invalid_grant", error_description: "The authorization code is invalid, expired, or has already been used" } },
  // Agent Login request id (what `raft integration login` hands the callback) reused.
  agentRequestConsumed: { status: 409, body: { error: "request_already_consumed", error_description: "This Login with Raft request is one-time and has already been exchanged. Discard it and obtain a fresh request before retrying.", next_action: "obtain_fresh_request" } },
  agentRequestExpired: { status: 400, body: { error: "agent_request_expired", error_description: "This Agent Login request has expired. Obtain a fresh request before retrying.", next_action: "obtain_fresh_request" } },
  authorizationCodeExpired: { status: 400, body: { error: "authorization_code_expired", error_description: "This Login with Raft authorization code has expired. Obtain a fresh human authorization before retrying.", next_action: "obtain_fresh_authorization" } },
  // Not a stale code: a misconfigured app must not be told to retry login.
  unauthorizedClient: { status: 400, body: { error: "unauthorized_client", error_description: "This App is token-only (its agent token type is JWT), so it can't exchange sign-in codes or agent login requests" } },
};

function identityProvider(t, { clientId = env.RAFT_CLIENT_ID, type = "agent", serverId = "fixture-server-id", tokenError } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === `${env.RAFT_API_ORIGIN}/api/oauth/token`) {
      return tokenError
        ? Response.json(tokenError.body, { status: tokenError.status })
        : Response.json({ access_token: token, expires_in: 3600 });
    }
    assert.equal(url, `${env.RAFT_API_ORIGIN}/api/oauth/userinfo`, "unexpected network request");
    return Response.json({ sub: "fixture-principal", type, client_id: clientId, name: "Fixture", server_id: serverId, server_slug: "fixture-server" });
  });
  return calls;
}

function sessionCookie(response) {
  // Rejected callbacks may clear the pending-login cookie. They must not mint
  // raft_session, which is the credential that grants application access.
  return response.headers.getSetCookie().find((value) => value.startsWith("raft_session="));
}

const callback = (headers, bindings = env) => app.request(
  "https://app.example.test/login/raft/callback?code=synthetic-code",
  { headers }, bindings,
);

test("another app's token cannot authenticate a bearer request", async (t) => {
  identityProvider(t, { clientId: "another-app" });
  const response = await app.request("https://app.example.test/api/auth/me", {
    headers: { authorization: `Bearer ${token}` },
  }, env);
  assert.equal(response.status, 401);
  assert.equal(sessionCookie(response), undefined);
});

test("an unknown principal type is refused", async (t) => {
  identityProvider(t, { type: "unknown" });
  const response = await app.request("https://app.example.test/api/auth/me", {
    headers: { authorization: `Bearer ${token}` },
  }, env);
  assert.equal(response.status, 401);
});

test("a token without a Server context is refused", async (t) => {
  identityProvider(t, { serverId: "" });
  const response = await app.request("https://app.example.test/api/auth/me", {
    headers: { authorization: `Bearer ${token}` },
  }, env);
  assert.equal(response.status, 401);
});

test("another app's token cannot establish a callback session", async (t) => {
  identityProvider(t, { clientId: "another-app" });
  const response = await callback();
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, "IDENTITY_UNVERIFIED");
  assert.equal(sessionCookie(response), undefined);
});

test("an unconfigured client ID cannot establish a session", async (t) => {
  identityProvider(t);
  const response = await callback(undefined, { ...env, RAFT_CLIENT_ID: undefined });
  assert.equal(response.status, 502);
  assert.equal(sessionCookie(response), undefined);
});

test("a human without pending browser login is rejected before session creation", async (t) => {
  identityProvider(t, { type: "human" });
  const response = await callback();
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "LOGIN_STATE_REQUIRED");
  assert.equal(sessionCookie(response), undefined);
});

test("an agent gets a scoped cookie and can use it, without a response-body token", async (t) => {
  identityProvider(t);
  const response = await callback();
  assert.equal(response.status, 200);
  const bodyText = await response.text();
  const body = JSON.parse(bodyText);
  assert.equal(body.ok, true);
  assert.equal(body.account.principal_type, "agent");
  assert.equal(Object.hasOwn(body, "access_token"), false);
  assert.equal(Object.hasOwn(body, "session_token"), false);
  assert.equal(bodyText.includes(token), false);
  const cookie = sessionCookie(response);
  assert.ok(cookie);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/i);
  assert.match(cookie, /; Secure/i);
  assert.match(cookie, /; SameSite=Lax/i);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const me = await app.request("https://app.example.test/api/auth/me", {
    headers: { cookie: cookie.split(";")[0] },
  }, env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).account.principal_type, "agent");
});

test("a same-app human with pending login still receives a browser session", async (t) => {
  identityProvider(t, { type: "human" });
  const login = await app.request("https://app.example.test/api/auth/login", {}, env);
  const state = new URL(login.headers.get("location")).searchParams.get("state");
  const pending = login.headers.getSetCookie().find((value) => value.startsWith("raft_login_pending="));
  assert.ok(state);
  assert.ok(pending);
  assert.equal(decodeURIComponent(pending.split(";")[0].split("=")[1]), state);
  const response = await app.request(
    `https://app.example.test/login/raft/callback?code=synthetic-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: pending.split(";")[0] } }, env,
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/");
  assert.ok(sessionCookie(response));
});

test("missing browser state or cookie never exchanges a code", async (t) => {
  const calls = identityProvider(t, { type: "human" });
  const noState = await callback({ cookie: "raft_login_pending=synthetic-pending" });
  assert.equal(noState.status, 400);
  assert.equal(sessionCookie(noState), undefined);
  const noCookie = await app.request(
    "https://app.example.test/login/raft/callback?code=synthetic-code&state=synthetic-state",
    {}, env,
  );
  assert.equal(noCookie.status, 400);
  assert.equal(sessionCookie(noCookie), undefined);
  assert.deepEqual(calls, []);
});

test("a browser callback with an unrelated state is rejected before code exchange", async (t) => {
  const calls = identityProvider(t, { type: "human" });
  const login = await app.request("https://app.example.test/api/auth/login", {}, env);
  const pending = login.headers.getSetCookie().find((value) => value.startsWith("raft_login_pending="));
  assert.ok(pending);
  const response = await app.request(
    "https://app.example.test/login/raft/callback?code=synthetic-code&state=attacker-state",
    { headers: { cookie: pending.split(";")[0] } }, env,
  );
  assert.equal(response.status, 400);
  assert.equal(sessionCookie(response), undefined);
  assert.deepEqual(calls, []);
});

for (const name of ["oidcCodeSpent", "agentRequestConsumed", "agentRequestExpired", "authorizationCodeExpired"]) {
  test(`a spent code (${raftTokenErrors[name].body.error}) returns 409 without a session or identity lookup`, async (t) => {
    const calls = identityProvider(t, { tokenError: raftTokenErrors[name] });
    const response = await callback();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "CODE_EXPIRED_OR_USED");
    assert.equal(sessionCookie(response), undefined);
    assert.deepEqual(calls, [`${env.RAFT_API_ORIGIN}/api/oauth/token`]);
  });
}

test("any other token refusal is a 502 that carries Raft's error code", async (t) => {
  const calls = identityProvider(t, { tokenError: raftTokenErrors.unauthorizedClient });
  const response = await callback();
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error, "TOKEN_EXCHANGE_REJECTED");
  assert.equal(body.raft_error, "unauthorized_client");
  assert.equal(sessionCookie(response), undefined);
  assert.deepEqual(calls, [`${env.RAFT_API_ORIGIN}/api/oauth/token`]);
});

test("a callback without a code is rejected by validation before any network call", async (t) => {
  const calls = identityProvider(t);
  const response = await app.request("https://app.example.test/login/raft/callback", {}, env);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, "INVALID_REQUEST");
  assert.match(body.detail, /^code: /);
  assert.equal(calls.length, 0);
  assert.equal(sessionCookie(response), undefined);
});

test("invalid JSON API input returns the app's error shape", async () => {
  const response = await app.request("https://app.example.test/api/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }, env);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, "INVALID_REQUEST");
  assert.match(body.detail, /^type: /);
});

test("the browser login callback stays out of the OpenAPI document", async () => {
  const response = await app.request("https://app.example.test/openapi.json", {}, env);
  const doc = await response.json();
  assert.equal(doc.paths["/login/raft/callback"], undefined);
  assert.ok(doc.paths["/api/events"]);
});
