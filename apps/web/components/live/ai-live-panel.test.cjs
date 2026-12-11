const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "ai-live-panel.tsx"), "utf8");
const sourceFile = ts.createSourceFile("ai-live-panel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

let autoRunStepStatusNode;
let autoRunStepStatusInitializer;
const findAutoRunStepStatus = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "autoRunStepStatus") {
    autoRunStepStatusNode = node;
    return;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "autoRunStepStatus") {
    autoRunStepStatusNode = node;
    autoRunStepStatusInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findAutoRunStepStatus);
};
findAutoRunStepStatus(sourceFile);
assert.ok(autoRunStepStatusNode, "the run-aware step status mapper should be testable as autoRunStepStatus");

const statusHelperSource = autoRunStepStatusInitializer
  ? `const autoRunStepStatus = ${autoRunStepStatusInitializer.getText(sourceFile)};\nexports.autoRunStepStatus = autoRunStepStatus;`
  : `${autoRunStepStatusNode.getText(sourceFile)}\nexports.autoRunStepStatus = autoRunStepStatus;`;
const statusHelperCompiled = ts.transpileModule(statusHelperSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const statusHelper = {};
vm.runInNewContext(statusHelperCompiled, { exports: statusHelper });

let activeInitializer;
const findActive = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "active") {
    activeInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findActive);
};
findActive(sourceFile);
assert.ok(activeInitializer, "the active-work aggregate should remain testable");
const activeCompiled = ts.transpileModule(`exports.isActive = (traces, liveSessions, autoRuns) => (${activeInitializer.getText(sourceFile)});`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const activeHelper = {};
vm.runInNewContext(activeCompiled, { exports: activeHelper });

const recoverySource = fs.readFileSync(path.join(__dirname, "../../app/run-recovery.ts"), "utf8");
const recoverySourceFile = ts.createSourceFile("run-recovery.ts", recoverySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
let recoveryStateNode;
let budgetPauseInitializer;
const findRecoveryState = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "recoveryState") {
    recoveryStateNode = node;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "isBudgetPause") {
    budgetPauseInitializer = node.initializer;
  }
  ts.forEachChild(node, findRecoveryState);
};
findRecoveryState(recoverySourceFile);
assert.ok(recoveryStateNode, "the run recovery state helper should be testable");
assert.ok(budgetPauseInitializer, "the existing budget-pause predicate should stay testable");
const recoveryStateCompiled = ts.transpileModule(`${recoveryStateNode.getText(recoverySourceFile)}\nexports.recoveryState = recoveryState;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const recoveryStateHelper = {};
vm.runInNewContext(recoveryStateCompiled, { exports: recoveryStateHelper });
const budgetPauseCompiled = ts.transpileModule(`const isBudgetPause = ${budgetPauseInitializer.getText(recoverySourceFile)};\nexports.isBudgetPause = isBudgetPause;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const budgetPauseHelper = {};
vm.runInNewContext(budgetPauseCompiled, { exports: budgetPauseHelper });

const recordFilterDeclarations = new Map();
const recordFilterNames = new Set(["needsAttention", "visibleAutoRuns", "visibleLiveSessions", "visibleTraces", "hasVisibleRecords"]);
const findRecordFilterDeclarations = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && recordFilterNames.has(node.name.text) && node.initializer) {
    recordFilterDeclarations.set(node.name.text, node.initializer);
  }
  ts.forEachChild(node, findRecordFilterDeclarations);
};
findRecordFilterDeclarations(sourceFile);
for (const name of recordFilterNames) assert.ok(recordFilterDeclarations.has(name), `the ${name} filter state should be testable`);
const recordFilterCompiled = ts.transpileModule(`
  exports.selectVisibleRecords = ({ recordFilter, autoRuns, liveSessions, execution, traces }) => {
    ${Array.from(recordFilterNames, (name) => `const ${name} = ${recordFilterDeclarations.get(name).getText(sourceFile)};`).join("\n    ")}
    return { visibleAutoRuns, visibleLiveSessions, visibleTraces, hasVisibleRecords };
  };
`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const recordFilterHelper = {};
vm.runInNewContext(recordFilterCompiled, {
  exports: recordFilterHelper,
  recoveryState: recoveryStateHelper.recoveryState,
  isBudgetPause: budgetPauseHelper.isBudgetPause,
});

test("a paused, failed, or blocked parent maps leftover in-progress steps to the parent status", () => {
  for (const status of ["PAUSED", "FAILED", "BLOCKED"]) {
    for (const stepStatus of ["RUNNING", "STARTED"]) {
      assert.equal(
        statusHelper.autoRunStepStatus(status, stepStatus, true),
        status,
        `${status} parent runs must not leave their old ${stepStatus} step active`,
      );
    }
  }
});

test("a started step in the current stage of a running parent stays active", () => {
  assert.equal(statusHelper.autoRunStepStatus("RUNNING", "STARTED", true), "STARTED");
  assert.equal(statusHelper.autoRunStepStatus("RUNNING", "RUNNING", true), "STARTED");
});

test("a created parent maps a leftover in-progress step to pending", () => {
  assert.equal(statusHelper.autoRunStepStatus("CREATED", "STARTED", true), "PENDING");
  assert.equal(statusHelper.autoRunStepStatus("CREATED", "RUNNING", true), "PENDING");
});

test("a completed parent cannot leave a started step active", () => {
  assert.equal(statusHelper.autoRunStepStatus("COMPLETED", "STARTED", true), "SUCCEEDED");
});

test("a running live session keeps the activity aggregate active independently", () => {
  assert.equal(activeHelper.isActive([{ status: "PAUSED" }], [{ status: "RUNNING" }], []), true);
  assert.equal(activeHelper.isActive([{ status: "PAUSED" }], [{ status: "COMPLETED" }], []), false);
});

test("a running auto director keeps the activity aggregate active without a live step", () => {
  assert.equal(activeHelper.isActive([], [], [{ status: "RUNNING" }]), true);
});

test("inactive auto director runs do not create activity on their own", () => {
  for (const status of ["PAUSED", "FAILED", "COMPLETED"]) {
    assert.equal(
      activeHelper.isActive([], [], [{ status }]),
      false,
      `${status} auto director runs should not show active without another running source`,
    );
  }
});

test("a running trace still keeps the activity aggregate active", () => {
  assert.equal(activeHelper.isActive([{ status: "STARTED" }], [], []), true);
});

test("needs-attention includes runs whose recovery state needs the author", () => {
  const run = { id: "author-run", status: "PAUSED", current_stage: "DIRECTION_SELECTION" };
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION",
    autoRuns: [run, { id: "completed-run", status: "COMPLETED" }],
    liveSessions: [], execution: [], traces: [],
  });

  assert.equal(recoveryStateHelper.recoveryState(run), "NEEDS_AUTHOR");
  assert.deepEqual(Array.from(selection.visibleAutoRuns, (item) => item.id), ["author-run"]);
});

