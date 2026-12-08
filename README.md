# LinkedIn Poster

A local Node.js MCP server (and Claude Desktop `.mcpb` extension) for drafting posts and publishing them to your **personal LinkedIn profile** via the official LinkedIn API — **only after you click Yes in a native confirmation dialog**.

No browser automation, no session cookies (`li_at`), and no automatic posting without explicit human approval.

## How the safety gate works

- **Drafts stay local:** `linkedin_create_draft` and `linkedin_update_draft` only write to `drafts.json` on your machine.
- **Native Yes/No confirmation:** `linkedin_publish_draft`, `linkedin_schedule_draft`, and `linkedin_delete_post` open an OS dialog (`No` selected by default) showing the exact post text, visibility, media filenames, tags, and link. The AI client cannot click it.
- **Tamper-checked scheduling (Windows):** Scheduled posts record a SHA-256 fingerprint of the post text, metadata, and media file bytes at approval time. At run time, the scheduled runner refuses to post if anything changed or if the PC was offline for more than 3 hours past the scheduled time.

## Features & limitations

**Supported:**
- Text posts (up to 3,000 characters)
- Link previews (`http://` / `https://` with optional title)
- Single and multi-image posts (up to 9 `.jpg`, `.jpeg`, `.png`, or `.gif` files, max 10 MB each, optional alt text on the first image)
- Video posts (`.mp4`, max 200 MB; waits up to 5 minutes for LinkedIn processing)
- Company page `@mentions` via organization URN (`urn:li:organization:<id>`)
- Visibility control (`PUBLIC` or `CONNECTIONS`)
- Local scheduled posting via Windows Task Scheduler (up to 30 days ahead)

**Limitations (LinkedIn self-serve API):**
- Posts only to your **personal profile** (not company pages, and cannot read feeds, comments, or analytics).
- Cannot look up or `@mention` individual people via the API (you can tag people by editing the post on LinkedIn afterward).
- A post can include images **or** a video **or** a link preview, not a combination.
- OAuth tokens last **60 days** with no refresh token on self-serve apps; `linkedin_status` warns 7 days before expiry.

## Platform support

| Feature | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Drafting, listing, OAuth sign-in | Yes | Yes | Yes |
| Native Yes/No approval dialog | Yes (WinForms) | Yes (AppleScript) | No |
| Scheduled posting | Yes (Task Scheduler) | No | No |

## Prerequisites

1. **Node.js 18+**
2. A **LinkedIn Developer App** created at [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps):
   - Under **Products**, request:
     - **Share on LinkedIn**
     - **Sign In with LinkedIn using OpenID Connect**
   - Under **Auth → Authorized redirect URLs**, add:
     ```text
     http://localhost:8799/callback
     ```
     *(If you customize `LINKEDIN_REDIRECT_PORT`, update the port to match.)*
   - Copy your **Client ID** and **Client Secret** from the **Auth** tab.

## Installation

### Option 1: Standalone MCP server (Claude Desktop, Cursor, Claude Code, etc.)

```bash
git clone <your-repo-url>
cd linkedin-poster
npm install
```

Add the server to your MCP client configuration (for example, `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "linkedin-poster": {
      "command": "node",
      "args": ["/absolute/path/to/linkedin-poster/server/index.js"],
      "env": {
        "LINKEDIN_CLIENT_ID": "your_linkedin_client_id",
        "LINKEDIN_CLIENT_SECRET": "your_linkedin_client_secret"
      }
    }
  }
}
```

### Option 2: Claude Desktop Extension (`.mcpb`)

Package the extension locally and install it in Claude Desktop (**Settings → Extensions → Install extension**):

```bash
npm install
npx @anthropic-ai/mcpb pack . linkedin-poster.mcpb
```

Claude Desktop will prompt for your Client ID and Client Secret (the secret is marked `sensitive` in `manifest.json`).

## Environment variables

See [`.env.example`](.env.example).

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `LINKEDIN_CLIENT_ID` | Yes | — | OAuth Client ID from your LinkedIn app |
| `LINKEDIN_CLIENT_SECRET` | Yes* | — | OAuth Client Secret from your LinkedIn app |
| `LINKEDIN_DATA_DIR` | No | OS app data dir | Directory for `token.json`, `drafts.json`, `scheduled.log` |
| `LINKEDIN_REDIRECT_PORT` | No | `8799` | Local HTTP port for the OAuth callback listener |

\*On Windows, if `LINKEDIN_CLIENT_SECRET` is unset, the server also checks for a Windows DPAPI-encrypted `client_secret.dpapi` file in `LINKEDIN_DATA_DIR`.

Default `LINKEDIN_DATA_DIR` locations:
- **Windows:** `%APPDATA%\linkedin-poster`
- **macOS:** `~/Library/Application Support/linkedin-poster`
- **Linux:** `${XDG_CONFIG_HOME:-~/.config}/linkedin-poster`

## MCP tools

| Tool | Description |
| --- | --- |
| `linkedin_status` | Show sign-in status, account name, token expiry, and pending approvals |
| `linkedin_sign_in` | Start local OAuth callback server and open LinkedIn sign-in in your browser |
| `linkedin_sign_out` | Remove saved `token.json` from this computer (drafts are kept) |
| `linkedin_create_draft` | Save a new post locally and return a formatted preview |
| `linkedin_update_draft` | Edit an unpublished draft (cancels any existing schedule for that draft) |
| `linkedin_list_drafts` | List all drafts/published records, or inspect one `draft_id` in full |
| `linkedin_discard_draft` | Delete a local draft (and unregister its scheduled task if any) |
| `linkedin_publish_draft` | Open the Yes/No confirmation window and publish if approved |
| `linkedin_delete_post` | Open a Yes/No confirmation window and delete a published post by URN |
| `linkedin_schedule_draft` | Open a Yes/No window to approve a post and schedule it via Windows Task Scheduler |
| `linkedin_cancel_schedule` | Cancel a scheduled task and revert the item back to `draft` |

## Testing

The automated test suite runs completely offline using temporary directories (no network calls, no LinkedIn credentials required):

```bash
npm test
```

On Windows, you can also verify that Windows Task Scheduler can invoke the headless scheduled runner (uses a nonexistent draft ID so nothing is posted):

```powershell
powershell -ExecutionPolicy Bypass -File test/task-selftest.ps1
```

## Security notes

- Never commit `.env`, `token.json`, `drafts.json`, `*.dpapi`, or `*.mcpb` files.
- `token.json` and `drafts.json` are written with mode `0600` inside `LINKEDIN_DATA_DIR`.

## License

[MIT](LICENSE)
