const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "workflow-progress.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(code, { exports: helper });

test("zero quality pass rate is shown only when a chapter has a quality result", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([
    { quality_status: "PASS" },
    { quality_status: "BLOCKED" },
  ], 0))), {
    label: "0% 通过",
    complete: false,
  });
});

test("unassessed chapters stay unchecked and full pass marks completion", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([
    { quality_status: "NOT_ASSESSED" },
    { quality_status: "NOT_STARTED" },
  ], 0))), {
    label: "尚未检查",
    complete: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([
    { quality_status: "PASS" },
    { quality_status: "STALE" },
  ], 1))), {
    label: "100% 通过",
    complete: true,
  });
});

test("missing or invalid quality rates stay unavailable", () => {
  const checked = [{ quality_status: "FAILED" }];
  for (const rate of [undefined, NaN, -0.1, 1.1]) {
    assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress(checked, rate))), {
      label: "尚未检查",
      complete: false,
    });
  }
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([], 0))), {
    label: "尚未检查",
    complete: false,
  });
});

test("next workflow action routes completed plans to chapter review", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", { status: "PLAN_COMPLETE" }))), {
    label: "规划章节已完成：查看章节与质量",
    href: "/projects/book/chapters",
  });
});

test("next chapter and missing-plan actions keep their intended destinations", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", { status: "READY", task: { number: 4, title: "风暴来临" } }))), {
    label: "继续第 4 章：风暴来临",
    href: "/projects/book/chapters",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", { status: "PLAN_REQUIRED" }))), {
    label: "启动自动导演：自动生成整书规划与正文",
    href: "/projects/book/director/auto",
  });
});
