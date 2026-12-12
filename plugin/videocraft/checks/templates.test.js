"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ALLOWED, renderTemplate } = require("../render-config.js");
const { renderWebSkillText, webGateHash, webRedlineHash } = require("../render-web-skill.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const matrix = fs.readFileSync(path.join(ROOT, "docs/agents/editing-mcp-capability-matrix.md"), "utf8");
assert.ok(matrix.includes("| `confirm_edit_plan` |"), "matrix must list confirmation tool in quick-reference table");
for (const forbidden of ["version", "schema_version", "width", "end", "video_uri", "subtitles", "srt"]) {
  assert.ok(matrix.includes(`\`${forbidden}\``), `matrix missing forbidden field ${forbidden}`);
}
assert.ok(matrix.includes("limit 1–25（默认 25）"), "matrix missing pagination range");
assert.ok(matrix.includes("nas://projects/test/<项目>/asr/<名>.txt"), "matrix missing ASR template");
const ORIGINAL = {
  "{{SERVER_URL}}": "http://192.168.88.4:8000",
  "{{TOKEN_ENV}}": "VIDEOCRAFT_MCP_TOKEN",
  "{{SMB_HOST}}": "192.168.100.58",
};

// 重算基线：node -e "const c=require('node:crypto'),f=require('node:fs');process.argv.slice(1).forEach(p=>console.log(p,c.createHash('sha256').update(f.readFileSync(p)).digest('hex')))" <源1> <源2>
// 两段式 BASELINE：客户端目标锁整文件哈希 + 模板可复现源；web 目标锁按标题边界提取的
// 闸门段 / 红线段哈希。闸门段允许增补 confirm_edit_plan 调用行，其余 locked 文本与红线约束逐字不变。
const BASELINE = {
  ".agents/skills/videocraft-edit/SKILL.md": "f8f36958b710dee52680be7c2a676e233c4ba8da47455e13e6401fd7d23d131c",
  ".agents/skills/videocraft-cut-decision/SKILL.md": "52e374d0efd6ce3c6ebdd9a458dbe9776b5cfa3ff650ad33443c442b2d005dda",
};
const REQUIRED_TOKENS = {
  ".agents/skills/videocraft-edit/SKILL.md": ["{{SERVER_URL}}", "{{TOKEN_ENV}}", "{{SMB_HOST}}"],
};
const PAIRS = [
  [".agents/skills/videocraft-edit/SKILL.md", "plugin/videocraft/templates/videocraft-edit.SKILL.md.tpl"],
  [".agents/skills/videocraft-cut-decision/SKILL.md", "plugin/videocraft/templates/videocraft-cut-decision.SKILL.md.tpl"],
];
const SOURCES = PAIRS.map(([src]) => src);

// Catch a missing confirmation call, obsolete direct-submit instruction, or
// client-only connection instructions leaking into the browser artifact.
for (const src of SOURCES) {
  const source = fs.readFileSync(path.join(ROOT, src), "utf8");
  const id = path.basename(path.dirname(src));
  const web = fs.readFileSync(path.join(ROOT, "plugin/videocraft/web-skills", id, "SKILL.md"), "utf8");
  for (const text of [source, web]) {
    assert.ok(text.includes("confirm_edit_plan(project, storyboard, note?)"), `${src}: missing confirmation signature`);
    assert.ok(text.includes("CONFIRMATION_REQUIRED"), `${src}: missing confirmation error`);
    assert.ok(text.includes("判读清单 → 用户确认 → `confirm_edit_plan` → `submit_assemble`"), `${src}: missing unified gate order`);
    assert.ok(!/直接(?:调用|提交) `submit_assemble`/.test(text), `${src}: obsolete direct-submit instruction`);
    assert.ok(!/直接\s*`?submit_assemble/.test(text), `${src}: obsolete direct submit`);
    assert.ok(text.includes("校订表确认后再 `burn_subtitles`"), `${src}: missing subtitle confirmation`);
  }
  assert.ok(!/PowerShell|powershell|Invoke-WebRequest|静态 Bearer|运行在客户端（Windows 侧）/.test(web), `${src}: client connection instructions leaked into web`);
}

function baselineHash(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// GATE_HASH / REDLINE_HASH 不是硬编码字面值：运行时从最终源按标题边界动态提取，
// 因此 Step 3 增补 confirm_edit_plan 调用行之后断言仍指向最终源文本。
const GATE_HASH = {};
const REDLINE_HASH = {};
for (const src of SOURCES) {
  const text = fs.readFileSync(path.join(ROOT, src), "utf8");
  GATE_HASH[src] = webGateHash(text);
  REDLINE_HASH[src] = webRedlineHash(text);
}

assert.deepEqual(ALLOWED, ["{{SERVER_URL}}", "{{TOKEN_ENV}}", "{{SMB_HOST}}"], "可变字段白名单必须恰为 3 个 token");

for (const [src, tpl] of PAIRS) {
  const srcBytes = fs.readFileSync(path.join(ROOT, src));
  const original = srcBytes.toString("utf8");
  const template = fs.readFileSync(path.join(ROOT, tpl), "utf8");
  assert.ok(!original.includes("\r\n"), `${src}: 源文件必须是 LF 行尾；CRLF checkout 会改变基线字节`);
  assert.equal(baselineHash(srcBytes), BASELINE[src], `${src}: 不可变流程基线哈希不匹配，闸门或红线疑似被改动`);

  const required = REQUIRED_TOKENS[src] || [];
  for (const token of required) {
    assert.ok(template.includes(token), `${tpl}: 缺少 ${token}，模板化可能被回退`);
  }
  if (required.length) {
    assert.notEqual(template, original, `${tpl}: 模板不得退化为原文逐字副本`);
  }
  assert.ok(
    Buffer.from(renderTemplate(template, ORIGINAL), "utf8").equals(srcBytes),
    `${src}: 模板以原值渲染后必须与原文逐字一致`
  );
}

// Web 渲染目标：标记块剥离、SMB 段清零、闸门/红线段与源逐字一致、生成物可复现。
for (const src of SOURCES) {
  const sourceText = fs.readFileSync(path.join(ROOT, src), "utf8");
  const webText = renderWebSkillText(sourceText, ORIGINAL);

  assert.ok(!webText.includes("<!-- web-omit -->"), `${src}: web 输出残留 <!-- web-omit --> 起始标记`);
  assert.ok(!webText.includes("<!-- /web-omit -->"), `${src}: web 输出残留 <!-- /web-omit --> 结束标记`);
  assert.ok(!webText.includes("SMB"), `${src}: web 输出仍含客户端专属 SMB 段`);

  assert.equal(webGateHash(webText), GATE_HASH[src], `${src}: web 闸门段与源逐字不一致`);
  assert.equal(webRedlineHash(webText), REDLINE_HASH[src], `${src}: web 红线段与源逐字不一致`);

  const id = path.basename(path.dirname(src));
  const generated = fs.readFileSync(path.join(ROOT, "plugin/videocraft/web-skills", id, "SKILL.md"), "utf8");
  assert.equal(generated, webText, `${src}: 生成物与渲染结果不一致`);
}

assert.throws(
  () => renderWebSkillText("hello {{BOGUS_TOKEN}}", ORIGINAL),
  /illegal template token/,
  "白名单外 token 必须抛错"
);

console.log("templates: ok");
