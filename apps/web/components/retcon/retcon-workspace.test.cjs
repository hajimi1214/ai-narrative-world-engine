const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "retcon-workspace.tsx"), "utf8");
const sourceFile = ts.createSourceFile("retcon-workspace.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "replaySessionHref");
assert.ok(declaration, "replay session navigation should remain testable");
const compiled = ts.transpileModule(`exports.replaySessionHref = ${declaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function findButtonContaining(text) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button" && node.getText(sourceFile).includes(text)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function assertPendingButton(button, mutation, pendingLabel, idleLabel) {
  assert.ok(button, `the button for ${idleLabel} should remain identifiable`);
  const disabled = button.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.ok(disabled, `the ${idleLabel} button should expose a disabled condition`);
  assert.match(disabled.getText(sourceFile), mutation === "create" ? /create\.isPending/ : new RegExp(`pending${mutation === "analyze" ? "Analyzes" : "Aborts"}\\.includes\\(item\\.id\\)`));
  assert.match(button.getText(sourceFile), new RegExp(pendingLabel));
  assert.match(button.getText(sourceFile), new RegExp(idleLabel));
}

test("replay session navigation accepts a returned session id", () => {
  assert.equal(helper.replaySessionHref("book", "session-1"), "/projects/book/retcon/replay/session-1");
  assert.equal(helper.replaySessionHref("book", "  "), null);
  assert.equal(helper.replaySessionHref("book", null), null);
  assert.equal(helper.replaySessionHref("book", 42), null);
});

test("impact analysis downloads the loaded plan and items as a versioned local JSON backup", () => {
  const downloadDeclaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "downloadRetconImpactPlan",
  );
  assert.ok(downloadDeclaration, "impact plan download should be exposed through a testable helper");
  const downloadCompiled = ts.transpileModule(`${downloadDeclaration.getText(sourceFile)}\nexports.downloadRetconImpactPlan = downloadRetconImpactPlan;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const downloadHelper = {};
  const downloads = { blobParts: null, blobType: null, filename: null, appended: 0, clicked: 0, removed: 0, createdUrl: null, revokedUrl: null };
  class FakeBlob {
    constructor(parts, options) { downloads.blobParts = parts; downloads.blobType = options.type; }
  }
  const downloadUrl = "blob:retcon-impact-plan";
  vm.runInNewContext(downloadCompiled, {
    exports: downloadHelper,
    Blob: FakeBlob,
    URL: {
      createObjectURL(blob) { assert.equal(blob instanceof FakeBlob, true); downloads.createdUrl = downloadUrl; return downloadUrl; },
      revokeObjectURL(url) { downloads.revokedUrl = url; },
    },
    document: {
      createElement(name) { assert.equal(name, "a"); return {
        set download(value) { downloads.filename = value; },
        set href(value) { downloads.href = value; },
        click() { downloads.clicked += 1; },
        remove() { downloads.removed += 1; },
      }; },
      body: { appendChild(anchor) { downloads.appended += 1; } },
    },
    window: { setTimeout(callback, delay) { assert.equal(delay, 1000); callback(); } },
  });

  const plan = { id: "private-plan-id", version: 7, impact_summary: { replay_scene_count: 2 } };
  const items = [{ id: "private-item-id", classification: "REPLAY_REQUIRED" }];
  downloadHelper.downloadRetconImpactPlan(plan, items);

  assert.equal(downloads.blobType, "application/json;charset=utf-8");
  assert.deepEqual(JSON.parse(downloads.blobParts[0]), { plan, items });
  assert.equal(downloads.href, downloadUrl);
  assert.equal(downloads.filename, "retcon-impact-plan-v7.json");
  assert.equal(downloads.appended, 1);
  assert.equal(downloads.clicked, 1);
  assert.equal(downloads.removed, 1);
  assert.equal(downloads.createdUrl, downloadUrl);
  assert.equal(downloads.revokedUrl, downloadUrl);
  assert.match(source, /onClick=\{\(\)=>downloadRetconImpactPlan\(plan,items\)\}/, "the button must export the currently loaded plan and items");
  assert.match(source, /下载影响分析 JSON/);
  assert.doesNotMatch(downloadDeclaration.getText(sourceFile), /\bapi\s*\(|\bfetch\s*\(|localStorage/, "the export helper must stay local and read-only");
});

test("pending applications expose replay action and route to its created session", () => {
  assert.match(source, /item\.status==="APPLIED_PENDING_REPLAY"&&<button onClick=\{\(\)=>replay\.mutate\(item\.id\)\} disabled=\{replay\.isPending\}/);
  assert.match(source, /replaySessionHref\(projectId,session\?\.id\);if\(href\)router\.push\(href\)/);
});

test("creating a request disables both creation buttons and shows progress text", () => {
  assertPendingButton(findButtonContaining("setOpen(true)"), "create", "正在创建…", "新建影响分析");
  assertPendingButton(findButtonContaining("创建请求"), "create", "正在创建…", "创建请求");
});

test("starting impact analysis disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("开始分析"), "analyze", "正在分析…", "开始分析");
});

test("reanalyzing impact disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("重新分析"), "analyze", "正在重新分析…", "重新分析");
});

