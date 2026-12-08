#!/usr/bin/env node
// LinkedIn Poster: an MCP server that drafts LinkedIn posts and publishes them
// only after the user clicks "Yes" in a native confirmation window.
// Uses LinkedIn's self-serve "Share on LinkedIn" product (w_member_social).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ---------- configuration ----------

// `index.js --run-scheduled <draft_id> --data-dir <dir>` is how Windows Task Scheduler runs a post the
// user already approved for a set time. Without those flags this file is the MCP server.
const ARGV = process.argv.slice(2);
const argVal = (name) => {
  const i = ARGV.indexOf(name);
  return i >= 0 ? ARGV[i + 1] : undefined;
};
const RUN_SCHEDULED = argVal("--run-scheduled");
const SERVER_FILE = fileURLToPath(import.meta.url);
const DATA_DIR = argVal("--data-dir") || process.env.LINKEDIN_DATA_DIR || defaultDataDir();
const TOKEN_FILE = path.join(DATA_DIR, "token.json");
const DRAFTS_FILE = path.join(DATA_DIR, "drafts.json");
const SECRET_FILE = path.join(DATA_DIR, "client_secret.dpapi");

// Windows PowerShell 5.1 fails to load its own modules if it inherits PowerShell 7's PSModulePath.
function psEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === "psmodulepath") delete env[k];
  return env;
}

// The secret comes from the environment (Claude Desktop extension settings) or, on
// Windows, from a file encrypted with DPAPI for the current user only.
function loadDpapiSecret() {
  if (process.platform !== "win32" || !fs.existsSync(SECRET_FILE)) return "";
  try {
    const script =
      "$s = Get-Content -LiteralPath $env:LI_SECRET_FILE -Raw | ConvertTo-SecureString; " +
      "[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)))";
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...psEnv(), LI_SECRET_FILE: SECRET_FILE },
      windowsHide: true,
      encoding: "utf8",
      timeout: 20_000,
    });
  } catch (e) {
    console.error("[linkedin-poster] could not read the encrypted client secret:", e.message);
    return "";
  }
}

const CLIENT_ID = (process.env.LINKEDIN_CLIENT_ID || "").trim();
const CLIENT_SECRET = RUN_SCHEDULED ? "" : (process.env.LINKEDIN_CLIENT_SECRET || loadDpapiSecret() || "").trim();
const PORT = Number(process.env.LINKEDIN_REDIRECT_PORT || 8799);
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const SCOPES = "openid profile w_member_social";
const MAX_CHARS = 3000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif" };
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const VIDEO_TYPES = { ".mp4": "video/mp4" };
const VIDEO_READY_TIMEOUT_MS = 5 * 60_000; // LinkedIn processes an uploaded video before it can be posted
const SCHEDULE_LATE_LIMIT_MS = 3 * 3_600_000; // if the PC was off and the task runs later than this, don't post
const SCHEDULE_MAX_DAYS = 30;
const APPROVAL_WAIT_MS = 45_000; // how long a tool call waits for the click
const APPROVAL_TIMEOUT_MS = 10 * 60_000; // after this the window closes = "No"
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const EXPIRY_WARN_DAYS = 7;

function defaultDataDir() {
  if (process.platform === "win32")
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "linkedin-poster");
  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Application Support", "linkedin-poster");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "linkedin-poster");
}

// ---------- small helpers ----------

class UserError extends Error {}

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[linkedin-poster]", ...a); // stdout is the MCP channel

function guard(fn) {
  return async (args) => {
    try {
      reloadDrafts(); // a scheduled run may have changed drafts.json in another process
      return await fn(args);
    } catch (e) {
      if (e instanceof UserError) return fail(e.message);
      log(e);
      return fail(`Unexpected error: ${e?.message || e}`);
    }
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the link is also returned to the user */
  }
}

const postUrl = (urn) => (urn ? `https://www.linkedin.com/feed/update/${urn}/` : null);

// ---------- token ----------

function tokenInfo() {
  const t = readJson(TOKEN_FILE, null);
  if (!t?.access_token) return null;
  const msLeft = t.expires_at - Date.now();
  return { ...t, msLeft, daysLeft: Math.floor(msLeft / 86_400_000) };
}

function requireToken() {
  const t = tokenInfo();
  if (!t) throw new UserError("Not signed in to LinkedIn yet. Run linkedin_sign_in first.");
  if (t.msLeft <= 0) throw new UserError("The LinkedIn sign-in has expired (they last 60 days). Run linkedin_sign_in again.");
  return t;
}

// ---------- drafts ----------

let drafts = readJson(DRAFTS_FILE, {});
// Recover from a restart in the middle of an approval or publish.
if (!RUN_SCHEDULED) for (const d of Object.values(drafts)) {
  if (d.status === "awaiting_approval") d.status = "draft";
  if (d.status === "publishing") {
    d.status = "failed";
    d.error = "The extension stopped while publishing. Check your LinkedIn profile before trying again.";
  }
}
const saveDrafts = () => writeJson(DRAFTS_FILE, drafts);

// Pick up changes made by other processes (scheduled runs), but keep drafts this process is working on.
function reloadDrafts() {
  const disk = readJson(DRAFTS_FILE, null);
  if (!disk) return;
  for (const id of Object.keys(drafts)) if (!disk[id] && !jobs.has(id)) delete drafts[id];
  for (const [id, d] of Object.entries(disk)) if (!jobs.has(id)) drafts[id] = d;
}

