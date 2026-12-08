// Offline checks of the scheduled-run safety rules (`index.js --run-scheduled`). No network, nothing posted:
// every case is refused before the LinkedIn sign-in is even read.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "li-sched-test-"));
const now = Date.now();
const base = { text: "t", visibility: "PUBLIC", extra_image_paths: [], mentions: [] };
fs.writeFileSync(
  path.join(dir, "drafts.json"),
  JSON.stringify({
    changed: { ...base, id: "changed", status: "scheduled", scheduled_for: new Date(now).toISOString(), approved_fingerprint: "not-it" },
    late: { ...base, id: "late", status: "scheduled", scheduled_for: new Date(now - 5 * 3_600_000).toISOString(), approved_fingerprint: "x" },
    early: { ...base, id: "early", status: "scheduled", scheduled_for: new Date(now + 3_600_000).toISOString(), approved_fingerprint: "x" },
    plain: { ...base, id: "plain", status: "draft" },
  }),
);
const run = (id) =>
  execFileSync(process.execPath, [path.resolve("server/index.js"), "--run-scheduled", id, "--data-dir", dir], { env: { ...process.env, LINKEDIN_DATA_DIR: "" } });
for (const id of ["changed", "late", "early", "plain", "missing"]) run(id);

const d = JSON.parse(fs.readFileSync(path.join(dir, "drafts.json"), "utf8"));
const logText = fs.readFileSync(path.join(dir, "scheduled.log"), "utf8");
let failures = 0;
const expect = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `\n      ${detail}`}`);
  if (!cond) failures++;
};
expect("changed content is not posted", d.changed.status === "failed" && /changed after it was approved/.test(d.changed.error), JSON.stringify(d.changed));
expect("too-late run is not posted", d.late.status === "missed", JSON.stringify(d.late));
expect("early run leaves it scheduled", d.early.status === "scheduled", JSON.stringify(d.early));
expect("unscheduled draft untouched", d.plain.status === "draft", JSON.stringify(d.plain));
expect("missing draft logged", /missing no such draft/.test(logText), logText);
expect("nothing published", !Object.values(d).some((x) => x.status === "published"), JSON.stringify(d));
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
