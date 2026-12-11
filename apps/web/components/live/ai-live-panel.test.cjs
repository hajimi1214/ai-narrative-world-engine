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