const fileSha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

// Everything that ends up on LinkedIn, including the bytes of each media file. A scheduled post is
// published only if this still matches what the user approved.
function contentFingerprint(d) {
  const files = [...allImages(d), d.video_path].filter(Boolean).map((p) => [p, fs.existsSync(p) ? fileSha(p) : "missing"]);
  const fields = {
    text: d.text,
    link_url: d.link_url || null,
    link_title: d.link_title || null,
    image_alt: d.image_alt || null,
    video_title: d.video_title || null,
    mentions: d.mentions || [],
    visibility: d.visibility,
    files,
  };
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

const whenText = (iso) =>
  new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" });

function getDraft(id) {
  const d = drafts[id];
  if (!d) throw new UserError(`No draft with id "${id}". Use linkedin_list_drafts to see them.`);
  return d;
}

const MAX_IMAGES = 9;
const MENTION_URN = /^urn:li:(organization|company):\d+$/;

// All images on a draft, in order: image_path first, then extra_image_paths.
const allImages = (d) => [d.image_path, ...(d.extra_image_paths || [])].filter(Boolean);

// Turns draft mentions into ugcPosts attributes. Each mention tags the first place its text appears.
function mentionAttributes(text, mentions) {
  return (mentions || []).map((m) => {
    if (!m || !m.text || !MENTION_URN.test(m.urn || ""))
      throw new UserError(`Bad mention ${JSON.stringify(m)}: needs text and a urn like urn:li:organization:123.`);
    const start = text.indexOf(m.text);
    if (start < 0) throw new UserError(`The mention "${m.text}" doesn't appear in the post text.`);
    // LinkedIn counts offsets in characters; emoji before the tag could shift it, so refuse rather than tag the wrong words.
    if (/[\uD800-\uDFFF]/.test(text.slice(0, start)))
      throw new UserError(`Move "${m.text}" before any emoji in the text, or the tag could land on the wrong words.`);
    return { start, length: m.text.length, value: { "com.linkedin.common.CompanyAttributedEntity": { company: m.urn } } };
  });
}

function validateImage(p) {
  if (!path.isAbsolute(p)) throw new UserError("Image paths must be full paths, e.g. C:\\Users\\me\\Pictures\\post.png");
  if (!IMAGE_TYPES[path.extname(p).toLowerCase()]) throw new UserError(`Images must be .jpg, .jpeg, .png or .gif: ${p}`);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new UserError(`Image not found: ${p}`);
  }
  if (!st.isFile()) throw new UserError(`Not a file: ${p}`);
  if (st.size > MAX_IMAGE_BYTES) throw new UserError(`Over 10 MB, please use a smaller image: ${p}`);
}

function validateVideo(p) {
  if (!path.isAbsolute(p)) throw new UserError("video_path must be a full path, e.g. C:\\Users\\me\\Videos\\clip.mp4");
  if (!VIDEO_TYPES[path.extname(p).toLowerCase()]) throw new UserError(`Videos must be .mp4: ${p}`);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new UserError(`Video not found: ${p}`);
  }
  if (!st.isFile()) throw new UserError(`Not a file: ${p}`);
  if (st.size > MAX_VIDEO_BYTES) throw new UserError(`The video is over 200 MB: ${p}`);
}

function validateContent(d) {
  const { text, link_url } = d;
  if (!text || !text.trim()) throw new UserError("The post text is empty.");
  if (text.length > MAX_CHARS) throw new UserError(`The post is ${text.length} characters; LinkedIn allows ${MAX_CHARS}.`);
  const images = allImages(d);
  if (d.extra_image_paths?.length && !d.image_path) throw new UserError("Set image_path (the first image) before extra_image_paths.");
  if (images.length > MAX_IMAGES) throw new UserError(`A post can have at most ${MAX_IMAGES} images; this has ${images.length}.`);
  images.forEach(validateImage);
  mentionAttributes(text, d.mentions);
  if (d.video_path) {
    if (images.length || link_url)
      throw new UserError("A post can have a video, photos or a link preview, but only one kind: LinkedIn doesn't allow a video and photos together.");
    validateVideo(d.video_path);
  }
  const image_path = images[0];
  if (link_url && image_path) throw new UserError("A post can have a link preview or an image, not both. Put the link in the text instead.");
  if (link_url) {
    let u;
    try {
      u = new URL(link_url);
    } catch {
      throw new UserError(`"${link_url}" is not a valid URL.`);
    }
    if (!/^https?:$/.test(u.protocol)) throw new UserError("Links must start with http:// or https://");
  }
}

function describeDraft(d, full = true) {
  const lines = [
    `Draft ${d.id} [${d.status}]`,
    `Visibility: ${d.visibility === "CONNECTIONS" ? "Connections only" : "Anyone on LinkedIn"}`,
  ];
  if (d.link_url) lines.push(`Link preview: ${d.link_url}${d.link_title ? ` ("${d.link_title}")` : ""}`);
  allImages(d).forEach((p, i) => lines.push(`Image ${i + 1}: ${p}${i === 0 && d.image_alt ? ` (alt: ${d.image_alt})` : ""}`));
  if (d.video_path) lines.push(`Video: ${d.video_path}${d.video_title ? ` (title: ${d.video_title})` : ""}`);
  for (const m of d.mentions || []) lines.push(`Tags: "${m.text}" → ${m.urn}`);
  if (d.status === "scheduled") lines.push(`Scheduled for: ${whenText(d.scheduled_for)} (approved ${whenText(d.approved_at)})`);
  if (d.post_url) lines.push(`Live post: ${d.post_url}`);
  if (d.error) lines.push(`Last error: ${d.error}`);
  lines.push(`Length: ${d.text.length}/${MAX_CHARS} characters`);
  if (full) lines.push("", "----- post text -----", d.text, "---------------------");
  else lines.push(`Starts: ${d.text.slice(0, 90).replace(/\s+/g, " ")}${d.text.length > 90 ? "…" : ""}`);
  return lines.join("\n");
}

