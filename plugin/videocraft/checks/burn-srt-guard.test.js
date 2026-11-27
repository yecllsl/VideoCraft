"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { renderTemplate } = require("../render-config.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const SRC = path.join(ROOT, ".agents/skills/videocraft-edit/SKILL.md");
const TPL = path.join(ROOT, "plugin/videocraft/templates/videocraft-edit.SKILL.md.tpl");
const ORIGINAL = {
  "{{SERVER_URL}}": "http://192.168.88.4:8000",
  "{{TOKEN_ENV}}": "VIDEOCRAFT_MCP_TOKEN",
  "{{SMB_HOST}}": "192.168.100.58",
};

// 容器化部署下 encode 池不挂 projects：这些守卫必须同时出现在作者客户端副本
// 与随插件分发的模板渲染结果里，缺一即视为用户更新后仍会踩坑。
const GUARDS = [
  "烧录用的 `srt_uri` 必须在 output 根",
  "先把校订后的 SRT 经 SMB 复制到 `output` 项目目录",
  "把 `projects` 根下的 SRT 直接传给 `burn_subtitles`",
];
const ERROR_TEXT = "root 'projects' not mounted or inaccessible";
const FAULT_ROW_PREFIX = "| `NAS_UNAVAILABLE` / `root 'projects' not mounted or inaccessible` |";
const RECOVERY = [
  "nas://output/test/<项目>/<文件名>.srt",
  "`output_uri` 另取唯一名，不重试同一目标",
  "videocraft-output",
];

function check(text, label) {
  for (const guard of GUARDS) {
    assert.ok(text.includes(guard), `${label}: 缺少守卫文本: ${guard}`);
  }
  // 错误串必须同时位于 3.5 正文与故障处置行；删任一处都要转红。
  const count = text.split(ERROR_TEXT).length - 1;
  assert.ok(count >= 2, `${label}: 错误串仅出现 ${count} 次，故障处置行可能被整行删除`);
  const row = text.split(/\r?\n/).find((line) => line.startsWith(FAULT_ROW_PREFIX));
  assert.ok(row, `${label}: 缺少 NAS_UNAVAILABLE 故障处置行`);
  for (const fragment of RECOVERY) {
    assert.ok(row.includes(fragment), `${label}: 故障处置行缺少: ${fragment}`);
  }
}

const source = fs.readFileSync(SRC, "utf8");
const template = renderTemplate(fs.readFileSync(TPL, "utf8"), ORIGINAL);
check(source, SRC);
check(template, TPL);

console.log("burn-srt-guard: ok");
