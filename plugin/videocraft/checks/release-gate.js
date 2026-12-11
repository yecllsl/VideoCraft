"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ALLOWED, renderTemplate, renderConfig } = require("../render-config.js");
const { webGateHash, webRedlineHash, IDS } = require("../render-web-skill.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const PLUGIN = path.join(ROOT, "plugin/videocraft");
const TEMPLATES = path.join(PLUGIN, "templates");

// web 目标两段式校验：闸门段 / 红线段哈希必须与源逐字一致；任一不符返回 ok:false
// 并列出差异段名（段名进入 failures，供调用方定位，不修改断言使其通过）。
function verifyWebBaseline(root = ROOT) {
  const failures = [];
  for (const id of IDS) {
    const sourceText = fs.readFileSync(path.join(root, ".agents/skills", id, "SKILL.md"), "utf8");
    const generated = path.join(root, "plugin/videocraft/web-skills", id, "SKILL.md");
    if (!fs.existsSync(generated)) {
      failures.push(`${id}: missing generated web skill`);
      continue;
    }
    const webText = fs.readFileSync(generated, "utf8");
    try {
      const sourceGate = webGateHash(sourceText);
      const webGate = webGateHash(webText);
      const sourceRedline = webRedlineHash(sourceText);
      const webRedline = webRedlineHash(webText);
      if (sourceGate !== webGate) failures.push(`${id}: gate`);
      if (sourceRedline !== webRedline) failures.push(`${id}: redline`);
    } catch (error) {
      if (!error.message.startsWith("web baseline: heading not found:")) throw error;
      failures.push(`${id}: gate/redline heading missing`);
    }
    if (webText.includes("<!-- web-omit -->") || webText.includes("<!-- /web-omit -->")) {
      failures.push(`${id}: web-omit markers`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function main() {
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
assert.ok(
  nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 7),
  `Node ${process.versions.node} 缺少无 package.json 的 ESM 语法探测，需 Node >= 22.7`
);

// 退出码约定：0 只表示「本地检查通过」，不代表允许插件发布；发布另需 live tools/list 复核。
const CHECKS = [
  ["q6.test.js", "q6: ok"],
  ["burn-srt-guard.test.js", "burn-srt-guard: ok"],
  ["templates.test.js", "templates: ok"],
  ["web-baseline.test.js", "web-baseline-test: ok"],
  ["contract-copy.test.js", "contract-copy: ok"],
  ["load.test.js", "load: ok"],
];

for (const [file, expected] of CHECKS) {
  const out = execFileSync(process.execPath, [path.join(__dirname, file)], { encoding: "utf8" });
  process.stdout.write(out);
  assert.ok(out.trim().split(/\r?\n/).includes(expected), `${file} 未输出整行 ${expected}`);
}

let stray = 0;
for (const file of fs.readdirSync(TEMPLATES).filter((name) => name.endsWith(".tpl"))) {
  const text = fs.readFileSync(path.join(TEMPLATES, file), "utf8");
  for (const match of text.matchAll(/\{\{[^}]+\}\}/g)) {
    if (!ALLOWED.includes(match[0])) stray += 1;
  }
}
assert.equal(stray, 0, "白名单外 token 计数必须为 0");

const webBaseline = verifyWebBaseline();
assert.ok(webBaseline.ok, `web baseline ok:false — 差异段: ${webBaseline.failures.join(", ")}`);
console.log("web-baseline: ok");

const ENV = "VIDEOCRAFT_GATE_DUMMY_TOKEN";
const previous = process.env[ENV];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "videocraft-accept-"));
try {
  process.env[ENV] = "dummy-token-for-gate";
  const values = {
    "{{SERVER_URL}}": "http://192.0.2.1:8000",
    "{{TOKEN_ENV}}": ENV,
    "{{SMB_HOST}}": "192.0.2.2",
  };
  const packaged = renderTemplate(fs.readFileSync(path.join(TEMPLATES, "opencode.json.tpl"), "utf8"), values);
  assert.ok(!/\{env:/i.test(packaged), "随包模板渲染后不得含 {env:...} 占位符");

  const converged = JSON.parse(packaged);
  const packagedEntry = converged.mcp.servers["videocraft-remote"];
  const runtime = renderConfig(values).mcp["videocraft-remote"];
  assert.equal(packagedEntry.type, runtime.type, "随包模板与运行时注入的 type 必须一致");
  assert.equal(packagedEntry.url, runtime.url, "随包模板与运行时注入的 url 必须一致");
  assert.equal(packagedEntry.oauth, runtime.oauth, "随包模板与运行时注入的 oauth 必须一致");
  converged.mcp.servers["videocraft-remote"] = { ...packagedEntry, headers: runtime.headers };
  const file = path.join(tmp, "opencode.json");
  fs.writeFileSync(file, JSON.stringify(converged, null, 2));

  const onDisk = fs.readFileSync(file, "utf8");
  assert.ok(!/\{env:/i.test(onDisk), "收敛后配置副本不得含 {env:...} 占位符");
  const server = JSON.parse(onDisk).mcp.servers["videocraft-remote"];
  assert.equal(server.oauth, false);
  assert.equal(server.headers.Authorization, "Bearer dummy-token-for-gate");
  assert.equal(server.headers.Host, "192.0.2.1:8000");
} finally {
  if (previous === undefined) delete process.env[ENV];
  else process.env[ENV] = previous;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (error) {
    console.error(`release-gate: 临时目录清理失败，请手动删除 ${tmp}: ${error.message}`);
  }
}

console.log("release-gate: local checks passed (exit 0 = local only; release NOT approved)");
console.log("plugin-release: requires separate live tools/list verification (this script cannot approve release)");
}

if (require.main === module) main();

module.exports = { verifyWebBaseline };
