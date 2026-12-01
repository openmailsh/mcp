export const TOOLSETS = ["docs", "mailbox", "domains"] as const;
export type Toolset = (typeof TOOLSETS)[number];

export type AuthKind = "none" | "api_key" | "oauth";

export type SessionContext = {
  readonly: boolean;
  inboxId: string | null;
  toolsets: Set<Toolset>;
  token: string | null;
  scopes: string[] | null;
  apiKeyInboxId: string | null;
  apiKeyPodId: string | null;
  authKind: AuthKind;
};

export const ALL_TOOLS = [
  "search_docs",
  "get_docs",
  "auth_me",
  "setup_agent_email",
  "send_mcp_feedback",
  "list_inboxes",
  "get_inbox",
  "get_mail_client_settings",
  "list_folders",
  "list_folder_messages",
  "create_folder",
  "rename_folder",
  "delete_folder",
  "move_message",
  "restore_message",
  "list_scheduled_sends",
  "reschedule_scheduled_send",
  "cancel_scheduled_send",
  "create_inbox",
  "mint_inbox_key",
  "set_inbox_key_mail_access",
  "send_email",
  "create_draft",
  "edit_draft",
  "send_draft",
  "delete_draft",
  "list_drafts",
  "get_draft",
  "reply_to_thread",
  "list_unread_threads",
  "read_thread",
  "mark_thread_read",
  "get_attachment",
  "get_attachment_text",
  "search_mail",
  "forward_message",
  "update_inbox",
  "delete_thread",
  "delete_message",
  "list_domains",
  "get_domain",
  "add_domain",
  "verify_domain",
] as const;

export type ToolName = (typeof ALL_TOOLS)[number];

export function parseToolsets(raw: string | undefined): Set<Toolset> {
  if (!raw?.trim()) return new Set(TOOLSETS);
  const wanted = new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is Toolset => (TOOLSETS as readonly string[]).includes(s)),
  );
  return wanted.size > 0 ? wanted : new Set(TOOLSETS);
}

export function parseSessionFromUrl(
  url: string,
  headers: { toolsets?: string },
): Pick<SessionContext, "readonly" | "inboxId" | "toolsets"> {
  const parsed = new URL(url, "http://local");
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  const readonly =
    parsed.searchParams.get("readonly") === "true" ||
    path === "/readonly" ||
    path === "/mcp/readonly" ||
    path.endsWith("/readonly");
  const inboxMatch = path.match(/\/inbox\/([^/]+)$/);
  const toolsets = parseToolsets(
    parsed.searchParams.get("toolsets") ?? headers.toolsets,
  );
  return {
    readonly,
    inboxId: inboxMatch?.[1] ?? null,
    toolsets,
  };
}

function hasScope(ctx: SessionContext, scope: string): boolean {
  if (ctx.authKind === "api_key") {
    if (scope === "send") return true;
    if (scope === "setup" || scope === "domains") return ctx.apiKeyInboxId == null;
    return true;
  }
  return ctx.scopes?.includes(scope) ?? false;
}

