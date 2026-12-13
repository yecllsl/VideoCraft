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
  ".agents/skills/videocraft-edit/SKILL.md": "1c07eee36379322c8b126824007d2c139be8486d3729905b6c6c9ae6a13fd5c6",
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

// ---- 契约一致性与确认链路加固（T1 静态验收） -------------------------
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const matrixCopy = read("plugin/videocraft/docs/editing-mcp-capability-matrix.md");
const readme = read("plugin/videocraft/README.md");
const tutorial = read("docs/用户教程-网页版剪辑.md");
const glossary = read("GLOSSARY.md");
const adr0009 = read("docs/adr/0009-web-skill-parity-and-plan-confirmation.md");
const editSourceText = read(SOURCES[0]);
const editWebText = read("plugin/videocraft/web-skills/videocraft-edit/SKILL.md");

// A1：现态 14；历史带日期的 12/13 增量保留，不做全局数字封禁。
assert.ok(matrix.includes("当前远程工具共 14 个"), "matrix: 当前工具数必须是 14");
assert.ok(matrix.includes("第 14 个"), "matrix: 必须点名第 14 个工具");
assert.ok(adr0009.includes("当时基线 13 个工具"), "ADR-0009: 13 必须标注为当时基线");
assert.ok(adr0009.includes("新增后 14 个工具"), "ADR-0009: 新增后为 14");
assert.ok(adr0009.includes("当前工具面 14"), "ADR-0009: 当前事实为 14");
assert.ok(readme.includes("14 个 MCP 工具"), "README: 当前加载 14 个工具");
assert.ok(readme.includes("confirm_edit_plan"), "README: 列出 confirm_edit_plan");
for (const [name, text] of [["源 skill", editSourceText], ["Web skill", editWebText]]) {
  assert.ok(text.includes("14 个工具（含"), `${name}: 预检工具数必须为 14`);
}
assert.ok(matrix.includes("2026-11-30 increment adds the 12th tool"), "matrix: 带日期的 12 工具历史必须保留");
assert.ok(matrix.includes("13th tool"), "matrix: 带日期的 13 工具历史必须保留");

// A2：先确认再合成，submit 不依赖永久放行，burn 逐次审批。
assert.ok(tutorial.includes("先 `confirm_edit_plan` 确认方案，再 `submit_assemble`"), "tutorial: 缺少先确认再合成顺序");
assert.ok(tutorial.includes("不依赖 UI 永久放行"), "tutorial: submit 不得依赖永久放行");
assert.ok(tutorial.includes("`burn_subtitles` 每次仍"), "tutorial: burn 必须逐次审批");
assert.ok(tutorial.includes("已全局降级为 `once`"), "tutorial: always 已降级口径");
assert.ok(!/总是允许[^\n]*以后同类调用不再问/.test(tutorial), "tutorial: 不得把「总是允许」写成当前可用能力");

// A3：note / 确认写入失败的权威口径，源与副本一致。
for (const [name, text] of [["matrix 源", matrix], ["随包副本", matrixCopy]]) {
  assert.ok(text.includes("`note` 为可选调用方注释，当前不持久化、不参与 digest、不是审计证据"), `${name}: 缺少 note 非持久化语义`);
  assert.ok(text.includes("写入失败（`JobsError` 或未分类存储异常）时返回脱敏的 `INTERNAL_ERROR`，不创建任务"), `${name}: 缺少确认写入 INTERNAL_ERROR 口径`);
}
assert.equal(matrix, matrixCopy, "矩阵源与随包副本必须逐字一致");

// A3：GLOSSARY 审片 read/write scope，不写公开工具 scope 入参。
assert.ok(glossary.includes("`read`（看片、读字幕）"), "GLOSSARY: 必须描述 read scope");
assert.ok(glossary.includes("`write`（另允许保存 `-revN` 修订）"), "GLOSSARY: 必须描述 write scope");
assert.ok(glossary.includes("`create_review_link` 当前签发 `write`，2026-12-13 之前签发的旧链接按 `read`"), "GLOSSARY: 必须写明签发/旧链接口径");
assert.ok(!glossary.includes("create_review_link(scope="), "GLOSSARY: 不得宣称公开 scope 入参");

// A2 Web 泄漏边界：客户端专属 401 排障须剥离，通用契约错误仍保留。
assert.ok(!editWebText.includes("401 / 工具列表为空"), "Web: 客户端专属 401 排障必须被 web-omit 剥离");
assert.ok(editWebText.includes("`INVALID_URI`"), "Web: 通用工具错误说明仍须保留");

// 只读 checkAll 接缝：当前仓库同步；临时 fixture 报告缺失/陈旧且不写文件。
const { checkAll } = require("../render-web-skill.js");
assert.equal(typeof checkAll, "function", "render-web-skill: 必须导出纯只读 checkAll");
assert.deepEqual(checkAll(ROOT), [], "checkAll: 当前仓库必须同步");

function treeSnapshot(dir) {
  const out = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push(`${r}:${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`);
    }
  })(dir, "");
  return out;
}
const os = require("node:os");
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "vc-checkall-"));
try {
  const srcDir = path.join(fixture, ".agents", "skills", "videocraft-edit");
  const genDir = path.join(fixture, "plugin", "videocraft", "web-skills", "videocraft-edit");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(genDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, "SKILL.md"), "# T\n\nhello\n", "utf8");
  const genFile = path.join(genDir, "SKILL.md");
  fs.writeFileSync(genFile, "# T\n\nstale\n", "utf8");
  const before = treeSnapshot(fixture);
  const stale = checkAll(fixture);
  assert.ok(stale.some((s) => s.includes("videocraft-edit")), "checkAll: 陈旧生成物必须被报告");
  assert.deepEqual(treeSnapshot(fixture), before, "checkAll: 检查不得改动 fixture 文件字节或目录结构");
  fs.rmSync(genFile);
  const beforeMissing = treeSnapshot(fixture);
  const missing = checkAll(fixture);
  assert.ok(missing.some((s) => s.includes("videocraft-edit")), "checkAll: 缺失生成物必须被报告");
  assert.deepEqual(treeSnapshot(fixture), beforeMissing, "checkAll: 缺失检查不得写文件");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log("templates: ok");
