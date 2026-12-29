import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { SessionContext, ToolName } from "./session.js";
import { assertLockedInbox, lockedInboxId, sessionToolAccess, setupToolUnavailableReason } from "./session.js";
import { draftFields, draftPayload, editDraftFields, editDraftPayload, type DraftInput, type EditDraftInput } from "./draft.js";
import { recipientInput, messageTo, recipientText, type MessageRecipients } from "./recipients.js";
import { getDocs, searchDocs } from "./docs.js";
import {
  ATTACHMENT_INLINE_LIMIT,
  buildAttachmentContent,
  formatByteSize,
  resolveMime,
  specificMime,
  tooLargeMessage,
} from "./attachment.js";
import { ApiError, PayloadTooLargeError, type MeResponse, type OpenMailApi } from "./openmail.js";
import {
  formatApiError,
  formatDns,
  formatInbox,
  formatInboxes,
  formatInboxKey,
  formatInboxKeys,
  formatMailClientSettings,
  type InboxApiKey,
  type MailClientSettings,
  formatFolders,
  formatFolderMessages,
  type MailFolder,
  type FolderItem,
  formatMe,
  formatThread,
  formatSearch,
  formatTimestamp,
  formatDraft,
  formatDrafts,
  type Draft,
} from "./format.js";

function text(markdown: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: markdown }], isError };
}

function attachmentReference(args: Record<string, unknown>) {
  const messageId = String(args.message_id);
  const filename = typeof args.filename === "string" ? args.filename : undefined;
  const selector = typeof args.attachment_id === "string" ? args.attachment_id : filename;
  if (!selector) throw new Error("Pass attachment_id or filename from read_thread.");
  return {
    messageId, selector, filename,
    path: `/v1/attachments/${encodeURIComponent(messageId)}/${encodeURIComponent(selector)}`,
  };
}

const CC_SCHEMA = z.array(z.string().email()).optional().describe("People to copy on the email. Every recipient sees who was copied.");
const BCC_SCHEMA = z
  .array(z.string().email())
  .optional()
  .describe("Blind copies, hidden from To and Cc. For CRM logging addresses (HubSpot, Salesforce).");

/** `cc`/`bcc` for a send body; empty lists are omitted so the request matches a plain send. */
function copies(args: { cc?: unknown; bcc?: unknown }): { cc?: string[]; bcc?: string[] } {
  const cc = args.cc as string[] | undefined;
  const bcc = args.bcc as string[] | undefined;
  return { ...(cc?.length ? { cc } : {}), ...(bcc?.length ? { bcc } : {}) };
}

/** Each unread thread costs one extra API read, so the page stays small. */
const UNREAD_MAX = 20;
const SEARCH_MAX = 25;
/** The API rejects longer `q` values. */
const SEARCH_QUERY_MAX = 200;

type SearchHit = MessageRecipients & {
  id: string;
  threadId: string;
  direction: string;
  fromAddr: string;
  subject?: string | null;
  bodyText?: string | null;
  createdAt?: string;
};

const THREAD_ID = z
  .string()
  .describe("Thread id from list_unread_threads, search_mail, or send_email output, not a message id.");
const DOMAIN_REF = z
  .string()
  .describe("Domain id or name (e.g. mail.acme.com) from list_domains or add_domain.");
const POD_ID = z
  .string()
  .optional()
  .describe("Pod to create the inbox in; list_domains shows each domain's pod. Omit to use the custom domain's pod, or the default pod for omail.sh.");
const MAILBOX_NAME = z
  .string()
  .optional()
  .describe("Local part of the new address (the `support` in support@omail.sh). Omit to auto-generate one.");
const DISPLAY_NAME = z
  .string()
  .optional()
  .describe("Sender name recipients see next to the address, e.g. `Acme Support`. Omit to create the inbox without one; recipients then see only the address.");
const INBOX_DOMAIN = z
  .string()
  .optional()
  .describe("omail.sh (default) or a verified custom domain from list_domains.");
const sendAt = z.string().datetime({ offset: true }).describe("Delivery time with timezone, 30 seconds to 30 days ahead.");
const INBOX_ID = z
  .string()
  .optional()
  .describe("Inbox id from list_inboxes. Omit to use the session's locked inbox, or else the account's first inbox.");

type DomainRow = { id: string; domain: string; status: string; podId?: string | null };

async function listDomains(api: OpenMailApi): Promise<DomainRow[]> {
  const domains: DomainRow[] = [];
  const limit = 100;
  // Name resolution and pod inference need every visible domain, not just
  // the newest page. Keep using this credential so API scope still applies.
  while (true) {
    const listed = (await api.get(`/v1/domains?limit=${limit}&offset=${domains.length}`)) as {
      data?: DomainRow[];
      total?: number;
    };
    const rows = listed.data ?? [];
    domains.push(...rows);
    if (rows.length === 0 || (listed.total !== undefined ? domains.length >= listed.total : rows.length < limit)) {
      return domains;
    }
  }
}

/**
 * Agents pass the domain name as often as the id (list_domains used to print
 * only names), which 404'd. Accept either.
 */
async function resolveDomainId(api: OpenMailApi, ref: string): Promise<string> {
  if (!ref.includes(".")) return ref;
  const wanted = ref.trim().toLowerCase();
  const match = (await listDomains(api)).find((d) => d.domain.toLowerCase() === wanted);
  if (!match) {
    throw new Error(
      `Couldn't find ${ref} among the domains available to this connection. Check list_domains and confirm you're connected to the right account with access to the domain. If it hasn't been added yet, add it first.`,
    );
  }
  return match.id;
}

/**
 * A custom domain scoped to a pod only works for inboxes in that pod; without
 * a podId the API uses the default pod and rejects it. Fill the pod in from
 * the domain itself so the caller does not have to know.
 */
async function podForDomain(
  api: OpenMailApi,
  domain: unknown,
  podId: unknown,
): Promise<string | undefined> {
  if (typeof podId === "string" && podId) return podId;
  if (typeof domain !== "string" || !domain) return undefined;
  const wanted = domain.trim().toLowerCase();
  // Best effort: if the lookup fails, let the create call report the real error.
  const rows = await listDomains(api).catch(() => [] as DomainRow[]);
  return rows.find((d) => d.domain.toLowerCase() === wanted)?.podId ?? undefined;
}

function consoleOrigin(): string {
  return (process.env.CONSOLE_ORIGIN || "https://console.openmail.sh").replace(/\/+$/, "");
}

function inboxSettingsUrl(inboxId: string): string {
  return `${consoleOrigin()}/inboxes/${encodeURIComponent(inboxId)}/settings`;
}

/**
 * An OAuth session is a person chatting through a client (Claude, Cursor).
 * Anything a tool returns lands in that transcript, so a raw API key would be
 * exposed the moment it is minted — and the session does not need one: it is
 * already authenticated. Keys are for a *different*, headless agent, so send
 * the person to the console, where the token is shown once in the browser.
 */
function keyViaConsole(inbox: { id: string; address?: string | null }, mailAccess = false): string {
  const where = inbox.address ? ` scoped to ${inbox.address}` : "";
  if (mailAccess) {
    return [
      "No key was minted: this session is signed in with OAuth, and a raw key returned here would sit in the chat transcript.",
      `To give a mail app its password, create a key with IMAP / SMTP access in the console under Inbox settings → IMAP / SMTP (shown once, in your browser): ${inboxSettingsUrl(inbox.id)}`,
    ].join("\n");
  }
  return [
    "No key was minted: this session is signed in with OAuth, so it already has access, and a raw key returned here would sit in the chat transcript.",
    `If a separate agent needs its own key, mint one${where} in the console (shown once, in your browser): ${consoleOrigin()}/settings`,
  ].join("\n");
}

function fail(err: unknown) {
  if (err instanceof ApiError) return text(formatApiError(err), true);
  return text(err instanceof Error ? err.message : "Something went wrong. Try again in a moment.", true);
}

const SIGN_IN = "You're not signed in to OpenMail. Connect your OpenMail account (or add an API key) and try again.";
const signIn = () => text(SIGN_IN, true);

function toolDesc(parts: {
  purpose: string;
  notFor: string;
  when: string;
  triggers: string;
  /** What the markdown result contains, so the agent knows it answers the request. */
  returns?: string;
}): string {
  return [
    `Purpose: ${parts.purpose}`,
    ...(parts.returns ? [`Returns: ${parts.returns}`] : []),
    `NOT for: ${parts.notFor}`,
    `When to use: ${parts.when}`,
    `Trigger phrases: ${parts.triggers}`,
  ].join("\n");
}

type ThreadMessages = {
  threadId: string;
  inboxId: string;
  total?: number;
  hasMore?: boolean;
  subject: string | null;
  data?: Array<MessageRecipients & {
    id: string;
    direction: string;
    fromAddr: string;
    createdAt?: string;
    bodyText?: string | null;
    bodyHtml?: string | null;
    autoReplyable?: boolean | null;
    category?: string | null;
    attachments?: Array<{ id?: string; filename: string }>;
  }>;
};

async function loadThread(
  ctx: SessionContext,
  api: OpenMailApi,
  threadId: string,
  options: { limit?: number; before?: string } = {},
): Promise<ThreadMessages> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.before) query.set("before", options.before);
  const path = `/v1/threads/${encodeURIComponent(threadId)}/messages`;
  const page = (await api.get(query.size ? `${path}?${query}` : path)) as ThreadMessages;
  assertLockedInbox(ctx, page.inboxId);
  return page;
}