// ---------- human approval (native OS window) ----------

function askHuman(title, message) {
  return new Promise((resolve) => {
    let child;
    const env = { ...psEnv(), LI_APPROVAL_TEXT: message, LI_APPROVAL_TITLE: title };
    if (process.platform === "win32") {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms",
        "$r = [System.Windows.Forms.MessageBox]::Show($env:LI_APPROVAL_TEXT, $env:LI_APPROVAL_TITLE, 'YesNo', 'Question', 'Button2', 'DefaultDesktopOnly')",
        "[Console]::Out.Write($r.ToString())",
      ].join("; ");
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], {
        env,
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      const script =
        'display dialog (system attribute "LI_APPROVAL_TEXT") with title (system attribute "LI_APPROVAL_TITLE") ' +
        'buttons {"No", "Yes"} default button "No"';
      child = spawn("osascript", ["-e", script], { env });
    } else {
      return resolve("unsupported");
    }
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.on("error", (e) => {
      log("approval window failed", e);
      resolve("error");
    });
    const timer = setTimeout(() => child.kill(), APPROVAL_TIMEOUT_MS);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(/(^|:)\s*Yes\s*$/i.test(out.trim()) ? "yes" : "no");
    });
  });
}

function approvalText(action, d, who) {
  const body = d.text.length > 1200 ? `${d.text.slice(0, 1200)}\n… (+${d.text.length - 1200} more characters)` : d.text;
  const extras = [
    `Visibility: ${d.visibility === "CONNECTIONS" ? "Connections only" : "Anyone on LinkedIn"}`,
    allImages(d).length ? `Images (${allImages(d).length}): ${allImages(d).map((p) => path.basename(p)).join(", ")}` : null,
    d.video_path ? `Video: ${path.basename(d.video_path)}` : null,
    d.mentions?.length ? `Tags: ${d.mentions.map((m) => m.text).join(", ")}` : null,
    d.link_url ? `Link: ${d.link_url}` : null,
  ].filter(Boolean);
  return `${action} as ${who}?\n${extras.join("\n")}\n\n${body}`;
}

// ---------- LinkedIn API ----------

async function li(method, url, { token, json } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Restli-Protocol-Version": "2.0.0",
      ...(json ? { "Content-Type": "application/json" } : {}),
    },
    body: json ? JSON.stringify(json) : undefined,
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 600);
    if (res.status === 401) throw new UserError("LinkedIn rejected the sign-in (expired or revoked). Run linkedin_sign_in again.");
    if (res.status === 403)
      throw new UserError(`LinkedIn refused (403). Check that "Share on LinkedIn" is added on your app's Products tab. ${detail}`);
    throw new UserError(`LinkedIn API error ${res.status}: ${detail}`);
  }
  return res;
}

async function uploadImage(tok, author, imagePath) {
  const reg = await li("POST", "https://api.linkedin.com/v2/assets?action=registerUpload", {
    token: tok.access_token,
    json: {
      registerUploadRequest: {
        recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
        owner: author,
        serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
      },
    },
  });
  const value = (await reg.json()).value;
  const uploadUrl = value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"]?.uploadUrl;
  if (!uploadUrl || !value.asset) throw new UserError("LinkedIn did not return an image upload address.");
  const bytes = await fsp.readFile(imagePath);
  const up = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      "Content-Type": IMAGE_TYPES[path.extname(imagePath).toLowerCase()],
    },
    body: bytes,
  });
  if (!up.ok) throw new UserError(`Image upload failed (${up.status}): ${(await up.text().catch(() => "")).slice(0, 300)}`);
  return value.asset;
}

async function uploadVideo(tok, author, videoPath) {
  const reg = await li("POST", "https://api.linkedin.com/v2/assets?action=registerUpload", {
    token: tok.access_token,
    json: {
      registerUploadRequest: {
        recipes: ["urn:li:digitalmediaRecipe:feedshare-video"],
        owner: author,
        serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
      },
    },
  });
  const value = (await reg.json()).value;
  const uploadUrl = value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"]?.uploadUrl;
  if (!uploadUrl || !value.asset) throw new UserError("LinkedIn did not return a video upload address.");
  const up = await fetch(uploadUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/octet-stream" },
    body: await fsp.readFile(videoPath),
  });
  if (!up.ok) throw new UserError(`Video upload failed (${up.status}): ${(await up.text().catch(() => "")).slice(0, 300)}`);
  // Wait until LinkedIn has processed the video, or the post would show a broken player.
  const id = value.asset.split(":").pop();
  const deadline = Date.now() + VIDEO_READY_TIMEOUT_MS;
  for (;;) {
    const res = await li("GET", `https://api.linkedin.com/v2/assets/${encodeURIComponent(id)}`, { token: tok.access_token });
    const statuses = ((await res.json()).recipes || []).map((r) => r.status);
    if (statuses.includes("AVAILABLE")) return value.asset;
    if (statuses.some((s) => /FAILED|INCOMPLETE/.test(s))) throw new UserError(`LinkedIn could not process the video (${statuses.join(", ")}).`);
    if (Date.now() > deadline) throw new UserError("LinkedIn is still processing the video after 5 minutes; nothing was posted. Try again later.");
    await sleep(5000);
  }
}