test("needs-attention includes runs paused at a chapter, token, or model-call budget", () => {
  const autoRuns = ["RUN_CHAPTER_BUDGET_REACHED", "TOKEN_BUDGET_EXCEEDED", "MODEL_CALL_BUDGET_EXCEEDED"]
    .map((pause_reason) => ({ id: pause_reason, status: "PAUSED", pause_reason }));
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION", autoRuns, liveSessions: [], execution: [], traces: [],
  });

  assert.deepEqual(Array.from(selection.visibleAutoRuns, (item) => item.id), autoRuns.map((run) => run.id));
});

test("needs-attention excludes ordinary pauses, cost-budget pauses, and completed runs", () => {
  const autoRuns = [
    { id: "ordinary-pause", status: "PAUSED", pause_reason: "USER_PAUSED" },
    { id: "cost-pause", status: "PAUSED", pause_reason: "COST_BUDGET_EXCEEDED" },
    { id: "completed-budget-run", status: "COMPLETED", pause_reason: "TOKEN_BUDGET_EXCEEDED" },
  ];
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION", autoRuns, liveSessions: [], execution: [], traces: [],
  });

  assert.deepEqual(Array.from(selection.visibleAutoRuns, (item) => item.id), []);
});

test("needs-attention includes failed live sessions and excludes other session states", () => {
  const liveSessions = [
    { id: "failed-session", status: "FAILED" },
    { id: "running-session", status: "RUNNING" },
    { id: "completed-session", status: "COMPLETED" },
  ];
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION", autoRuns: [], liveSessions, execution: [], traces: [],
  });

  assert.deepEqual(Array.from(selection.visibleLiveSessions, (item) => item.id), ["failed-session"]);
});

test("needs-attention includes failed and blocked execution rows only", () => {
  const execution = [
    { id: "failed-trace", status: "FAILED" },
    { id: "blocked-trace", status: "BLOCKED" },
    { id: "started-trace", status: "STARTED" },
    { id: "successful-trace", status: "SUCCEEDED" },
  ];
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION", autoRuns: [], liveSessions: [], execution, traces: execution,
  });

  assert.deepEqual(Array.from(selection.visibleTraces, (item) => item.id), ["failed-trace", "blocked-trace"]);
});

