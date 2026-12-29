# OpenMail MCP

Hosted Streamable HTTP MCP at `https://mcp.openmail.sh/mcp`. Email inbox for AI agents: one inbox, read mail that wants a reply, reply in-thread.

`read_thread` returns the newest 50 messages by default, oldest first within each page. Set `limit` to 1–100. When the result includes a `before` value, pass it with the same `thread_id` to read the previous page.

Attachments: `get_attachment` returns the file (images as image content, other files as an embedded resource, 4 MB inline limit). `get_attachment_text` returns extracted text only.
Pass the `message_id` and `attachment_id` from `read_thread` to either tool. The legacy `filename` argument selects the first matching file.

There is **no local stdio catalog** — stdio-only clients should use `mcp-remote`.

## Connect

**Claude (OAuth):** paste `https://mcp.openmail.sh/mcp`

**Cursor (OAuth):** [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=openmail&config=eyJ1cmwiOiJodHRwczovL21jcC5vcGVubWFpbC5zaC9tY3AifQ==), or add the URL below without `headers`. Also on [cursor.directory](https://cursor.directory/plugins/openmail) as a plugin (`.cursor-plugin/plugin.json` + `mcp.json`).

**Claude Code:** `claude mcp add --transport http openmail https://mcp.openmail.sh/mcp`, or install as a plugin (`claude plugin marketplace add openmailsh/mcp`, then `claude plugin install openmail@openmailsh-mcp`): the plugin bundles the server with the `openmail` skill, which teaches the agent when to reach for email and how to handle a thread. The plugin lives in `plugin/` and holds only Markdown, JSON and the logo: the Claude directory refuses code files from unverified organisations, so keep code out of it.

**VS Code / any registry client:** listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as `sh.openmail/openmail`.

**Cursor or headless agents (API key):**

```json
{
  "mcpServers": {
    "openmail": {
      "url": "https://mcp.openmail.sh/mcp",
      "headers": { "Authorization": "Bearer om_YOUR_KEY" }
    }
  }
}
```

Prefer an inbox-scoped key. Read-only: `/mcp/readonly`. One inbox: `/mcp/inbox/{id}` (the inbox address also works).

Keys and transcripts: over OAuth (Claude, Cursor sign-in) `setup_agent_email` and `mint_inbox_key` never return a token — the session is already authenticated, and anything returned lands in the chat. They point to the console, which shows a new key once in the browser. Over an API key (headless agent) the token is returned in the tool result; move it to the agent's env.

## Mail apps (IMAP / SMTP)

`get_mail_client_settings` returns what Apple Mail, Outlook or Thunderbird need to read and send an inbox's mail: the username (the inbox address), the IMAP and SMTP servers and ports (SSL/TLS from connect, not STARTTLS), and the inbox's keys with their IMAP / SMTP access. The password is an inbox key with mail access on. Inbox keys can read their own inbox's settings but can't list keys.

To set one up, use the console's Inbox settings → IMAP / SMTP, `mint_inbox_key` with `mail_access: true`, or `set_inbox_key_mail_access` with `key_id` and `enabled` for an existing key. Over OAuth, `mint_inbox_key` still sends the user to the console. Changing access needs an account-wide key, a pod key for the inbox's pod, or the OAuth **Set up inboxes** permission.

**stdio-only clients:** `npx -y mcp-remote https://mcp.openmail.sh/mcp`

## Folders

Call `list_folders` with an `inbox_id` to get the names and numeric IDs of its standard and custom folders, including empty folders. To browse Sent, for example, use the ID of the folder whose role is `sent`. Pass that `folder_id` and the same `inbox_id` to `list_folder_messages`. Both tools are available on read-only connections.

Use `create_folder`, `rename_folder` and `delete_folder` for custom folders. Renaming or deleting a folder includes its descendants. Use `move_message` with a message ID and numeric destination folder ID in the same inbox. `restore_message` returns a trashed message to its previous folder or its default folder if the original was deleted. On OAuth connections, enable **Manage folders** to use these tools.

To schedule a new message or reply, pass `send_at` to `send_email` or `reply_to_thread`. Supply a timestamp with a timezone, 30 seconds to 30 days ahead. Keep the returned scheduled-send ID. Use `list_scheduled_sends` to find queued mail, `reschedule_scheduled_send` to change its delivery time, or `cancel_scheduled_send` to stop it. Pass `statuses` as a list to include sent, sending, cancelled or failed sends.

Results are newest first. Use `limit` (1–100, default 50) and `offset` (default 0) to page through a folder. Drafts can contain both filed messages and editable drafts. Use the returned item kind and ID to distinguish them.

## Drafts

`delete_draft` permanently discards an unsent draft and its attachments when the user requests it. Read the draft first and supply `draft_id` and its exact `updated_at`; optional `inbox_id` checks ownership. Deletion never sends mail or cancels a send. A stale version requires reviewing the current draft before another attempt; pending or accepted sends block deletion. Missing drafts return an error, including after a successful prior deletion. Never automatically substitute a newer version or retry deletion.

Writable API-key connections can delete drafts within their inbox or pod scope. OAuth uses the existing `send` scope for creation, editing, sending and deletion. Existing grants with `send` can use these tools; connections without it must reconnect with **Send mail** enabled. Deploy the draft API changes before this MCP change.

Use `create_draft` with the sending `inbox_id`. A connection locked to an inbox supplies its own ID. The owner is fixed when the draft is saved. Recipients, subject and body can be filled in later with `edit_draft` or in the console. For a reply, pass `thread_id` to inherit the subject and send in that thread. For a forward, pass only `source_thread_id` to associate the draft with the original conversation and start a new thread on send.

`list_drafts` lists all drafts visible to the connection. Combine `inbox_id`, `pod_id`, `source_thread_id` and `query` to narrow the results. Use `limit` and `offset` to page through matches. The console also shows drafts in each inbox, in the main Drafts view, and on their source threads.

`create_draft` and `edit_draft` accept only `body_html` for body content. OpenMail generates the plain-text fallback automatically; legacy `body` inputs are rejected. OpenMail imports embedded and public HTTP(S) raster images into the draft. Attach files with `attachments: [{filename, content_type, content_base64}]`. For an uploaded image in the HTML, send `inline_images: [{content_id, content_type, content_base64}]` and reference its `inline-<UUID>@openmail` ID with `cid:` in the HTML. The MCP JSON request including base64 is limited to 4 MiB. For larger uploads, the public draft API accepts multipart files up to 25 MiB combined.

Use `edit_draft` with `draft_id` and the exact `updated_at` from `get_draft`. Only supplied fields change, and editing never sends mail. `to: null` clears the recipient; `cc: []` and `bcc: []` clear copy recipients. Empty strings clear the subject or body. `body_html` replaces the HTML and the API regenerates plain text. Use `body_html: ""` to clear the body, or omit it to preserve the body. Regular attachments remain saved; retain `cid:` references for inline images you want to keep. Uploading attachments remains available through creation or the console. Editing cannot move a draft or change its reply context. If the version is stale, read the draft and reconcile the requested changes before another edit; never automatically overwrite newer edits. Edits are blocked while a send is pending or accepted.

Read the saved draft with `get_draft` and its `draft_id`. Review the owning inbox, recipients, text and HTML, thread context, and any attachments before sending. On the user’s instruction, call `send_draft` with the ID and exact `updated_at` from that review. An optional `inbox_id` must match the owner. A successful send removes the draft. Changed versions require another review, and failed or pending attempts retain the draft. Read-only connections can list and read drafts. Creation, editing, sending and deletion require write access and the OAuth `send` scope when using OAuth.

To schedule the reviewed draft, pass the requested time in `send_at` with a timezone, 30 seconds to 30 days ahead. Once accepted, it leaves Drafts. Report the scheduled time and scheduled-send ID. Delivery happens later.

## Plugin packages

The Codex/OpenAI, Claude, and Cursor plugins connect to the same hosted MCP server and use the shared `skills/openmail/SKILL.md` instructions. Their draft workflow is `create_draft` → `list_drafts` / `get_draft` → `edit_draft` as needed → `send_draft` after approval, or `delete_draft` when asked to discard it.

Build the OpenAI submission ZIP with `bash scripts/package-openai-plugin.sh`. It includes the updated manifest, shared skill, assets, and OpenAI OAuth configuration. Deploy the public draft editing and deletion API before deploying this MCP change and publishing updated plugin packages; existing connections may need to refresh their tool list.

## Env

| Name | Purpose |
| --- | --- |
| `OPENMAIL_API_URL` | API origin (`https://api.openmail.sh`) |
| `MCP_RESOURCE_URL` | OAuth resource (`https://mcp.openmail.sh`) |
| `MCP_JWT_SECRET` | Same secret as the API. Required in production; outside production falls back to `NEXTAUTH_SECRET` |
| `CONSOLE_ORIGIN` | Consent page host |
| `PORT` | Listen port |
| `POSTHOG_API_KEY` | Turns on [PostHog MCP Analytics](https://posthog.com/docs/mcp-analytics) (`$mcp_tool_call` per call). Unset = off |
| `MCP_ANALYTICS_DEBUG` | Set to log every captured analytics event |

See `.env.example`.

## Local

```
pnpm install
pnpm test
pnpm dev
```

## Publishing to the MCP Registry

When a change to `server.json` reaches `main`, GitHub Actions waits for the hosted server to report that version and publishes `sh.openmail/openmail`. To retry from `main`, run `gh workflow run publish-registry.yml --repo openmailsh/mcp --ref main`.

Set the GitHub Actions secret `MCP_PRIVATE_KEY` to the Ed25519 private key (unencrypted PEM or 64-character hex seed) matching the MCP TXT record on `openmail.sh`. The workflow accepts a repository secret or a secret scoped to the `mcp-registry` environment. See the [registry DNS authentication instructions](https://modelcontextprotocol.io/registry/authentication#dns-authentication).

## Contributing

Open an issue or PR. Run `pnpm typecheck && pnpm test` before pushing.

MIT © OpenMail