async function createPost(tok, d) {
  const author = `urn:li:person:${tok.member_sub}`;
  let category = "NONE";
  let media;
  const attributes = mentionAttributes(d.text, d.mentions);
  const images = allImages(d);
  if (images.length) {
    category = "IMAGE";
    media = [];
    for (const [i, p] of images.entries()) {
      const asset = await uploadImage(tok, author, p);
      media.push({ status: "READY", media: asset, ...(i === 0 && d.image_alt ? { description: { text: d.image_alt } } : {}) });
    }
  } else if (d.video_path) {
    const asset = await uploadVideo(tok, author, d.video_path);
    category = "VIDEO";
    media = [{ status: "READY", media: asset, ...(d.video_title ? { title: { text: d.video_title } } : {}) }];
  } else if (d.link_url) {
    category = "ARTICLE";
    media = [{ status: "READY", originalUrl: d.link_url, ...(d.link_title ? { title: { text: d.link_title } } : {}) }];
  }
  const res = await li("POST", "https://api.linkedin.com/v2/ugcPosts", {
    token: tok.access_token,
    json: {
      author,
      lifecycleState: "PUBLISHED",
      specificContent: {
        "com.linkedin.ugc.ShareContent": {
          shareCommentary: { text: d.text, ...(attributes.length ? { attributes } : {}) },
          shareMediaCategory: category,
          ...(media ? { media } : {}),
        },
      },
      visibility: { "com.linkedin.ugc.MemberNetworkVisibility": d.visibility },
    },
  });
  let urn = res.headers.get("x-restli-id");
  if (!urn) {
    try {
      urn = (await res.json()).id;
    } catch {
      /* ignore */
    }
  }
  return urn || null;
}

// ---------- OAuth sign-in ----------

let signIn = null; // { state, servers, timer }
let lastSignIn = null; // { ok, message, at }

function stopSignIn() {
  if (!signIn) return;
  clearTimeout(signIn.timer);
  for (const s of signIn.servers) s.close();
  signIn = null;
}

const resultPage = (msg) =>
  `<!doctype html><meta charset="utf-8"><title>LinkedIn Poster</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5">` +
  `<h2>LinkedIn Poster</h2><p>${escapeHtml(msg)}</p></body>`;

async function exchangeCode(code) {
  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token)
    throw new Error(data.error_description || data.error || `token exchange failed (${res.status})`);
  const me = await fetch("https://api.linkedin.com/v2/userinfo", { headers: { Authorization: `Bearer ${data.access_token}` } });
  const profile = await me.json().catch(() => ({}));
  if (!me.ok || !profile.sub)
    throw new Error("could not read your profile; make sure “Sign In with LinkedIn using OpenID Connect” is added to the app");
  writeJson(TOKEN_FILE, {
    access_token: data.access_token,
    expires_at: Date.now() + Number(data.expires_in || 0) * 1000,
    scope: data.scope,
    member_sub: profile.sub,
    name: profile.name || [profile.given_name, profile.family_name].filter(Boolean).join(" ") || "you",
    obtained_at: Date.now(),
  });
  return profile;
}

async function startSignIn() {
  if (!CLIENT_ID || !CLIENT_SECRET)
    throw new UserError("Client ID or Client Secret is missing. Set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET (or configure them under Claude Desktop > Settings > Extensions > LinkedIn Poster).");
  stopSignIn();
  const state = crypto.randomBytes(16).toString("hex");
  const authUrl = new URL("https://www.linkedin.com/oauth/v2/authorization");
  authUrl.search = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state, scope: SCOPES }).toString();

  const handler = async (req, res) => {
    const u = new URL(req.url, `http://localhost:${PORT}`);
    if (u.pathname !== "/callback") return res.writeHead(404).end();
    const send = (status, msg) => res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(resultPage(msg));
    if (!signIn || u.searchParams.get("state") !== state)
      return send(400, "This sign-in link is out of date. Go back to Claude and start the sign-in again.");
    const err = u.searchParams.get("error");
    if (err) {
      lastSignIn = { ok: false, message: `LinkedIn said: ${u.searchParams.get("error_description") || err}`, at: Date.now() };
      send(400, `${lastSignIn.message}. You can close this tab.`);
      return stopSignIn();
    }
    try {
      const profile = await exchangeCode(u.searchParams.get("code"));
      lastSignIn = { ok: true, message: `Signed in as ${profile.name || "you"}.`, at: Date.now() };
      send(200, `${lastSignIn.message} You can close this tab and go back to Claude.`);
    } catch (e) {
      lastSignIn = { ok: false, message: `Sign-in failed: ${e.message}`, at: Date.now() };
      send(500, `${lastSignIn.message}. Go back to Claude and try again.`);
    } finally {
      stopSignIn();
    }
  };

  const listen = (host) =>
    new Promise((resolve, reject) => {
      const s = http.createServer(handler);
      s.once("error", reject);
      s.listen(PORT, host, () => resolve(s));
    });

  const servers = [];
  try {
    servers.push(await listen("127.0.0.1"));
  } catch (e) {
    throw new UserError(
      e.code === "EADDRINUSE"
        ? `Port ${PORT} is already in use by another program, so the sign-in can't receive LinkedIn's reply. Close that program and try again.`
        : `Could not start the sign-in listener: ${e.message}`,
    );
  }
  try {
    servers.push(await listen("::1"));
  } catch {
    /* no IPv6 loopback; 127.0.0.1 is enough */
  }
  signIn = { state, servers, timer: setTimeout(stopSignIn, SIGN_IN_TIMEOUT_MS) };
  lastSignIn = null;
  openBrowser(authUrl.toString());
  return authUrl.toString();
}

