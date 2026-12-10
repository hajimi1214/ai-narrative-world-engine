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

test("quality percentage uses only completed assessment chapters", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([
    { chapter: { id: "one" }, quality_status: "PASS" },
    { chapter: { id: "two" }, quality_status: "BLOCKED" },
    { chapter: { id: "three" }, quality_status: "RUNNING" },
    { chapter: { id: "four" }, quality_status: "NOT_ASSESSED" },
    { chapter: null, quality_status: "NOT_STARTED" },
  ]))), {
    label: "50% 通过（已审校 2 章） · 1 章审校中",
    complete: false,
  });
});

test("running and stale assessments stay distinct when there is no completed review", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([{ chapter: { id: "one" }, quality_status: "RUNNING" }]))), {
    label: "1 章审校中",
    complete: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([{ chapter: { id: "one" }, quality_status: "STALE" }]))), {
    label: "1 章待重新审校",
    complete: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([{ chapter: { id: "one" }, quality_status: "NOT_ASSESSED" }]))), {
    label: "尚未检查",
    complete: false,
  });
});

test("quality step completes only when all started chapters have passed", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([
    { chapter: { id: "one" }, quality_status: "PASS" },
    { chapter: { id: "two" }, quality_status: "PASS" },
    { chapter: null, quality_status: "NOT_STARTED" },
  ]))), {
    label: "100% 通过（已审校 2 章）",
    complete: true,
  });
});

test("planned chapters without any created chapter stay unchecked", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.qualityProgress([{ chapter: null, quality_status: "NOT_STARTED" }]))), {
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
    href: "/projects/book/chapters?chapter_number=4",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", { status: "PLAN_REQUIRED" }))), {
    label: "启动自动导演：自动生成整书规划与正文",
    href: "/projects/book/director/auto",
  });
});

test("an unavailable next-task read routes to chapter progress instead of auto generation", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", null, false))), {
    label: "查看章节进度",
    href: "/projects/book/chapters",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", { status: "READY", task: { number: 4 } }, false))), {
    label: "查看章节进度",
    href: "/projects/book/chapters",
  });
});

test("blocked unlocked tasks return to planning before other blockers", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", {
    status: "BLOCKED",
    blocked_reasons: ["CHAPTER_SOURCE_NOT_READY", "CHAPTER_TASK_NOT_LOCKED"],
    task: { number: 4 },
  }))), {
    label: "先完成并锁定第 4 章任务单",
    href: "/projects/book/planning",
  });
});

test("blocked chapters with unavailable prose open that chapter", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", {
    status: "BLOCKED",
    blocked_reasons: ["CHAPTER_SOURCE_NOT_READY"],
    task: { number: 7 },
  }))), {
    label: "准备第 7 章正文",
    href: "/projects/book/chapters?chapter_number=7",
  });
});

test("unknown blocked reasons fall back to chapter status instead of promising continuation", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", {
    status: "BLOCKED",
    blocked_reasons: ["FUTURE_REASON"],
    task: { number: 2 },
  }))), {
    label: "查看第 2 章任务状态",
    href: "/projects/book/chapters?chapter_number=2",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.nextWorkflowAction("book", {
    status: "BLOCKED",
  }))), {
    label: "检查被阻断的章节任务",
    href: "/projects/book/chapters",
  });
});