// A target message or the latest inbound sender may be several pages back.
// Check the inbox lock on every page and retain at most one fallback message.
async function findThreadMessage(
  ctx: SessionContext, api: OpenMailApi, threadId: string,
  options: { messageId?: string; fallback?: "outbound" | "latest" } = {},
) {
  const seen = new Set<string>();
  let before: string | undefined;
  let fallback: NonNullable<ThreadMessages["data"]>[number] | undefined;
  for (;;) {
    const page = await loadThread(ctx, api, threadId, { before });
    const messages = [...(page.data ?? [])].reverse();
    const match = messages.find(m => options.messageId !== undefined
      ? m.id === options.messageId : m.direction === "inbound");
    if (options.messageId === undefined && !fallback) {
      if (options.fallback === "latest") fallback = messages[0];
      if (options.fallback === "outbound") fallback = messages.find(m => m.direction === "outbound" && messageTo(m));
    }
    if (match || !page.hasMore) {
      return { inboxId: page.inboxId, subject: page.subject, message: match ?? fallback };
    }
    before = page.data?.[0]?.id;
    if (!before || seen.has(before)) throw new Error("Cannot continue reading older thread messages.");
    seen.add(before);
  }
}

type ResolvedInbox = { id: string; address?: string | null; defaulted: boolean };

async function resolveInbox(
  ctx: SessionContext,
  api: OpenMailApi | null,
  requested?: string,
): Promise<ResolvedInbox> {
  const locked = lockedInboxId(ctx);
  if (locked) {
    // Never silently substitute: an explicit inbox_id that is not the locked
    // one is an error, so the caller learns its credential cannot see it.
    if (requested) assertLockedInbox(ctx, requested);
    return { id: locked, defaulted: false };
  }
  if (requested) return { id: requested, defaulted: false };
  if (!api) throw new Error(SIGN_IN);
  const listed = (await api.get("/v1/inboxes?limit=1")) as {
    data?: Array<{ id: string; address?: string | null }>;
  };
  const first = listed.data?.[0];
  if (!first?.id) throw new Error("This account has no inbox yet. Create one first, then try again.");
  return { id: first.id, address: first.address, defaulted: true };
}

async function resolveInboxId(
  ctx: SessionContext,
  api: OpenMailApi | null,
  requested?: string,
): Promise<string> {
  return (await resolveInbox(ctx, api, requested)).id;
}

/**
 * `/mcp/inbox/{ref}` takes an id, but people paste the address they can see
 * (`agent@omail.sh`). Map an address (primary or active alias) to its inbox id
 * so the lock means what they meant. No match returns the address unchanged:
 * tools then 404 and the session explains the bad lock. API failures throw.
 */