// ---------- scheduled posts (Windows Task Scheduler) ----------

const taskName = (id) => `LinkedInPoster-${id}`;

function runPowerShell(script, env) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ProgressPreference = 'SilentlyContinue'; " + script, "utf16le").toString("base64")],
    { env: { ...psEnv(), ...env }, windowsHide: true, encoding: "utf8", timeout: 30_000 },
  );
}

// One-time task for the current user ("run only when logged on"). conhost --headless keeps it windowless.
// StartWhenAvailable runs it once the PC is back on if it was off at the time; runScheduled refuses if that's too late.
function registerTask(id, whenIso) {
  if (process.platform !== "win32") throw new UserError("Scheduling is only supported on Windows.");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$at = [DateTime]::Parse($env:LI_AT, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime()",
    "$a = New-ScheduledTaskAction -Execute $env:LI_EXE -Argument $env:LI_ARGS -WorkingDirectory $env:LI_CWD",
    "$t = New-ScheduledTaskTrigger -Once -At $at",
    "$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)",
    "Register-ScheduledTask -TaskName $env:LI_TASK -Action $a -Trigger $t -Settings $s -Description 'LinkedIn Poster: publishes one post the user approved for this time' -Force | Out-Null",
  ].join("; ");
  runPowerShell(script, {
    LI_AT: whenIso,
    LI_EXE: path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe"),
    LI_ARGS: `--headless "${process.execPath}" "${SERVER_FILE}" --run-scheduled ${id} --data-dir "${DATA_DIR}"`,
    LI_CWD: path.dirname(SERVER_FILE),
    LI_TASK: taskName(id),
  });
}

function unregisterTask(id) {
  if (process.platform !== "win32") return;
  try {
    runPowerShell(
      "if (Get-ScheduledTask -TaskName $env:LI_TASK -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $env:LI_TASK -Confirm:$false }",
      { LI_TASK: taskName(id) },
    );
  } catch (e) {
    log(`could not remove task ${taskName(id)}`, e.message);
  }
}

// Runs inside the scheduled task. Posts only a draft that is still "scheduled", is due, and is byte-for-byte
// what the user approved.
async function runScheduled(id) {
  const note = (m) => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.appendFileSync(path.join(DATA_DIR, "scheduled.log"), `${new Date().toISOString()} ${id} ${m}\n`);
    } catch {
      /* logging must not stop the run */
    }
  };
  const d = drafts[id];
  if (!d) return note("no such draft; nothing posted");
  if (d.status !== "scheduled") return note(`status is ${d.status}; nothing posted`);
  const due = Date.parse(d.scheduled_for);
  if (Date.now() < due - 120_000) return note("task started early; nothing posted, still scheduled");
  try {
    if (Date.now() > due + SCHEDULE_LATE_LIMIT_MS) {
      Object.assign(d, { status: "missed", error: `The PC wasn't on at ${whenText(d.scheduled_for)}, so it wasn't posted late. Schedule it again.` });
      saveDrafts();
      return note("missed (too late); nothing posted");
    }
    if (contentFingerprint(d) !== d.approved_fingerprint) {
      Object.assign(d, { status: "failed", error: "The post or one of its files changed after it was approved, so it was not posted." });
      saveDrafts();
      return note("content changed since approval; nothing posted");
    }
    const tok = requireToken();
    d.status = "publishing";
    saveDrafts();
    const urn = await createPost(tok, d);
    Object.assign(d, { status: "published", post_urn: urn, post_url: postUrl(urn), published_at: new Date().toISOString() });
    delete d.error;
    saveDrafts();
    note(`published ${urn}`);
  } catch (e) {
    Object.assign(d, { status: "failed", error: e.message });
    saveDrafts();
    note(`failed: ${e.message}`);
  } finally {
    unregisterTask(id);
  }
}

// ---------- publish / delete jobs ----------

const jobs = new Map(); // draftId -> Promise

function startPublishJob(d, tok) {
  const job = (async () => {
    const answer = await askHuman("Publish to LinkedIn?", approvalText("Publish this post to LinkedIn", d, tok.name));
    if (answer === "unsupported" || answer === "error") {
      d.status = "draft";
      saveDrafts();
      throw new UserError("Couldn't show the approval window on this computer, so nothing was posted.");
    }
    if (answer !== "yes") {
      d.status = "declined";
      saveDrafts();
      return { declined: true };
    }
    d.status = "publishing";
    delete d.error;
    saveDrafts();
    try {
      const urn = await createPost(tok, d);
      Object.assign(d, { status: "published", post_urn: urn, post_url: postUrl(urn), published_at: new Date().toISOString() });
      saveDrafts();
      return { urn };
    } catch (e) {
      d.status = "failed";
      d.error = e.message;
      saveDrafts();
      throw e;
    }
  })().finally(() => jobs.delete(d.id));
  jobs.set(d.id, job);
  return job;
}

