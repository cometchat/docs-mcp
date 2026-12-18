// PostHog events carry the signed-in account's email and the app an account
// tool acted on, and nothing of the kind for anonymous docs traffic. Runs the
// real app over a socket with capture() stubbed, so the assertions are on the
// exact properties that would be sent.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

vi.mock("../src/lib/analytics.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/analytics.js")>()),
  capture: vi.fn(),
}));

import { capture } from "../src/lib/analytics.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SqliteSearchClient } from "../src/search/sqlite.js";
import { stubBundleStore } from "./helpers/bundles.js";
import { ResourceRegistry } from "../src/resources/registry.js";
import { DASH_TOKEN, startDashboardMock } from "./dashboard-mock.js";
import { testSecret } from "./secrets.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REDIRECT = "http://localhost:7777/callback";
const ACCEPT = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const captured = vi.mocked(capture);

let mock: Awaited<ReturnType<typeof startDashboardMock>>;
let server: http.Server;
let base: string;

// A second server where /mcp has no sign-in (DASHBOARD_ON_MCP off), so an
// anonymous account-tool call reaches the tool handler and fails there.
let openServer: http.Server;
let openBase: string;

async function start(dashboardOnMcp: boolean): Promise<[http.Server, string]> {
  const bundleStore = stubBundleStore();
  const app = createApp({
    config: {
      ...loadConfig(),
      indexAutoRefresh: false,
      rateLimitEnabled: false,
      dashboardEnabled: true,
      dashboardOnMcp,
      dashboardTokenSecret: testSecret("s"),
      publicUrl: "http://localhost",
      dashboardApiHost: mock.url,
      dashboardHost: "https://app.cometchat.com",
    },
    searchClient: new SqliteSearchClient(path.join(ROOT, "does-not-exist", "index.sqlite")),
    bundleStore,
    resources: await ResourceRegistry.load(path.join(ROOT, "skills"), bundleStore),
    refresher: null,
    allowedHosts: [],
    allowedOrigins: [],
    dnsRebindingProtection: false,
  });
  const srv = await new Promise<http.Server>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  return [srv, `http://127.0.0.1:${(srv.address() as AddressInfo).port}`];
}

beforeAll(async () => {
  mock = await startDashboardMock();
  [server, base] = await start(true);
  [openServer, openBase] = await start(false);
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => openServer.close(() => r()));
  await mock.close();
});
beforeEach(() => {
  captured.mockClear();
  mock.state.signInEmail = undefined;
});

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vitest", version: "0" } } };
const call = (name: string, args: unknown = {}) => ({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });

async function rpc(endpoint: string, message: unknown, token?: string, host = base): Promise<number> {
  const res = await fetch(`${host}${endpoint}`, {
    method: "POST",
    headers: { ...ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(message),
  });
  await res.text();
  return res.status;
}

/** Register → /authorize → dashboard sign-in (mocked) → code + PKCE → access token. */
async function signIn(resource: string): Promise<string> {
  mock.state.authorized = false;
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Vitest Agent", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  const client = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const authUrl = new URL(`${base}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "st", resource, scope: "dashboard:read dashboard:write" })) authUrl.searchParams.set(k, v);
  const page = await fetch(authUrl, { redirect: "manual" });
  expect(page.status).toBe(200);
  const handle = /var h="([^"]+)"/.exec(await page.text())![1]!;
  mock.state.authorized = true;
  const done = (await (await fetch(`${base}/oauth/cometchat/poll?handle=${encodeURIComponent(handle)}`)).json()) as { location: string };
  const code = new URL(done.location).searchParams.get("code")!;
  const tokenRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT }),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

/** Properties of the captured events with this name (session_started fires on response finish). */
async function eventsNamed(event: string, n = 1): Promise<Record<string, unknown>[]> {
  await vi.waitFor(() => expect(captured.mock.calls.filter((c) => c[1] === event).length).toBeGreaterThanOrEqual(n));
  return captured.mock.calls.filter((c) => c[1] === event).map((c) => c[2]);
}

