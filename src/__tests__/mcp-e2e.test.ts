/**
 * Drives the hosted MCP server the way Claude / Cursor do: a real
 * `@modelcontextprotocol/sdk` client over Streamable HTTP against `createApp()`
 * listening on an ephemeral port. The only thing faked is the OpenMail API
 * (`helpers/fake-openmail-api.ts`), which is the server's one outbound network
 * dependency. Auth, session parsing, tool filtering, inbox locking, and the
 * tool handlers themselves all run for real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ALL_TOOLS } from "../session.js";
import {
  startFakeOpenMailApi,
  type FakeDomain,
  type FakeOpenMailApi,
  type FakeState,
} from "./helpers/fake-openmail-api.js";

const MCP_SECRET = "test-mcp-secret-at-least-32-chars-long!!";
const MCP_RESOURCE = "https://mcp.openmail.sh";

let ACCOUNT_KEY = "om_account_key";
let INBOX_A_KEY = "om_inbox_a_key";
let testSequence = 0;

let api: FakeOpenMailApi;
let mcpServer: http.Server;
let mcpBase: string;

function domainRows(count: number): FakeDomain[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `dom-${index + 1}`,
    domain: `mail-${index + 1}.example.com`,
    status: "verified",
    podId: null,
  }));
}

/** Two inboxes, threads in each, one attachment — enough to prove isolation. */
function seed(): FakeState {
  return {
    tokens: {
      [ACCOUNT_KEY]: { customerId: "cust-1", plan: "developer", apiKeyScope: "account", mcpScopes: null },
      [INBOX_A_KEY]: {
        customerId: "cust-1",
        plan: "developer",
        apiKeyScope: { podId: "pod-1", inboxId: "inbox-a" },
        mcpScopes: null,
      },
    },
    inboxes: [
      { id: "inbox-a", address: "a@omail.sh", displayName: "A", podId: "pod-1" },
      { id: "inbox-b", address: "b@omail.sh", displayName: "B" },
    ],
    threads: {
      "thread-a1": {
        id: "thread-a1",
        inboxId: "inbox-a",
        subject: "Invoice question",
        isRead: false,
        lastMessageAt: "2026-09-10T10:00:00Z",
        messages: [
          { id: "msg-a1", direction: "inbound", fromAddr: "human@example.com", bodyText: "Where is my invoice?", autoReplyable: true, attachments: [{ filename: "invoice.pdf" }] },
        ],
      },
      "thread-a2": {
        id: "thread-a2",
        inboxId: "inbox-a",
        subject: "Weekly newsletter",
        isRead: false,
        lastMessageAt: "2026-09-10T09:00:00Z",
        messages: [
          { id: "msg-a2", direction: "inbound", fromAddr: "news@marketing.example", bodyText: "Deals!", autoReplyable: false },
        ],
      },
      "thread-b1": {
        id: "thread-b1",
        inboxId: "inbox-b",
        subject: "Other inbox thread",
        isRead: false,
        lastMessageAt: "2026-09-10T08:00:00Z",
        messages: [
          { id: "msg-b1", direction: "inbound", fromAddr: "someone@example.com", bodyText: "Hello B", autoReplyable: true },
        ],
      },
    },
    attachments: {
      "msg-a1/invoice.pdf": { inboxId: "inbox-a", text: "Invoice #42 total 100 EUR" },
      "msg-b1/other.pdf": { inboxId: "inbox-b", text: "Secret from inbox B" },
    },
  };
}

beforeAll(async () => {
  api = await startFakeOpenMailApi(seed());
  // `index.ts` reads OPENMAIL_API_URL at import time, so env goes first and the
  // app is imported dynamically. The same URL doubles as the JWT issuer.
  process.env.OPENMAIL_API_URL = api.url;
  process.env.MCP_JWT_SECRET = MCP_SECRET;
  process.env.MCP_RESOURCE_URL = MCP_RESOURCE;
  const { createApp } = await import("../index.js");
  const app = createApp();
  mcpServer = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  mcpBase = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  await api.close();
});

beforeEach(() => {
  // Each test is a separate account session, including its rate-limit budget.
  ACCOUNT_KEY = `om_account_key_${++testSequence}`;
  INBOX_A_KEY = `om_inbox_a_key_${testSequence}`;
  api.reset(seed());
});

const openClients: Client[] = [];
afterEach(async () => {
  await Promise.all(openClients.splice(0).map((c) => c.close().catch(() => {})));
});