async function waitForJob(d, job) {
  const outcome = await Promise.race([
    job.then((r) => ({ r }), (e) => ({ e })),
    sleep(APPROVAL_WAIT_MS).then(() => ({ waiting: true })),
  ]);
  if (outcome.waiting)
    return ok(
      `The "Publish to LinkedIn?" window is open and waiting for the user's click. Nothing has been posted yet. ` +
        `Ask the user to answer it, then check with linkedin_list_drafts (draft ${d.id}).`,
    );
  if (outcome.e) throw outcome.e;
  if (outcome.r.declined) return ok(`The user clicked No. Draft ${d.id} was NOT posted and is kept as a draft.`);
  return ok(`Published.${d.post_url ? `\n${d.post_url}` : ""}\nPost id: ${d.post_urn || "(LinkedIn did not return one)"}`);
}

// ---------- MCP server ----------

const server = new McpServer({ name: "linkedin-poster", version: "0.1.0" });

server.registerTool(
  "linkedin_status",
  {
    title: "LinkedIn sign-in status",
    description: "Shows whether LinkedIn is connected, as whom, and how many days until the sign-in must be renewed.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  guard(async () => {
    const lines = [];
    if (!CLIENT_ID || !CLIENT_SECRET) lines.push("LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET are not set (or missing in extension settings).");
    const t = tokenInfo();
    if (!t) lines.push("Not signed in. Run linkedin_sign_in.");
    else if (t.msLeft <= 0) lines.push(`The sign-in for ${t.name} has expired. Run linkedin_sign_in again.`);
    else {
      lines.push(`Signed in as ${t.name}. Sign-in valid for ${t.daysLeft} more day(s) (until ${new Date(t.expires_at).toDateString()}).`);
      if (t.daysLeft < EXPIRY_WARN_DAYS) lines.push("Renew soon: run linkedin_sign_in and click Allow.");
    }
    if (signIn) lines.push("A sign-in is in progress: waiting for the user to click Allow in the browser.");
    if (lastSignIn) lines.push(`Last sign-in attempt: ${lastSignIn.message}`);
    const pending = Object.values(drafts).filter((d) => d.status === "awaiting_approval").map((d) => d.id);
    if (pending.length) lines.push(`Waiting for the user's Yes/No on: ${pending.join(", ")}`);
    return ok(lines.join("\n"));
  }),
);

server.registerTool(
  "linkedin_sign_in",
  {
    title: "Sign in to LinkedIn",
    description:
      "Opens LinkedIn's sign-in page in the user's browser so they can click Allow. Returns immediately; " +
      "after the user says they've allowed it, call linkedin_status to confirm.",
    inputSchema: {},
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  guard(async () => {
    const url = await startSignIn();
    return ok(
      "LinkedIn's sign-in page has been opened in the browser. Click Allow there, then come back here. " +
        `If no browser opened, use this link:\n${url}`,
    );
  }),
);

server.registerTool(
  "linkedin_sign_out",
  {
    title: "Sign out of LinkedIn",
    description: "Forgets the saved LinkedIn sign-in on this computer. Drafts are kept.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  guard(async () => {
    stopSignIn();
    fs.rmSync(TOKEN_FILE, { force: true });
    return ok("Signed out. The LinkedIn sign-in was removed from this computer.");
  }),
);

const contentShape = {
  text: z.string().describe(`The post text, exactly as it should appear (max ${MAX_CHARS} characters).`),
  link_url: z.string().optional().describe("Optional link to show as a preview card. Can't be combined with an image."),
  link_title: z.string().optional().describe("Optional title for the link preview card."),
  image_path: z.string().optional().describe("Optional full path to a .jpg/.png/.gif on this computer (max 10 MB)."),
  image_alt: z.string().optional().describe("Optional alt text describing the first image."),
  extra_image_paths: z
    .array(z.string())
    .max(MAX_IMAGES - 1)
    .optional()
    .describe(`Optional more images (full paths) after image_path, for a multi-photo post (max ${MAX_IMAGES} in total). Pass [] to remove.`),
  video_path: z
    .string()
    .optional()
    .describe("Optional full path to an .mp4 (max 200 MB). A post can have a video OR images, not both. Pass \"\" to remove."),
  video_title: z.string().optional().describe("Optional title for the video."),
  mentions: z
    .array(z.object({ text: z.string(), urn: z.string() }))
    .optional()
    .describe(
      "Optional company tags. Each tags the first place `text` appears in the post, e.g. " +
        '{"text":"UiPath","urn":"urn:li:organization:1523656"}. Only company pages can be tagged (LinkedIn does not let ' +
        "this app look up people); the user can @mention people by editing the post on LinkedIn afterwards. Pass [] to remove.",
    ),
  visibility: z.enum(["PUBLIC", "CONNECTIONS"]).optional().describe("PUBLIC (default) or CONNECTIONS only."),
};