test("the all filter preserves every loaded run, session, and trace", () => {
  assert.match(source, /const \[recordFilter, setRecordFilter\] = useState<"ALL" \| "NEEDS_ATTENTION">\("ALL"\);/);

  const autoRuns = [{ id: "author-run", status: "FAILED" }, { id: "completed-run", status: "COMPLETED" }];
  const liveSessions = [{ id: "failed-session", status: "FAILED" }, { id: "completed-session", status: "COMPLETED" }];
  const execution = [{ id: "failed-trace", status: "FAILED" }];
  const traces = [...execution, { id: "auto-step", status: "BLOCKED" }];
  const selection = recordFilterHelper.selectVisibleRecords({ recordFilter: "ALL", autoRuns, liveSessions, execution, traces });

  assert.equal(selection.visibleAutoRuns, autoRuns);
  assert.equal(selection.visibleLiveSessions, liveSessions);
  assert.equal(selection.visibleTraces, traces);
});

test("the filter stays client-side without changing sync or activity indicators", () => {
  assert.match(source, /const \{ execution, autoRuns, liveSessions, sync, streamState, lastStreamAt, refresh \} = useProjectLive\(projectId\);/);
  assert.match(source, /const active = traces\.some\(\(trace\) => trace\.status === "STARTED"\) \|\| liveSessions\.some\(\(session\) => session\.status === "RUNNING"\) \|\| autoRuns\.some\(\(run\) => run\.status === "RUNNING"\);/);
  assert.match(source, /const lastUpdatedAt = Math\.max\(sync\.lastUpdatedAt \|\| 0, lastStreamAt \|\| 0\) \|\| null;/);

  const filterControls = source.match(/<div role="group" aria-label="筛选创作记录"[\s\S]*?<\/div>/)?.[0];
  assert.ok(filterControls, "the filter controls should be grouped separately from sync controls");
  assert.match(filterControls, /onClick=\{\(\) => setRecordFilter\("ALL"\)\}/);
  assert.match(filterControls, /onClick=\{\(\) => setRecordFilter\("NEEDS_ATTENTION"\)\}/);
  assert.doesNotMatch(filterControls, /onClick=\{refresh\}|fetch\s*\(/, "changing the filter must not start a sync request");
});

test("an empty needs-attention result offers a display-all action", () => {
  const selection = recordFilterHelper.selectVisibleRecords({
    recordFilter: "NEEDS_ATTENTION", autoRuns: [{ id: "completed-run", status: "COMPLETED" }],
    liveSessions: [{ id: "completed-session", status: "COMPLETED" }],
    execution: [{ id: "successful-trace", status: "SUCCEEDED" }], traces: [{ id: "successful-trace", status: "SUCCEEDED" }],
  });

  assert.equal(selection.hasVisibleRecords, false);
  assert.match(source, /needsAttention && !hasVisibleRecords && <div className="ai-live-empty">[\s\S]*?<button type="button" className="ai-live-refresh" onClick=\{\(\) => setRecordFilter\("ALL"\)\}>显示全部<\/button>/);
});

test("offline sync feedback includes consecutive failures without dropping retry guidance", () => {
  assert.match(source, /sync\.status === "offline" && <div className="ai-live-connection-note" role="status">暂时无法更新全部记录，已保留上次数据；已连续失败 \{sync\.failures\} 次。\{sync\.retryAt \? `将在 \$\{timeText\(sync\.retryAt\)\} 自动重试，也可点击刷新。` : "可点击刷新重试。"\}<\/div>/);
});

test("SSE reconnect feedback is announced politely only while recovering", () => {
  const reconnectNotices = [];
  const findReconnectNotice = (node) => {
    if (ts.isJsxElement(node) && node.getText(sourceFile).includes("实时推送正在重连，记录通过定时同步继续更新。")) reconnectNotices.push(node);
    ts.forEachChild(node, findReconnectNotice);
  };
  findReconnectNotice(sourceFile);
  const reconnectNotice = reconnectNotices.sort((left, right) => left.getWidth() - right.getWidth())[0];

  assert.ok(reconnectNotice, "the reconnect status message should remain in the panel JSX");
  const attributes = reconnectNotice.openingElement.attributes.properties;
  const statusRole = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "role");
  const politeLiveRegion = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "aria-live");
  assert.equal(statusRole?.initializer?.text, "status", "the reconnect message should expose status semantics");
  assert.equal(politeLiveRegion?.initializer?.text, "polite", "the reconnect message should use polite announcements");

  let conditionalContainer = reconnectNotice.parent;
  while (conditionalContainer && !ts.isJsxExpression(conditionalContainer)) conditionalContainer = conditionalContainer.parent;
  assert.ok(conditionalContainer && ts.isJsxExpression(conditionalContainer), "the reconnect notice should remain conditionally rendered in JSX");
  const conditions = [];
  const collectAndTerms = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectAndTerms(node.left);
      collectAndTerms(node.right);
    } else {
      conditions.push(node);
    }
  };
  collectAndTerms(conditionalContainer.expression);
  assert.deepEqual(conditions.map((condition) => condition.getText(sourceFile)), [
    'streamState === "recovering"',
    'sync.status !== "offline"',
    reconnectNotice.getText(sourceFile),
  ], "the status notice should render only for recovering streams that are not already offline");
});
