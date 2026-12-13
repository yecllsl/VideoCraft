"use strict";
// 单一流程基线的第二个渲染目标：读 .agents/skills/<id>/SKILL.md，按 <!-- web-omit -->
// 标记剥离客户端专属段落，复用 renderTemplate 校验 token，写 web-skills/<id>/SKILL.md。
// 闸门段与红线段不含标记块，因此两端逐字一致（release-gate 用两段哈希校验）。
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { renderTemplate } = require("./render-config.js");

// 独占整行的标记块连同行尾换行一起移除；行内标记只移除标记与其内容，
// 从而保证未标记的段落（含换行）逐字保留。
const OMIT_BLOCK_RE = /^<!-- web-omit -->\r?\n[\s\S]*?^<!-- \/web-omit -->\r?\n?/gm;
const OMIT_INLINE_RE = /<!-- web-omit -->[\s\S]*?<!-- \/web-omit -->/g;
const GATE_RE = /^##[ \t]+(?:2\.[ \t]+)?(?:审批闸门|闸门)[^\n]*(?:\r?\n)?/m;
const REDLINE_RE = /^##[ \t]+红线[^\n]*(?:\r?\n)?/m;
const NEXT_HEADING_RE = /^##[ \t]+/m;

const IDS = ["videocraft-edit", "videocraft-cut-decision"];
const WEB_VALUES = {
  "{{SERVER_URL}}": "http://192.168.88.4:8000",
  "{{TOKEN_ENV}}": "VIDEOCRAFT_MCP_TOKEN",
  "{{SMB_HOST}}": "192.168.100.58",
};

function stripWebOmit(text) {
  const stripped = text.replace(OMIT_BLOCK_RE, "").replace(OMIT_INLINE_RE, "");
  if (stripped.includes("<!-- web-omit -->") || stripped.includes("<!-- /web-omit -->")) {
    throw new Error("unbalanced or nested web-omit markers");
  }
  return stripped;
}

function renderWebSkillText(sourceText, values = WEB_VALUES) {
  const stripped = stripWebOmit(sourceText);
  // 复用 renderTemplate：源无 token 时恒等，白名单外 token 会抛错。
  return renderTemplate(stripped, values);
}

function sectionFromHeading(text, headingPattern) {
  const m = headingPattern.exec(text);
  if (!m) throw new Error(`web baseline: heading not found: ${headingPattern}`);
  const bodyStart = m.index + m[0].length;
  const rest = text.slice(bodyStart);
  const next = rest.search(NEXT_HEADING_RE);
  const end = next === -1 ? text.length : bodyStart + next;
  return text.slice(m.index, end);
}

function hash(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function webGateHash(sourceText) {
  return hash(sectionFromHeading(sourceText, GATE_RE));
}

function webRedlineHash(sourceText) {
  return hash(sectionFromHeading(sourceText, REDLINE_RE));
}

function renderAll(root = path.join(__dirname, "..", "..")) {
  const results = [];
  for (const id of IDS) {
    const src = path.join(root, ".agents/skills", id, "SKILL.md");
    const dest = path.join(__dirname, "web-skills", id, "SKILL.md");
    const web = renderWebSkillText(fs.readFileSync(src, "utf8"), WEB_VALUES);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, web, "utf8");
    results.push({ id, dest });
  }
  return results;
}

// 只读验收：复用同一渲染函数比对生成物，返回缺失 / 陈旧项；不建目录、不写文件、不改源。
function checkAll(root = path.join(__dirname, "..", "..")) {
  const stale = [];
  for (const id of IDS) {
    const src = path.join(root, ".agents", "skills", id, "SKILL.md");
    const dest = path.join(root, "plugin", "videocraft", "web-skills", id, "SKILL.md");
    let expected;
    try {
      expected = renderWebSkillText(fs.readFileSync(src, "utf8"), WEB_VALUES);
    } catch (e) {
      stale.push(`${id}: unreadable source (${e.message})`);
      continue;
    }
    let actual;
    try {
      actual = fs.readFileSync(dest, "utf8");
    } catch {
      stale.push(`${id}: missing generated artifact (${path.basename(dest)})`);
      continue;
    }
    if (actual !== expected) {
      stale.push(`${id}: stale generated artifact (${path.basename(dest)})`);
    }
  }
  return stale;
}

if (require.main === module) {
  if (process.argv.includes("--check")) {
    const stale = checkAll();
    if (stale.length) {
      for (const item of stale) console.error(`render-web-skill: stale: ${item}`);
      process.exitCode = 1;
    } else {
      for (const id of IDS) console.log(`render-web-skill: ${id} in sync`);
    }
  } else {
    for (const { id, dest } of renderAll()) {
      console.log(`render-web-skill: ${id} -> ${dest}`);
    }
  }
}

module.exports = { renderWebSkillText, webGateHash, webRedlineHash, stripWebOmit, renderAll, checkAll, IDS };
