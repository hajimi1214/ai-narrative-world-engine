const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "quality-freshness.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const qualityFreshness = {};
vm.runInNewContext(code, { exports: qualityFreshness, Set });

test("freshness reasons map to safe Chinese explanations and allowlisted components", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(qualityFreshness.qualityFreshnessDetails(
    ["WRITER_SOURCE_CHANGED", "QUALITY_CURRENT_CONTENT_CHANGED"],
    ["planning_task", "formal_history"],
  ))), [
    "写作上下文已变化。",
    "当前工作稿已变化。",
    "变化项目：章节规划任务、正式剧情历史",
  ]);
});

test("unknown or malformed server values are never echoed", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(qualityFreshness.qualityFreshnessDetails(
    ["SECRET_PROVIDER_RESPONSE", { message: "private" }],
    ["secret_component", 7],
  ))), ["上下文已变化", "变化项目：上下文已变化"]);
});

test("missing freshness metadata uses a useful generic explanation", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(qualityFreshness.qualityFreshnessDetails(null, []))), ["章节或审校上下文已变化。"]);
});