server.registerTool(
  "linkedin_create_draft",
  {
    title: "Create a LinkedIn draft",
    description:
      "Saves a post as a local draft and returns a preview. This does NOT post anything. Show the user the full " +
      "preview and let them ask for changes before offering to publish.",
    inputSchema: contentShape,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  guard(async (a) => {
    validateContent(a);
    const id = crypto.randomBytes(3).toString("hex");
    drafts[id] = {
      id,
      text: a.text,
      link_url: a.link_url || null,
      link_title: a.link_title || null,
      image_path: a.image_path || null,
      image_alt: a.image_alt || null,
      extra_image_paths: a.extra_image_paths || [],
      video_path: a.video_path || null,
      video_title: a.video_title || null,
      mentions: a.mentions || [],
      visibility: a.visibility || "PUBLIC",
      status: "draft",
      created_at: new Date().toISOString(),
    };
    saveDrafts();
    return ok(`Saved. Nothing has been posted.\n\n${describeDraft(drafts[id])}`);
  }),
);

server.registerTool(
  "linkedin_update_draft",
  {
    title: "Edit a LinkedIn draft",
    description: "Changes an unpublished draft. Pass only the fields to change; pass an empty string to remove a link or image.",
    inputSchema: { draft_id: z.string(), ...Object.fromEntries(Object.entries(contentShape).map(([k, v]) => [k, v.optional()])) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  guard(async ({ draft_id, ...changes }) => {
    const d = getDraft(draft_id);
    if (["published", "publishing", "awaiting_approval"].includes(d.status))
      throw new UserError(`Draft ${d.id} is ${d.status} and can't be edited. Create a new draft instead.`);
    const next = { ...d };
    for (const [k, v] of Object.entries(changes)) if (v !== undefined) next[k] = v === "" && k !== "text" ? null : v;
    validateContent(next);
    const wasScheduled = d.status === "scheduled";
    if (wasScheduled) unregisterTask(d.id);
    Object.assign(d, next, { status: "draft", updated_at: new Date().toISOString() });
    for (const k of ["error", "scheduled_for", "approved_at", "approved_fingerprint"]) delete d[k];
    saveDrafts();
    return ok(
      `Updated. Nothing has been posted.${wasScheduled ? " Its schedule was cancelled because the post changed; schedule it again to re-approve." : ""}\n\n${describeDraft(d)}`,
    );
  }),
);

server.registerTool(
  "linkedin_list_drafts",
  {
    title: "List LinkedIn drafts",
    description: "Lists drafts and posts made with this extension. Pass draft_id to see one in full.",
    inputSchema: { draft_id: z.string().optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  guard(async ({ draft_id }) => {
    if (draft_id) return ok(describeDraft(getDraft(draft_id)));
    const all = Object.values(drafts).sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
    if (!all.length) return ok("No drafts yet.");
    return ok(all.map((d) => describeDraft(d, false)).join("\n\n"));
  }),
);

server.registerTool(
  "linkedin_discard_draft",
  {
    title: "Discard a LinkedIn draft",
    description: "Deletes a local draft that hasn't been published. Does not touch LinkedIn.",
    inputSchema: { draft_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  guard(async ({ draft_id }) => {
    const d = getDraft(draft_id);
    if (["publishing", "awaiting_approval"].includes(d.status)) throw new UserError(`Draft ${d.id} is ${d.status}; wait for it to finish.`);
    if (d.status === "scheduled") unregisterTask(d.id);
    delete drafts[draft_id];
    saveDrafts();
    return ok(`Draft ${draft_id} discarded.${d.post_url ? ` (The live post is unchanged: ${d.post_url})` : ""}`);
  }),
);

server.registerTool(
  "linkedin_publish_draft",
  {
    title: "Publish a draft to LinkedIn",
    description:
      "Asks the user to approve a draft in a Yes/No window on their screen, and posts it to LinkedIn only if they " +
      "click Yes. Only call this after the user has seen the final text and asked to publish it.",
    inputSchema: { draft_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  guard(async ({ draft_id }) => {
    const d = getDraft(draft_id);
    if (d.status === "published") return ok(`Draft ${d.id} is already published: ${d.post_url || d.post_urn}`);
    if (d.status === "scheduled")
      throw new UserError(`Draft ${d.id} is scheduled for ${whenText(d.scheduled_for)}. Use linkedin_cancel_schedule first to post it now instead.`);
    const running = jobs.get(d.id);
    if (running) return waitForJob(d, running);
    if (d.status === "failed" && /stopped while publishing/.test(d.error || ""))
      throw new UserError(`${d.error} If it isn't there, discard this draft and create it again.`);
    const tok = requireToken();
    validateContent(d);
    d.status = "awaiting_approval";
    saveDrafts();
    return waitForJob(d, startPublishJob(d, tok));
  }),
);

server.registerTool(
  "linkedin_delete_post",
  {
    title: "Delete a LinkedIn post",
    description:
      "Deletes a post from LinkedIn after the user clicks Yes in a confirmation window. Takes the post id (urn:li:share:… " +
      "or urn:li:ugcPost:…) shown when it was published or in linkedin_list_drafts.",
    inputSchema: { post_urn: z.string().regex(/^urn:li:(share|ugcPost):\d+$/, "Expected urn:li:share:123… or urn:li:ugcPost:123…") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  guard(async ({ post_urn }) => {
    const tok = requireToken();
    const d = Object.values(drafts).find((x) => x.post_urn === post_urn);
    const preview = d ? `\n\n${d.text.slice(0, 600)}${d.text.length > 600 ? "…" : ""}` : "";
    const answer = await askHuman(
      "Delete LinkedIn post?",
      `Permanently delete this post from LinkedIn (${tok.name})?\n${postUrl(post_urn)}${preview}`,
    );
    if (answer !== "yes") return ok("Not deleted: the user did not click Yes.");
    await li("DELETE", `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(post_urn)}`, { token: tok.access_token });
    if (d) {
      d.status = "deleted";
      d.deleted_at = new Date().toISOString();
      saveDrafts();
    }
    return ok(`Deleted ${post_urn} from LinkedIn.`);
  }),
);

server.registerTool(
  "linkedin_schedule_draft",
  {
    title: "Schedule a LinkedIn draft",
    description:
      "Asks the user to approve a draft AND its posting time in a Yes/No window on their screen. If they click Yes, " +
      "Windows posts exactly that content at that time (the PC must be on and the user logged in). Editing the draft " +
      "afterwards cancels the schedule. Only call this after the user has seen the final post and asked to schedule it.",
    inputSchema: {
      draft_id: z.string(),
      publish_at: z.string().describe("When to post, ISO 8601 with a UTC offset, e.g. 2026-12-08T09:00:00+05:30."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  guard(async ({ draft_id, publish_at }) => {
    const d = getDraft(draft_id);
    if (!/(Z|[+-]\d\d:?\d\d)$/i.test(publish_at.trim())) throw new UserError("publish_at needs a UTC offset, e.g. 2026-12-08T09:00:00+05:30.");
    const at = Date.parse(publish_at);
    if (Number.isNaN(at)) throw new UserError(`"${publish_at}" is not a valid date and time.`);
    if (at < Date.now() + 5 * 60_000) throw new UserError("Pick a time at least 5 minutes from now, or publish it now instead.");
    if (at > Date.now() + SCHEDULE_MAX_DAYS * 86_400_000) throw new UserError(`Pick a time within ${SCHEDULE_MAX_DAYS} days.`);
    if (["published", "publishing", "awaiting_approval"].includes(d.status)) throw new UserError(`Draft ${d.id} is ${d.status}.`);
    if (jobs.has(d.id)) throw new UserError(`A Yes/No window for draft ${d.id} is already open.`);
    const tok = requireToken();
    if (tok.expires_at < at + 60_000) throw new UserError("Your LinkedIn sign-in expires before that time. Run linkedin_sign_in first.");
    validateContent(d);
    const iso = new Date(at).toISOString();
    if (d.status === "scheduled") unregisterTask(d.id);
    d.status = "awaiting_approval";
    saveDrafts();
    const job = (async () => {
      const fingerprint = contentFingerprint(d); // taken before asking, so it is exactly what the window shows
      const answer = await askHuman(
        "Schedule LinkedIn post?",
        approvalText(`Schedule this post for ${whenText(iso)} (posted automatically then)`, d, tok.name),
      );
      if (answer !== "yes") {
        d.status = "draft";
        saveDrafts();
        return { declined: true, unavailable: answer === "unsupported" || answer === "error" };
      }
      try {
        registerTask(d.id, iso);
      } catch (e) {
        d.status = "draft";
        saveDrafts();
        throw new UserError(`Approved, but Windows couldn't create the scheduled task, so nothing is scheduled: ${e.message}`);
      }
      Object.assign(d, { status: "scheduled", scheduled_for: iso, approved_at: new Date().toISOString(), approved_fingerprint: fingerprint });
      delete d.error;
      saveDrafts();
      return { scheduled: true };
    })().finally(() => jobs.delete(d.id));
    jobs.set(d.id, job);
    const outcome = await Promise.race([job.then((r) => ({ r }), (e) => ({ e })), sleep(APPROVAL_WAIT_MS).then(() => ({ waiting: true }))]);
    if (outcome.waiting)
      return ok(`The "Schedule LinkedIn post?" window is open and waiting for the user's click. Nothing is scheduled yet. Check with linkedin_list_drafts (draft ${d.id}).`);
    if (outcome.e) throw outcome.e;
    if (outcome.r.unavailable) throw new UserError("Couldn't show the approval window on this computer, so nothing was scheduled.");
    if (outcome.r.declined) return ok(`The user clicked No. Draft ${d.id} was NOT scheduled.`);
    return ok(`Scheduled. Draft ${d.id} will be posted at ${whenText(iso)} if this PC is on and you're logged in.\n\n${describeDraft(d, false)}`);
  }),
);

server.registerTool(
  "linkedin_cancel_schedule",
  {
    title: "Cancel a scheduled LinkedIn post",
    description: "Cancels a scheduled post so it won't be posted. The draft is kept.",
    inputSchema: { draft_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  guard(async ({ draft_id }) => {
    const d = getDraft(draft_id);
    if (d.status !== "scheduled") throw new UserError(`Draft ${d.id} isn't scheduled (it is ${d.status}).`);
    unregisterTask(d.id);
    d.status = "draft";
    for (const k of ["scheduled_for", "approved_at", "approved_fingerprint"]) delete d[k];
    saveDrafts();
    return ok(`Schedule cancelled. Draft ${d.id} is a draft again and nothing was posted.`);
  }),
);

if (RUN_SCHEDULED) {
  await runScheduled(RUN_SCHEDULED);
  process.exit(0);
}

await server.connect(new StdioServerTransport());
log(`ready (data: ${DATA_DIR})`);
