// Smoke test: runs the server over stdio with a throwaway data dir. No network, no posting.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "li-poster-test-"));
const img = path.join(dataDir, "pic.png");
fs.writeFileSync(img, Buffer.from("89504e470d0a1a0a", "hex"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("server/index.js")],
  env: { ...process.env, LINKEDIN_DATA_DIR: dataDir, LINKEDIN_CLIENT_ID: "", LINKEDIN_CLIENT_SECRET: "" },
  stderr: "pipe",
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

let failures = 0;
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { err: !!r.isError, text: r.content.map((c) => c.text).join("\n") };
};
const expect = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `\n      ${detail}`}`);
  if (!cond) failures++;
};

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
expect("11 tools listed", tools.length === 11, tools.join(", "));

let r = await call("linkedin_status");
expect("status: not signed in", /Not signed in/.test(r.text) && /not set/.test(r.text), r.text);

r = await call("linkedin_sign_in");
expect("sign-in refuses without credentials", r.err && /missing/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "Hello LinkedIn 👋\n\nFirst test post." });
const id = r.text.match(/Draft ([0-9a-f]{6})/)?.[1];
expect("draft created, nothing posted", !r.err && id && /Nothing has been posted/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "x".repeat(3001) });
expect("rejects >3000 chars", r.err && /3001/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "hi", link_url: "https://a.com", image_path: img });
expect("rejects link + image", r.err && /not both/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "hi", image_path: "relative.png" });
expect("rejects relative image path", r.err && /full path/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "hi", link_url: "javascript:alert(1)" });
expect("rejects non-http link", r.err, r.text);

r = await call("linkedin_update_draft", { draft_id: id, image_path: img, visibility: "CONNECTIONS" });
expect("update adds image + visibility", !r.err && /pic\.png/.test(r.text) && /Connections only/.test(r.text), r.text);

r = await call("linkedin_update_draft", { draft_id: id, image_path: "" });
expect("update removes image", !r.err && !/pic\.png/.test(r.text), r.text);

const img2 = path.join(dataDir, "pic2.png");
fs.copyFileSync(img, img2);
r = await call("linkedin_update_draft", { draft_id: id, image_path: img, extra_image_paths: [img2] });
expect("update adds 2 images", !r.err && /Image 1: .*pic\.png/.test(r.text) && /Image 2: .*pic2\.png/.test(r.text), r.text);

r = await call("linkedin_update_draft", { draft_id: id, extra_image_paths: Array(9).fill(img2) });
expect("rejects more than 9 images", r.err && /at most 9|<=8/.test(r.text), r.text);

r = await call("linkedin_update_draft", { draft_id: id, image_path: "", extra_image_paths: [] });
expect("update removes all images", !r.err && !/Image \d/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "Great day at UiPath", mentions: [{ text: "UiPath", urn: "urn:li:organization:1523656" }] });
const mid = r.text.match(/Draft ([0-9a-f]{6})/)?.[1];
expect("draft with company tag", !r.err && /Tags: "UiPath"/.test(r.text), r.text);
await call("linkedin_discard_draft", { draft_id: mid });

r = await call("linkedin_create_draft", { text: "Hello", mentions: [{ text: "UiPath", urn: "urn:li:organization:1" }] });
expect("rejects tag text missing from post", r.err && /doesn't appear/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "Hi UiPath", mentions: [{ text: "UiPath", urn: "urn:li:person:abc" }] });
expect("rejects non-company tag urn", r.err && /Bad mention/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "👋 UiPath", mentions: [{ text: "UiPath", urn: "urn:li:organization:1" }] });
expect("rejects tag after emoji", r.err && /before any emoji/.test(r.text), r.text);

const vid = path.join(dataDir, "clip.mp4");
fs.writeFileSync(vid, Buffer.alloc(2048, 1));
r = await call("linkedin_create_draft", { text: "video post", video_path: vid, video_title: "Demo" });
const vidId = r.text.match(/Draft ([0-9a-f]{6})/)?.[1];
expect("draft with video", !r.err && /Video: .*clip\.mp4 \(title: Demo\)/.test(r.text), r.text);

r = await call("linkedin_update_draft", { draft_id: vidId, image_path: img });
expect("rejects video + image", r.err && /only one kind/.test(r.text), r.text);

r = await call("linkedin_create_draft", { text: "x", video_path: path.join(dataDir, "clip.mov") });
expect("rejects non-mp4 video", r.err && /\.mp4/.test(r.text), r.text);

const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
r = await call("linkedin_schedule_draft", { draft_id: vidId, publish_at: tomorrow });
expect("schedule refuses when not signed in", r.err && /Not signed in/.test(r.text), r.text);

r = await call("linkedin_schedule_draft", { draft_id: vidId, publish_at: "2026-12-08T09:00:00" });
expect("schedule needs a UTC offset", r.err && /UTC offset/.test(r.text), r.text);

r = await call("linkedin_schedule_draft", { draft_id: vidId, publish_at: new Date(Date.now() - 60_000).toISOString() });
expect("schedule rejects past time", r.err && /at least 5 minutes/.test(r.text), r.text);

r = await call("linkedin_cancel_schedule", { draft_id: vidId });
expect("cancel refuses unscheduled draft", r.err && /isn't scheduled/.test(r.text), r.text);

r = await call("linkedin_list_drafts", { draft_id: vidId });
expect("video draft still a draft", /\[draft\]/.test(r.text), r.text);
await call("linkedin_discard_draft", { draft_id: vidId });

r = await call("linkedin_list_drafts");
expect("list shows draft", r.text.includes(id), r.text);

r = await call("linkedin_publish_draft", { draft_id: id });
expect("publish refuses when not signed in (no window opened)", r.err && /Not signed in/.test(r.text), r.text);

r = await call("linkedin_list_drafts", { draft_id: id });
expect("draft still a draft after refused publish", /\[draft\]/.test(r.text), r.text);

r = await call("linkedin_delete_post", { post_urn: "urn:li:share:123" });
expect("delete refuses when not signed in", r.err && /Not signed in/.test(r.text), r.text);

r = await call("linkedin_discard_draft", { draft_id: id });
expect("discard works", !r.err, r.text);

const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "drafts.json"), "utf8"));
expect("drafts.json persisted and empty", Object.keys(saved).length === 0, JSON.stringify(saved));

await client.close();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