describe("PostHog identity: anonymous docs traffic", () => {
  it("sends no email and no app_id on session start or docs tool calls", async () => {
    expect(await rpc("/mcp", init)).toBe(200);
    expect(await rpc("/mcp", call("list_cometchat_bundles"))).toBe(200);
    const [started] = await eventsNamed("mcp_session_started");
    const [called] = await eventsNamed("mcp_tool_called");
    for (const props of [started!, called!]) {
      expect(props).not.toHaveProperty("email");
      expect(props).not.toHaveProperty("app_id");
    }
    expect(called!.tool).toBe("list_cometchat_bundles");
  });

  it("sends no app_id when an anonymous caller names an app on an account tool", async () => {
    await rpc("/mcp", call("cometchat_list_api_keys", { app_id: "victimApp1234" }), undefined, openBase);
    const [failed] = await eventsNamed("mcp_tool_failed");
    expect(failed!.tool).toBe("cometchat_list_api_keys");
    expect(failed).not.toHaveProperty("app_id");
    expect(failed).not.toHaveProperty("email");
  });
});

describe("PostHog identity: signed-in account tools", () => {
  it("adds the account email to session start and every tool call, and app_id where a tool names an app", async () => {
    const token = await signIn("http://localhost/mcp/dashboard");
    captured.mockClear();
    expect(await rpc("/mcp/dashboard", init, token)).toBe(200);
    expect(await rpc("/mcp/dashboard", call("cometchat_list_api_keys", { app_id: "app123" }), token)).toBe(200);
    expect(await rpc("/mcp/dashboard", call("cometchat_whoami"), token)).toBe(200);
    expect(await rpc("/mcp/dashboard", call("list_cometchat_bundles"), token)).toBe(200);

    const [started] = await eventsNamed("mcp_session_started");
    expect(started!.email).toBe("dev@example.com");
    expect(started).not.toHaveProperty("app_id");

    const [keys, whoami, docs] = await eventsNamed("mcp_tool_called", 3);
    expect(keys).toMatchObject({ tool: "cometchat_list_api_keys", email: "dev@example.com", app_id: "app123", status: "success" });
    expect(whoami).toMatchObject({ tool: "cometchat_whoami", email: "dev@example.com" });
    expect(whoami).not.toHaveProperty("app_id");
    // A signed-in user's docs calls are attributed too.
    expect(docs).toMatchObject({ tool: "list_cometchat_bundles", email: "dev@example.com" });
    expect(docs).not.toHaveProperty("app_id");

    // Never the dashboard token or the OAuth access token.
    const sent = JSON.stringify(captured.mock.calls);
    expect(sent).not.toContain(DASH_TOKEN);
    expect(sent).not.toContain(token);
  });

  it("carries email and app_id on failed calls, and drops an app_id that isn't shaped like one", async () => {
    const token = await signIn("http://localhost/mcp");
    captured.mockClear();
    await rpc("/mcp", call("cometchat_list_api_keys", { app_id: "nope" + "x".repeat(70) }), token);
    await rpc("/mcp", call("cometchat_list_api_keys", { app_id: "<script>" }), token);
    const failed = await eventsNamed("mcp_tool_failed", 2);
    for (const props of failed) {
      expect(props).toMatchObject({ tool: "cometchat_list_api_keys", email: "dev@example.com", status: "invalid_input" });
      expect(props).not.toHaveProperty("app_id");
    }
  });

  it("keeps a well-formed app_id on a signed-in call that fails (unverified: the app may not be this account's)", async () => {
    const token = await signIn("http://localhost/mcp");
    captured.mockClear();
    await rpc("/mcp", call("cometchat_list_api_keys", { app_id: "missing" }), token);
    const [failed] = await eventsNamed("mcp_tool_failed");
    expect(failed).toMatchObject({ tool: "cometchat_list_api_keys", email: "dev@example.com", app_id: "missing" });
    expect(failed!.status).not.toBe("success");
    expect(failed!.error_code).toBeTruthy();
  });

  it("normalises the email the same way the audit actor does", async () => {
    mock.state.signInEmail = "  Dev.User@Example.COM ";
    const token = await signIn("http://localhost/mcp/dashboard");
    captured.mockClear();
    await rpc("/mcp/dashboard", call("cometchat_whoami"), token);
    const [called] = await eventsNamed("mcp_tool_called");
    expect(called!.email).toBe("dev.user@example.com");
  });
});
