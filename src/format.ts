import { messageTo, recipientText, type MessageRecipients } from "./recipients.js";

function clip(text: string, max = 4000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}\n\n…truncated`;
}

export function formatInboxes(
  rows: Array<{ id: string; address: string; displayName?: string | null }>,
): string {
  if (rows.length === 0) return "No inboxes.";
  return rows
    .map((row) => {
      const name = row.displayName ? ` (${row.displayName})` : "";
      return `- ${row.address}${name}\n  id: ${row.id}`;
    })
    .join("\n");
}

export type MailFolder = {
  id: number;
  name: string;
  role: "inbox" | "sent" | "drafts" | "trash" | "archive" | "junk" | null;
};

export function formatFolders(inboxId: string, folders: MailFolder[]): string {
  if (!folders.length) return `No folders in inbox ${inboxId}.`;
  return [
    `Folders in inbox ${inboxId}:`,
    ...folders.map(folder => `- ${folder.name} · folder_id: ${folder.id} · ${folder.role ? `role: ${folder.role}` : "custom folder"}`),
  ].join("\n");
}

export type FolderItem = {
  id: string;
  kind: "message" | "draft";
  subject: string | null;
  threadId: string | null;
  createdAt: string;
  fromAddr: string;
  toAddr: string | null;
  toRecipients?: string[];
};

export function formatFolderMessages(inboxId: string, folderId: number, rows: FolderItem[], total: number, offset: number): string {
  const location = `folder ${folderId} in inbox ${inboxId}`;
  if (!rows.length) return `No items on this page of ${location}. Total: ${total}. Offset: ${offset}.`;
  const nextOffset = offset + rows.length;
  return [
    `Items in ${location}: ${offset + 1}–${nextOffset} of ${total}`,
    ...rows.map(row => {
      const to = recipientText(row.toRecipients ?? row.toAddr);
      const recipients = to ? ` · To: ${to}` : "";
      const thread = row.threadId ? ` · thread: ${row.threadId}` : "";
      return `- ${row.subject || "(no subject)"} · ${formatTimestamp(row.createdAt)}\n  From: ${row.fromAddr}${recipients}\n  ${row.kind}: ${row.id}${thread}`;
    }),
    ...(nextOffset < total ? [`More items: call list_folder_messages with offset ${nextOffset}.`] : []),
  ].join("\n");
}

export function formatInbox(row: {
  id: string;
  address: string;
  displayName?: string | null;
}): string {
  const name = row.displayName ? `\nName: ${row.displayName}` : "";
  return `Address: ${row.address}${name}\nId: ${row.id}`;
}

export type MailClientSettings = {
  inboxId: string;
  username: string;
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
};

export function formatMailClientSettings(settings: MailClientSettings): string {
  return [
    `Mail app settings for ${settings.username}`,
    `inbox: ${settings.inboxId}`,
    "",
    `Incoming mail (IMAP): ${settings.imap.host} · port ${settings.imap.port} · SSL/TLS`,
    `Outgoing mail (SMTP): ${settings.smtp.host} · port ${settings.smtp.port} · SSL/TLS`,
    `Username (both servers): ${settings.username}`,
    "Password (both servers): an API key scoped to this inbox with IMAP / SMTP access turned on. Not the console sign-in.",
    "Choose SSL/TLS from the start, not STARTTLS. Outgoing mail uses the same username and password.",
  ].join("\n");
}

/** An inbox key as the API lists it. Never print `token` or `tokenPrefix`. */
export type InboxApiKey = {
  id: string;
  name?: string | null;
  last4?: string | null;
  mailAccess?: boolean;
};

export function formatInboxKey(key: InboxApiKey): string {
  const ending = key.last4 ? ` · ends …${key.last4}` : "";
  return `- ${key.name || "Untitled key"} · key_id: ${key.id}${ending} · IMAP / SMTP: ${key.mailAccess ? "on" : "off"}`;
}

export function formatInboxKeys(keys: InboxApiKey[]): string {
  if (!keys.length) return "This inbox has no active keys yet.";
  return [`Inbox keys (${keys.length}):`, ...keys.map(formatInboxKey)].join("\n");
}

export function formatThreads(
  rows: Array<{
    id: string;
    subject: string | null;
    from?: string;
    autoReplyable?: boolean | null;
    lastMessageAt?: string;
  }>,
  inbox?: { id: string; address?: string | null },
): string {
  // Name the inbox that was scanned. Without it, "no threads" on an account
  // key is ambiguous: none anywhere, or none in whichever inbox was picked.
  const scope = inbox ? ` in ${inbox.address || inbox.id}` : "";
  if (rows.length === 0) {
    return `No unread threads that need a reply${scope}.`;
  }
  const header = inbox ? [`Unread${scope}:`] : [];
  return [
    ...header,
    ...rows.map((row) => {
      const subject = row.subject || "(no subject)";
      const from = row.from ? ` from ${row.from}` : "";
      return `- ${subject}${from}\n  thread: ${row.id}`;
    }),
  ].join("\n");
}

export function formatThread(thread: {
  threadId: string;
  subject?: string | null;
  messages: Array<MessageRecipients & {
    id: string;
    direction: string;
    fromAddr?: string;
    from?: string;
    createdAt?: string;
    bodyText?: string | null;
    bodyHtml?: string | null;
    subject?: string | null;
    autoReplyable?: boolean | null;
    category?: string | null;
    attachments?: Array<{ id?: string; filename: string }>;
  }>;
}): string {
  const lines = [
    `# ${thread.subject || "(no subject)"}`,
    `thread: ${thread.threadId}`,
    "",
  ];
  for (const message of thread.messages) {
    const from = message.fromAddr || message.from || "unknown";
    const when = formatTimestamp(message.createdAt);
    const recipients = recipientText(messageTo(message));
    const to = recipients ? ` to ${recipients}` : "";
    lines.push(`## ${message.direction} from ${from}${to}${when ? ` — ${when}` : ""}`);
    // Every message's id: forward_message, delete_message, and the
    // attachment tools all take it.
    const meta: string[] = [`message: ${message.id}`];
    if (message.category) meta.push(`category: ${message.category}`);
    if (message.direction === "inbound" && message.autoReplyable != null) {
      meta.push(
        message.autoReplyable
          ? "autoReplyable: yes"
          : "autoReplyable: no — skip, do not reply",
      );
    }
    if (meta.length) lines.push(meta.join(" · "));
    // HTML-only mail (many signup confirmations) has no text part; fall back
    // to the HTML so the agent still sees the body and its links.
    const body = message.bodyText?.trim() ? message.bodyText : htmlToText(message.bodyHtml || "");
    // Outlook forwards carry no "Forwarded message" line, only a From:/Sent:
    // block, so a forward subject is the only sign the rest is content.
    // read_thread sets that subject on the thread; messages have none.
    const isForward = /^\s*(fwd?|wg|tr|rv|enc)\s*:/i.test(message.subject || thread.subject || "");
    lines.push(clip((isForward ? body.trim() : stripQuotedReply(body)) || "(empty body)", 6000));
    if (message.attachments?.length) {
      const files = message.attachments.map(file =>
        file.id ? `${file.filename} (attachment_id: ${file.id})` : file.filename,
      );
      lines.push(
        `attachments: ${files.join(", ")} (get_attachment for the file, get_attachment_text for extracted text; message_id ${message.id})`,
      );
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

export function formatSearch(
  hits: Array<MessageRecipients & {
    id: string;
    threadId: string;
    direction: string;
    fromAddr: string;
    subject?: string | null;
    bodyText?: string | null;
    createdAt?: string;
  }>,
  info: { query: string; offset: number; total: number; inbox?: { id: string; address?: string | null } },
): string {
  const scope = info.inbox ? ` in ${info.inbox.address || info.inbox.id}` : "";
  if (hits.length === 0) {
    return info.total > 0
      ? `No more messages match "${info.query}"${scope}: all ${info.total} matches come before offset ${info.offset}.`
      : `No messages match "${info.query}"${scope}.`;
  }
  const shown = `${info.offset + 1}–${info.offset + hits.length}`;
  const next = info.offset + hits.length < info.total ? ` Pass offset ${info.offset + hits.length} for more.` : "";
  return [
    `${info.total} ${info.total === 1 ? "message matches" : "messages match"} "${info.query}"${scope}; showing ${shown}, newest first.${next}`,
    ...hits.map((m) => {
      const who = m.direction === "outbound" ? `to ${recipientText(messageTo(m)) || "?"}` : `from ${m.fromAddr}`;
      const when = formatTimestamp(m.createdAt);
      const snippet = (m.bodyText ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
      return [
        `- ${m.subject || "(no subject)"} ${who}${when ? ` — ${when}` : ""}`,
        `  thread: ${m.threadId} · message: ${m.id}`,
        ...(snippet ? [`  ${snippet}`] : []),
      ].join("\n");
    }),
  ].join("\n");
}

export function formatTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  // 2026-09-25 11:42 UTC — sortable, unambiguous, short.
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Where mail clients start the quoted history of a reply. Each message in a
// thread is already shown on its own, so the quote only repeats what the agent
// has just read (and burns context).
const QUOTE_MARKERS: RegExp[] = [
  // Gmail / Apple Mail: "On Fri, 25 Sep 2026 at 11:42, Jane <j@x.com> wrote:"
  // The header can wrap so "wrote:" sits alone on the next line — only whitespace
  // is allowed before it there, or ordinary prose like "I wrote:" would cut the reply.
  /^On [^\n]*(?:\n\s*)?wrote:\s*$/m,
  // Outlook
  /^-{2,}\s*Original Message\s*-{2,}\s*$/mi,
  /^_{5,}\s*$/m,
  /^From:\s[^\n]*\n(?:Sent|Date):\s/m,
  // Localised Gmail
  /^Le [^\n]* a écrit\s*:\s*$/m,
  /^Am [^\n]* schrieb [^\n]*:\s*$/m,
  /^El [^\n]* escribió:\s*$/m,
];

// Where a forwarded message starts. Its header block (From:/Date:) looks like
// an Outlook quote header, but the content below it is what the user sent the
// agent to read, so no cut may happen at or after it.
const FORWARD_MARKERS: RegExp[] = [
  /^-{3,}\s*(?:Forwarded message|Weitergeleitete Nachricht|Message transféré|Mensaje reenviado|Doorgestuurd bericht)\s*-{3,}\s*$/mi,
  /^Begin forwarded message:\s*$/mi,
];

/** Drop the quoted history a reply carries; keep the new text on top. */
export function stripQuotedReply(body: string): string {
  let forwardAt = body.length;
  for (const marker of FORWARD_MARKERS) {
    const match = marker.exec(body);
    if (match && match.index < forwardAt) forwardAt = match.index;
  }
  let cut = body.length;
  for (const marker of QUOTE_MARKERS) {
    const match = marker.exec(body.slice(0, forwardAt));
    if (match && match.index < cut) cut = match.index;
  }
  // A forward with no reply quote above it is kept whole.
  if (forwardAt < body.length && cut === body.length) return body.trim();
  let head = body.slice(0, cut);
  // A trailing block of `>` lines is quoted too, even without a marker —
  // but only if there is something unquoted above it to keep.
  const unquoted = head.replace(/(?:^|\n)[ \t]*>[^\n]*(?=\n|$)/g, "");
  if (unquoted.trim()) head = head.replace(/(?:\n[ \t]*>[^\n]*)+\s*$/, "");
  head = head.trim();
  // Never hide the whole message: a body that is nothing but a quote is
  // still the only text there is.
  return head || body.trim();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Apply `re` until the string stops changing, so nested or overlapping
 *  fragments (`<scr<script>ipt>`) cannot survive one pass. */
function replaceUntilStable(text: string, re: RegExp, by: string): string {
  let prev: string;
  do {
    prev = text;
    text = text.replace(re, by);
  } while (text !== prev);
  return text;
}

/**
 * Plain text from an HTML body. Links keep their URL ("Confirm (https://…)"),
 * since a confirmation link is often the only thing an agent needs. The output
 * is text for an agent to read, never rendered as HTML.
 */
export function htmlToText(html: string): string {
  let text = replaceUntilStable(html, /<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "");
  text = replaceUntilStable(text, /<!--[\s\S]*?-->/g, "");
  text = text.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href: string, inner: string) => {
    const label = replaceUntilStable(inner, /<[^>]*>/g, "").trim();
    return !label || label === href ? ` ${href} ` : `${label} (${href})`;
  });
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|table|blockquote)\s*>/gi, "\n");
  // Drop remaining tags, then any stray "<" so no tag can be reassembled.
  text = replaceUntilStable(text, /<[^>]*>/g, "").replace(/</g, "");
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
      if (code[0] === "#") {
        const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : entity;
      }
      // "&lt;" decodes to "<"; keep it as text, it is never parsed as HTML.
      return ENTITIES[code.toLowerCase()] ?? entity;
    })
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatDns(domain: {
  domain: string;
  status: string;
  records?: Array<{
    type: string;
    name: string;
    value: string;
    purpose?: string;
    status?: string;
    priority?: number | null;
  }>;
}): string {
  const lines = [
    `# ${domain.domain}`,
    `status: ${domain.status}`,
    "",
    "Paste these DNS records at your registrar:",
    "",
  ];
  for (const record of domain.records ?? []) {
    const prio =
      record.priority != null ? ` (priority ${record.priority})` : "";
    lines.push(
      `- ${record.type} ${record.name} → ${record.value}${prio}`,
    );
    if (record.purpose || record.status) {
      lines.push(
        `  ${[record.purpose, record.status].filter(Boolean).join(" · ")}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * The next step for errors agents hit in production (PostHog $mcp_tool_call).
 * Batch senders hit the new-recipient cap mid-batch and were told only "try
 * after midnight"; one asked support how to raise it. Give them the numbers
 * and the ways forward.
 */
function errorHint(code: string, body: unknown): string | null {
  const b = (body ?? {}) as { resetsAt?: unknown; limit?: unknown; scope?: unknown };
  switch (code) {
    case "cold_outreach_limit": {
      const limit = typeof b.limit === "number" && b.limit > 0 ? `${b.limit} new recipients a day` : "a daily new-recipient limit";
      const scope = typeof b.scope === "string" ? ` per ${b.scope}` : "";
      const until = typeof b.resetsAt === "string" ? formatTimestamp(b.resetsAt) || b.resetsAt : "midnight UTC";
      return [
        `Limit: ${limit}${scope}. Resets ${until}.`,
        "Only first contact to an address that never wrote this inbox counts. Replies in an existing thread and follow-ups to people already emailed still send now.",
        "Wait until the reset for the remaining new recipients; trying sooner fails the same way.",
        "To raise the limit: upgrade the plan at https://console.openmail.sh/settings/billing, or ask support@openmail.to for a review.",
      ].join("\n");
    }
    case "reputation_suspended":
      return "Sending is paused on this account until OpenMail support reviews it, so retrying will fail. Contact support@openmail.to. Reading mail still works.";
    case "invalid_domain":
      return "That domain can't be used yet: only verified custom domains work. Check the domain list for its status, or leave the domain out to use an omail.sh address.";
    case "mail_client_access_unavailable":
      return "IMAP / SMTP access for mail apps such as Apple Mail, Outlook and Thunderbird is being rolled out and isn't on for this organisation yet, so retrying will fail. The inbox still works through OpenMail. Ask support@openmail.to to turn it on.";
    default:
      return null;
  }
}

export function formatApiError(err: {
  status: number;
  code: string;
  message: string;
  body?: unknown;
}): string {
  // Lead with what happened; keep the status and code for support at the end.
  const draftMessages: Record<string, string> = {
    draft_changed: "The saved draft version no longer matches the version you reviewed. Do not send automatically. Call get_draft, show the current recipients, subject, and full body to the user, and obtain approval before calling send_draft with the current updated_at. A failed send can also advance updated_at without changing the content.",
    send_failed: "The send attempt failed and the draft is still saved. Its updated_at may have advanced even though its content did not change. Do not retry automatically. Call get_draft, show the current recipients, subject, and full body to the user, and obtain approval to retry with the current updated_at. Do not copy the draft into send_email.",
    draft_sending: "A send of this draft is still in progress or has already been accepted. Do not retry now, change recipients, or copy it into send_email. Wait and check the inbox for the sent message and get_draft for the saved draft before considering another send; a missing draft may already have been sent.",
  };
  const message = (draftMessages[err.code] ?? err.message).trim().replace(/[.!]?$/, ".");
  const line = `${message} (OpenMail error ${err.status}, ${err.code})`;
  const hint = errorHint(err.code, err.body);
  return hint ? `${line}\n${hint}` : line;
}

export function formatMe(me: {
  customerId: string;
  plan: string;
  apiKeyScope: unknown;
  mcpScopes: string[] | null;
  inboxId?: string | null;
}): string {
  const scope =
    typeof me.apiKeyScope === "string"
      ? me.apiKeyScope
      : JSON.stringify(me.apiKeyScope);
  const lines = [
    `customer: ${me.customerId}`,
    `plan: ${me.plan}`,
    `api key scope: ${scope}`,
  ];
  if (me.mcpScopes) lines.push(`oauth scopes: ${me.mcpScopes.join(", ")}`);
  if (me.inboxId) lines.push(`locked inbox: ${me.inboxId}`);
  return lines.join("\n");
}

export const INSTALL_MARKDOWN = `# OpenMail MCP

Email inbox for AI agents. Hosted at \`https://mcp.openmail.sh/mcp\`.

## Claude / OAuth

Paste this URL. Sign in, grant **read** (always) and optionally **send**.

\`\`\`
https://mcp.openmail.sh/mcp
\`\`\`

## Cursor / API key

\`\`\`json
{
  "mcpServers": {
    "openmail": {
      "url": "https://mcp.openmail.sh/mcp",
      "headers": { "Authorization": "Bearer om_YOUR_KEY" }
    }
  }
}
\`\`\`

Prefer an **inbox-scoped** key so the agent cannot see other inboxes.

## Read-only / one inbox

- \`https://mcp.openmail.sh/mcp/readonly\`
- \`https://mcp.openmail.sh/mcp?readonly=true\`
- \`https://mcp.openmail.sh/mcp/inbox/INBOX_ID\`
- \`?toolsets=mailbox,docs\`
- \`https://mcp.openmail.sh/mcp/public\` — docs only, no sign-in

## Old stdio-only clients

Hosted HTTP is the product. Bridge with:

\`\`\`json
{
  "mcpServers": {
    "openmail": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.openmail.sh/mcp"]
    }
  }
}
\`\`\`

## Example prompts

- Set up an inbox for this agent and show me the address.
- Reply to unread mail that needs an answer.
- Add and verify mail.example.com.
`;

export type Draft = {
  id: string;
  inboxId: string;
  sourceThreadId?: string | null;
  threadId?: string | null;
  attachments?: Array<{ filename: string; contentType: string; sizeBytes: number; contentId?: string; url?: string }>;
  to: string | null;
  toRecipients?: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string | null;
  bodyHtml: string | null;
  createdAt: string;
  updatedAt: string;
};

export function formatDraft(draft: Draft): string {
  return [
    `# Draft: ${draft.subject || "(no subject)"}`,
    `draft: ${draft.id}`,
    `sending inbox: ${draft.inboxId}`,
    ...(draft.threadId ? [`reply thread: ${draft.threadId}`] : []),
    ...(draft.sourceThreadId ? [`source thread: ${draft.sourceThreadId}`] : []),
    `To: ${recipientText(draft.toRecipients ?? draft.to) || "(no recipient)"}`,
    ...(draft.cc.length ? [`CC: ${draft.cc.join(", ")}`] : []),
    ...(draft.bcc.length ? [`BCC: ${draft.bcc.join(", ")}`] : []),
    `Updated: ${formatTimestamp(draft.updatedAt)}`,
    `updated_at: ${draft.updatedAt}`,
    "Status: unsent draft",
    "",
    draft.bodyText || draft.bodyHtml || "(empty body)",
    ...(draft.bodyText && draft.bodyHtml ? ["", "HTML:", draft.bodyHtml] : []),
    ...(draft.attachments?.length ? [
      "",
      `Attachments (${draft.attachments.length}):`,
      ...draft.attachments.map((attachment, index) =>
        `${index + 1}. ${attachment.filename} (${attachment.contentType}, ${attachment.sizeBytes} bytes)` +
        (attachment.contentId ? `\n   content id: ${attachment.contentId}` : "") +
        (attachment.url ? `\n   download: ${attachment.url}` : "")),
    ] : []),
  ].join("\n");
}

export function formatDrafts(rows: Draft[], total: number, inboxId: string | undefined, offset: number): string {
  const scope = inboxId ? ` in ${inboxId}` : "";
  if (!rows.length) return `No drafts on this page${scope}. Total: ${total}. Offset: ${offset}.`;
  const nextOffset = offset + rows.length;
  return [
    `Drafts${scope}: ${offset + 1}–${nextOffset} of ${total}`,
    ...rows.map((draft) => `- ${draft.subject || "(no subject)"} → ${recipientText(draft.toRecipients ?? draft.to) || "(no recipient)"}\n  draft: ${draft.id} · inbox: ${draft.inboxId}`),
    ...(nextOffset < total ? [`More drafts: call list_drafts with offset ${nextOffset}.`] : []),
  ].join("\n");
}
