// Calls any linkedin-poster tool from the command line (used by the linkedin-poster skill).
// Usage: node test/call.mjs <tool_name> [json-args | @path/to/args.json]
//   node test/call.mjs linkedin_status
//   node test/call.mjs linkedin_create_draft @C:/tmp/draft.json
//   node test/call.mjs linkedin_publish_draft '{"draft_id":"ad31d8"}'
// For publish / schedule / delete it keeps the server alive while the Yes/No window is open.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serverPath, env } from "./config.mjs";

const [tool, raw = "{}"] = process.argv.slice(2);
if (!tool) {
  console.error("usage: node test/call.mjs <tool_name> [json | @file.json]");
  process.exit(2);
}
const args = JSON.parse(raw.startsWith("@") ? fs.readFileSync(raw.slice(1), "utf8") : raw);

const t = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env,
  stderr: "ignore",
});
const c = new Client({ name: "call", version: "0" });
await c.connect(t);
const call = async (name, a) =>
  (await c.callTool({ name, arguments: a }, undefined, { timeout: 600_000 })).content.map((x) => x.text).join("\n");

let r = await call(tool, args);
console.log(r);

// Approval windows stay open up to 10 minutes; poll until the draft leaves awaiting_approval.
if (/window is open and waiting/.test(r) && args.draft_id) {
  for (let i = 0; i < 66; i++) {
    await new Promise((res) => setTimeout(res, 10_000));
    const s = await call("linkedin_list_drafts", { draft_id: args.draft_id });
    if (!/\[awaiting_approval\]/.test(s)) {
      console.log("\n" + s.split("\n----- post text")[0]);
      break;
    }
  }
} else if (/window is open and waiting/.test(r)) {
  // delete_post has no draft id: just wait out the window.
  await new Promise((res) => setTimeout(res, 60_000));
}
await c.close();
