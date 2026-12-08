// Shared settings for the CLI scripts in test/.
// Reads LINKEDIN_CLIENT_ID / LINKEDIN_DATA_DIR from the environment, else from ../local.config.json
// ({"clientId": "...", "dataDir": "..."}; gitignored). The client secret is never read here:
// the server takes it from LINKEDIN_CLIENT_SECRET or the DPAPI file in the data dir.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
export const serverPath = fileURLToPath(new URL("server/index.js", root));

let local = {};
const localFile = fileURLToPath(new URL("local.config.json", root));
if (fs.existsSync(localFile)) local = JSON.parse(fs.readFileSync(localFile, "utf8"));

const clientId = process.env.LINKEDIN_CLIENT_ID || local.clientId;
if (!clientId) throw new Error("Set LINKEDIN_CLIENT_ID or create local.config.json with {\"clientId\": \"...\"}.");

export const env = {
  ...process.env,
  LINKEDIN_CLIENT_ID: clientId,
  ...(process.env.LINKEDIN_DATA_DIR || local.dataDir ? { LINKEDIN_DATA_DIR: process.env.LINKEDIN_DATA_DIR || local.dataDir } : {}),
};