async function connect(path: string, token?: string, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const transport = new StreamableHTTPClientTransport(new URL(mcpBase + path), {
    requestInit: { headers },
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  const { tools } = await client.listTools();
  return tools.map((t) => t.name).sort();
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return { isError: Boolean(result.isError), text: content.map((c) => c.text ?? "").join("\n") };
}

async function mcpJwt(scope: string, overrides: { aud?: string; secret?: string } = {}) {
  return new SignJWT({ token_use: "mcp_at", grant_id: "grant-1", customer_id: "cust-1", scope })
    .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
    .setIssuer(api.url)
    .setAudience(overrides.aud ?? MCP_RESOURCE)
    .setSubject("cust-1")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(overrides.secret ?? MCP_SECRET));
}

/** A JWT the API still recognises (the grant behind it has not been revoked). */
async function oauthToken(scope: string) {
  const token = await mcpJwt(scope);
  api.state.tokens[token] = {
    customerId: "cust-1",
    plan: "developer",
    apiKeyScope: "account",
    mcpScopes: scope.split(" "),
  };
  return token;
}

const sorted = (names: readonly string[]) => [...names].sort();
const without = (names: readonly string[], ...drop: string[]) => sorted(names.filter((n) => !drop.includes(n)));

const MAILBOX_WRITES = ["create_folder", "rename_folder", "delete_folder", "move_message", "restore_message", "reschedule_scheduled_send", "cancel_scheduled_send"];
const WRITE_TOOLS = [...MAILBOX_WRITES, "setup_agent_email", "delete_draft", "create_draft", "edit_draft", "send_draft", "send_email", "reply_to_thread", "forward_message", "mark_thread_read", "create_inbox", "mint_inbox_key", "set_inbox_key_mail_access", "add_domain", "verify_domain", "update_inbox", "delete_thread", "delete_message"];
/** The API refuses these to every OAuth token, so OAuth sessions never list them. */
const API_KEY_ONLY = ["update_inbox", "delete_thread", "delete_message"];

// ---------------------------------------------------------------------------
// Tool surface per endpoint / credential
// ---------------------------------------------------------------------------

describe("tools/list", () => {
  it("a missing credential at /mcp is a 401 with WWW-Authenticate so clients start OAuth", async () => {
    const res = await fetch(`${mcpBase}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    await expect(connect("/mcp")).rejects.toMatchObject({ code: 401 });
    expect(api.requests).toHaveLength(0);
  });

  it("unauthenticated sessions at /mcp/public see only the docs tools", async () => {
    const client = await connect("/mcp/public");
    expect(await toolNames(client)).toEqual(["get_docs", "search_docs"]);
    expect(api.requests).toHaveLength(0);
  });

  it("an account-wide om_ key at /mcp sees every tool", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    expect(await toolNames(client)).toEqual(sorted(ALL_TOOLS));
  });

  it("/mcp/readonly and /mcp?readonly=true hide every write tool and agree with each other", async () => {
    const viaPath = await toolNames(await connect("/mcp/readonly", ACCOUNT_KEY));
    const viaQuery = await toolNames(await connect("/mcp?readonly=true", ACCOUNT_KEY));
    expect(viaPath).toEqual(without(ALL_TOOLS, ...WRITE_TOOLS));
    expect(viaQuery).toEqual(viaPath);
  });

  it("/mcp/inbox/{id} drops list_inboxes, setup_agent_email, and create_inbox", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    expect(await toolNames(client)).toEqual(
      without(ALL_TOOLS, "list_inboxes", "setup_agent_email", "create_inbox"),
    );
  });

  it("?toolsets=docs and the X-MCP-Toolsets header select the same subset", async () => {
    const viaQuery = await toolNames(await connect("/mcp?toolsets=docs", ACCOUNT_KEY));
    const viaHeader = await toolNames(await connect("/mcp", ACCOUNT_KEY, { "X-MCP-Toolsets": "docs" }));
    expect(viaQuery).toEqual(
      sorted(["search_docs", "get_docs", "auth_me", "send_mcp_feedback", "setup_agent_email", "create_inbox", "mint_inbox_key"]),
    );
    expect(viaHeader).toEqual(viaQuery);
  });

  it("an inbox-scoped om_ key cannot see setup, listing, or domain tools", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    expect(await toolNames(client)).toEqual(
      sorted([
        "search_docs", "get_docs", "auth_me", "send_mcp_feedback",
        "create_folder", "rename_folder", "delete_folder", "move_message",
        "list_scheduled_sends", "reschedule_scheduled_send", "cancel_scheduled_send",
        "get_inbox", "get_mail_client_settings", "list_folders", "list_folder_messages", "list_unread_threads", "read_thread", "get_attachment", "get_attachment_text", "search_mail",
        "list_drafts", "get_draft", "delete_draft", "create_draft", "edit_draft", "send_draft",
        "mark_thread_read", "send_email", "reply_to_thread", "forward_message",
      ]),
    );
  });

  it("a read-only OAuth token keeps mark_thread_read but loses send, setup, and domain writes", async () => {
    const client = await connect("/mcp", await oauthToken("read"));
    expect(await toolNames(client)).toEqual(
      without(ALL_TOOLS, ...MAILBOX_WRITES, "setup_agent_email", "delete_draft", "create_draft", "edit_draft", "send_draft", "send_email", "reply_to_thread", "forward_message", "create_inbox", "mint_inbox_key", "set_inbox_key_mail_access", "add_domain", "verify_domain", ...API_KEY_ONLY),
    );
  });

  it("an OAuth token with every scope matches the account-wide key, minus API-key-only tools", async () => {
    const client = await connect("/mcp", await oauthToken("read setup send domains folders"));
    expect(await toolNames(client)).toEqual(without(ALL_TOOLS, ...API_KEY_ONLY));
  });
});

// ---------------------------------------------------------------------------
// Permission guidance and stale tool calls
// ---------------------------------------------------------------------------

describe("setup permission guidance", () => {
  const setupCalls = [
    { name: "setup_agent_email", arguments: { execute: true, mailboxName: "blocked" } },
    { name: "create_inbox", arguments: { mailboxName: "blocked" } },
    { name: "mint_inbox_key", arguments: { inbox_id: "inbox-a" } },
    { name: "set_inbox_key_mail_access", arguments: { inbox_id: "inbox-a", key_id: "key-a", enabled: true } },
  ];

  it("explains missing setup consent for unadvertised setup calls without contacting inbox APIs", async () => {
    const client = await connect("/mcp", await oauthToken("domains read send"));
    const names = await toolNames(client);
    const instructions = client.getInstructions();
    expect(instructions).toContain("Set up inboxes");
    expect(instructions).toMatch(/reconnect/i);
    expect(instructions).not.toContain("No inbox yet: setup_agent_email");

    for (const tool of setupCalls) {
      expect(names).not.toContain(tool.name);
      const result = await call(client, tool.name, tool.arguments);
      expect(result.isError, tool.name).toBe(true);
      expect(result.text).toMatch(/setup/i);
      expect(result.text).toContain("Set up inboxes");
      expect(result.text).toMatch(/reconnect/i);
      expect(result.text).toMatch(/refresh.*tool/i);
      expect(result.text).not.toContain("not found");
    }
    expect(api.requests.every((request) => request.method === "GET" && request.path === "/v1/me")).toBe(true);
    expect(api.state.inboxes).toHaveLength(2);
  });

  it("keeps the plan-then-execute guidance when setup permission is granted", async () => {
    const client = await connect("/mcp", await oauthToken("read setup send domains folders"));
    expect(client.getInstructions()).toContain("setup_agent_email");
    expect(client.getInstructions()).toContain("execute=true");
    expect(client.getInstructions()).not.toContain("Set up inboxes");
  });

  it.each([
    { label: "read-only endpoint", path: "/mcp/readonly", token: () => ACCOUNT_KEY, reason: /read.only/i, hidden: setupCalls },
    { label: "inbox API key", path: "/mcp", token: () => INBOX_A_KEY, reason: /inbox/i, hidden: setupCalls },
    { label: "inbox endpoint", path: "/mcp/inbox/inbox-a", token: () => ACCOUNT_KEY, reason: /inbox/i, hidden: setupCalls.slice(0, 2) },
  ])("explains the $label restriction without suggesting broader OAuth consent", async ({ path, token, reason, hidden }) => {
    const client = await connect(path, token());
    const names = await toolNames(client);
    expect(client.getInstructions()).not.toContain("No inbox yet: setup_agent_email");
    expect(client.getInstructions()).not.toContain("Set up inboxes");
    for (const tool of hidden) {
      expect(names).not.toContain(tool.name);
      const result = await call(client, tool.name, tool.arguments);
      expect(result.isError, tool.name).toBe(true);
      expect(result.text).toMatch(reason);
      expect(result.text).not.toContain("Set up inboxes");
      expect(result.text).not.toContain("not found");
    }
    expect(api.requests.every((request) => request.method === "GET" && request.path === "/v1/me")).toBe(true);
  });

  it("asks anonymous public clients to sign in instead of advertising setup", async () => {
    const client = await connect("/mcp/public");
    expect(client.getInstructions()).toMatch(/sign(?:ing)? in/i);
    expect(client.getInstructions()).not.toContain("setup_agent_email");
    for (const tool of setupCalls) {
      const result = await call(client, tool.name, tool.arguments);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/sign(?:ing)? in/i);
    }
    expect(api.requests).toHaveLength(0);
  });
});

describe("stale mail, folder and domain tool calls", () => {
  const writes = [
    { name: "send_email", args: { inbox_id: "inbox-a", to: "human@example.com", subject: "Hello", body: "Hi" }, consent: "Send mail" },
    { name: "create_draft", args: { inbox_id: "inbox-a", body: "Legacy body" }, consent: "Send mail" },
    { name: "send_draft", args: { draft_id: "draft-1", updated_at: "2026-09-10T10:00:00Z" }, consent: "Send mail" },
    { name: "create_folder", args: { name: "Work" }, consent: "Manage folders" },
    { name: "rename_folder", args: { folder_id: 42, name: "Filed" }, consent: "Manage folders" },
    { name: "delete_folder", args: { folder_id: 42 }, consent: "Manage folders" },
    { name: "move_message", args: { message_id: "m", folder_id: 42 }, consent: "Manage folders" },
    { name: "restore_message", args: { message_id: "m" }, consent: "Manage folders" },
    { name: "add_domain", args: { domain: "mail.example.com" }, consent: "Domains" },
  ];

  it("explains missing OAuth consent before validating arguments or contacting write APIs", async () => {
    const client = await connect("/mcp", await oauthToken("read setup"));
    const names = await toolNames(client);
    for (const { name, args, consent } of writes) {
      expect(names).not.toContain(name);
      const result = await call(client, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toContain(consent);
      expect(result.text, name).toMatch(/reconnect/i);
      expect(result.text, name).toMatch(/refresh.*tool/i);
      expect(result.text, name).not.toContain("body_html");
    }
    expect(api.requests.every(({ method, path }) => method === "GET" && path === "/v1/me")).toBe(true);
  });

  it.each(["/mcp/public", "/mcp/readonly", "/mcp?toolsets=docs"])(
    "does not suggest broader OAuth consent for tools unavailable on %s",
    async (path) => {
      const client = await connect(path, path === "/mcp/public" ? undefined : await oauthToken("read setup"));
      const names = await toolNames(client);
      for (const { name, args } of writes) {
        expect(names).not.toContain(name);
        const result = await call(client, name, args);
        expect(result.isError, name).toBe(true);
        expect(result.text, name).not.toMatch(/enable ["“]?(Send mail|Domains|Manage folders)|missing (the )?(send|domains|folders) permission/i);
        expect(result.text, name).not.toContain("body_html");
      }
      expect(api.requests.every(({ method, path }) => method === "GET" && path === "/v1/me")).toBe(true);
    },
  );

  it("preserves the SDK error for the unsupported get_org tool", async () => {
    const client = await connect("/mcp", await oauthToken("domains read send"));
    expect(await toolNames(client)).not.toContain("get_org");
    const result = await call(client, "get_org");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("MCP error -32602: Tool get_org not found");
  });
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

async function rawInitialize(path: string, token: string) {
  return fetch(mcpBase + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }),
  });
}

describe("authentication", () => {
  it("rejects an unknown om_ key with 401 and points at the protected-resource metadata", async () => {
    const res = await rawInitialize("/mcp", "om_not_a_real_key");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${MCP_RESOURCE}/.well-known/oauth-protected-resource"`,
    );
    expect((await res.json()).error).toBe("invalid_token");
    // The API was asked and said no — the MCP host did not guess.
    expect(api.calls("GET", /^\/v1\/me$/).map((r) => r.token)).toEqual(["om_not_a_real_key"]);
  });

  it("rejects a JWT signed with the wrong secret without contacting the API", async () => {
    const res = await rawInitialize("/mcp", await mcpJwt("read", { secret: "wrong-secret-wrong-secret-wrong!!" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(api.requests).toHaveLength(0);
  });

  it("rejects a JWT minted for a different audience", async () => {
    const res = await rawInitialize("/mcp", await mcpJwt("read", { aud: "https://other.example" }));
    expect(res.status).toBe(401);
  });

  it("rejects a bearer that is neither an om_ key nor a JWT", async () => {
    const res = await rawInitialize("/mcp", "garbage");
    expect(res.status).toBe(401);
    expect(api.requests).toHaveLength(0);
  });

  it("auth_me on an OAuth session reports the customer the API resolved", async () => {
    const client = await connect("/mcp", await oauthToken("read setup"));
    const result = await call(client, "auth_me");
    expect(result.isError).toBe(false);
    expect(result.text).toContain("cust-1");
  });

  it("a validly-signed JWT whose grant the API has revoked is a 401 with resource metadata, not a tools/list", async () => {
    // Signature verifies, but the API no longer knows the grant → /v1/me is 401.
    const revoked = await mcpJwt("read setup send domains");
    const res = await rawInitialize("/mcp", revoked);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect((await res.json()).error).toBe("invalid_token");
    expect(api.calls("GET", /^\/v1\/me$/).map((r) => r.token)).toEqual([revoked]);

    // The real SDK client refuses to connect instead of half-working.
    await expect(connect("/mcp", revoked)).rejects.toMatchObject({ code: 401 });
  });

  it("a JWT the API answers with 403 is also unauthorized", async () => {
    api.state.meFailure = { status: 403, body: { error: "forbidden", message: "Grant disabled" } };
    const res = await rawInitialize("/mcp", await mcpJwt("read"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("an om_ key is a 503 upstream_unavailable, not a 401, when /v1/me is down", async () => {
    api.state.meFailure = { status: 503 };
    const res = await rawInitialize("/mcp", ACCOUNT_KEY);
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect((await res.json()).error).toBe("upstream_unavailable");
  });

  it("an OAuth token keeps serving from its own scopes when /v1/me is down", async () => {
    api.state.meFailure = { status: 503 };
    const client = await connect("/mcp", await mcpJwt("read"));
    expect(await toolNames(client)).toContain("read_thread");
    expect(await toolNames(client)).not.toContain("send_email");
  });
});

// ---------------------------------------------------------------------------
// Inbox lock enforcement
// ---------------------------------------------------------------------------

describe("inbox lock", () => {
  it("an inbox-scoped key cannot read a thread from another inbox", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "read_thread", { thread_id: "thread-b1" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/doesn't have access to that inbox/i);
  });

  it("an inbox-scoped key cannot reply into another inbox's thread, and nothing is sent", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "reply_to_thread", { thread_id: "thread-b1", body: "hi" });
    expect(result.isError).toBe(true);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("a URL-locked session cannot mark another inbox's thread read", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const result = await call(client, "mark_thread_read", { thread_id: "thread-b1" });
    expect(result.isError).toBe(true);
    expect(api.calls("PATCH", /^\/v1\/threads\//)).toHaveLength(0);
    expect(api.state.threads["thread-b1"].isRead).toBe(false);
  });

  it("a URL-locked session cannot read another inbox's attachment text", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const result = await call(client, "get_attachment_text", { message_id: "msg-b1", filename: "other.pdf" });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("Secret from inbox B");
  });

  it("a URL-locked session refuses to send from another inbox instead of silently substituting", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const result = await call(client, "send_email", {
      to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-b",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/doesn't have access to that inbox/i);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("an inbox-scoped key asking get_inbox for another inbox gets an error, not the locked inbox", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "get_inbox", { inbox_id: "inbox-b" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/doesn't have access to that inbox/i);
    expect(result.text).not.toContain("a@omail.sh");
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-/)).toHaveLength(0);
  });

  it("a locked session still resolves the locked inbox when inbox_id is omitted or matches", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    expect((await call(client, "get_inbox")).text).toContain("a@omail.sh");
    expect((await call(client, "get_inbox", { inbox_id: "inbox-a" })).isError).toBe(false);
  });

  it("a URL lock to an inbox the organisation does not have says so instead of a bare 404", async () => {
    const client = await connect("/mcp/inbox/inbox-gone", ACCOUNT_KEY);
    const me = await call(client, "auth_me");
    expect(me.isError).toBe(true);
    expect(me.text).toContain("locked inbox: inbox-gone");
    expect(me.text).toMatch(/has no inbox with that id/);
    for (const tool of ["get_inbox", "list_unread_threads"]) {
      const result = await call(client, tool);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/locked by its URL to inbox inbox-gone/);
    }
  });

  it("auth_me on a valid URL lock reports the lock without an error", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const me = await call(client, "auth_me");
    expect(me.isError).toBe(false);
    expect(me.text).toContain("locked inbox: inbox-a");
  });

  // Production, 23 Dec 2026: an OAuth client connected to
  // /mcp/inbox/<address>, auth_me reported the lock, and every mailbox tool
  // failed with a bare "Inbox not found" because the address was used as an id.
  it.each([
    ["the address", "/mcp/inbox/a@omail.sh"],
    ["the address in mixed case", "/mcp/inbox/A@Omail.SH"],
    ["the percent-encoded address", "/mcp/inbox/a%40omail.sh"],
  ])("an OAuth URL lock given %s resolves to that inbox", async (_label, path) => {
    const client = await connect(path, await oauthToken("read send folders"));
    expect((await call(client, "auth_me")).text).toContain("locked inbox: inbox-a");
    const inbox = await call(client, "get_inbox");
    expect(inbox.isError).toBe(false);
    expect(inbox.text).toContain("a@omail.sh");
    const unread = await call(client, "list_unread_threads");
    expect(unread.isError).toBe(false);
    expect(unread.text).toContain("Invoice question");
    expect(unread.text).not.toContain("Other inbox thread");
    // The lock still restricts the account-wide token to that inbox.
    expect((await call(client, "read_thread", { thread_id: "thread-b1" })).text).toMatch(/doesn't have access to that inbox/i);
  });

  it("an address lock costs one filtered lookup per request", async () => {
    const client = await connect("/mcp/inbox/a@omail.sh", ACCOUNT_KEY);
    const before = api.calls("GET", /^\/v1\/inboxes\?/).length;
    await call(client, "get_inbox");
    const lookups = api.calls("GET", /^\/v1\/inboxes\?/).slice(before);
    expect(lookups.map((c) => c.path)).toEqual(["/v1/inboxes?address=a%40omail.sh&limit=1"]);
  });

  it("an address lock follows an active alias, not an expired one", async () => {
    api.state.inboxes[0].aliases = [
      { address: "old-a@omail.sh", active: true },
      { address: "older-a@omail.sh", active: false },
    ];
    const active = await connect("/mcp/inbox/old-a@omail.sh", ACCOUNT_KEY);
    expect((await call(active, "get_inbox")).text).toContain("a@omail.sh");
    const expired = await connect("/mcp/inbox/older-a@omail.sh", ACCOUNT_KEY);
    expect((await call(expired, "get_inbox")).text).toMatch(/has no inbox with that id or address/);
  });

  it("does not lock to an unrelated inbox when the API ignores the address filter", async () => {
    // An API build without the filter returns any inbox; the lock must not take it.
    api.state.listIgnoresAddress = true;
    const client = await connect("/mcp/inbox/nobody@omail.sh", ACCOUNT_KEY);
    const result = await call(client, "list_unread_threads");
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("Other inbox thread");
  });

  it.each([[503], [429]])("an inbox lookup failure (%i) is reported as such, not as a missing inbox", async (status) => {
    api.state.listInboxesFailure = status;
    const res = await fetch(`${mcpBase}/mcp/inbox/a@omail.sh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ACCOUNT_KEY}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(status);
    expect(JSON.stringify(await res.json())).toMatch(/try again/i);
  });

  it("an encoded path in the URL lock is not decoded into other API paths", async () => {
    const client = await connect("/mcp/inbox/inbox-a%2F..%2Finbox-b", ACCOUNT_KEY);
    const result = await call(client, "list_unread_threads");
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("Other inbox thread");
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-b/)).toHaveLength(0);
  });

  it("an OAuth URL lock to an address the organisation does not have explains the lock", async () => {
    const client = await connect("/mcp/inbox/aa@omail.sh", await oauthToken("read send folders"));
    const me = await call(client, "auth_me");
    expect(me.isError).toBe(true);
    expect(me.text).toMatch(/locked by its URL to inbox aa@omail\.sh/);
    for (const tool of ["get_inbox", "list_unread_threads"]) {
      const result = await call(client, tool);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/has no inbox with that id or address/);
    }
  });
});

// ---------------------------------------------------------------------------
// Mailbox loop
// ---------------------------------------------------------------------------

describe("mail folders", () => {
  beforeEach(() => {
    api.state.folders = {
      "inbox-a": [
        { id: 12, name: "Finance/Receipts", role: null, items: [] },
        { id: 26, name: "Drafts", role: "drafts", items: [
          { id: "draft-a", kind: "draft", threadId: null, subject: null, fromAddr: "a@omail.sh",
            toAddr: null, createdAt: "2026-09-12T10:00:00Z" },
          { id: "message-a", kind: "message", threadId: "thread-a", subject: "Filed message", fromAddr: "sender@example.com",
            toAddr: "a@omail.sh", toRecipients: ["a@omail.sh", "b@omail.sh"], createdAt: "2026-09-10T10:00:00Z" },
        ] },
      ],
    };
  });

  it("discovers nested and empty folders and pages through mixed items on a read-only connection", async () => {
    const client = await connect("/mcp/readonly", await oauthToken("read"));
    const folders = await call(client, "list_folders");
    expect(folders.isError).toBe(false);
    expect(folders.text).toContain("Folders in inbox inbox-a");
    expect(folders.text).toContain("Finance/Receipts · folder_id: 12 · custom folder");
    expect(folders.text).toContain("Drafts · folder_id: 26 · role: drafts");

    const page = { inbox_id: "inbox-a", folder_id: 26, limit: 1 };
    const first = await call(client, "list_folder_messages", page);
    expect(first.text).toContain("1–1 of 2");
    expect(first.text).toContain("draft: draft-a");
    expect(first.text).toContain("offset 1");
    const second = await call(client, "list_folder_messages", { ...page, offset: 1 });
    expect(second.text).toContain("message: message-a · thread: thread-a");
    expect(second.text).toContain("To: a@omail.sh, b@omail.sh");
    expect(second.text).not.toContain("More items");
    const empty = await call(client, "list_folder_messages", { folder_id: 12 });
    expect(empty.isError).toBe(false);
    expect(empty.text).toContain("Total: 0");
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/folders\/12\/messages\?limit=50&offset=0$/)).toHaveLength(1);
    expect(api.requests.every(request => request.method === "GET")).toBe(true);
  });

  it("honors a locked inbox and validates folder ids and page bounds before requesting a folder", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    expect((await call(client, "list_folders", { inbox_id: "inbox-b" })).isError).toBe(true);
    expect((await call(client, "list_folder_messages", { inbox_id: "inbox-b", folder_id: 26 })).isError).toBe(true);
    for (const args of [{ folder_id: 0 }, { folder_id: 2147483648 }, { folder_id: 26, limit: 101 }, { folder_id: 26, offset: -1 }]) {
      expect((await call(client, "list_folder_messages", args)).isError).toBe(true);
    }
    expect(api.calls("GET", /\/folders/)).toHaveLength(0);
    expect((await call(client, "list_folders")).text).toContain("inbox-a");
    expect((await call(client, "list_folder_messages", { folder_id: 999 })).isError).toBe(true);
    expect(api.calls("GET", /\/folders/).every(request => request.token === INBOX_A_KEY)).toBe(true);
  });

  it("omits a blind-copy envelope address from the visible recipients", async () => {
    api.state.folders!["inbox-a"][0].items = [{
      kind: "message", id: "blind-copy", subject: "Receipt", threadId: "thread-b",
      fromAddr: "sender@example.com", toAddr: "blind@example.com", toRecipients: [],
      createdAt: "2026-09-13T10:00:00Z",
    }];
    const client = await connect("/mcp/readonly", await oauthToken("read"));
    const result = await call(client, "list_folder_messages", { folder_id: 12 });
    expect(result.text).toContain("message: blind-copy");
    expect(result.text).not.toContain("To:");
    expect(result.text).not.toContain("blind@example.com");
  });
});

describe("mailbox tools", () => {
  it("sends folder and scheduled-send operations to their owning inbox", async () => {
    const client = await connect("/mcp/inbox/inbox-a", await oauthToken("read send folders"));
    const cases = [
      ["create_folder", { name: "Work" }, "POST", "/folders", { name: "Work" }, 201, { id: 13, name: "Work" }],
      ["rename_folder", { folder_id: 13, name: "Work/Done" }, "PATCH", "/folders/13", { name: "Work/Done" }, 200, { id: 13, name: "Work/Done" }],
      ["move_message", { folder_id: 13, message_id: "m/1" }, "PUT", "/messages/m%2F1/folder", { folderId: 13 }, 204, null],
      ["restore_message", { message_id: "m/1" }, "POST", "/messages/m%2F1/restore", {}, 204, null],
      ["delete_folder", { folder_id: 13 }, "DELETE", "/folders/13", undefined, 204, null],
      ["list_scheduled_sends", { statuses: ["scheduled", "failed"] }, "GET", "/scheduled-sends?status=scheduled,failed", undefined, 200, { data: [{ id: "s", status: "failed" }] }],
      ["reschedule_scheduled_send", { send_id: "s", send_at: "2027-01-01T12:00:00Z" }, "PATCH", "/scheduled-sends/s", { sendAt: "2027-01-01T12:00:00Z" }, 200, { id: "s", status: "scheduled" }],
      ["cancel_scheduled_send", { send_id: "s" }, "DELETE", "/scheduled-sends/s", undefined, 200, { id: "s", status: "cancelled" }],
    ] as const;
    for (const [name, args, method, suffix, body, status, result] of cases) {
      const path = "/v1/inboxes/inbox-a" + suffix;
      api.state.mailboxResponse = { method, path, status, result };
      const reply = await call(client, name, args);
      expect(reply.isError, name).toBe(false);
      expect(JSON.parse(reply.text)).toEqual(result ?? { ok: true });
      expect(api.requests.at(-1)).toMatchObject({ method, path, body });
      const count = api.requests.length;
      expect((await call(client, name, { ...args, inbox_id: "inbox-b" })).isError).toBe(true);
      expect(api.requests.slice(count).every(req => req.path === "/v1/me")).toBe(true);
    }
  });

  it("schedules direct sends and replies and reports the queued receipt", async () => {
    const client = await connect("/mcp/inbox/inbox-a", await oauthToken("read send"));
    const send_at = "2027-01-01T08:00:00Z";
    for (const [name, args] of [
      ["send_email", { to: "sam@example.com", subject: "Reminder" }],
      ["reply_to_thread", { thread_id: "thread-a1" }],
    ] as const) {
      const result = await call(client, name, { ...args, body: "Checking in", send_at });
      expect(result.isError).toBe(false);
      expect(result.text).toContain("scheduled-1");
      expect(result.text).toContain(send_at);
    }
    const sends = api.calls("POST", /\/inboxes\/inbox-a\/send$/);
    expect(sends.map(req => req.body)).toEqual([
      expect.objectContaining({ sendAt: send_at, to: "sam@example.com" }),
      expect.objectContaining({ sendAt: send_at, threadId: "thread-a1", to: "human@example.com" }),
    ]);
  });

  it("reply_to_thread posts to the thread's inbox with the inbound sender and threadId", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "reply_to_thread", { thread_id: "thread-a1", body: "Attached below." });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("thread-a1");

    const sends = api.calls("POST", /\/send$/);
    expect(sends).toHaveLength(1);
    expect(sends[0].path).toBe("/v1/inboxes/inbox-a/send");
    expect(sends[0].body).toEqual({ to: "human@example.com", body: "Attached below.", threadId: "thread-a1" });
    expect(sends[0].headers["x-openmail-client"]).toBe("mcp");
  });

  it("send_email and reply_to_thread forward cc and bcc, and omit them when empty", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);

    const sent = await call(client, "send_email", {
      to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-a",
      cc: ["c@example.com"], bcc: ["crm@example.com", "log@example.com"],
    });
    expect(sent.isError).toBe(false);

    const replied = await call(client, "reply_to_thread", {
      thread_id: "thread-a1", body: "r", bcc: ["crm@example.com"], cc: [],
    });
    expect(replied.isError).toBe(false);

    const sends = api.calls("POST", /\/send$/);
    expect(sends).toHaveLength(2);
    expect(sends[0].body).toEqual({
      to: "x@example.com", subject: "s", body: "b",
      cc: ["c@example.com"], bcc: ["crm@example.com", "log@example.com"],
    });
    expect(sends[1].body).toEqual({
      to: "human@example.com", body: "r", threadId: "thread-a1", bcc: ["crm@example.com"],
    });
  });

  it("sends, replies and forwards to ordered primary recipients", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const to = ["first@example.com", "second@example.com"];
    const send = await call(client, "send_email", { subject: "Meet", body: "Hello", to });
    const reply = await call(client, "reply_to_thread", { thread_id: "thread-a1", body: "Hello", to });
    const forward = await call(client, "forward_message", { thread_id: "thread-a1", to });
    for (const result of [send, reply, forward]) {
      expect(result.isError).toBe(false);
      expect(result.text).toContain(to.join(", "));
    }
    const requests = api.calls("POST", /\/send$/);
    expect(requests).toHaveLength(3);
    for (const request of requests) expect(request.body).toMatchObject({ to });
    expect(requests[1].body).toMatchObject({ threadId: "thread-a1" });

    for (const invalid of [[], [...to, "invalid"], "first@example.com,invalid"]) {
      expect((await call(client, "send_email", { subject: "Meet", body: "Hello", to: invalid })).isError).toBe(true);
    }
    expect(api.calls("POST", /\/send$/)).toHaveLength(3);
  });

  it("reads and searches all recipients and follows up to the complete previous To list", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const to = ["first@example.com", "second@example.com"];
    api.state.threads["thread-a1"].messages = [{
      id: "out", direction: "outbound", fromAddr: "a@omail.sh", toAddr: to[0], toRecipients: to, bodyText: "Hello",
    }];
    expect((await call(client, "read_thread", { thread_id: "thread-a1" })).text).toContain(to.join(", "));
    expect((await call(client, "search_mail", { query: "second@example.com" })).text).toContain(to.join(", "));
    expect((await call(client, "reply_to_thread", { thread_id: "thread-a1", body: "Following up" })).isError).toBe(false);
    expect(api.calls("POST", /\/send$/)[0].body).toMatchObject({ to });
  });

  it("omits the envelope address when forwarding a message with no visible To", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    for (const visibility of [{ toRecipients: [] }, { headerTo: null, deliveryRole: "cc" }]) {
      api.state.threads["thread-a1"].messages = [{
        id: "hidden", direction: "inbound", fromAddr: "sender@example.com", toAddr: "private@example.com",
        ...visibility, bodyText: "Hello",
      }];
      const result = await call(client, "forward_message", { thread_id: "thread-a1", to: "reader@example.com" });
      expect(result.isError).toBe(false);
    }
    const sends = api.calls("POST", /\/send$/);
    expect(sends).toHaveLength(2);
    for (const request of sends) expect(request.body).toMatchObject({ body: expect.not.stringContaining("private@example.com") });
  });

  it("send_email forwards unsubscribe only when true", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    await call(client, "send_email", { to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-a", unsubscribe: true });
    await call(client, "send_email", { to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-a", unsubscribe: false });

    const sends = api.calls("POST", /\/send$/);
    expect(sends[0].body).toEqual({ to: "x@example.com", subject: "s", body: "b", unsubscribe: true });
    expect(sends[1].body).toEqual({ to: "x@example.com", subject: "s", body: "b" });
  });

  it("send_email forwards custom headers when given", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const headers = { "List-Unsubscribe": "<https://x.test/u/1>" };
    await call(client, "send_email", { to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-a", headers });
    await call(client, "send_email", { to: "x@example.com", subject: "s", body: "b", inbox_id: "inbox-a", headers: {} });

    const sends = api.calls("POST", /\/send$/);
    expect(sends[0].body).toEqual({ to: "x@example.com", subject: "s", body: "b", headers });
    expect(sends[1].body).toEqual({ to: "x@example.com", subject: "s", body: "b" });
  });

  it("list_unread_threads lists machine mail too, flagged autoReplyable: no", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "list_unread_threads", { inbox_id: "inbox-a" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Invoice question");
    expect(result.text).toContain("Weekly newsletter");
    expect(result.text).toContain("autoReplyable: no");
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/threads\?isRead=false&limit=10$/)).toHaveLength(1);
  });

  it("list_unread_threads with include_read drops the isRead filter", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    await call(client, "list_unread_threads", { inbox_id: "inbox-a", include_read: true });
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/threads\?limit=10$/)).toHaveLength(1);
  });

  it("list_unread_threads without an inbox_id falls back to the first inbox", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    await call(client, "list_unread_threads");
    expect(api.calls("GET", /^\/v1\/inboxes\?limit=1$/)).toHaveLength(1);
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/threads/)).toHaveLength(1);
  });

  it("advertises page arguments and returns a usable cursor for older messages", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const tool = (await client.listTools()).tools.find(t => t.name === "read_thread")!;
    expect(tool.inputSchema.properties).toMatchObject({
      limit: { minimum: 1, maximum: 100 }, before: { type: "string" },
    });
    api.state.threads["thread-a1"].messages.push({
      id: "new+1", direction: "outbound", fromAddr: "a@omail.sh", bodyText: "New message",
    });
    const page = await call(client, "read_thread", { thread_id: "thread-a1", limit: 1 });
    expect(page.text).toContain("Showing 1 of 2");
    expect(page.text).toContain("before: new+1");
    // Without the "when", agents reply without reading terms set in older messages.
    expect(page.text).toMatch(/^Showing 1 of 2 messages\. Older messages are not shown\./);
    expect(page.text).toContain("Before replying, agreeing to anything");
    expect(page.text).not.toContain("Where is my invoice?");
    const older = await call(client, "read_thread", { thread_id: "thread-a1", before: "new+1" });
    expect(older.text).toContain("Where is my invoice?");
    expect(older.text).not.toContain("before:");
    expect((await call(client, "read_thread", { thread_id: "thread-a1", limit: 101 })).isError).toBe(true);
  });

  it("finds the last inbound sender and specific messages beyond the newest page", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    api.state.threads["thread-a1"].messages.push(...Array.from({ length: 50 }, (_, i) => ({
      id: "out-" + i, direction: "outbound" as const, fromAddr: "a@omail.sh", toAddr: "other@example.com",
    })));
    const page = await call(client, "read_thread", { thread_id: "thread-a1" });
    expect(page.text).toContain("before: out-0");
    expect((await call(client, "list_unread_threads", { inbox_id: "inbox-a" })).text).toContain("human@example.com");
    const reply = await call(client, "reply_to_thread", { thread_id: "thread-a1", body: "Following up" });
    expect(reply.text).toContain("human@example.com");
    const target = { thread_id: "thread-a1", message_id: "msg-a1" };
    expect((await call(client, "forward_message", { ...target, to: "boss@example.com" })).isError).toBe(false);
    expect((await call(client, "delete_message", target)).isError).toBe(false);
    expect(api.state.threads["thread-a1"].messages.some(m => m.id === target.message_id)).toBe(false);
  });

  it("read_thread renders the conversation with its autoReplyable flags", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "read_thread", { thread_id: "thread-a1" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("human@example.com");
    expect(result.text).toContain("Where is my invoice?");
  });

  it("read_thread prints the message id next to attachments so get_attachment_text is reachable", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "read_thread", { thread_id: "thread-a1" });
    expect(result.text).toContain("attachments: invoice.pdf");
    expect(result.text).toContain("get_attachment for the file");
    expect(result.text).toContain("message: msg-a1");
    // Round-trip: the id read_thread printed is the one the attachment tool accepts.
    const att = await call(client, "get_attachment_text", { message_id: "msg-a1", filename: "invoice.pdf" });
    expect(att.isError).toBe(false);
  });

  it("list_unread_threads names the inbox when it had to pick one", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const picked = await call(client, "list_unread_threads");
    expect(picked.text).toContain("a@omail.sh");
    // Explicit inbox: caller already knows where it looked, so no scope line.
    const explicit = await call(client, "list_unread_threads", { inbox_id: "inbox-a" });
    expect(explicit.text).not.toContain("a@omail.sh");
  });

  it("send_email names the inbox it defaulted to, and stays quiet when told which one", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const picked = await call(client, "send_email", { to: "x@example.com", subject: "Hi", body: "Hello" });
    expect(picked.isError).toBe(false);
    expect(picked.text).toContain("from: a@omail.sh");
    expect(picked.text).toContain("inbox_id");
    const explicit = await call(client, "send_email", { to: "x@example.com", subject: "Hi", body: "Hello", inbox_id: "inbox-b" });
    expect(explicit.text).not.toContain("from:");
    expect(api.calls("POST", /\/v1\/inboxes\/inbox-b\/send$/)).toHaveLength(1);
  });

  it("read_thread strips quoted history, shows timestamps and the autoReplyable flag", async () => {
    api.state.threads["thread-a1"].messages.push({
      id: "msg-a1b",
      direction: "inbound",
      fromAddr: "human@example.com",
      createdAt: "2026-09-25T11:42:00Z",
      autoReplyable: true,
      bodyText: "Thanks, got it.\n\nOn Fri, 25 Sep 2026 at 11:40, Agent <a@omail.sh>\nwrote:\n> Here is the invoice.\n> Regards\n",
    });
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "read_thread", { thread_id: "thread-a1" });
    expect(result.text).toContain("2026-09-25 11:42 UTC");
    expect(result.text).toContain("autoReplyable: yes");
    expect(result.text).toContain("Thanks, got it.");
    expect(result.text).not.toContain("Here is the invoice.");
    expect(result.text).not.toContain("wrote:");
  });

  it("tools carry annotations so clients can tell reads from sends", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.read_thread).toMatchObject({ readOnlyHint: true });
    expect(byName.list_inboxes).toMatchObject({ readOnlyHint: true });
    expect(byName.create_inbox).toMatchObject({ destructiveHint: false });
    expect(byName.send_email).toMatchObject({ destructiveHint: true, openWorldHint: true });
    for (const tool of tools) expect(tool.annotations?.title, tool.name).toBeTruthy();
    for (const tool of tools) {
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe("boolean");
      }
    }
  });

  it("every tool input carries a description", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [key, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${key}`).toBeTruthy();
      }
    }
  });

  it("initialize advertises title, website, icon, and instructions", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const info = client.getServerVersion();
    expect(info).toMatchObject({ name: "openmail", title: "OpenMail", websiteUrl: "https://openmail.sh" });
    expect(info?.icons?.[0]).toMatchObject({ src: expect.stringMatching(/^https:\/\//), sizes: ["180x180"] });
    expect(client.getInstructions()).toContain("list_unread_threads");
  });

  it("setup_agent_email plan echoes the requested mailbox, domain, and display name", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "setup_agent_email", { mailboxName: "release-bot", displayName: "Release Bot" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('release-bot@omail.sh "Release Bot"');
    expect(api.calls("POST", /^\/v1\/inboxes$/)).toHaveLength(0);
  });

  it("mark_thread_read flips the thread on the API", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "mark_thread_read", { thread_id: "thread-a1" });
    expect(result.isError).toBe(false);
    expect(api.state.threads["thread-a1"].isRead).toBe(true);
  });

  it("get_attachment_text returns the extracted text for a permitted attachment", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "get_attachment_text", { message_id: "msg-a1", filename: "invoice.pdf" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Invoice #42 total 100 EUR");
  });

  it("lists IDs and uses them to read same-named attachments with distinct resource URIs", async () => {
    const files = ["first", "second"].map(id => ({ id, filename: "sąskaita.txt" }));
    api.state.threads["thread-a1"].messages[0].attachments = files;
    for (const file of files) {
      api.state.attachments[`msg-a1/${file.id}`] = { ...file, inboxId: "inbox-a", contentType: "text/plain", text: `${file.id} file` };
    }
    const client = await connect("/mcp", ACCOUNT_KEY);
    const thread = await call(client, "read_thread", { thread_id: "thread-a1" });
    for (const file of files) {
      expect(thread.text).toContain(`${file.filename} (attachment_id: ${file.id})`);
      const args = { message_id: "msg-a1", attachment_id: file.id };
      const extracted = await call(client, "get_attachment_text", args);
      expect(extracted.text).toContain(`# ${file.filename}\n\n${file.id} file`);
      const downloaded = await client.callTool({ name: "get_attachment", arguments: args });
      expect(downloaded.content).toMatchObject([
        { text: expect.stringContaining(file.filename) },
        { resource: { uri: `openmail://attachment/msg-a1/${file.id}`, text: `${file.id} file` } },
      ]);
    }
  });

  it("get_attachment returns an image block for a png the API labeled octet-stream", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    api.state.attachments["msg-a1/pixel.png"] = {
      inboxId: "inbox-a",
      text: "S",
      bytes: png,
      contentType: "application/octet-stream",
    };
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await client.callTool({ name: "get_attachment", arguments: { message_id: "msg-a1", filename: "pixel.png" } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    expect(content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    expect(content[0].text).toContain("pixel.png");
    // No text-extraction call: that path is what turned a real photo into "S".
    expect(api.calls("GET", /^\/v1\/attachments\/msg-a1\/pixel\.png\/text$/)).toHaveLength(0);
    expect(api.calls("GET", /^\/v1\/attachments\/msg-a1\/pixel\.png$/)).toHaveLength(1);
  });

  it("an inbox-scoped key can fetch its own attachment, after the inbox check", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await client.callTool({ name: "get_attachment", arguments: { message_id: "msg-a1", filename: "invoice.pdf" } });
    expect(result.isError).toBeFalsy();
    expect(api.calls("GET", /^\/v1\/attachments\/msg-a1\/invoice\.pdf\/text$/)).toHaveLength(1);
    expect(api.calls("GET", /^\/v1\/attachments\/msg-a1\/invoice\.pdf$/)).toHaveLength(1);
  });

  it("get_attachment returns a pdf as an embedded blob", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await client.callTool({ name: "get_attachment", arguments: { message_id: "msg-a1", filename: "invoice.pdf" } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; resource?: { mimeType?: string; blob?: string; uri?: string } }>;
    expect(content[1].resource).toMatchObject({
      mimeType: "application/pdf",
      uri: "openmail://attachment/msg-a1/invoice.pdf",
      blob: Buffer.from("Invoice #42 total 100 EUR").toString("base64"),
    });
  });

  it("a URL-locked session cannot fetch another inbox's attachment file", async () => {
    const client = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const result = await client.callTool({ name: "get_attachment", arguments: { message_id: "msg-b1", filename: "other.pdf" } });
    expect(result.isError).toBe(true);
    const dumped = JSON.stringify(result.content);
    expect(dumped).not.toContain("Secret from inbox B");
    expect(dumped).not.toContain(Buffer.from("Secret from inbox B").toString("base64"));
    expect(api.calls("GET", /^\/v1\/attachments\/msg-b1\/other\.pdf\/text$/)).toHaveLength(1);
    expect(api.calls("GET", /^\/v1\/attachments\/msg-b1\/other\.pdf$/)).toHaveLength(0);
  });

  it("get_attachment refuses a file over the inline limit and does not embed it", async () => {
    api.state.attachments["msg-a1/huge.bin"] = {
      inboxId: "inbox-a",
      text: "",
      bytes: Buffer.from("not-the-file"),
      contentType: "application/octet-stream",
      contentLength: 8 * 1024 * 1024,
    };
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await client.callTool({ name: "get_attachment", arguments: { message_id: "msg-a1", filename: "huge.bin" } });
    expect(result.isError).toBe(true);
    const dumped = JSON.stringify(result.content);
    expect(dumped).toContain("get_attachment_text");
    expect(dumped).toContain("signed download URL");
    expect(dumped).not.toContain(Buffer.from("not-the-file").toString("base64"));
  });

  it("surfaces API errors as isError results instead of protocol failures", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "read_thread", { thread_id: "does-not-exist" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not found/i);
  });

  // Each case below was a real error in production $mcp_tool_call events.

  it("list_unread_threads caps an oversized limit instead of rejecting the call", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "list_unread_threads", { inbox_id: "inbox-a", limit: 100 });
    expect(result.isError).toBe(false);
    expect(api.calls("GET", /\/threads\?isRead=false&limit=20$/)).toHaveLength(1);
  });

  it("create_inbox on a pod-scoped domain fills in the domain's pod", async () => {
    api.state.domains = [{ id: "dom-1", domain: "mail.acme.com", status: "verified", podId: "pod-9" }];
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "create_inbox", { mailboxName: "sales", domain: "mail.acme.com" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("sales@mail.acme.com");
    expect(api.calls("POST", /^\/v1\/inboxes$/)[0].body).toMatchObject({ podId: "pod-9" });
  });

  it("create_inbox on an unknown domain says only verified domains work", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "create_inbox", { domain: "nope.example" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("only verified custom domains work");
  });

  it("list_domains prints ids, and get_domain and verify_domain accept the name", async () => {
    api.state.domains = [{ id: "dom-1", domain: "mail.acme.com", status: "verified", podId: null }];
    const client = await connect("/mcp", ACCOUNT_KEY);
    expect((await call(client, "list_domains")).text).toContain("id: dom-1");
    expect((await call(client, "get_domain", { domain_id: "mail.acme.com" })).isError).toBe(false);
    expect((await call(client, "verify_domain", { domain_id: "mail.acme.com" })).isError).toBe(false);
    expect(api.calls("GET", /^\/v1\/domains\/dom-1$/)).toHaveLength(1);
  });

  it("lists and resolves domains beyond the first page", async () => {
    api.state.domains = domainRows(151);
    const client = await connect("/mcp", ACCOUNT_KEY);
    const listed = await call(client, "list_domains");
    expect(listed.isError).toBe(false);
    expect(listed.text.split("\n")).toHaveLength(151);
    expect(listed.text).toContain("mail-151.example.com (verified) id: dom-151");

    const details = await call(client, "get_domain", { domain_id: "  MAIL-151.EXAMPLE.COM  " });
    expect(details.isError).toBe(false);
    expect(details.text).toContain("mail-151.example.com");
    expect(api.calls("GET", /^\/v1\/domains\/dom-151$/)).toHaveLength(1);

    const verified = await call(client, "verify_domain", { domain_id: "mail-151.example.com" });
    expect(verified.isError).toBe(false);
    expect(verified.text).toContain("mail-151.example.com");
    expect(api.calls("POST", /^\/v1\/domains\/dom-151\/verify$/)).toHaveLength(1);
  });

  it("infers the pod for a domain beyond the first page when creating an inbox", async () => {
    api.state.domains = domainRows(151);
    api.state.domains[150].podId = "pod-9";
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "create_inbox", { mailboxName: "sales", domain: "mail-151.example.com" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("sales@mail-151.example.com");
    expect(api.calls("POST", /^\/v1\/inboxes$/)[0].body).toMatchObject({ podId: "pod-9" });
  });

  it.each([0, 50, 100])("finishes listing when there are exactly %i domains", async (count) => {
    api.state.domains = domainRows(count);
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "list_domains");
    expect(result.isError).toBe(false);
    if (count === 0) expect(result.text).toBe("No custom domains.");
    else expect(result.text.split("\n")).toHaveLength(count);
  });

  it("gets a domain by ID without listing domains", async () => {
    api.state.domains = domainRows(151);
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_domain", { domain_id: "dom-151" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("mail-151.example.com");
    expect(api.calls("GET", /^\/v1\/domains\?/)).toHaveLength(0);
  });

  it("describes a missing domain in terms of the current connection's access", async () => {
    api.state.domains = domainRows(151);
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_domain", { domain_id: "missing.example.com" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("missing.example.com");
    expect(result.text).toContain("domains available to this connection");
    expect(result.text).toContain("list_domains");
    expect(result.text).not.toContain("on this account");
    expect(api.calls("GET", /^\/v1\/domains\/[^?]+$/)).toHaveLength(0);
  });

  it("a new-recipient cap gives the limit, the reset, what still sends, and how to raise it", async () => {
    api.state.sendFailure = {
      status: 429,
      body: { error: "cold_outreach_limit", message: "You've reached today's limit of new recipients.", limit: 25, scope: "inbox", resetsAt: "2026-10-13T00:00:00.000Z" },
    };
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "send_email", { to: "x@example.com", subject: "Hi", body: "Hello", inbox_id: "inbox-a" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Limit: 25 new recipients a day per inbox");
    expect(result.text).toContain("Resets 2026-10-13 00:00 UTC");
    expect(result.text).toContain("Replies in an existing thread");
    expect(result.text).toContain("settings/billing");
  });

  it("reply_to_thread on a thread with only outbound mail replies to its recipient", async () => {
    api.state.threads["thread-out"] = {
      id: "thread-out",
      inboxId: "inbox-a",
      subject: "Intro",
      isRead: true,
      lastMessageAt: "2026-09-10T10:00:00Z",
      messages: [{ id: "msg-out", direction: "outbound", fromAddr: "a@omail.sh", toAddr: "lead@example.com", bodyText: "Hi" }],
    };
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "reply_to_thread", { thread_id: "thread-out", body: "Following up" });
    expect(result.isError).toBe(false);
    expect(api.calls("POST", /\/v1\/inboxes\/inbox-a\/send$/)[0].body).toMatchObject({ to: "lead@example.com" });
  });

  it("setup_agent_email with execute creates an inbox and mints a scoped key through the API", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "setup_agent_email", { execute: true, mailboxName: "helper" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("helper@omail.sh");
    expect(result.text).toContain("om_minted_");
    expect(api.calls("POST", /^\/v1\/inboxes$/)).toHaveLength(1);
    expect(api.calls("POST", /^\/v1\/inboxes\/inbox-new-\d+\/api-keys$/)).toHaveLength(1);
  });

  // An OAuth session is a person's chat. A raw key returned there is exposed to
  // the transcript the moment it is minted, and the session does not need one.
  it("setup_agent_email over OAuth creates the inbox but never mints or prints a key", async () => {
    const client = await connect("/mcp", await oauthToken("read setup send domains folders"));
    const result = await call(client, "setup_agent_email", { execute: true, mailboxName: "helper" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("helper@omail.sh");
    expect(result.text).not.toContain("om_");
    expect(result.text).toContain("console.openmail.sh/settings");
    expect(api.calls("POST", /^\/v1\/inboxes$/)).toHaveLength(1);
    expect(api.calls("POST", /api-keys$/)).toHaveLength(0);
  });

  it("mint_inbox_key over OAuth points to the console instead of returning a token", async () => {
    const client = await connect("/mcp", await oauthToken("read setup send domains folders"));
    const result = await call(client, "mint_inbox_key", { inbox_id: "inbox-1" });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain("om_");
    expect(result.text).toContain("console.openmail.sh/settings");
    expect(api.calls("POST", /api-keys$/)).toHaveLength(0);
  });

  it("mint_inbox_key with an API key still returns the token (headless agent)", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "mint_inbox_key", { inbox_id: "inbox-1" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("om_minted_");
    expect(api.calls("POST", /^\/v1\/inboxes\/inbox-1\/api-keys$/)).toHaveLength(1);
  });
});

describe("mail apps (IMAP / SMTP)", () => {
  function seedKeys() {
    api.state.apiKeys = [
      { id: "key-laptop", name: "Laptop", podId: "pod-1", inboxId: "inbox-a", tokenPrefix: "om_laptop1", last4: "wxyz", mailAccess: true },
      { id: "key-agent", name: null, podId: "pod-1", inboxId: "inbox-a", tokenPrefix: "om_agent12", last4: "1234", mailAccess: false },
      { id: "key-b", name: "B", podId: null, inboxId: "inbox-b", tokenPrefix: "om_bbbbbbb", last4: "bbbb", mailAccess: false },
    ];
  }
  const podKey = (podId: string) => {
    const token = `om_pod_${podId}_${testSequence}`;
    api.state.tokens[token] = { customerId: "cust-1", plan: "developer", apiKeyScope: { podId, inboxId: null }, mcpScopes: null };
    return token;
  };

  it("get_mail_client_settings gives the servers, SSL/TLS, the password rule and the inbox's keys", async () => {
    seedKeys();
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_mail_client_settings", { inbox_id: "inbox-a" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Incoming mail (IMAP): imap.openmail.sh · port 993 · SSL/TLS");
    expect(result.text).toContain("Outgoing mail (SMTP): smtp.openmail.sh · port 465 · SSL/TLS");
    expect(result.text).toContain("Username (both servers): a@omail.sh");
    expect(result.text).toContain("not STARTTLS");
    expect(result.text).toContain("Inbox settings → IMAP / SMTP");
    expect(result.text).toContain("console.openmail.sh/inboxes/inbox-a/settings");
    expect(result.text).toContain("set_inbox_key_mail_access");
    expect(result.text).toContain("mint_inbox_key and mail_access: true");
    expect(result.text).toContain("- Laptop · key_id: key-laptop · ends …wxyz · IMAP / SMTP: on");
    expect(result.text).toContain("- Untitled key · key_id: key-agent · ends …1234 · IMAP / SMTP: off");
    expect(result.text).not.toContain("key-b");
    expect(result.text).not.toContain("om_");
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/mail-client$/)).toHaveLength(1);
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-a\/api-keys$/)).toHaveLength(1);
  });

  it("get_mail_client_settings defaults to the first inbox and says so", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_mail_client_settings");
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Mail app settings for a@omail.sh");
    expect(result.text).toContain("default inbox");
    expect(result.text).toContain("This inbox has no active keys yet.");
  });

  it("an inbox key reads its own settings without listing keys, and cannot reach another inbox", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    expect(await toolNames(client)).toContain("get_mail_client_settings");
    expect(await toolNames(client)).not.toContain("set_inbox_key_mail_access");
    const result = await call(client, "get_mail_client_settings");
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Username (both servers): a@omail.sh");
    expect(result.text).toContain("can't list or change keys");
    expect(result.text).toContain("Inbox settings → IMAP / SMTP");
    expect(result.text).not.toContain("set_inbox_key_mail_access");
    expect(result.text).not.toContain("mint_inbox_key");
    expect(api.calls("GET", /api-keys/)).toHaveLength(0);

    const other = await call(client, "get_mail_client_settings", { inbox_id: "inbox-b" });
    expect(other.isError).toBe(true);
    expect(api.calls("GET", /^\/v1\/inboxes\/inbox-b/)).toHaveLength(0);
  });

  it("a key listing refused with 403 still returns the settings", async () => {
    api.state.mailboxResponse = { method: "GET", path: "/v1/inboxes/inbox-a/api-keys", status: 403, result: { error: "forbidden", message: "No" } };
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_mail_client_settings", { inbox_id: "inbox-a" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("imap.openmail.sh");
    expect(result.text).toContain("This connection can't list this inbox's keys.");
  });

  it("over read-only OAuth lists keys but only points to the console for changes", async () => {
    seedKeys();
    const client = await connect("/mcp", await oauthToken("read"));
    const result = await call(client, "get_mail_client_settings", { inbox_id: "inbox-a" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("key_id: key-laptop");
    expect(result.text).toContain("console.openmail.sh/inboxes/inbox-a/settings");
    expect(result.text).not.toContain("set_inbox_key_mail_access");
    expect(result.text).not.toContain("mint_inbox_key");
    expect(result.text).not.toContain("om_");
  });

  it("explains when IMAP / SMTP access is turned off for the organisation", async () => {
    api.state.mailClientUnavailable = true;
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "get_mail_client_settings", { inbox_id: "inbox-a" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("IMAP / SMTP access isn't available for this organisation.");
    expect(result.text).toContain("mail_client_access_unavailable");
    expect(result.text).toContain("turned off for this organisation");
  });

  it("mint_inbox_key with mail_access mints a key mail apps can use, once", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "mint_inbox_key", { inbox_id: "inbox-a", name: "Laptop", mail_access: true });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("with IMAP / SMTP access (shown once): `om_minted_");
    expect(result.text).toContain("get_mail_client_settings");
    expect(result.text).not.toContain("didn't confirm");
    expect(api.calls("POST", /api-keys$/).map((r) => r.body)).toEqual([{ name: "Laptop", mailAccess: true }]);

    await call(client, "mint_inbox_key", { inbox_id: "inbox-a" });
    expect(api.calls("POST", /api-keys$/)[1].body).toEqual({ name: "mcp" });
  });

  it("mint_inbox_key with mail_access reports a missing feature without minting", async () => {
    api.state.mailClientUnavailable = true;
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "mint_inbox_key", { inbox_id: "inbox-a", mail_access: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("mail_client_access_unavailable");
    expect(api.state.apiKeys ?? []).toHaveLength(0);
  });

  it("mint_inbox_key with mail_access over OAuth sends the user to the inbox's IMAP / SMTP settings", async () => {
    const client = await connect("/mcp", await oauthToken("read setup send"));
    const result = await call(client, "mint_inbox_key", { inbox_id: "inbox-a", mail_access: true });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain("om_");
    expect(result.text).toContain("Inbox settings → IMAP / SMTP");
    expect(result.text).toContain("console.openmail.sh/inboxes/inbox-a/settings");
    expect(result.text).toContain("set_inbox_key_mail_access");
    expect(api.calls("POST", /api-keys$/)).toHaveLength(0);
  });

  it("set_inbox_key_mail_access turns access on and off without returning a token", async () => {
    seedKeys();
    const client = await connect("/mcp", ACCOUNT_KEY);
    const on = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(on.isError).toBe(false);
    expect(on.text).toContain("IMAP / SMTP access is on");
    expect(on.text).toContain("key_id: key-agent");
    expect(on.text).not.toContain("om_");
    const off = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: false });
    expect(off.text).toContain("IMAP / SMTP access is off");
    expect(off.text).toContain("signed out");
    expect(api.calls("PATCH", /api-keys/).map((r) => [r.path, r.body])).toEqual([
      ["/v1/inboxes/inbox-a/api-keys/key-agent", { mailAccess: true }],
      ["/v1/inboxes/inbox-a/api-keys/key-agent", { mailAccess: false }],
    ]);
  });

  it("set_inbox_key_mail_access works over OAuth with setup, never printing a key value", async () => {
    seedKeys();
    const client = await connect("/mcp", await oauthToken("read setup"));
    const result = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain("om_");
    expect(api.state.apiKeys?.find((k) => k.id === "key-agent")?.mailAccess).toBe(true);
  });

  it("set_inbox_key_mail_access explains a missing feature, but turning off still works", async () => {
    seedKeys();
    api.state.mailClientUnavailable = true;
    const client = await connect("/mcp", ACCOUNT_KEY);
    const on = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(on.isError).toBe(true);
    expect(on.text).toContain("turned off for this organisation");
    expect(on.text).not.toContain("account-wide key");
    const off = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-laptop", enabled: false });
    expect(off.isError).toBe(false);
    expect(api.state.apiKeys?.find((k) => k.id === "key-laptop")?.mailAccess).toBe(false);
  });

  it("set_inbox_key_mail_access points to get_mail_client_settings for a key of another inbox", async () => {
    seedKeys();
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-b", enabled: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("No active key key-b on inbox inbox-a");
    expect(result.text).toContain("get_mail_client_settings");
    expect(api.state.apiKeys?.find((k) => k.id === "key-b")?.mailAccess).toBe(false);
  });

  it("set_inbox_key_mail_access explains a 403 for a pod key from another pod", async () => {
    seedKeys();
    const client = await connect("/mcp", podKey("pod-2"));
    const result = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("OpenMail error 403, forbidden");
    expect(result.text).toContain("pod key for the inbox's pod");
    expect(result.text).toContain("Inbox settings → IMAP / SMTP");
    expect(api.state.apiKeys?.find((k) => k.id === "key-agent")?.mailAccess).toBe(false);
  });

  it("a pod key for the inbox's pod can list and change keys", async () => {
    seedKeys();
    const client = await connect("/mcp", podKey("pod-1"));
    expect((await call(client, "get_mail_client_settings", { inbox_id: "inbox-a" })).text).toContain("key_id: key-agent");
    const result = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(result.isError).toBe(false);
  });

  it("set_inbox_key_mail_access respects the URL inbox lock", async () => {
    seedKeys();
    const client = await connect("/mcp/inbox/inbox-b", ACCOUNT_KEY);
    const result = await call(client, "set_inbox_key_mail_access", { inbox_id: "inbox-a", key_id: "key-agent", enabled: true });
    expect(result.isError).toBe(true);
    expect(api.calls("PATCH", /api-keys/)).toHaveLength(0);
  });

  it("is annotated as a reversible write and advertised in the server instructions", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "set_inbox_key_mail_access")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tools.find((tool) => tool.name === "get_mail_client_settings")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(client.getInstructions()).toContain("get_mail_client_settings");
  });
});

