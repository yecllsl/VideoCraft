"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ALLOWED, renderTemplate } = require("../render-config.js");
const { renderWebSkillText, webGateHash, webRedlineHash } = require("../render-web-skill.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const ORIGINAL = {
  "{{SERVER_URL}}": "http://192.168.88.4:8000",
  "{{TOKEN_ENV}}": "VIDEOCRAFT_MCP_TOKEN",
  "{{SMB_HOST}}": "192.168.100.58",
};

// 重算基线：node -e "const c=require('node:crypto'),f=require('node:fs');process.argv.slice(1).forEach(p=>console.log(p,c.createHash('sha256').update(f.readFileSync(p)).digest('hex')))" <源1> <源2>
// 两段式 BASELINE：客户端目标锁整文件哈希 + 模板可复现源；web 目标锁按标题边界提取的
// 闸门段 / 红线段哈希。闸门段允许增补 confirm_edit_plan 调用行，其余 locked 文本与红线约束逐字不变。
const BASELINE = {
  ".agents/skills/videocraft-edit/SKILL.md": "4d9138b68896775fb1da1d699616d3ae860d64b6544a5263cb99752b0502b757",
  ".agents/skills/videocraft-cut-decision/SKILL.md": "a4d3840e2bb5dfd9208639aad0ea16d2d41ea96d65e49148c232adf822c9f1b7",
};
const REQUIRED_TOKENS = {
  ".agents/skills/videocraft-edit/SKILL.md": ["{{SERVER_URL}}", "{{TOKEN_ENV}}", "{{SMB_HOST}}"],
};
const PAIRS = [
  [".agents/skills/videocraft-edit/SKILL.md", "plugin/videocraft/templates/videocraft-edit.SKILL.md.tpl"],
  [".agents/skills/videocraft-cut-decision/SKILL.md", "plugin/videocraft/templates/videocraft-cut-decision.SKILL.md.tpl"],
];
const SOURCES = PAIRS.map(([src]) => src);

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