test("abandoning a request disables its action and shows progress text", () => {
  assertPendingButton(findButtonContaining("放弃修改"), "abort", "正在放弃…", "放弃修改");
});

test("analysis and abandon pending states are scoped to their request rows", () => {
  assert.match(source, /mutationKey:\["retcon-analyze",projectId\]/);
  assert.match(source, /mutationKey:\["retcon-abort",projectId\]/);
  assert.match(source, /const pendingAnalyzes=useMutationState\([\s\S]*?mutationKey:\["retcon-analyze",projectId\][\s\S]*?\) as string\[\]/);
  assert.match(source, /const pendingAborts=useMutationState\([\s\S]*?mutationKey:\["retcon-abort",projectId\][\s\S]*?\) as string\[\]/);
  assert.doesNotMatch(source, /disabled=\{analyze\.isPending\}|disabled=\{abort\.isPending\}/);
});

test("abandon failure displays the API error so the request can be retried", () => {
  const start = source.indexOf("const abort=useMutation(");
  const end = source.indexOf("const replay=", start);
  const mutation = source.slice(start, end);

  assert.match(mutation, /onError/);
  assert.match(mutation, /toast\.error\(`放弃失败：\$\{\(e as ApiError\)\.message\|\|e\.message\}`\)/);
});

test("impact application confirmation is disabled and labels the pending request", () => {
  const applyButton = sourceFile.statements.length
    ? (() => {
      let found;
      const visit = (node) => {
        if (found || !ts.isJsxElement(node) || node.openingElement.tagName.getText(sourceFile) !== "button") {
          ts.forEachChild(node, visit);
          return;
        }
        if (node.getText(sourceFile).includes("apply.mutate()")) found = node;
      };
      visit(sourceFile);
      return found;
    })()
    : null;

  assert.ok(applyButton, "the impact confirmation button should remain identifiable");
  const buttonText = applyButton.getText(sourceFile);
  const disabled = applyButton.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.ok(disabled, "the confirmation button must expose a disabled condition");
  assert.match(disabled.getText(sourceFile), /apply\.isPending/);
  assert.match(buttonText, /正在应用…/);
  assert.match(buttonText, /确认应用历史修改/);
  assert.match(buttonText, /apply\.mutate\(\)/);
});

test("impact application keeps its existing success refresh and failure recovery callbacks", () => {
  let applyInitializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "apply") {
      applyInitializer = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.ok(applyInitializer, "the impact application mutation should remain declared in the page");
  const mutation = applyInitializer.getText(sourceFile);
  assert.match(mutation, /onSuccess/);
  assert.match(mutation, /setConfirmOpen\(false\)/);
  assert.match(mutation, /\["retcon-plan",planId\]/);
  assert.match(mutation, /\["retcon-applications",projectId\]/);
  assert.match(mutation, /onError/);
  assert.match(mutation, /应用失败/);
});