// ---------------------------------------------------------------------------
// Tools requested in enterprise feedback: search, forward, auto-forward, delete
// ---------------------------------------------------------------------------

describe("draft deletion", () => {
  async function savedDraft() {
    const client = await connect("/mcp", ACCOUNT_KEY);
    await call(client, "create_draft", { inbox_id: "inbox-a", body_html: "<p>Discard</p>" });
    const draft = api.state.drafts![0];
    draft.id = "draft/encoded";
    return { client, draft, args: { draft_id: draft.id, updated_at: draft.updatedAt } };
  }
  it("deletes a versioned draft once with an inbox key, without sending or fetching", async () => {
    const { draft, args } = await savedDraft();
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "delete_draft", args);
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Draft deleted");
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toMatchObject([{ path: "/v1/drafts/draft%2Fencoded", body: { updatedAt: draft.updatedAt, inboxId: "inbox-a" } }]);
    expect(api.calls("GET", /^\/v1\/drafts\//)).toHaveLength(0);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
    expect(api.state.drafts).toEqual([]);
    expect((await call(client, "delete_draft", args)).isError).toBe(true);
  });
  it.each(["draft_changed", "draft_sending"])("returns %s with deletion guidance and no automatic retry", async error => {
    const { client, draft, args } = await savedDraft();
    if (error === "draft_changed") args.updated_at = "2020-01-01T00:00:00.000Z";
    else api.state.draftSendFailure = { status: 409, body: { error, message: "Sending" } };
    const result = await call(client, "delete_draft", args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(error);
    expect(result.text).toMatch(/not.*(automatically|retry)/i);
    expect(result.text).not.toContain("approval before sending");
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toHaveLength(1);
    expect(api.calls("GET", /^\/v1\/drafts\//)).toHaveLength(0);
    expect(api.state.drafts).toEqual([draft]);
  });
  it.each(["read", "read setup domains", "read delete_drafts"])("blocks deletion without send scope (%s) and allows existing send grants", async (scopes) => {
    const { args } = await savedDraft();
    const blocked = await connect("/mcp", await oauthToken(scopes));
    expect(await toolNames(blocked)).not.toContain("delete_draft");
    expect(blocked.getInstructions()).toContain('"Send mail"');
    expect((await call(blocked, "delete_draft", args)).isError).toBe(true);
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toHaveLength(0);
    const allowed = await connect("/mcp", await oauthToken("read send"));
    expect(await toolNames(allowed)).toContain("delete_draft");
    expect(allowed.getInstructions()).not.toContain('reconnect OpenMail and enable "Send mail"');
    expect((await call(allowed, "delete_draft", args)).isError).toBe(false);
    expect(api.state.drafts).toEqual([]);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });
  it("blocks readonly sessions and malformed versions before any API mutation", async () => {
    const { client, args } = await savedDraft();
    const readonly = await connect("/mcp/readonly", ACCOUNT_KEY);
    expect((await call(readonly, "delete_draft", args)).isError).toBe(true);
    for (const invalid of [{ draft_id: args.draft_id }, { ...args, updated_at: "invalid" }]) {
      expect((await call(client, "delete_draft", invalid)).isError).toBe(true);
    }
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toHaveLength(0);
  });
  it("enforces URL and credential inbox locks and retains foreign drafts", async () => {
    const { client, draft, args } = await savedDraft();
    const locked = await connect("/mcp/inbox/inbox-b", ACCOUNT_KEY);
    expect((await call(locked, "delete_draft", args)).isError).toBe(true);
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toHaveLength(0);
    const scoped = await connect("/mcp", INBOX_A_KEY);
    expect((await call(scoped, "delete_draft", { ...args, inbox_id: "inbox-b" })).isError).toBe(true);
    expect(api.calls("DELETE", /^\/v1\/drafts\//)).toHaveLength(0);
    draft.inboxId = "inbox-b";
    expect((await call(scoped, "delete_draft", args)).isError).toBe(true);
    expect(api.state.drafts).toEqual([draft]);
    expect((await call(client, "delete_draft", { ...args, inbox_id: "inbox-a" })).isError).toBe(true);
  });
  it("marks deletion as destructive and never implies sending", async () => {
    const { client } = await savedDraft();
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === "delete_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});

describe("search, forward, and delete", () => {
  it("search_mail asks the API for messages holding every word and reports the match count", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const hit = await call(client, "search_mail", { query: " invoice human ", inbox_id: "inbox-a", direction: "inbound" });
    expect(hit.isError).toBe(false);
    expect(hit.text).toContain("thread: thread-a1 · message: msg-a1");
    expect(hit.text).toMatch(/^1 message matches "invoice human"; showing 1–1, newest first\.$/m);
    expect(api.calls("GET", /\/v1\/inboxes\/inbox-a\/messages/).map((c) => c.path)).toEqual([
      "/v1/inboxes/inbox-a/messages?q=invoice+human&limit=10&offset=0&direction=inbound",
    ]);
    const miss = await call(client, "search_mail", { query: "invoice deals", inbox_id: "inbox-a" });
    expect(miss.text).toBe('No messages match "invoice deals".');
  });

  it("search_mail pages through matches with offset", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const all = await call(client, "search_mail", { query: "example", inbox_id: "inbox-a" });
    const total = Number(/^(\d+) messages? match/.exec(all.text)?.[1]);
    expect(total).toBeGreaterThan(1);
    const first = await call(client, "search_mail", { query: "example", inbox_id: "inbox-a", limit: 1 });
    expect(first.text).toContain(`showing 1–1, newest first. Pass offset 1 for more.`);
    const past = await call(client, "search_mail", { query: "example", inbox_id: "inbox-a", offset: total });
    expect(past.text).toBe(`No more messages match "example": all ${total} matches come before offset ${total}.`);
  });

  it("search_mail rejects a query the API would refuse", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "search_mail", { query: "a".repeat(201), inbox_id: "inbox-a" });
    expect(result.isError).toBe(true);
    expect(api.calls("GET", /\/v1\/inboxes\/inbox-a\/messages/)).toHaveLength(0);
  });

  it("search_mail on an inbox-scoped key cannot reach another inbox", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "search_mail", { query: "hello", inbox_id: "inbox-b" });
    expect(result.isError).toBe(true);
    expect(api.calls("GET", /\/v1\/inboxes\/inbox-b\/messages/)).toHaveLength(0);
  });

  it("forward_message sends the latest inbound as Fwd: from the thread's inbox, noting skipped attachments", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "forward_message", { thread_id: "thread-a1", to: "boss@example.com", note: "FYI" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("invoice.pdf");
    const [sent] = api.calls("POST", /^\/v1\/inboxes\/inbox-a\/send$/);
    const body = sent.body as { to: string; subject: string; body: string; threadId?: string };
    expect(body).toMatchObject({ to: "boss@example.com", subject: "Fwd: Invoice question" });
    expect(body.threadId).toBeUndefined();
    expect(body.body).toMatch(/^FYI\n\n---------- Forwarded message ----------\nFrom: human@example\.com/);
    expect(body.body).toContain("Where is my invoice?");
  });

  it("forward_message prints the original date in a readable form", async () => {
    api.state.threads["thread-a1"].messages.push({
      id: "msg-dated",
      direction: "inbound",
      fromAddr: "human@example.com",
      createdAt: "2026-10-14T21:21:29.238Z",
      bodyText: "Dated message",
    });
    const client = await connect("/mcp", ACCOUNT_KEY);
    await call(client, "forward_message", { thread_id: "thread-a1", message_id: "msg-dated", to: "boss@example.com" });
    const [sent] = api.calls("POST", /^\/v1\/inboxes\/inbox-a\/send$/);
    const body = (sent.body as { body: string }).body;
    expect(body).toContain("Date: 2026-10-14 21:21 UTC");
    expect(body).not.toContain("21:21:29.238Z");
  });

  it("forward_message refuses a message id that is not in the thread", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "forward_message", { thread_id: "thread-a1", message_id: "msg-b1", to: "x@example.com" });
    expect(result.isError).toBe(true);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("update_inbox sets auto-forwarding and says it waits for confirmation, then turns it off", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const on = await call(client, "update_inbox", { inbox_id: "inbox-a", forward_to: "me@gmail.com", forward_when: "needs_human" });
    expect(on.isError).toBe(false);
    expect(on.text).toContain("forwarding: me@gmail.com (needs_human, pending)");
    expect(on.text).toContain("confirmation link");
    expect(api.calls("PATCH", /^\/v1\/inboxes\/inbox-a$/)[0].body).toEqual({ forwardTo: "me@gmail.com", forwardWhen: "needs_human" });
    const off = await call(client, "update_inbox", { inbox_id: "inbox-a", forward_to: null });
    expect(off.text).toContain("forwarding: off");
  });

  it("delete_thread trashes the thread; delete_message removes one message", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const msg = await call(client, "delete_message", { thread_id: "thread-a1", message_id: "msg-a1" });
    expect(msg.isError).toBe(false);
    expect(api.state.threads["thread-a1"].messages).toHaveLength(0);
    const thread = await call(client, "delete_thread", { thread_id: "thread-a2" });
    expect(thread.isError).toBe(false);
    expect(thread.text).toContain("Trash");
    expect(api.state.threads["thread-a2"].trashed).toBe(true);
  });

  it("delete_message will not delete a message from another thread", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "delete_message", { thread_id: "thread-a1", message_id: "msg-b1" });
    expect(result.isError).toBe(true);
    expect(api.calls("DELETE", /^\/v1\/messages\//)).toHaveLength(0);
  });

  it("read_thread prints every message id so forward and delete can target one", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const result = await call(client, "read_thread", { thread_id: "thread-a2" });
    expect(result.text).toContain("message: msg-a2");
  });
});


describe("email drafts", () => {
  it.each(["create_draft", "edit_draft"])("%s exposes HTML only and rejects legacy body fields without an API request", async (tool) => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const schema = (await client.listTools()).tools.find(item => item.name === tool)!.inputSchema;
    expect(schema.properties).toHaveProperty("body_html");
    expect(schema.properties).not.toHaveProperty("body");
    expect(schema.properties).not.toHaveProperty("body_text");
    for (const field of ["body", "body_text", "bodyText"]) {
      const result = await call(client, tool, { draft_id: "d", updated_at: new Date().toISOString(), body_html: "<p>HTML</p>", [field]: "Plain override" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("body_html only");
    }
    expect(api.requests.filter(request => request.path.includes("/drafts"))).toHaveLength(0);
  });

  it.each(["oauth", "inbox key", "URL lock"])("edits saved content with %s without sending or replacing the supplied version", async (auth) => {
    const client = await connect(auth === "URL lock" ? "/mcp/inbox/inbox-a" : "/mcp", auth === "oauth" ? await oauthToken("read send") : auth === "inbox key" ? INBOX_A_KEY : ACCOUNT_KEY);
    await call(client, "create_draft", { inbox_id: "inbox-a", to: "reader@example.com", subject: "Proposal", body_html: "<p>Original</p>" });
    const original = { ...api.state.drafts![0] };
    const result = await call(client, "edit_draft", { draft_id: original.id, updated_at: original.updatedAt, body_html: "<p>Revised</p>" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("No email was sent");
    const patch = api.calls("PATCH", /\/drafts\/[^/]+$/);
    expect(patch).toHaveLength(1);
    expect(patch[0].body).toEqual({ updatedAt: original.updatedAt, bodyHtml: "<p>Revised</p>", ...(auth !== "oauth" ? { inboxId: "inbox-a" } : {}) });
    expect(api.state.drafts![0]).toMatchObject({ subject: original.subject, to: original.to, inboxId: original.inboxId, bodyText: "Revised", bodyHtml: "<p>Revised</p>" });
    expect(api.state.drafts![0].updatedAt).not.toBe(original.updatedAt);
    expect(result.text).toContain(`updated_at: ${api.state.drafts![0].updatedAt}`);
    const getCount = api.calls("GET", /\/drafts\/[^/]+$/).length;
    const stale = await call(client, "edit_draft", { draft_id: original.id, updated_at: original.updatedAt, subject: "Stale edit" });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("reconcile the requested changes");
    expect(api.state.drafts![0].subject).toBe(original.subject);
    expect(api.calls("PATCH", /\/drafts\/[^/]+$/)).toHaveLength(2);
    expect(api.calls("GET", /\/drafts\/[^/]+$/)).toHaveLength(getCount + (auth === "URL lock" ? 1 : 0));
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("preserves explicit clears and submits only HTML", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    await call(client, "create_draft", { to: "reader@example.com", cc: ["copy@example.com"], subject: "Draft", body_html: "<p>Original</p>" });
    const draft = api.state.drafts![0];
    const result = await call(client, "edit_draft", { draft_id: draft.id, updated_at: draft.updatedAt, to: null, cc: [], bcc: [], subject: "", body_html: "<p>Revised</p>" });
    expect(result.isError).toBe(false);
    expect(api.state.drafts![0]).toMatchObject({ to: null, cc: [], bcc: [], subject: "", bodyText: "Revised", bodyHtml: "<p>Revised</p>" });
    await call(client, "edit_draft", { draft_id: draft.id, updated_at: draft.updatedAt, body_html: "" });
    expect(api.state.drafts![0]).toMatchObject({ bodyText: "", bodyHtml: "" });
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it.each([
    {}, { body_html: null }, { to: "invalid" }, { updated_at: "invalid", subject: "Edit" },
  ])("rejects invalid edits before making draft requests: %j", async (fields) => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "edit_draft", { draft_id: "d", updated_at: new Date().toISOString(), ...fields });
    expect(result.isError).toBe(true);
    expect(api.requests.filter(request => request.path.includes("/drafts"))).toHaveLength(0);
  });

  it("retains a draft being sent and never retries the edit", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    await call(client, "create_draft", { subject: "Sending" });
    const draft = { ...api.state.drafts![0] };
    api.state.draftSendFailure = { status: 409, body: { error: "draft_sending", message: "Sending" } };
    const result = await call(client, "edit_draft", { draft_id: draft.id, updated_at: draft.updatedAt, subject: "Edit" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("draft_sending");
    expect(api.state.drafts).toEqual([draft]);
    expect(api.calls("PATCH", /\/drafts\/[^/]+$/)).toHaveLength(1);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("saves and reads an unsent draft, preserving recipients and HTML", async () => {
    const client = await connect("/mcp", await oauthToken("read send"));
    const result = await call(client, "create_draft", {
      inbox_id: "inbox-b", to: "reader@example.com", cc: ["copy@example.com"], bcc: ["private@example.com"],
      subject: "Review proposal", body_html: "<p>HTML proposal</p>",
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("No email was sent");
    expect(api.calls("POST", /^\/v1\/drafts$/)[0]?.body).toEqual({
      inboxId: "inbox-b", to: "reader@example.com", cc: ["copy@example.com"], bcc: ["private@example.com"],
      subject: "Review proposal", bodyHtml: "<p>HTML proposal</p>",
    });
    const draft = api.state.drafts![0];
    const read = await call(client, "get_draft", { inbox_id: "inbox-b", draft_id: draft.id });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("HTML proposal");
    expect(read.text).toContain("<p>HTML proposal</p>");
    expect(read.text).toContain(`updated_at: ${draft.updatedAt}`);
    expect(read.text).toContain("BCC: private@example.com");
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);
    expect(api.state.threads["thread-b1"].messages).toHaveLength(1);
  });

  it("shows reply context and every saved attachment before sending a console draft", async () => {
    const client = await connect("/mcp", await oauthToken("read send"));
    const draft = {
      id: "console-reply", inboxId: "inbox-a", threadId: "thread-a1", to: "reader@example.com",
      cc: [], bcc: [], subject: "Re: Review", bodyText: "Here are both files.", bodyHtml: null,
      createdAt: "2026-11-17T12:00:00.000Z", updatedAt: "2026-11-17T12:00:01.000Z",
      attachments: [
        { filename: "report.pdf", contentType: "application/pdf", sizeBytes: 12, url: "https://files.example/first?signature=one" },
        { filename: "report.pdf", contentType: "application/pdf", sizeBytes: 24, url: "https://files.example/second?signature=two" },
      ],
    };
    api.state.drafts = [draft];

    const read = await call(client, "get_draft", { draft_id: draft.id });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("reply thread: thread-a1");
    expect(read.text).toContain("Here are both files.");
    expect(read.text).toContain("Attachments (2):");
    expect(read.text).toContain("1. report.pdf (application/pdf, 12 bytes)");
    expect(read.text).toContain("2. report.pdf (application/pdf, 24 bytes)");
    expect(read.text).toContain(draft.attachments[0].url);
    expect(read.text).toContain(draft.attachments[1].url);
    expect(api.calls("POST", /\/send$/)).toHaveLength(0);

    const sent = await call(client, "send_draft", { draft_id: draft.id, updated_at: draft.updatedAt });
    expect(sent.isError).toBe(false);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)[0]?.body).toEqual({ updatedAt: draft.updatedAt });
    expect(api.calls("POST", /\/inboxes\/[^/]+\/send$/)).toHaveLength(0);
  });

  it("schedules a reviewed draft with its exact version and reports its scheduled-send ID", async () => {
    const client = await connect("/mcp", await oauthToken("read send"));
    await call(client, "create_draft", { inbox_id: "inbox-a", to: "reader@example.com", subject: "Ready", body_html: "<p>Ready</p>" });
    const draft = api.state.drafts![0];
    const sendAt = new Date(Date.now() + 3600000).toISOString();
    const args = { draft_id: draft.id, updated_at: draft.updatedAt, send_at: sendAt };
    expect((await call(client, "send_draft", { ...args, send_at: "" })).isError).toBe(true);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)).toHaveLength(0);
    const result = await call(client, "send_draft", args);
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Scheduled send: scheduled-1");
    expect(result.text).toContain(sendAt);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)[0]?.body).toEqual({ updatedAt: draft.updatedAt, sendAt });
  });

  it("sends the reviewed saved version once and removes the draft", async () => {
    const client = await connect("/mcp", await oauthToken("read send"));
    await call(client, "create_draft", { inbox_id: "inbox-a", to: "reader@example.com", subject: "Ready", body_html: "<p>Approved body</p>" });
    const draft = api.state.drafts![0];
    const args = { inbox_id: "inbox-a", draft_id: draft.id, updated_at: draft.updatedAt };
    const result = await call(client, "send_draft", args);
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Draft sent.");
    expect(result.text).toContain("status: sent");
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)[0]?.body).toEqual({ updatedAt: draft.updatedAt, inboxId: "inbox-a" });
    expect(api.state.drafts).toHaveLength(0);
    expect((await call(client, "send_draft", args)).isError).toBe(true);
  });

  it("retains a changed draft and requires reviewing its current version", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    await call(client, "create_draft", { to: "reader@example.com", subject: "Ready", body_html: "<p>Approved body</p>" });
    const draft = api.state.drafts![0];
    const result = await call(client, "send_draft", { draft_id: draft.id, updated_at: "2020-01-01T00:00:00.000Z" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Do not send automatically");
    expect(result.text).toContain("show the current recipients, subject, and full body to the user");
    expect(result.text).toContain("obtain approval");
    expect(result.text).not.toContain("Refresh before continuing");
    expect(api.state.drafts).toEqual([draft]);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)).toHaveLength(1);
    expect(api.calls("POST", /\/inboxes\/[^/]+\/send$/)).toHaveLength(0);
  });

  it("explains failed-send version changes and requires approval before retrying", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    await call(client, "create_draft", { to: "reader@example.com", subject: "Ready", body_html: "<p>Approved body</p>" });
    const draft = { ...api.state.drafts![0] };
    const args = { draft_id: draft.id, updated_at: draft.updatedAt };
    api.state.draftSendFailure = { status: 502, body: { error: "send_failed", message: "Sending failed. Your draft is saved. Refresh and try again." } };

    const result = await call(client, "send_draft", args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Do not retry automatically");
    expect(result.text).toContain("even though its content did not change");
    expect(result.text).toContain("obtain approval to retry");
    expect(result.text).not.toContain("Refresh and try again");
    expect(api.state.drafts![0]).toMatchObject({ ...draft, updatedAt: expect.any(String) });
    expect(api.state.drafts![0].updatedAt).not.toBe(draft.updatedAt);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)).toHaveLength(1);
    expect(api.calls("GET", /\/drafts\/[^/]+$/)).toHaveLength(0);

    api.state.draftSendFailure = undefined;
    const stale = await call(client, "send_draft", args);
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("draft_changed");
    expect(stale.text).toContain("A failed send can also advance updated_at");
    expect(api.state.drafts).toHaveLength(1);
    expect(api.calls("POST", /\/inboxes\/[^/]+\/send$/)).toHaveLength(0);
  });

  it("tells the agent to wait for a pending send without retrying or bypassing the draft", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    await call(client, "create_draft", { to: "reader@example.com", subject: "Ready", body_html: "<p>Approved body</p>" });
    const draft = { ...api.state.drafts![0] };
    api.state.draftSendFailure = { status: 409, body: { error: "draft_sending", message: "Sending is still being processed. Refresh and try again shortly." } };

    const result = await call(client, "send_draft", { draft_id: draft.id, updated_at: draft.updatedAt });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Do not retry now");
    expect(result.text).toContain("Wait and check the inbox");
    expect(result.text).toContain("a missing draft may already have been sent");
    expect(result.text).not.toContain("Refresh and try again");
    expect(api.state.drafts).toEqual([draft]);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)).toHaveLength(1);
    expect(api.calls("POST", /\/inboxes\/[^/]+\/send$/)).toHaveLength(0);
  });

  it("supports incomplete drafts and defaults to the locked inbox", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, "create_draft");
    expect(result.isError).toBe(false);
    expect(result.text).toContain("(no subject)");
    expect(result.text).toContain("(no recipient)");
    expect(result.text).toContain("(empty body)");
    expect(api.state.drafts![0].inboxId).toBe("inbox-a");
  });

  it("paginates and searches drafts using encoded query parameters", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    for (const subject of ["A & B first", "A & B second", "Other"]) {
      await call(client, "create_draft", { inbox_id: "inbox-a", subject });
    }
    const page = await call(client, "list_drafts", { inbox_id: "inbox-a", query: "A & B", limit: 1 });
    expect(page.isError).toBe(false);
    expect(page.text).toContain("1–1 of 2");
    expect(page.text).toContain("offset 1");
    expect(page.text).not.toContain("Other");
    expect(api.calls("GET", /drafts\?limit=1&offset=0&q=A\+%26\+B&inboxId=inbox-a$/)).toHaveLength(1);
    const next = await call(client, "list_drafts", { inbox_id: "inbox-a", query: "A & B", limit: 1, offset: 1 });
    expect(page.text).toContain("A & B second");
    expect(next.text).toContain("A & B first");
  });

  it.each(["/mcp/readonly", "/mcp?readonly=true"])("%s can read drafts but cannot create, edit or send them", async (path) => {
    const client = await connect(path, ACCOUNT_KEY);
    const names = await toolNames(client);
    expect(names).toContain("list_drafts");
    expect(names).toContain("get_draft");
    expect(names).not.toContain("create_draft");
    expect(names).not.toContain("edit_draft");
    expect((await call(client, "edit_draft", { draft_id: "d", updated_at: new Date().toISOString(), subject: "Blocked" })).isError).toBe(true);
    expect(api.calls("PATCH", /drafts/)).toHaveLength(0);
    expect(names).not.toContain("send_draft");
    expect((await call(client, "send_draft", { draft_id: "draft-1", updated_at: new Date().toISOString() })).isError).toBe(true);
    const result = await call(client, "create_draft", { subject: "Blocked" });
    expect(result.isError).toBe(true);
    expect(api.calls("POST", /drafts$/)).toHaveLength(0);
  });

  it("OAuth requires send scope for saving, editing and sending drafts", async () => {
    const client = await connect("/mcp", await oauthToken("read"));
    expect(await toolNames(client)).not.toContain("create_draft");
    expect(await toolNames(client)).not.toContain("edit_draft");
    expect((await call(client, "edit_draft", { draft_id: "d", updated_at: new Date().toISOString(), subject: "Blocked" })).isError).toBe(true);
    expect(api.calls("PATCH", /drafts/)).toHaveLength(0);
    expect(await toolNames(client)).not.toContain("send_draft");
    expect((await call(client, "send_draft", { draft_id: "draft-1", updated_at: new Date().toISOString() })).isError).toBe(true);
    const result = await call(client, "create_draft", { subject: "Blocked" });
    expect(result.isError).toBe(true);
    expect(api.calls("POST", /drafts$/)).toHaveLength(0);
  });

  it.each(["create_draft", "list_drafts", "edit_draft", "send_draft"])("%s refuses another inbox before touching its API", async (tool) => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const result = await call(client, tool, { inbox_id: "inbox-b", draft_id: "other-draft", updated_at: new Date().toISOString() });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/doesn't have access/);
    expect(api.requests.filter((request) => request.path.includes("/drafts"))).toHaveLength(0);
  });

  it("rejects invalid recipients and pagination without making draft requests", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    expect((await call(client, "create_draft", { inbox_id: "inbox-a", to: "not-an-email" })).isError).toBe(true);
    expect((await call(client, "list_drafts", { offset: -1 })).isError).toBe(true);
    expect((await call(client, "send_draft", { draft_id: "draft-1" })).isError).toBe(true);
    expect((await call(client, "send_draft", { draft_id: "draft-1", updated_at: "invalid" })).isError).toBe(true);
    expect((await call(client, "list_drafts", { limit: 101 })).isError).toBe(true);
    expect(api.requests.filter((request) => request.path.includes("/drafts"))).toHaveLength(0);
  });

  it("requires an owning inbox on create and never changes it when sending", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const required = (await client.listTools()).tools.find(tool => tool.name === "create_draft")?.inputSchema.required;
    expect(required).toContain("inbox_id");
    expect((await call(client, "create_draft", { subject: "Missing sender" })).isError).toBe(true);
    expect(api.calls("POST", /^\/v1\/drafts$/)).toHaveLength(0);
    expect(api.calls("GET", /^\/v1\/inboxes/)).toHaveLength(0);

    await call(client, "create_draft", { inbox_id: "inbox-a", subject: "From A", to: "reader@example.com", body_html: "<p>Review me</p>" });
    await call(client, "create_draft", { inbox_id: "inbox-b", subject: "From B" });
    const listed = await call(client, "list_drafts");
    expect(listed.text).toContain("From A");
    expect(listed.text).toContain("inbox: inbox-a");
    expect(listed.text).toContain("From B");
    expect(listed.text).toContain("inbox: inbox-b");
    const draft = api.state.drafts!.find(row => row.inboxId === "inbox-a")!;
    const sent = await call(client, "send_draft", { draft_id: draft.id, updated_at: draft.updatedAt, inbox_id: "inbox-b" });
    expect(sent.isError).toBe(true);
    expect(sent.text).toContain("draft_inbox_locked");
    expect(api.state.drafts!.find(row => row.id === draft.id)?.inboxId).toBe("inbox-a");
  });

  it("distinguishes replies from forwards and combines inbox, pod, source and text filters", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const reply = await call(client, "create_draft", { inbox_id: "inbox-a", thread_id: "thread-a1" });
    expect(reply.text).toContain("reply thread: thread-a1");
    expect(reply.text).toContain("source thread: thread-a1");
    expect(reply.text).toContain("Re: " + api.state.threads["thread-a1"].subject);
    const forward = await call(client, "create_draft", { inbox_id: "inbox-a", source_thread_id: "thread-a1", subject: "Forward this" });
    expect(forward.text).toContain("source thread: thread-a1");
    expect(forward.text).not.toContain("reply thread:");
    await call(client, "create_draft", { inbox_id: "inbox-a", subject: "Forward unrelated" });
    const filters = { inbox_id: "inbox-a", pod_id: "pod-1", source_thread_id: "thread-a1", query: "Forward" };
    const page = await call(client, "list_drafts", filters);
    expect(page.text).toContain("1–1 of 1");
    expect(page.text).toContain("Forward this");
    expect((await call(client, "list_drafts", { ...filters, pod_id: "pod-2" })).text).toContain("Total: 0");
    const invalid = await call(client, "create_draft", { inbox_id: "inbox-a", source_thread_id: "thread-a1", thread_id: "thread-a2" });
    expect(invalid.isError).toBe(true);
    expect((await call(client, "create_draft", { inbox_id: "inbox-b", source_thread_id: "thread-a1" })).isError).toBe(true);
  });

  it("uploads files and complete To, Cc and Bcc lists in one multipart field each", async () => {
    const client = await connect("/mcp", INBOX_A_KEY);
    const cid = "inline-01234567-89ab-cdef-0123-456789abcdef@openmail";
    const html = `<p>See report</p><img src="cid:${cid}">`;
    const bytes = Buffer.from([0, 128, 255]);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=";
    const to = ["main@example.com", "second@example.com"];
    const cc = ["one@example.com", "two@example.com"];
    const saved = await call(client, "create_draft", {
      thread_id: "thread-a1", body_html: html, to, cc, bcc: ["private@example.com"],
      attachments: [{ filename: "report.bin", content_type: "application/octet-stream", content_base64: bytes.toString("base64") }],
      inline_images: [{ content_id: cid, content_type: "image/png", content_base64: png }],
    });
    expect(saved.isError).toBe(false);
    expect(saved.text).toContain("report.bin (application/octet-stream, 3 bytes)");
    expect(saved.text).toContain("content id: " + cid);
    const req = api.calls("POST", /^\/v1\/drafts$/)[0];
    expect(req.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    const form = req.body as FormData;
    expect(form.get("inboxId")).toBe("inbox-a");
    expect(form.get("bodyHtml")).toBe(html);
    expect(form.get("threadId")).toBe("thread-a1");
    expect(form.get("to")).toBe(JSON.stringify(to));
    expect(form.get("cc")).toBe(JSON.stringify(cc));
    expect(form.get("bcc")).toBe(JSON.stringify(["private@example.com"]));
    expect(saved.text).toContain("To: " + to.join(", "));
    const draft = api.state.drafts![0];
    const replacement = [...to].reverse();
    const edited = await call(client, "edit_draft", { draft_id: draft.id, updated_at: draft.updatedAt, to: replacement });
    expect(edited.isError).toBe(false);
    expect(edited.text).toContain("To: " + replacement.join(", "));
    expect(api.calls("PATCH", /\/v1\/drafts\//)[0].body).toMatchObject({ to: replacement });
    const file = form.get("attachments") as File;
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
    const image = form.get("inlineImages") as File;
    expect(image.name).toBe(cid);
    expect(Buffer.from(await image.arrayBuffer()).toString("base64")).toBe(png);
  });

  it("enforces URL inbox locks before showing, editing or sending another inbox's draft", async () => {
    const account = await connect("/mcp", ACCOUNT_KEY);
    await call(account, "create_draft", { inbox_id: "inbox-b", to: "reader@example.com", subject: "Private", body_html: "<p>Private content</p>" });
    const draft = api.state.drafts![0];
    const locked = await connect("/mcp/inbox/inbox-a", ACCOUNT_KEY);
    const read = await call(locked, "get_draft", { draft_id: draft.id });
    expect(read.isError).toBe(true);
    expect(read.text).not.toContain("Private content");
    const send = await call(locked, "send_draft", { draft_id: draft.id, updated_at: draft.updatedAt });
    expect(send.isError).toBe(true);
    const edit = await call(locked, "edit_draft", { draft_id: draft.id, updated_at: draft.updatedAt, subject: "Blocked" });
    expect(edit.isError).toBe(true);
    expect(edit.text).not.toContain("Private content");
    expect(api.calls("PATCH", /drafts/)).toHaveLength(0);
    expect(api.calls("POST", /\/drafts\/[^/]+\/send$/)).toHaveLength(0);
  });

  it("marks draft creation as a non-destructive write that may import external images", async () => {
    const client = await connect("/mcp", ACCOUNT_KEY);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "create_draft")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
    });
    expect(tools.find((tool) => tool.name === "send_draft")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true,
    });
    expect(tools.find((tool) => tool.name === "edit_draft")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true,
    });
    for (const name of ["list_drafts", "get_draft"]) {
      expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
  });
});