export function sessionToolAccess(ctx: SessionContext) {
  const tools: ToolName[] = [];
  const missingConsent = new Map<string, string>();
  if (ctx.toolsets.has("docs")) {
    tools.push("search_docs", "get_docs");
  }
  if (ctx.authKind === "none") return { tools, missingConsent };

  // Record a consent hint only where this scope would make the tool available.
  const consentLabels = { send: "Send mail", domains: "Domains", folders: "Manage folders" } as const;
  function addWrites(scope: keyof typeof consentLabels, ...names: ToolName[]) {
    if (ctx.readonly) return;
    if (hasScope(ctx, scope)) {
      tools.push(...names);
    } else if (ctx.authKind === "oauth") {
      for (const name of names) missingConsent.set(name, consentLabels[scope]);
    }
  }

  tools.push("auth_me", "send_mcp_feedback");

  const inboxLocked = Boolean(ctx.inboxId || ctx.apiKeyInboxId);

  // Setup tools create inboxes / mint keys: writes that need the `setup`
  // scope and an account-wide view. setup_agent_email wraps both, so it
  // follows the same rule instead of appearing where it can only fail.
  const canSetup = !ctx.readonly && hasScope(ctx, "setup") && !ctx.apiKeyInboxId;
  if (canSetup && !inboxLocked) tools.push("setup_agent_email");
  if (canSetup && !ctx.inboxId) tools.push("create_inbox");
  if (canSetup) tools.push("mint_inbox_key");

  if (ctx.toolsets.has("mailbox")) {
    if (!inboxLocked) tools.push("list_inboxes");
    // Needs a key_id, which only get_mail_client_settings (below) lists.
    if (canSetup) tools.push("set_inbox_key_mail_access");
    tools.push("list_folders", "list_folder_messages", "list_scheduled_sends");
    addWrites("folders", "create_folder", "rename_folder", "delete_folder", "move_message");
    if (!ctx.apiKeyInboxId) addWrites("folders", "restore_message");
    tools.push("get_inbox", "get_mail_client_settings", "list_unread_threads", "read_thread", "get_attachment", "get_attachment_text", "search_mail", "list_drafts", "get_draft");
    // Marking read is a write (PATCH /v1/threads/:id); readonly sessions get none.
    if (!ctx.readonly) tools.push("mark_thread_read");
    addWrites("send", "reschedule_scheduled_send", "cancel_scheduled_send", "send_email", "reply_to_thread",
      "forward_message", "create_draft", "edit_draft", "send_draft", "delete_draft");
    // The API refuses these to OAuth tokens (no consent scope covers them)
    // and to scoped keys, so only list them where they can succeed.
    if (!ctx.readonly && ctx.authKind === "api_key") {
      // Inbox keys are read + send only, so a prompt-injected agent cannot
      // empty the mailbox it reads from.
      if (!ctx.apiKeyInboxId) tools.push("delete_thread", "delete_message");
      // Reconfiguring an inbox (forwarding included) needs an account-wide key.
      if (!ctx.apiKeyInboxId && !ctx.apiKeyPodId) tools.push("update_inbox");
    }
  }

  if (ctx.toolsets.has("domains") && !ctx.apiKeyInboxId) {
    tools.push("list_domains", "get_domain");
    addWrites("domains", "add_domain", "verify_domain");
  }

  return { tools, missingConsent };
}

export function visibleTools(ctx: SessionContext): ToolName[] {
  return sessionToolAccess(ctx).tools;
}

const SETUP_TOOLS = ["setup_agent_email", "create_inbox", "mint_inbox_key", "set_inbox_key_mail_access"] as const;

/** Explain denied setup calls without registering or executing those tools. */
export function setupToolUnavailableReason(ctx: SessionContext, name: string): string | null {
  if (!(SETUP_TOOLS as readonly string[]).includes(name)) return null;
  if (visibleTools(ctx).includes(name as ToolName)) return null;
  if (ctx.authKind === "none") {
    return "To set up inboxes, sign in to OpenMail at https://mcp.openmail.sh/mcp. This public connection only provides documentation.";
  }
  if (ctx.readonly) {
    return "Inbox setup is unavailable on this read-only connection. If the user wants to create inboxes or keys, or change their IMAP / SMTP access, use a writable connection with setup permission.";
  }
  if (ctx.apiKeyInboxId || ctx.inboxId) {
    return "This connection is restricted to one inbox and cannot perform this setup operation. Use the existing inbox; if the user needs inbox setup, connect at https://mcp.openmail.sh/mcp with an account-level credential and setup permission.";
  }
  return 'This OAuth connection is missing the setup permission. Use an existing inbox, or, if the user wants to create inboxes or keys, or change their IMAP / SMTP access, ask them to reconnect OpenMail and enable "Set up inboxes". Then refresh the available tools. Refreshing the access token alone does not add permissions.';
}

export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

export function looksLikeApiKey(token: string): boolean {
  return token.startsWith("om_");
}

/** URL lock or inbox-scoped API key — whichever pins this session. */
export function lockedInboxId(ctx: SessionContext): string | null {
  return ctx.inboxId || ctx.apiKeyInboxId || null;
}

export function assertLockedInbox(
  ctx: SessionContext,
  inboxId: string | null | undefined,
): void {
  const locked = lockedInboxId(ctx);
  if (!locked) return;
  if (inboxId !== locked) {
    throw new Error("Your credential doesn't have access to that inbox.");
  }
}
