---
name: linkedin-poster
description: Draft, preview, publish, schedule or delete posts on your own personal LinkedIn through the linkedin-poster MCP server (official LinkedIn API, no scraping). Also covers the one-time setup, re-sign-in when the 60-day token expires, and rebuilding it on a new PC. Use when the user says "post this on LinkedIn", "make a LinkedIn post", "schedule a LinkedIn post", "share my video/screenshots/event on LinkedIn", "LinkedIn connector", "linkedin sign in expired" or anything about LinkedIn posting.
---

# LinkedIn Poster

This local MCP server posts to the user's **personal** profile through LinkedIn's official
self-serve API (Share on LinkedIn + Sign In with OpenID Connect). It doesn't use cookies or browser automation.
Those break LinkedIn's terms.

**If a `local.md` exists next to this file, read it first.** It holds this machine's paths, IDs
and the owner's posting preferences, and it overrides the defaults below.

## Hard rules

1. **Never post without the user.** Publishing, scheduling and deleting each open a Yes/No box (default No).
   Only the user clicks Yes. Never try to click it, bypass it or auto-approve.
2. **Show the full draft first.** Show the post text and every image/video path, and say who will see it.
   Get an explicit OK before calling publish or schedule.
3. **Personal profile only.** Never post as the company page that the developer app is attached to.
4. **Send the live link afterwards.** Once a post is live, give the user its `https://www.linkedin.com/feed/update/...` URL.
5. **Check names.** Confirm the spelling of people and companies with the user. Voice input mangles surnames.

## Where things are

| What | Path / value |
|---|---|
| Server | `<repo>/server/index.js` (11 tools) |
| CLI caller | `<repo>/test/call.mjs`. It reads `<repo>/local.config.json` (`{"clientId","dataDir"}`) or the env vars |
| Data dir | `LINKEDIN_DATA_DIR`, default `%APPDATA%\linkedin-poster`. Holds `token.json`, `drafts.json`, `client_secret.dpapi` and `scheduled.log` |
| Redirect URL | `http://localhost:8799/callback` (change it with `LINKEDIN_REDIRECT_PORT`) |
| Post media | `<repo>/post-assets/<topic>-<yyyy-mm>/` (gitignored) |

The client secret lives only in `LINKEDIN_CLIENT_SECRET` or in the DPAPI file. Never print it, and never put it in chat or a committed file.

## How to call the tools

If `mcp__linkedin-poster__*` tools are loaded (Claude Desktop), call them directly. Otherwise use the
CLI caller from the repo folder, which starts the server over stdio:

```powershell
node test\call.mjs linkedin_status
node test\call.mjs linkedin_create_draft "@C:\path\draft.json"
node test\call.mjs linkedin_publish_draft '{\"draft_id\":\"ab12cd\"}'
```

- **Draft args:** put them in a JSON file (`@file`) so long post text doesn't need quoting.
- **Approval waits:** for publish, schedule and delete, the caller waits up to about 11 minutes while the Yes/No
  window is open. Run it in the background and tell the user to click **Yes**.
- **Git Bash:** use forward slashes in paths there.

## Tools

| Tool | Args | Notes |
|---|---|---|
| `linkedin_status` | none | Shows whether you're signed in and how many days are left (it warns at 7 or fewer). |
| `linkedin_sign_in` | none | Opens the browser. The user clicks **Allow**. The token lasts 60 days and there's no refresh token. |
| `linkedin_sign_out` | none | Deletes token.json and keeps drafts. |
| `linkedin_create_draft` | `text` (up to 3000 chars) and `visibility` (`PUBLIC` or `CONNECTIONS`), plus **one** of the media options below, and optionally `mentions` (`[{text, urn}]`) | Saves the draft locally only. Paths must be absolute. |
| `linkedin_update_draft` | `draft_id` plus any of the fields above | `[]` clears an array and `""` clears `video_path`. Editing a scheduled draft cancels the schedule. |
| `linkedin_list_drafts` | `draft_id` (optional) | Statuses: draft, awaiting_approval, scheduled, published (with the live URL). |
| `linkedin_discard_draft` | `draft_id` | Also removes the scheduled task. |
| `linkedin_publish_draft` | `draft_id` | Shows the Yes/No popup, then posts via `/v2/ugcPosts`. |
| `linkedin_schedule_draft` | `draft_id`, `publish_at` (ISO time with offset, e.g. `2026-12-08T09:00:00+05:30`) | Must be at least 5 minutes ahead and at most 30 days. Shows the popup, then creates a Windows task `LinkedInPoster-<id>`. |
| `linkedin_cancel_schedule` | `draft_id` | Sets the post back to draft. |
| `linkedin_delete_post` | `post_urn` (`urn:li:share:…` or `urn:li:ugcPost:…`) | Shows the Yes/No popup. |

