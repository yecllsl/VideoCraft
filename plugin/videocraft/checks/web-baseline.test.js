"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { verifyWebBaseline } = require("./release-gate.js");
const root = fs.mkdtempSync(path.join(process.platform === "win32" ? "D:/tmp/opencode" : os.tmpdir(), "web-baseline-"));
try {
  const ids = ["videocraft-edit", "videocraft-cut-decision"];
  for (const id of ids) {
    for (const dir of [`.agents/skills/${id}`, `plugin/videocraft/web-skills/${id}`]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, "SKILL.md"), "## 闸门\nconfirm\n## 红线\ndeny\n");
    }
  }
  assert.deepEqual(verifyWebBaseline(root), { ok: true, failures: [] });
  const source = path.join(root, ".agents/skills/videocraft-edit/SKILL.md");
  for (const heading of ["闸门", "红线"]) {
    fs.writeFileSync(source, `## ${heading}\nonly one section\n`);
    assert.deepEqual(verifyWebBaseline(root), {
      ok: false, failures: ["videocraft-edit: gate/redline heading missing"],
    });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("web-baseline-test: ok");