export async function resolveUrlInboxLock(api: OpenMailApi, ref: string): Promise<string> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(ref);
  } catch {
    return ref;
  }
  // Ids are used raw, as before. Only a plain address is decoded: a decoded
  // `/` or `..` would otherwise steer tool calls to other API paths.
  if (!/^[^@\s/\\?#]+@[^@\s/\\?#]+$/.test(decoded)) return ref;
  const wanted = decoded.toLowerCase();
  const listed = (await api.get(`/v1/inboxes?address=${encodeURIComponent(wanted)}&limit=1`)) as {
    data?: Array<{ id: string; address?: string | null; aliases?: Array<{ address: string; active: boolean }> }>;
  };
  // Check the match here too: an API without the filter returns any inbox.
  const match = listed.data?.find(
    (row) =>
      row.address?.toLowerCase() === wanted ||
      row.aliases?.some((alias) => alias.active && alias.address.toLowerCase() === wanted),
  );
  return match ? match.id : decoded;
}

/**
 * Hints clients use to decide how much to ask the user before running a tool.
 * Without them ChatGPT and Claude treat every tool as a destructive write and
 * prompt on each call — including reads. Every hint is set explicitly so no
 * client falls back to the spec defaults (destructive, open world).
 */
const hints = (
  title: string,
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint: boolean,
): ToolAnnotations => ({ title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
/** GETs against the OpenMail API (or its docs): no state change, safe to repeat. */
const read = (title: string) => hints(title, true, false, true, false);

const TOOL_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  search_docs: read("Search OpenMail docs"),
  get_docs: read("Fetch a docs page"),
  auth_me: read("Who am I"),
  list_inboxes: read("List inboxes"),
  get_inbox: read("Show inbox"),
  get_mail_client_settings: read("Mail app (IMAP / SMTP) settings"),
  create_folder: hints("Create folder", false, false, false, false),
  rename_folder: hints("Rename folder", false, true, true, false),
  delete_folder: hints("Delete folder", false, true, true, false),
  move_message: hints("Move message", false, true, true, false),
  restore_message: hints("Restore message", false, true, true, false),
  list_scheduled_sends: read("List scheduled sends"),
  reschedule_scheduled_send: hints("Reschedule scheduled send", false, true, true, false),
  cancel_scheduled_send: hints("Cancel scheduled send", false, true, true, false),
  list_folders: read("List mail folders"),
  list_folder_messages: read("Browse a mail folder"),
  list_drafts: read("List email drafts"),
  get_draft: read("Read email draft"),
  send_draft: hints("Send saved draft", false, true, true, true),
  delete_draft: hints("Delete saved draft", false, true, true, false),
  create_draft: hints("Save email draft", false, false, false, true),
  edit_draft: hints("Edit email draft", false, true, true, true),
  list_unread_threads: read("List unread threads"),
  read_thread: read("Read thread"),
  get_attachment: read("Get attachment"),
  get_attachment_text: read("Read attachment"),
  list_domains: read("List domains"),
  get_domain: read("Show domain DNS"),
  search_mail: read("Search mail"),
  // Creates something new; running it twice creates two. Not destructive.
  send_mcp_feedback: hints("Send feedback to OpenMail", false, false, false, false),
  setup_agent_email: hints("Set up agent inbox", false, false, false, false),
  create_inbox: hints("Create inbox", false, false, false, false),
  mint_inbox_key: hints("Mint inbox API key", false, false, false, false),
  // Turning access off signs mail apps out; repeating converges on the same state.
  set_inbox_key_mail_access: hints("Set inbox key IMAP / SMTP access", false, true, true, false),
  add_domain: hints("Add custom domain", false, false, false, false),
  // Updates stored status / read flag; repeating converges on the same state.
  verify_domain: hints("Verify domain DNS", false, false, true, false),
  mark_thread_read: hints("Mark thread read", false, false, true, false),
  // Changes where inbound mail is copied: not destructive, but reaches outside.
  update_inbox: hints("Update inbox settings", false, false, true, true),
  // Thread delete moves to Trash (restorable 30 days); message delete does not.
  delete_thread: hints("Delete thread", false, true, true, false),
  delete_message: hints("Delete message", false, true, true, false),
  // Mail leaves the system and cannot be recalled: destructive + open world.
  forward_message: hints("Forward message", false, true, false, true),
  send_email: hints("Send email", false, true, false, true),
  reply_to_thread: hints("Reply to thread", false, true, false, true),
};

/** Sent in `initialize`; recommend only tools this connection can use. */
function serverInstructions(ctx: SessionContext, allowed: Set<ToolName>): string {
  const instructions = [
    "OpenMail gives the agent its own email inboxes.",
    "Only call tools returned by tools/list for this connection. Permissions can differ between connections; refresh the available tools after reconnecting.",
    "Never invent From addresses or paste API keys into chat.",
  ];
  if (allowed.has("auth_me")) {
    instructions.push("Use auth_me to identify the current organization, plan and inbox access for this credential.");
  }
  if (allowed.has("setup_agent_email")) {
    instructions.push("No inbox yet: setup_agent_email (plan first, then execute=true).");
  } else {
    instructions.push(setupToolUnavailableReason(ctx, "setup_agent_email")!);
  }
  if (allowed.has("list_unread_threads")) {
    const loop = (["list_unread_threads", "read_thread", "reply_to_thread", "mark_thread_read"] as const)
      .filter((name) => allowed.has(name));
    instructions.push(`Mailbox loop: ${loop.join(" → ")}. It lists machine mail too; only reply to threads marked autoReplyable: yes.`);
    instructions.push("For the latest or most recent email, call list_unread_threads with include_read: true. It lists machine mail too, flagged autoReplyable: no.");
  }
  if (allowed.has("get_attachment")) {
    instructions.push("Attachments: get_attachment returns the file (images included). get_attachment_text returns extracted text only.");
  }
  if (allowed.has("send_email")) {
    instructions.push("Use reply_to_thread for replies and send_email only for new conversations.");
  }
  if (allowed.has("create_draft")) {
    instructions.push("Use create_draft to save an unsent email in its sending inbox. Pass thread_id for a reply or source_thread_id alone for a forward. Saving a draft never sends email.");
  }
  if (allowed.has("get_draft")) {
    instructions.push("Use list_drafts and get_draft to find and review saved drafts.");
  }
  if (allowed.has("send_draft")) {
    instructions.push("Use send_draft with the reviewed draft updated_at when the user asks to send it. If a draft changed, show its current recipients and content to the user for approval before retrying.");
  }
  if (allowed.has("edit_draft")) {
    instructions.push("Use edit_draft to change a saved draft without sending. Read it with get_draft first, pass its exact updated_at, and change only requested fields. On a version conflict, read and reconcile the current content before another edit; never automatically overwrite newer edits.");
  }
  if (allowed.has("delete_draft")) {
    instructions.push("Use delete_draft only when asked to discard a saved draft. Pass its exact updated_at from get_draft; never refresh a stale version and delete automatically. Deletion removes attachments and cannot cancel a pending send.");
  } else if (ctx.authKind === "oauth" && !ctx.readonly && allowed.has("get_draft")) {
    instructions.push('Draft creation, editing and deletion require send permission. If requested, reconnect OpenMail and enable "Send mail", then refresh tools. Refreshing an access token does not add a missing permission.');
  }
  if (allowed.has("list_inboxes")) {
    instructions.push("Pass inbox_id when the account has more than one inbox (list_inboxes).");
  }
  if (allowed.has("get_mail_client_settings")) {
    instructions.push("To read or send an inbox's mail in Apple Mail, Outlook, Thunderbird or on a phone, call get_mail_client_settings for the IMAP / SMTP settings.");
  }
  if (allowed.has("add_domain")) {
    instructions.push("Custom domains: add_domain → user publishes DNS → verify_domain.");
  }
  if (allowed.has("search_docs")) {
    instructions.push("Unsure how something works: search_docs, then get_docs.");
  }
  return instructions.join("\n");
}

export const SERVER_VERSION = "0.5.0";

export function createMcpServer(input: {
  ctx: SessionContext;
  api: OpenMailApi | null;
  me: MeResponse | null;
}): McpServer {
  const { ctx, api, me } = input;
  const { tools, missingConsent } = sessionToolAccess(ctx);
  const allowed = new Set(tools);
  const server = new McpServer(
    {
      name: "openmail",
      title: "OpenMail",
      version: SERVER_VERSION,
      description:
        "OpenMail is an email inbox for AI agents. Read autoReplyable mail (people and other agents; not spam, bulk, or bounces) and reply in-thread. Do not invent From addresses. Hosted URL: https://mcp.openmail.sh/mcp (sign in required; docs only at /mcp/public)",
      websiteUrl: "https://openmail.sh",
      icons: [{ src: "https://openmail.sh/apple-touch-icon.png", mimeType: "image/png", sizes: ["180x180"] }],
    },
    { instructions: serverInstructions(ctx, allowed) },
  );

  // The SDK installs tools/call on the first registration. Wrap that callback
  // through its public setter so calls missing consent get an actionable error,
  // while normal dispatch, validation, and later analytics instrumentation stay
  // with the SDK. Do not register denied tools or access its private registry.
  const setRequestHandler = server.server.setRequestHandler;
  server.server.setRequestHandler = (schema, handler) => {
    setRequestHandler.call(server.server, schema, async (request, extra) => {
      const parsed = CallToolRequestSchema.safeParse(request);
      if (parsed.success) {
        const { name, arguments: args } = parsed.data.params;
        const reason = setupToolUnavailableReason(ctx, name);
        if (reason) return text(reason, true);
        const permission = missingConsent.get(name);
        if (permission) {
          return text(
            `This connection lacks permission for this operation. If the user needs it, ask them to reconnect OpenMail and enable "${permission}", then refresh the available tools.`,
            true,
          );
        }
        // Check before SDK validation strips fields absent from the tool schema.
        if ((name === "create_draft" || name === "edit_draft") && allowed.has(name)) {
          if (args && ["body", "body_text", "bodyText"].some(field => field in args)) {
            return text("Drafts accept body_html only. OpenMail generates the plain-text fallback automatically.", true);
          }
        }
      }
      return handler(request, extra);
    });
  };

  // A URL lock (/mcp/inbox/{id}) is taken on trust from the path, so it can
  // name an inbox this organisation does not have: a typo, an address instead
  // of an id, or an inbox in another organisation than the one signed in.
  const missingUrlLock = () =>
    `This connection is locked by its URL to inbox ${ctx.inboxId}, but this organisation (${me?.customerId ?? "unknown"}) has no inbox with that id or address. ` +
    "Check the inbox in the OpenMail console, make sure you signed in to the organisation that owns it, or connect to https://mcp.openmail.sh/mcp without an inbox in the URL.";
  const isInboxNotFound = (err: unknown) =>
    err instanceof ApiError && err.status === 404 && err.message === "Inbox not found";

  const add = (
    name: ToolName,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    handler: (args: Record<string, unknown>) => Promise<CallToolResult>,
  ) => {
    if (!allowed.has(name)) return;
    server.registerTool(
      name,
      { title: TOOL_ANNOTATIONS[name].title, description, inputSchema: schema, annotations: TOOL_ANNOTATIONS[name] },
      async (args) => {
        try {
          return await handler(args as Record<string, unknown>);
        } catch (err) {
          if (ctx.inboxId && isInboxNotFound(err)) return text(missingUrlLock(), true);
          return fail(err);
        }
      },
    );
  };

  add(
    "search_docs",
    toolDesc({
      purpose: "Ranked OpenMail docs with citations.",
      notFor: "Reading a customer's mail or sending email.",
      when: "Before calling mailbox tools, or when unsure of an API field.",
      triggers: "how does openmail work, mcp setup, send email docs",
      returns: "Up to 5 matching docs sections, each with its title, source URL, and an excerpt.",
    }),
    {
      query: z
        .string()
        .describe("The topic or question to look up in the OpenMail docs, e.g. `verify custom domain` or `inbox api key`. Ranked by keyword match."),
    },
    async (args) => text(await searchDocs(String(args.query ?? ""))),
  );

  add(
    "get_docs",
    toolDesc({
      purpose: "Fetch one OpenMail docs page.",
      notFor: "Arbitrary web browsing.",
      when: "You have a docs.openmail.sh or openmail.sh URL from search_docs.",
      triggers: "open the quickstart, fetch llms.txt",
      returns: "The page text (markdown when available), cut off after 20,000 characters.",
    }),
    {
      url: z
        .string()
        .optional()
        .describe("Page to fetch, usually a Source URL from search_docs. Only openmail.sh and docs.openmail.sh pages work. Omit for the OpenMail llms.txt overview."),
    },
    async (args) => text(await getDocs(String(args.url ?? ""))),
  );

  add(
    "auth_me",
    toolDesc({
      purpose: "Identify the current OpenMail organization and the access granted to this credential.",
      notFor: "Listing other customers or switching orgs.",
      when: "First authenticated call, or after a 403.",
      triggers: "who am I, which organization am I connected to, what can I access",
      returns: "Customer id, plan, API key scope, OAuth scopes (if any), and the locked inbox id when the credential is limited to one inbox.",
    }),
    {},
    async () => {
      if (!me) return signIn();
      const report = formatMe({ ...me, inboxId: ctx.inboxId || ctx.apiKeyInboxId });
      if (ctx.inboxId && api) {
        try {
          await api.get(`/v1/inboxes/${encodeURIComponent(ctx.inboxId)}`);
        } catch (err) {
          if (isInboxNotFound(err)) return text(`${report}\n\n${missingUrlLock()}`, true);
          // Anything else (403, 5xx) is not evidence the lock is wrong.
        }
      }
      return text(report);
    },
  );

  add(
    "send_mcp_feedback",
    toolDesc({
      purpose: "Report a bug or friction in this MCP to OpenMail.",
      notFor: "Emailing a third party.",
      when: "A tool was confusing, wrong, or blocked you incorrectly.",
      triggers: "this tool is wrong, report friction",
      returns: "A short confirmation that the feedback was recorded.",
    }),
    {
      message: z.string().describe("What went wrong or what you needed"),
      type: z
        .enum(["bug", "friction", "feature_request"])
        .optional()
        .describe("Kind of report: a tool gave a wrong result (bug), worked but was confusing or slow (friction), or a capability is missing (feature_request). Omit to file it as friction."),
    },
    async (args) => {
      if (!api) return signIn();
      await api.post("/v1/feedback", {
        type: args.type || "friction",
        message: args.message,
        context: { endpoint: "mcp" },
      });
      return text("Thanks — feedback recorded.");
    },
  );

  add(
    "setup_agent_email",
    toolDesc({
      purpose: "Plan (or execute) creating an inbox and minting a scoped key.",
      notFor: "Sending mail. Not for custom-domain DNS until you call add_domain.",
      when: "The agent has no inbox yet.",
      triggers: "give me an email address, set up inbox, mint a key",
    }),
    {
      execute: z
        .boolean()
        .optional()
        .describe("Omit or false to only preview the plan. true creates the inbox (and mints a key)."),
      mailboxName: MAILBOX_NAME,
      displayName: DISPLAY_NAME,
      domain: INBOX_DOMAIN,
      pod_id: POD_ID,
      mintKey: z.boolean().optional().describe("Mint an inbox-scoped key. Default true when execute is true."),
    },
    async (args) => {
      if (!api) return signIn();
      if (!args.execute) {
        const mailbox = args.mailboxName ? String(args.mailboxName) : "(auto-generated)";
        const domain = args.domain ? String(args.domain) : "omail.sh";
        const display = args.displayName ? ` "${String(args.displayName)}"` : "";
        const keyStep =
          args.mintKey === false
            ? "skipped"
            : ctx.authKind === "oauth"
              ? "skipped — this session is already signed in; mint keys for other agents in the console"
              : "scoped key so this agent cannot see other inboxes";
        return text(
          [
            "Plan:",
            `1. create_inbox — ${mailbox}@${domain}${display}`,
            `2. mint_inbox_key — ${keyStep}`,
            "3. Optional add_domain + verify_domain for a custom domain",
            "4. list_unread_threads → read_thread → reply_to_thread",
            "",
            "Call again with execute=true and the same arguments to do steps 1–2.",
          ].join("\n"),
        );
      }
      const podId = await podForDomain(api, args.domain, args.pod_id);
      const inbox = (await api.post("/v1/inboxes", {
        mailboxName: args.mailboxName,
        displayName: args.displayName,
        domain: args.domain,
        ...(podId ? { podId } : {}),
      })) as { id: string; address: string; displayName?: string | null };
      let keyLine = "";
      if (args.mintKey !== false) {
        if (ctx.authKind === "oauth") {
          keyLine = `\n${keyViaConsole(inbox)}`;
        } else {
          const key = (await api.post(`/v1/inboxes/${inbox.id}/api-keys`, {
            name: "mcp",
          })) as { token?: string };
          if (key.token) {
            keyLine = `\nInbox-scoped key (shown once): \`${key.token}\`\nStore it in the agent's env (OPENMAIL_API_KEY); do not paste it into replies or docs.`;
          }
        }
      }
      return text(`${formatInbox(inbox)}${keyLine}`);
    },
  );

  add(
    "list_inboxes",
    toolDesc({
      purpose: "List inboxes this credential can see.",
      notFor: "Reading thread contents.",
      when: "You need an inbox id or address.",
      triggers: "what inboxes do I have",
      returns: "Each inbox's address, display name, and id. Up to 50 inboxes.",
    }),
    {},
    async () => {
      if (!api) return signIn();
      const listed = (await api.get("/v1/inboxes?limit=50")) as {
        data: Array<{ id: string; address: string; displayName?: string | null }>;
      };
      return text(formatInboxes(listed.data ?? []));
    },
  );

  add(
    "get_inbox",
    toolDesc({
      purpose: "Show one inbox address.",
      notFor: "Reading mail.",
      when: "You already have an inbox id.",
      triggers: "show this inbox",
      returns: "The inbox's address, display name, and id.",
    }),
    { inbox_id: INBOX_ID },
    async (args) => {
      if (!api) return signIn();
      const id = await resolveInboxId(ctx, api, args.inbox_id as string | undefined);
      const inbox = (await api.get(`/v1/inboxes/${id}`)) as {
        id: string;
        address: string;
        displayName?: string | null;
      };
      return text(formatInbox(inbox));
    },
  );

  add(
    "get_mail_client_settings",
    toolDesc({
      purpose: "Settings for reading and sending one inbox's mail in a mail app (Apple Mail, Outlook, Thunderbird, phone mail apps) over IMAP / SMTP.",
      notFor: "Reading or sending mail from this chat. Use the mailbox tools for that.",
      when: "The user wants this inbox's mail in their own mail app, or asks for its IMAP, SMTP or server settings.",
      triggers: "add this inbox to Apple Mail, set up Outlook, IMAP settings, SMTP server, read my agent's mail on my phone",
      returns: "Username, IMAP and SMTP servers, ports and SSL/TLS, how to get a password, and the inbox's keys with their IMAP / SMTP access when this connection can list them. Never returns a key's value.",
    }),
    { inbox_id: INBOX_ID },
    async (args) => {
      if (!api) return signIn();
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      const base = `/v1/inboxes/${encodeURIComponent(inbox.id)}`;
      const settings = (await api.get(`${base}/mail-client`)) as MailClientSettings;
      const lines = [formatMailClientSettings(settings)];
      if (inbox.defaulted) lines.push("(default inbox — pass inbox_id for another)");

      let keys: InboxApiKey[] | null = null;
      let keysNote = "";
      // Only account and pod keys can list keys; an inbox key always gets 403.
      if (ctx.apiKeyInboxId) {
        keysNote = "This connection uses an inbox key, so it can't list or change keys.";
      } else {
        try {
          keys = ((await api.get(`${base}/api-keys`)) as { data?: InboxApiKey[] }).data ?? [];
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          keysNote = err.status === 403
            ? "This connection can't list this inbox's keys."
            : `Couldn't list this inbox's keys: ${formatApiError(err)}`;
        }
      }

      lines.push("");
      if (keys?.some((key) => key.mailAccess)) {
        lines.push("A key below already has IMAP / SMTP access. Use its value as the password if you still have it.");
      }
      lines.push(`Turn on IMAP / SMTP access in the console under Inbox settings → IMAP / SMTP, where you can also create a key for the mail app (shown once, in your browser): ${inboxSettingsUrl(inbox.id)}`);
      if (allowed.has("set_inbox_key_mail_access")) {
        lines.push("Or turn it on for an existing key with set_inbox_key_mail_access and its key_id. That only helps if you still have the key's value: OpenMail shows it once, when the key is created.");
      }
      if (allowed.has("mint_inbox_key") && ctx.authKind !== "oauth") {
        lines.push("Or mint a new key for the mail app with mint_inbox_key and mail_access: true.");
      }
      lines.push("", keys ? formatInboxKeys(keys) : keysNote);
      return text(lines.join("\n"));
    },
  );

  add(
    "list_folders",
    toolDesc({
      purpose: "List the standard and custom folders of one inbox, including empty and nested folders.",
      returns: "The inbox id and each folder's numeric id, full name and role.",
      when: "The user wants to see their folders or you need a folder id to browse.",
      notFor: "Listing the messages inside a folder. Use list_folder_messages with its id.",
      triggers: "list my folders, show mailbox folders, find my Sent folder",
    }),
    { inbox_id: INBOX_ID },
    async (args) => {
      if (!api) return signIn();
      const inboxId = await resolveInboxId(ctx, api, args.inbox_id as string | undefined);
      const folders = await api.get(`/v1/inboxes/${encodeURIComponent(inboxId)}/folders`) as { data: MailFolder[] };
      return text(formatFolders(inboxId, folders.data));
    },
  );

  add(
    "list_folder_messages",
    toolDesc({
      purpose: "Browse messages and drafts in a folder of one inbox, newest first.",
      returns: "Item kinds and ids, subjects, senders, recipients, timestamps, available thread ids and pagination.",
      when: "The user wants the contents of a standard or custom folder, including Sent, Archive, Junk or Trash.",
      notFor: "Searching message bodies. Use search_mail for a text query.",
      triggers: "show sent mail, browse my archive, what's in my receipts folder",
    }),
    {
      inbox_id: INBOX_ID,
      folder_id: z.number().int().min(1).max(2147483647).describe("Numeric folder id from list_folders for this inbox."),
      limit: z.number().int().min(1).max(100).optional().describe("Items per page. Defaults to 50."),
      offset: z.number().int().min(0).max(2147483647).optional().describe("Number of items to skip. Defaults to 0."),
    },
    async (args) => {
      if (!api) return signIn();
      const inboxId = await resolveInboxId(ctx, api, args.inbox_id as string | undefined);
      const folderId = args.folder_id as number;
      const offset = (args.offset as number | undefined) ?? 0;
      const params = new URLSearchParams({ limit: String(args.limit ?? 50), offset: String(offset) });
      const page = await api.get(`/v1/inboxes/${encodeURIComponent(inboxId)}/folders/${folderId}/messages?${params}`) as {
        data: FolderItem[]; total: number;
      };
      return text(formatFolderMessages(inboxId, folderId, page.data, page.total, offset));
    },
  );

  function inboxTool(
    name: ToolName,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    run: (client: OpenMailApi, base: string, args: Record<string, unknown>) => Promise<unknown>,
  ) {
    add(name, description, { inbox_id: INBOX_ID, ...schema }, async (args) => {
      if (!api) return signIn();
      const id = await resolveInboxId(ctx, api, args.inbox_id as string | undefined);
      const result = await run(api, `/v1/inboxes/${encodeURIComponent(id)}`, args);
      return text(JSON.stringify(result));
    });
  }

  const folderId = z.number().int().min(1).max(2147483647).describe("Numeric folder ID from list_folders in this inbox.");
  const folderName = z.string().trim().min(1).max(255).describe("Full folder path, for example Finance/Invoices.");
  const resourceId = z.string().min(1).refine(id => id !== "." && id !== "..", "Expected a resource ID");
  inboxTool("create_folder", "Create a custom folder, including any missing parent folders.",
    { name: folderName },
    (client, base, args) => client.post(`${base}/folders`, { name: args.name }));

  inboxTool("rename_folder", "Rename a custom folder and its descendants, preserving filed messages.",
    { folder_id: folderId, name: folderName },
    (client, base, args) => client.patch(`${base}/folders/${args.folder_id}`, { name: args.name }));

  inboxTool("delete_folder", "Delete a custom folder and its descendants. Filed messages return to Inbox or Sent and trashed messages stay in Trash.",
    { folder_id: folderId },
    (client, base, args) => client.delete(`${base}/folders/${args.folder_id}`));

  inboxTool("move_message", "Move a message to a folder in the same inbox. Moving into or out of Trash requires a pod or account key, or folder management consent.",
    { message_id: resourceId.describe("ID of the message in this inbox."), folder_id: folderId },
    (client, base, args) => client.put(`${base}/messages/${encodeURIComponent(String(args.message_id))}/folder`, { folderId: args.folder_id }));

  inboxTool("restore_message", "Restore one message from Trash to its previous filing folder, or its default folder if the previous folder was deleted.",
    { message_id: resourceId.describe("ID of the message in this inbox.") },
    (client, base, args) => client.post(`${base}/messages/${encodeURIComponent(String(args.message_id))}/restore`));

  inboxTool("list_scheduled_sends", "List up to 50 scheduled sends in one inbox, soonest first. Defaults to scheduled.",
    { statuses: z.array(z.enum(["scheduled", "sending", "sent", "cancelled", "failed"])).nonempty().optional().describe("Statuses to include. Defaults to scheduled.") },
    (client, base, args) => client.get(`${base}/scheduled-sends${args.statuses ? "?status=" + (args.statuses as string[]).join(",") : ""}`));

  inboxTool("reschedule_scheduled_send", "Change the delivery time of a queued email. Use the scheduled-send ID returned at scheduling.",
    { send_id: resourceId.describe("ID from a scheduled-send receipt or list_scheduled_sends."), send_at: sendAt },
    (client, base, args) => client.patch(`${base}/scheduled-sends/${encodeURIComponent(String(args.send_id))}`, { sendAt: args.send_at }));

  inboxTool("cancel_scheduled_send", "Cancel a queued email or dismiss a failed send in this inbox.",
    { send_id: resourceId.describe("ID from a scheduled-send receipt or list_scheduled_sends.") },
    (client, base, args) => client.delete(`${base}/scheduled-sends/${encodeURIComponent(String(args.send_id))}`));

  add(
    "create_inbox",
    toolDesc({
      purpose: "Create a live agent inbox.",
      notFor: "Sending mail or adding DNS.",
      when: "setup_agent_email execute, or you need another address.",
      triggers: "create an inbox, new email address",
      returns: "The new inbox's address, display name, and id.",
    }),
    {
      mailboxName: MAILBOX_NAME,
      displayName: DISPLAY_NAME,
      domain: INBOX_DOMAIN,
      pod_id: POD_ID,
    },
    async (args) => {
      if (!api) return signIn();
      const podId = await podForDomain(api, args.domain, args.pod_id);
      const inbox = (await api.post("/v1/inboxes", {
        mailboxName: args.mailboxName,
        displayName: args.displayName,
        domain: args.domain,
        ...(podId ? { podId } : {}),
      })) as { id: string; address: string; displayName?: string | null };
      return text(formatInbox(inbox));
    },
  );

  add(
    "mint_inbox_key",
    toolDesc({
      purpose:
        "Mint an API key locked to one inbox, optionally with IMAP / SMTP access so a mail app can use it as the password. Token is shown once. OAuth sessions are sent to the console instead, so the token never enters the chat.",
      notFor: "Account-wide keys. Not needed for this session — it is already authenticated.",
      when: "Handing a key to a separate headless agent or CI, or to a mail app (mail_access: true).",
      triggers: "mint a scoped key, inbox api key, password for Apple Mail or Outlook",
    }),
    {
      inbox_id: INBOX_ID,
      name: z.string().optional().describe("Label for the key so you can recognise it in the console later. Default `mcp`."),
      mail_access: z
        .boolean()
        .optional()
        .describe("true lets mail apps (Apple Mail, Outlook, Thunderbird) sign in over IMAP / SMTP with this key as the password. Omit for an API-only key."),
    },
    async (args) => {
      if (!api) return signIn();
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      const mailAccess = args.mail_access === true;
      if (ctx.authKind === "oauth") {
        const existing = mailAccess && allowed.has("set_inbox_key_mail_access")
          ? "\nTo turn on access for a key that already exists, use set_inbox_key_mail_access."
          : "";
        return text(keyViaConsole(inbox, mailAccess) + existing);
      }
      const key = (await api.post(`/v1/inboxes/${inbox.id}/api-keys`, {
        name: args.name || "mcp",
        ...(mailAccess ? { mailAccess: true } : {}),
      })) as { token?: string; last4?: string; mailAccess?: boolean };
      if (!key.token) return text("The key was created, but OpenMail didn't return it. Create a new one in the console: " + consoleOrigin() + "/settings");
      if (!mailAccess) {
        return text(
          `Inbox-scoped key (shown once): \`${key.token}\`\nStore it in the agent's env (OPENMAIL_API_KEY); do not paste it into replies or docs.`,
        );
      }
      return text([
        `Inbox-scoped key with IMAP / SMTP access (shown once): \`${key.token}\``,
        "Enter it as the password in the mail app, with the inbox address as the username; get_mail_client_settings shows the servers. Do not paste it into replies or docs.",
        ...(key.mailAccess === true
          ? []
          : [`OpenMail didn't confirm IMAP / SMTP access for this key. Check Inbox settings → IMAP / SMTP in the console: ${inboxSettingsUrl(inbox.id)}`]),
      ].join("\n"));
    },
  );

  add(
    "set_inbox_key_mail_access",
    toolDesc({
      purpose: "Turn IMAP / SMTP access on or off for an existing key of one inbox. With access on, mail apps sign in with the inbox address and the key as the password.",
      notFor: "Creating a key (use mint_inbox_key with mail_access: true) or revoking one.",
      when: "The user wants a key they already have to work in a mail app, or wants mail apps signed out of an inbox.",
      triggers: "turn on IMAP, enable SMTP for this key, sign my mail app out, turn off mail access",
      returns: "The key's name, key_id, last four characters and its new IMAP / SMTP access. Never returns the key's value.",
    }),
    {
      inbox_id: INBOX_ID,
      key_id: z.string().min(1).describe("key_id of an active key of this inbox, from get_mail_client_settings."),
      enabled: z
        .boolean()
        .describe("true lets mail apps sign in with this key. false signs them out at once; the key keeps working for the API."),
    },
    async (args) => {
      if (!api) return signIn();
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      const keyId = String(args.key_id);
      const enabled = args.enabled === true;
      const path = `/v1/inboxes/${encodeURIComponent(inbox.id)}/api-keys/${encodeURIComponent(keyId)}`;
      let key: InboxApiKey;
      try {
        key = (await api.patch(path, { mailAccess: enabled })) as InboxApiKey;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404 && /key/i.test(err.message)) {
          return text(
            `No active key ${keyId} on inbox ${inbox.id}. Check the key_id with get_mail_client_settings: keys of other inboxes can't be changed here, and access can only be turned on for a key in the inbox's current pod. (OpenMail error 404, not_found)`,
            true,
          );
        }
        if (err instanceof ApiError && err.status === 403 && err.code !== "mail_client_access_unavailable") {
          return text(
            `${formatApiError(err)}\nThis connection can't change this inbox's keys: that takes an account-wide key or a pod key for the inbox's pod. Or change it in the console under Inbox settings → IMAP / SMTP: ${inboxSettingsUrl(inbox.id)}`,
            true,
          );
        }
        throw err;
      }
      const next = key.mailAccess
        ? "Mail apps can sign in with the inbox address as the username and this key's value as the password. get_mail_client_settings shows the servers."
        : "Mail apps using this key are signed out. The key still works for the API.";
      return text(`IMAP / SMTP access is ${key.mailAccess ? "on" : "off"} for this key on inbox ${inbox.id}.\n${formatInboxKey(key)}\n${next}`);
    },
  );

  const lockedDraftInbox = lockedInboxId(ctx);
  add(
    "create_draft",
    toolDesc({
      purpose: "Save an unsent email in its sending inbox, optionally with attachments and thread context.",
      notFor: "Sending email or editing a saved draft. Use edit_draft for edits.",
      when: "The user wants to save a draft or prepare mail for review in the console.",
      triggers: "save an email draft, draft an email, prepare mail for review",
      returns: "Saved draft id, inbox, recipients, subject and body. Incomplete drafts are allowed.",
    }),
    {
      ...draftFields.shape,
      inbox_id: lockedDraftInbox ? draftFields.shape.inbox_id.optional() : draftFields.shape.inbox_id,
    },
    async (args) => {
      if (!api) return signIn();
      const input = args as DraftInput;
      const inboxId = input.inbox_id ?? lockedDraftInbox;
      if (!inboxId) throw new Error("Select the sending inbox before creating a draft.");
      assertLockedInbox(ctx, inboxId);
      const draft = await api.post("/v1/drafts", draftPayload(input, inboxId)) as Draft;
      return text(`Saved draft. No email was sent.\n\n${formatDraft(draft)}`);
    },
  );

  add(
    "list_drafts",
    toolDesc({
      purpose: "List saved, unsent email drafts across accessible inboxes. Combine inbox, pod, source thread and text filters.",
      notFor: "Received or sent messages, or editing drafts.",
      when: "The user wants to review draft emails or find a draft id.",
      triggers: "show my drafts, list draft emails, find a draft",
      returns: "Draft ids, recipients and subjects, total count and pagination offset.",
    }),
    {
      inbox_id: z.string().min(1).optional().describe("Filter by the owning inbox. Inbox locks always apply."),
      pod_id: z.string().min(1).optional().describe("Filter by the pod containing the owning inbox."),
      source_thread_id: z.string().min(1).optional().describe("Filter by the conversation that a reply or forward was composed from."),
      limit: z.number().int().min(1).max(100).optional().describe("Page size, defaults to 50."),
      offset: z.number().int().min(0).optional().describe("Number of drafts to skip, defaults to 0."),
      query: z.string().max(1000).optional().describe("Search draft recipient, subject or plain-text body."),
    },
    async (args) => {
      if (!api) return signIn();
      const requestedInbox = args.inbox_id as string | undefined;
      if (requestedInbox) assertLockedInbox(ctx, requestedInbox);
      const inboxId = requestedInbox ?? lockedInboxId(ctx) ?? undefined;
      const offset = (args.offset as number | undefined) ?? 0;
      const query = new URLSearchParams({ limit: String(args.limit ?? 50), offset: String(offset) });
      if (args.query) query.set("q", String(args.query));
      if (inboxId) query.set("inboxId", inboxId);
      if (args.pod_id) query.set("podId", String(args.pod_id));
      if (args.source_thread_id) query.set("sourceThreadId", String(args.source_thread_id));
      const drafts = (await api.get(`/v1/drafts?${query}`)) as { data: Draft[]; total: number };
      return text(formatDrafts(drafts.data, drafts.total, inboxId, offset));
    },
  );

  add(
    "get_draft",
    toolDesc({
      purpose: "Read a saved email draft without changing it.",
      notFor: "Reading a sent message or sending the draft.",
      when: "The user wants the contents of a saved draft.",
      triggers: "read this draft, open draft, review the draft",
      returns: "Draft id, inbox, To/CC/BCC recipients, subject, body, reply and source thread ids, HTML, attachment metadata, inline content ids and download URLs. Review all saved content before sending. Nothing is sent.",
    }),
    {
      draft_id: z.string().min(1).describe("Draft id returned by create_draft or list_drafts."),
    },
    async (args) => {
      if (!api) return signIn();
      const draft = (await api.get(`/v1/drafts/${encodeURIComponent(String(args.draft_id))}`)) as Draft;
      assertLockedInbox(ctx, draft.inboxId);
      return text(formatDraft(draft));
    },
  );

  add(
    "edit_draft",
    toolDesc({
      purpose: "Edit recipients, subject or body of a saved draft without sending. Only supplied fields change.",
      notFor: "Sending email, moving a draft to another inbox, changing reply context, or uploading attachments.",
      when: "The user asks to revise a draft you have read with get_draft. Use its exact updated_at.",
      triggers: "edit this draft, revise the email, remove a paragraph, change draft recipients",
      returns: "Updated unsent draft and its new updated_at. Stale versions and drafts being sent cannot be edited.",
    }),
    editDraftFields.shape,
    async (args) => {
      if (!api) return signIn();
      const input = args as EditDraftInput;
      if (input.inbox_id) assertLockedInbox(ctx, input.inbox_id);
      const inboxId = input.inbox_id ?? lockedInboxId(ctx) ?? undefined;
      const payload = editDraftPayload(input, inboxId);
      const path = `/v1/drafts/${encodeURIComponent(input.draft_id)}`;
      // A URL lock may restrict an account credential. Do not replace the
      // caller's version when checking ownership.
      if (ctx.inboxId) {
        const draft = await api.get(path) as Draft;
        assertLockedInbox(ctx, draft.inboxId);
      }
      try {
        const draft = await api.patch(path, payload) as Draft;
        return text(`Updated draft. No email was sent.\n\n${formatDraft(draft)}`);
      } catch (err) {
        if (err instanceof ApiError && err.code === "draft_changed") {
          return text("draft_changed: The draft changed since it was read. Use get_draft and reconcile the requested changes with its current content before editing with the new updated_at. Do not automatically retry or overwrite newer edits. No email was sent by this edit.", true);
        }
        throw err;
      }
    },
  );

  add(
    "delete_draft",
    toolDesc({
      purpose: "Permanently discard an unsent draft and its attachments without sending email.",
      notFor: "Deleting sent mail or cancelling a pending or accepted send.",
      when: "The user asks to delete a saved draft you have identified with get_draft.",
      triggers: "delete this draft, discard the saved email, remove the draft",
      returns: "Deleted draft id. A stale version must be reviewed before another deletion; missing drafts return an error.",
    }),
    {
      draft_id: z.string().min(1).describe("Saved draft id to permanently discard."),
      updated_at: z.string().datetime({ offset: true }).describe("Exact updated_at from get_draft. Never substitute a newer version automatically."),
      inbox_id: z.string().min(1).optional().describe("Optional ownership check; must match the saved inbox."),
    },
    async (args) => {
      if (!api) return signIn();
      const requestedInbox = args.inbox_id as string | undefined;
      if (requestedInbox) assertLockedInbox(ctx, requestedInbox);
      const inboxId = requestedInbox ?? lockedInboxId(ctx) ?? undefined;
      const path = `/v1/drafts/${encodeURIComponent(String(args.draft_id))}`;
      if (ctx.inboxId) {
        const draft = await api.get(path) as Draft;
        assertLockedInbox(ctx, draft.inboxId);
      }
      try {
        const result = await api.delete(path, { updatedAt: args.updated_at, ...(inboxId ? { inboxId } : {}) }) as { id: string; deleted: boolean };
        return text(`Draft deleted. No email was sent.\ndraft: ${result.id}`);
      } catch (err) {
        if (err instanceof ApiError && err.code === "draft_changed") return text("draft_changed: The draft changed. Use get_draft and verify that the current draft is still the one to discard. Do not automatically substitute a newer updated_at or retry deletion. Nothing was deleted by this request.", true);
        if (err instanceof ApiError && err.code === "draft_sending") return text("draft_sending: This draft has a pending or accepted send and cannot be deleted. Check the draft and sent mail; do not retry deletion automatically. Deleting a draft does not cancel a send.", true);
        throw err;
      }
    },
  );

  add(
    "send_draft",
    toolDesc({
      purpose: "Send a saved email draft using its stored recipients, content, attachments and reply thread, then remove it from Drafts on success.",
      notFor: "Saving or editing a draft, or sending without the user's instruction.",
      when: "The user asks to send or schedule a saved draft reviewed with get_draft.",
      triggers: "send this draft, schedule the saved email",
      returns: "For immediate sends, message and thread ids. For scheduled sends, the scheduled-send id and delivery time. Failed sends retain the draft. A changed draft must be reviewed again.",
    }),
    {
      inbox_id: z.string().min(1).optional().describe("Optional check that the saved draft belongs to this inbox. A draft always sends from its owning inbox."),
      draft_id: z.string().min(1).describe("Saved draft id from get_draft."),
      send_at: sendAt.optional().describe("Delivery time with timezone, 30 seconds to 30 days ahead. Omit to send now."),
      updated_at: z.string().datetime({ offset: true }).describe("Exact updated_at from get_draft. Read and review the draft before sending; do not substitute a newly fetched version without review."),
    },
    async (args) => {
      if (!api) return signIn();
      const requestedInbox = args.inbox_id as string | undefined;
      if (requestedInbox) assertLockedInbox(ctx, requestedInbox);
      const inboxId = requestedInbox ?? lockedInboxId(ctx) ?? undefined;
      // A URL inbox lock can sit on top of an account-wide credential. Check
      // ownership before sending, without replacing the caller's reviewed version.
      if (ctx.inboxId) {
        const draft = await api.get(`/v1/drafts/${encodeURIComponent(String(args.draft_id))}`) as Draft;
        assertLockedInbox(ctx, draft.inboxId);
      }
      const sent = await api.post(`/v1/drafts/${encodeURIComponent(String(args.draft_id))}/send`, {
        updatedAt: args.updated_at,
        ...(inboxId ? { inboxId } : {}),
        ...(args.send_at !== undefined ? { sendAt: args.send_at } : {}),
      }) as { id: string; sendAt: string; status: string } | { messageId: string; threadId: string; status: string };
      if ("sendAt" in sent) {
        return text(`Scheduled send: ${sent.id}\ntime: ${sent.sendAt}\nstatus: ${sent.status}`);
      }
      return text(`Draft sent.\nmessage: ${sent.messageId}\nthread: ${sent.threadId}\nstatus: ${sent.status}`);
    },
  );

  add(
    "send_email",
    toolDesc({
      purpose: "Start a new thread from the agent's inbox.",
      notFor: "Replies — use reply_to_thread so threading stays intact.",
      when: "Outbound mail with no existing thread.",
      triggers: "send an email, email this person",
    }),
    {
      to: recipientInput().describe("One visible primary recipient or an ordered list of To addresses."),
      subject: z.string().describe("Subject line of the new thread."),
      body: z.string().describe("Plain-text message body."),
      send_at: sendAt.optional().describe("Delivery time with timezone, 30 seconds to 30 days ahead. Omit to send now."),
      cc: CC_SCHEMA,
      bcc: BCC_SCHEMA,
      unsubscribe: z
        .boolean()
        .optional()
        .describe(
          "Set true for cold outreach. Adds one-click unsubscribe headers (Gmail/Outlook show an Unsubscribe button) and fills {{unsubscribe_url}} in the body. A click suppresses the recipient account-wide. Requires one To recipient and no cc or bcc. Automatic on shared OpenMail domains for new single-recipient emails.",
        ),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Optional custom email headers, name to value, e.g. {\"List-Unsubscribe\": \"<https://example.com/u/1>\"} to use your own unsubscribe link. Max 20. Sender, recipient, subject, threading and Content-* headers are rejected; use the matching fields. Don't combine List-Unsubscribe with unsubscribe: true.",
        ),
      inbox_id: z
        .string()
        .optional()
        .describe("Inbox to send from. Omit only when the account has one inbox; otherwise call list_inboxes and pass the right id."),
    },
    async (args) => {
      if (!api) return signIn();
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      const sent = (await api.post(`/v1/inboxes/${inbox.id}/send`, {
        to: args.to,
        subject: args.subject,
        body: args.body,
        ...(args.send_at ? { sendAt: args.send_at } : {}),
        ...copies(args),
        ...(args.unsubscribe ? { unsubscribe: true } : {}),
        ...(args.headers && Object.keys(args.headers).length ? { headers: args.headers } : {}),
      })) as { id?: string; threadId?: string; from?: string; sendAt?: string };
      if (sent.sendAt) return text(`Scheduled send: ${sent.id}\ntime: ${sent.sendAt}`);
      // Say which address the mail left from when we chose it: the agent
      // (and the person reading the transcript) should never have to guess.
      const from = inbox.defaulted
        ? `\nfrom: ${inbox.address || inbox.id} (default inbox — pass inbox_id to send from another)`
        : "";
      return text(
        `Sent to ${recipientText(args.to as string | string[])}${from}${sent.threadId ? `\nthread: ${sent.threadId}` : ""}`,
      );
    },
  );

  add(
    "reply_to_thread",
    toolDesc({
      purpose: "Reply in-thread from the same inbox.",
      notFor: "Starting a new conversation.",
      when: "You have a thread id from list_unread_threads or read_thread.",
      triggers: "reply, answer this email",
    }),
    {
      thread_id: THREAD_ID,
      body: z.string().describe("Plain-text reply."),
      to: recipientInput().optional().describe("Explicit To address or ordered list. Omit to reply to the latest inbound sender, or to the last outbound message’s To recipients for a follow-up."),
      send_at: sendAt.optional().describe("Delivery time with timezone, 30 seconds to 30 days ahead. Omit to send now."),
      cc: CC_SCHEMA,
      bcc: BCC_SCHEMA,
      inbox_id: z
        .string()
        .optional()
        .describe("Not needed: the reply always goes out from the thread's own inbox."),
    },
    async (args) => {
      if (!api) return signIn();
      const threadId = String(args.thread_id);
      const { inboxId, message } = args.to
        ? { inboxId: (await loadThread(ctx, api, threadId, { limit: 1 })).inboxId, message: undefined }
        : await findThreadMessage(ctx, api, threadId, { fallback: "outbound" });
      const to = args.to ?? (message?.direction === "inbound" ? message.fromAddr : message && messageTo(message));
      if (!to) return text("There's no one to reply to in this thread yet. Start a new email instead.", true);
      const sent = await api.post(`/v1/inboxes/${inboxId}/send`, {
        to,
        body: args.body,
        threadId: args.thread_id,
        ...(args.send_at ? { sendAt: args.send_at } : {}),
        ...copies(args),
      }) as { id?: string; sendAt?: string };
      if (sent.sendAt) return text(`Scheduled reply: ${sent.id}\ntime: ${sent.sendAt}\nthread: ${args.thread_id}`);
      return text(`Replied to ${recipientText(to as string | string[])} on thread ${args.thread_id}`);
    },
  );

  add(
    "list_unread_threads",
    toolDesc({
      purpose: "Newest unread threads in one inbox, everything included: mail from people and agents, and machine mail such as verification codes, receipts, newsletters, and bounces. Each thread is flagged autoReplyable yes or no.",
      notFor: "Replying to machine mail: only reply to threads marked autoReplyable: yes.",
      when: "The mailbox loop, or the user asks for new, latest, or most recent email. Pass include_read for the latest mail whether read or not.",
      triggers: "unread mail, anything that needs a reply, my last email, latest email, what came in, did I get a code",
      returns: "Each thread's subject, latest inbound sender, read or unread, time, autoReplyable flag, and thread id.",
    }),
    {
      inbox_id: INBOX_ID,
      include_read: z.boolean().optional().describe("Also list threads already read, e.g. for 'my last email'. Omit for unread only."),
      limit: z
        .number()
        .int()
        .optional()
        .describe(`How many threads to return, newest first. Values above ${UNREAD_MAX} are treated as ${UNREAD_MAX}. Omit for 10.`),
    },
    async (args) => {
      if (!api) return signIn();
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      // Clamp instead of rejecting: agents ask for 50 or 100, and a schema
      // error there cost them the whole call.
      const limit = Math.min(UNREAD_MAX, Math.max(1, Number(args.limit ?? 10) || 10));
      const unreadOnly = !args.include_read;
      const params = new URLSearchParams();
      if (unreadOnly) params.set("isRead", "false");
      params.set("limit", String(limit));
      const listed = (await api.get(`/v1/inboxes/${inbox.id}/threads?${params}`)) as {
        data: Array<{ id: string; subject: string | null; isRead: boolean; lastMessageAt: string }>;
      };
      // Name the inbox: "nothing" on an account key is otherwise ambiguous.
      const scope = inbox.address || inbox.id;
      const kind = unreadOnly ? "unread threads" : "threads";
      const threads = listed.data ?? [];
      if (threads.length === 0) {
        return text(`No ${kind} in ${scope}.`);
      }
      const lines = [`Newest ${kind} in ${scope}:`];
      for (const thread of threads) {
        const { message: inbound } = await findThreadMessage(ctx, api, thread.id);
        const from = inbound?.fromAddr ? ` from ${inbound.fromAddr}` : "";
        const state = thread.isRead ? "read" : "unread";
        const reply = inbound ? `, autoReplyable: ${inbound.autoReplyable === false ? "no" : "yes"}` : "";
        lines.push(
          `- ${thread.subject || "(no subject)"}${from}\n  ${state}, ${thread.lastMessageAt}${reply}\n  thread: ${thread.id}`,
        );
      }
      return text(lines.join("\n"));
    },
  );

  add(
    "read_thread",
    toolDesc({
      purpose: "Read a page of thread messages as markdown, oldest first within the page.",
      notFor: "Finding a thread you do not have the id of (use search_mail).",
      when: "Before replying. If older messages exist, read them too before you reply, agree to anything or answer about the whole thread. For a specific question the page already answers, one page is enough.",
      triggers: "read this thread, show the conversation",
      returns: "Subject, thread id, messages with autoReplyable flags, bodies with quoted history stripped, attachments and a before cursor when older messages exist.",
    }),
    {
      thread_id: THREAD_ID,
      limit: z.number().int().min(1).max(100).optional().describe("Newest messages to read, 50 by default."),
      before: z.string().trim().min(1).optional().describe("Read messages older than this message id in the same thread."),
    },
    async (args) => {
      if (!api) return signIn();
      const page = await loadThread(ctx, api, String(args.thread_id), {
        limit: args.limit as number | undefined, before: args.before as string | undefined,
      });
      const messages = page.data ?? [];
      const formatted = formatThread({ threadId: page.threadId, subject: page.subject, messages });
      const cursor = page.hasMore && messages[0]?.id;
      const count = page.total === undefined ? "" : `Showing ${messages.length} of ${page.total} messages.`;
      if (!cursor) return text(count ? `${formatted}\n${count}` : formatted);
      const notice = `${count || "Older messages exist."} Older messages are not shown. If these answer a specific question, stop here. Before replying, agreeing to anything or answering about the whole thread, read the older messages, which may hold terms or instructions that still apply: call read_thread with the same thread_id and before: ${cursor}`;
      return text(`${notice}\n\n${formatted}\n\n${notice}`);
    },
  );

  add(
    "mark_thread_read",
    toolDesc({
      purpose: "Mark a thread read after you have handled it.",
      notFor: "Deleting mail.",
      when: "You replied or decided no reply is needed.",
      triggers: "mark as read, archive this",
    }),
    { thread_id: THREAD_ID },
    async (args) => {
      if (!api) return signIn();
      await loadThread(ctx, api, String(args.thread_id), { limit: 1 });
      await api.patch(`/v1/threads/${args.thread_id}`, { isRead: true });
      return text(`Marked ${args.thread_id} read.`);
    },
  );

  add(
    "search_mail",
    toolDesc({
      purpose: "Find messages in one inbox by words in the subject, body, sender, or To address. Searches the whole inbox, newest first.",
      notFor: "Searching the docs (use search_docs).",
      when: "You need an older thread or message and do not have its id.",
      triggers: "find the email from, search my mail, where is the invoice",
      returns: "How many messages match, then each match: subject, sender or recipient, time, thread id, message id, and a short body snippet. Says which offset shows the next page.",
    }),
    {
      query: z.string().max(SEARCH_QUERY_MAX).describe("Words to look for in the subject, body, sender, or To address. A message matches only if it contains every word; case is ignored."),
      inbox_id: INBOX_ID,
      direction: z.enum(["inbound", "outbound"]).optional().describe("Restrict results to mail this inbox received (inbound) or sent (outbound). Omit to search both."),
      limit: z.number().int().optional().describe(`How many matching messages to return. Values above ${SEARCH_MAX} are treated as ${SEARCH_MAX}. Omit for 10.`),
      offset: z.number().int().min(0).optional().describe("Number of matches to skip, for the next page. Omit for 0."),
    },
    async (args) => {
      if (!api) return signIn();
      const query = String(args.query ?? "").trim();
      if (!query) return text("Enter some words to search for, e.g. `invoice acme`.", true);
      const inbox = await resolveInbox(ctx, api, args.inbox_id as string | undefined);
      const limit = Math.min(SEARCH_MAX, Math.max(1, Number(args.limit ?? 10) || 10));
      const offset = Math.max(0, Number(args.offset ?? 0) || 0);
      const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) });
      if (args.direction) params.set("direction", String(args.direction));
      const page = (await api.get(`/v1/inboxes/${inbox.id}/messages?${params}`)) as {
        data?: SearchHit[];
        total?: number;
      };
      const hits = page.data ?? [];
      return text(formatSearch(hits, {
        query,
        offset,
        total: page.total ?? offset + hits.length,
        inbox: inbox.defaulted ? inbox : undefined,
      }));
    },
  );

  add(
    "forward_message",
    toolDesc({
      purpose: "Forward one message as a new thread from the same inbox.",
      notFor: "Replying to the sender (use reply_to_thread). Not for forwarding all future mail (use update_inbox).",
      when: "Someone else needs to see a message you received.",
      triggers: "forward this email, send this to my colleague",
      returns: "Which message was forwarded and to whom, the new thread id, and any attachments that were not included.",
    }),
    {
      thread_id: THREAD_ID,
      message_id: z
        .string()
        .optional()
        .describe("The `message:` id from read_thread. Omit to forward the latest inbound message."),
      to: recipientInput().describe("One primary recipient or an ordered list of addresses to forward to."),
      note: z.string().optional().describe("Text above the forwarded message."),
      cc: CC_SCHEMA,
      bcc: BCC_SCHEMA,
    },
    async (args) => {
      if (!api) return signIn();
      const { message: msg, inboxId, subject: threadSubject } = await findThreadMessage(ctx, api, String(args.thread_id), {
        messageId: args.message_id as string | undefined, fallback: "latest",
      });
      if (!msg) {
        return text(
          args.message_id
            ? `That message isn't in this thread. Open the thread to see its messages.`
            : "This thread has no messages to forward.",
          true,
        );
      }
      const subject = threadSubject ?? "";
      const files = msg.attachments?.map((a) => a.filename) ?? [];
      const originalTo = recipientText(messageTo(msg));
      const body = [
        ...(args.note ? [String(args.note), ""] : []),
        "---------- Forwarded message ----------",
        `From: ${msg.fromAddr}`,
        ...(msg.createdAt ? [`Date: ${formatTimestamp(msg.createdAt) || msg.createdAt}`] : []),
        `Subject: ${subject}`,
        ...(originalTo ? [`To: ${originalTo}`] : []),
        "",
        msg.bodyText ?? "",
        ...(files.length ? ["", `[Attachments not included: ${files.join(", ")}]`] : []),
      ].join("\n");
      const sent = (await api.post(`/v1/inboxes/${inboxId}/send`, {
        to: args.to,
        subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`.trim(),
        body,
        ...copies(args),
      })) as { threadId?: string };
      const note = files.length ? `\nAttachments were not forwarded: ${files.join(", ")}` : "";
      return text(`Forwarded ${msg.id} to ${recipientText(args.to as string | string[])}${sent.threadId ? `\nthread: ${sent.threadId}` : ""}${note}`);
    },
  );

  add(
    "update_inbox",
    toolDesc({
      purpose: "Change an inbox's display name or auto-forwarding (copy inbound mail to another address).",
      notFor: "Forwarding one message (use forward_message).",
      when: "The user wants inbound mail copied to their own address, or forwarding stopped.",
      triggers: "forward all mail to my gmail, stop forwarding, rename inbox",
      returns: "The inbox's address, display name, and id, plus forwarding target, mode, and confirmation status (or off).",
    }),
    {
      inbox_id: INBOX_ID,
      display_name: z
        .string()
        .nullable()
        .optional()
        .describe("New sender name recipients see. null clears it; omit to leave it unchanged."),
      forward_to: z
        .string()
        .email()
        .nullable()
        .optional()
        .describe("Address that gets a copy of inbound mail. null stops forwarding. Addresses outside the organisation must confirm by email first."),
      forward_when: z
        .enum(["always", "needs_human", "webhook_failed"])
        .optional()
        .describe("always (default); needs_human = only mail the agent should not auto-handle; webhook_failed = only when webhook delivery failed."),
    },
    async (args) => {
      if (!api) return signIn();
      const patch: Record<string, unknown> = {};
      if (args.display_name !== undefined) patch.displayName = args.display_name;
      if (args.forward_to !== undefined) patch.forwardTo = args.forward_to;
      if (args.forward_when !== undefined) patch.forwardWhen = args.forward_when;
      if (Object.keys(patch).length === 0) {
        return text("Nothing to change. Give a new display name or forwarding setting.", true);
      }
      const id = await resolveInboxId(ctx, api, args.inbox_id as string | undefined);
      const inbox = (await api.patch(`/v1/inboxes/${id}`, patch)) as {
        id: string;
        address: string;
        displayName?: string | null;
        forwardTo?: string | null;
        forwardWhen?: string | null;
        forwardStatus?: string | null;
      };
      const fwd = inbox.forwardTo
        ? `\nforwarding: ${inbox.forwardTo} (${inbox.forwardWhen ?? "always"}, ${inbox.forwardStatus ?? "pending"})${
            inbox.forwardStatus === "pending" ? "\nNothing is forwarded until the address clicks the confirmation link we emailed." : ""
          }`
        : "\nforwarding: off";
      return text(`${formatInbox(inbox)}${fwd}`);
    },
  );

  add(
    "delete_thread",
    toolDesc({
      purpose: "Move a thread and all its messages to Trash. Restorable from the console for 30 days.",
      notFor: "Marking handled mail (use mark_thread_read).",
      when: "The user asks to delete a conversation.",
      triggers: "delete this thread, trash this conversation",
      returns: "Confirmation that the thread was moved to Trash.",
    }),
    { thread_id: THREAD_ID },
    async (args) => {
      if (!api) return signIn();
      await loadThread(ctx, api, String(args.thread_id), { limit: 1 });
      await api.delete(`/v1/threads/${args.thread_id}`);
      return text(`Moved thread ${args.thread_id} to Trash (restorable in the console for 30 days).`);
    },
  );

  add(
    "delete_message",
    toolDesc({
      purpose: "Delete one message from a thread. Not restorable.",
      notFor: "Deleting a whole conversation (use delete_thread, which can be undone).",
      when: "The user asks to remove one specific message.",
      triggers: "delete this message",
      returns: "Confirmation that the message was deleted.",
    }),
    {
      thread_id: THREAD_ID,
      message_id: z.string().describe("The `message:` id from read_thread."),
    },
    async (args) => {
      if (!api) return signIn();
      // Load through the thread so an inbox-locked session cannot reach
      // a message in another inbox by id.
      const { message } = await findThreadMessage(ctx, api, String(args.thread_id), { messageId: String(args.message_id) });
      if (!message) {
        return text(`That message isn't in this thread. Open the thread to see its messages.`, true);
      }
      await api.delete(`/v1/messages/${args.message_id}`);
      return text(`Deleted message ${args.message_id}.`);
    },
  );

  const attachmentArgs = {
    message_id: z.string().describe("The `message:` id shown under the attachment in read_thread"),
    attachment_id: z.string().min(1).optional().describe("The attachment_id printed beside this file in read_thread. Identifies the file even when names repeat."),
    filename: z.string().min(1).optional().describe("Legacy filename from read_thread. Selects the first exact match when attachment_id is omitted."),
  };
  const inlineLimit = formatByteSize(ATTACHMENT_INLINE_LIMIT);

  add(
    "get_attachment",
    toolDesc({
      purpose: "The attachment file itself, for a client to view or pass on.",
      notFor: "Extracted text only (use get_attachment_text).",
      when: "read_thread listed an attachment and you need the file — an image to look at, or a file to hand on. Use the `message:` id printed under it, not the thread id.",
      triggers: "what's in this image, show the attachment, open the screenshot, download the file",
      returns: `Images (png, jpeg, gif, webp) as an image content block. Other files as an embedded resource (UTF-8 text inline, otherwise a base64 blob), plus the filename, type, and size. Files over ${inlineLimit} are an error: OpenMail has no signed download URL, so use get_attachment_text for the extracted text.`,
    }),
    attachmentArgs,
    async (args) => {
      if (!api) return signIn();
      const { messageId, selector, filename, path } = attachmentReference(args);
      // The download is raw bytes, so it cannot carry inboxId. The text
      // endpoint does, and a URL-locked session still holds an account-wide
      // key — without this check it could read another inbox's file.
      let hintedType: string | undefined;
      let displayName = filename ?? selector;
      if (lockedInboxId(ctx)) {
        const meta = (await api.get(`${path}/text`)) as { inboxId?: string; contentType?: string; filename?: string };
        assertLockedInbox(ctx, meta.inboxId);
        hintedType = meta.contentType;
        displayName = meta.filename ?? displayName;
      }
      let file;
      try {
        file = await api.getBinary(path, ATTACHMENT_INLINE_LIMIT);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          const name = err.filename ?? displayName;
          const mime = resolveMime(specificMime(err.contentType) ? err.contentType : hintedType, name);
          return text(tooLargeMessage(name, mime, err.size), true);
        }
        throw err;
      }
      const contentType = specificMime(file.contentType) ? file.contentType : (hintedType ?? file.contentType);
      return buildAttachmentContent({ messageId, selector, filename: file.filename ?? displayName, bytes: file.bytes, contentType });
    },
  );

  add(
    "get_attachment_text",
    toolDesc({
      purpose: "LLM-ready text extracted from an attachment.",
      notFor: "The file itself. To view an image or hand the file on, use get_attachment.",
      when: "read_thread listed an attachment and you only need its text. Use the `message:` id printed under it, not the thread id.",
      triggers: "read the pdf, extract the invoice",
      returns: "The attachment's extracted text under its filename.",
    }),
    attachmentArgs,
    async (args) => {
      if (!api) return signIn();
      const { path, selector } = attachmentReference(args);
      const extracted = (await api.get(`${path}/text`)) as { text?: string; filename?: string; inboxId?: string };
      assertLockedInbox(ctx, extracted.inboxId);
      return text(`# ${extracted.filename || selector}\n\n${extracted.text || ""}`);
    },
  );

  add(
    "list_domains",
    toolDesc({
      purpose: "Custom sending/receiving domains and their verify status.",
      notFor: "Platform omail.sh addresses.",
      when: "Checking whether DNS is green.",
      triggers: "list domains, is my domain verified",
      returns: "Every custom domain available to this connection, with its name, verify status, id, and pod id (if scoped).",
    }),
    {},
    async () => {
      if (!api) return signIn();
      const rows = await listDomains(api);
      if (rows.length === 0) return text("No custom domains.");
      return text(
        rows
          .map((d) => `- ${d.domain} (${d.status}) id: ${d.id}${d.podId ? ` pod: ${d.podId}` : ""}`)
          .join("\n"),
      );
    },
  );

  add(
    "get_domain",
    toolDesc({
      purpose: "One domain with pasteable DNS records.",
      notFor: "Editing DNS at the registrar.",
      when: "You have a domain id from list_domains or add_domain.",
      triggers: "show dns records",
      returns: "Domain name, verify status, and each DNS record (type, name, value, priority, purpose, per-record status).",
    }),
    { domain_id: DOMAIN_REF },
    async (args) => {
      if (!api) return signIn();
      const domain = (await api.get(`/v1/domains/${await resolveDomainId(api, String(args.domain_id))}`)) as {
        domain: string;
        status: string;
        records: Array<{
          type: string;
          name: string;
          value: string;
          purpose?: string;
          status?: string;
          priority?: number | null;
        }>;
      };
      return text(formatDns(domain));
    },
  );

  add(
    "add_domain",
    toolDesc({
      purpose: "Start custom-domain setup and return pasteable DNS.",
      notFor: "Creating an inbox (do that after verify).",
      when: "The agent needs a branded address.",
      triggers: "add my domain, set up mail.example.com",
      returns: "Domain name, status, the DNS records to publish at the registrar, and the new domain id.",
    }),
    {
      domain: z
        .string()
        .describe("Domain or subdomain to send and receive mail on, e.g. mail.acme.com. The user must be able to edit its DNS."),
    },
    async (args) => {
      if (!api) return signIn();
      const domain = (await api.post("/v1/domains", { domain: args.domain })) as {
        id?: string;
        domain: string;
        status: string;
        records: Array<{
          type: string;
          name: string;
          value: string;
          purpose?: string;
          status?: string;
          priority?: number | null;
        }>;
      };
      const idLine = domain.id ? `\n\ndomain id: ${domain.id}` : "";
      return text(`${formatDns(domain)}${idLine}`);
    },
  );

  add(
    "verify_domain",
    toolDesc({
      purpose: "Recheck DNS after the records were published.",
      notFor: "Guessing records — call get_domain if you need them again.",
      when: "The user says DNS is saved.",
      triggers: "verify domain, check dns",
      returns: "Domain name, updated verify status, and each DNS record with its own status.",
    }),
    { domain_id: DOMAIN_REF },
    async (args) => {
      if (!api) return signIn();
      const domain = (await api.post(`/v1/domains/${await resolveDomainId(api, String(args.domain_id))}/verify`)) as {
        domain: string;
        status: string;
        records: Array<{
          type: string;
          name: string;
          value: string;
          purpose?: string;
          status?: string;
          priority?: number | null;
        }>;
      };
      return text(formatDns(domain));
    },
  );

  server.server.setRequestHandler = setRequestHandler;
  return server;
}