Media options for `linkedin_create_draft` (pick one):
- **Images:** `image_path` (with `image_alt`), plus `extra_image_paths` for up to 8 more, so 9 in all. jpg, png or gif, up to 10 MB each.
- **Video:** `video_path` (.mp4, up to 200 MB) with `video_title`.
- **Link:** `link_url` with `link_title`.

## API limits (tell the user up front)

- **You can't @-mention people.** Only company pages can be tagged, through `mentions` (`urn:li:organization:<id>`).
  Write people's names as plain text. The user then adds @-tags by editing the post on LinkedIn.
- **One kind of media per post:** images, a video or a link. If the user wants video and photos together,
  offer three choices: video only, photos only, or two posts.
- **No reading:** no feed reading, comments, analytics or posting as a company page. Those need LinkedIn's restricted Community Management API.

## Workflow for a post

1. Run `linkedin_status`. If you're not signed in, or the token has expired, run `linkedin_sign_in`.
2. Gather the material: photos, screenshots, a rendered video (the `saas-promo-video` skill makes these) and the facts.
   Research product or event facts. Ask the user for names and for anything you can't verify.
   Copy the media into `post-assets/`.
3. Write the post. Follow the style in `local.md` if there is one. Otherwise:
   - start with a hook line, then short paragraphs or scannable bullets;
   - for product posts, end with an engagement question;
   - finish with 5–7 relevant hashtags.
4. Create the draft. Show the text, media and character count, and edit until the user is happy.
5. Publish now, or schedule it. Weekday mornings (Tue–Thu, 8–10 AM local time) usually reach the most people.
   Scheduling has two conditions:
   - It only runs if the PC is on or asleep (not shut down) and the user is logged in.
   - A run more than 3 hours late is skipped. Results go to `scheduled.log`.
6. After the user clicks Yes, run `linkedin_list_drafts {draft_id}` and give them the live URL.
   Remind them to tag people by hand.

Check scheduled tasks:
```powershell
powershell.exe -NoProfile -Command "$ProgressPreference='SilentlyContinue'; Get-ScheduledTask -TaskName 'LinkedInPoster-*' | % { $i = $_ | Get-ScheduledTaskInfo; [pscustomobject]@{Name=$_.TaskName; State=$_.State; NextRun=$i.NextRunTime} } | Format-List"
```

## Setup from scratch

1. **Code:** `git clone`, then `npm install` (zod 4 is required, as a peer dependency of the MCP SDK), then `npm test` (runs offline).
2. **LinkedIn page:** create one at `linkedin.com/company/setup/new`. Every developer app needs a page,
   and the default page can't use "Share on LinkedIn".
3. **Developer app:** create it at `linkedin.com/developers/apps/new`. App names can't contain "LinkedIn".
   - Add both products: *Share on LinkedIn* and *Sign In with LinkedIn using OpenID Connect*.
   - On the Auth tab, add the redirect URL `http://localhost:8799/callback`. The scopes are `openid profile w_member_social`.
   - The portal's dropdowns and buttons time out under browser automation, so have the user click them.
4. **Client secret:** collect it as a secret file, never in chat. Then encrypt it with DPAPI (Windows):
   ```powershell
   $dir="$env:APPDATA\linkedin-poster"; New-Item -ItemType Directory -Force $dir | Out-Null
   $raw=(Get-Content -LiteralPath "<secret_file>" -Raw).Trim()
   ConvertTo-SecureString $raw -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath "$dir\client_secret.dpapi"
   ```
5. **Register the server:** in `claude_desktop_config.json` (or another MCP client), add
   ```json
   "linkedin-poster": {
     "command": "node",
     "args": ["<repo>/server/index.js"],
     "env": { "LINKEDIN_CLIENT_ID": "<YOUR_CLIENT_ID>" }
   }
   ```
   For the CLI, create `<repo>/local.config.json` containing `{"clientId": "<YOUR_CLIENT_ID>"}`. Then restart Claude Desktop.
6. **Sign in:** run `linkedin_sign_in`, then `linkedin_status`.

## Gotchas already solved

- **pwsh 7 and DPAPI:** if `powershell.exe` is spawned from pwsh 7, the inherited `PSModulePath` breaks `ConvertTo-SecureString`.
  The server's `psEnv()` strips it, so keep that function when editing.
- **Progress noise:** PowerShell CLIXML progress output is silenced with `$ProgressPreference='SilentlyContinue'`.
- **`.mcpb` file association:** if double-clicking a `.mcpb` file does nothing, register the server as a plain MCP server instead (step 5).
- **Docker's `linkedin-mcp-server`:** it scrapes cookies and can't post. Don't use it.
