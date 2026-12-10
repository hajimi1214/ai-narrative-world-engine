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

function findDialogContaining(text) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (ts.isJsxElement(node)
      && ["div", "form"].includes(node.openingElement.tagName.getText(sourceFile))
      && node.openingElement.attributes.properties.some((property) =>
        ts.isJsxAttribute(property)
        && property.name.text === "className"
        && property.initializer?.getText(sourceFile) === '"dialog"',
      )
      && node.getText(sourceFile).includes(text)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function descendantButtons(node) {
  const buttons = [];
  const visit = (child) => {
    if (ts.isJsxElement(child) && child.openingElement.tagName.getText(sourceFile) === "button") buttons.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return buttons;
}

function descendantElements(node, tagName) {
  const elements = [];
  const visit = (child) => {
    if (ts.isJsxElement(child) && child.openingElement.tagName.getText(sourceFile) === tagName) elements.push(child);
    if (ts.isJsxSelfClosingElement(child) && child.tagName.getText(sourceFile) === tagName) elements.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return elements;
}

function jsxAttribute(element, name) {
  const attributes = ts.isJsxElement(element) ? element.openingElement.attributes.properties : element.attributes.properties;
  return attributes.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === name,
  );
}

function assertPendingDialog(dialog, mutation, heading) {
  assert.ok(dialog, `${heading} confirmation dialog should remain identifiable`);
  const busy = dialog.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "aria-busy",
  );
  assert.equal(busy?.initializer?.getText(sourceFile), `{${mutation}.isPending}`, `${heading} dialog should expose its pending state`);

  const buttons = descendantButtons(dialog);
  assert.ok(buttons.some((button) => button.getText(sourceFile).includes("取消") || button.getText(sourceFile).includes("关闭")), `${heading} dialog should retain an identifiable close/cancel affordance`);
  for (const button of buttons) {
    const disabled = button.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "disabled",
    );
    assert.ok(disabled, `all ${heading} dialog buttons should be disabled while the mutation is pending`);
    assert.match(disabled.getText(sourceFile), new RegExp(`${mutation}\\.isPending`), `the button must stay disabled for the pending ${mutation} request`);
  }

  let status;
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "p"
      && node.openingElement.attributes.properties.some((property) =>
        ts.isJsxAttribute(property) && property.name.text === "role" && property.initializer?.getText(sourceFile) === '"status"',
      )) status = node;
    ts.forEachChild(node, visit);
  };
  visit(dialog);
  assert.ok(status, `${heading} dialog should provide an accessible pending status`);
  assert.ok(status.getText(sourceFile).includes(mutation === "apply" ? "正在应用" : "正在回滚"));
}

function mutationCallbacks(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    if (!initializer) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer && ts.isCallExpression(initializer), `${name} mutation should remain declared`);
  const options = initializer.arguments[0];
  assert.ok(options && ts.isObjectLiteralExpression(options), `${name} mutation options should stay inspectable`);
  return new Map(options.properties
    .filter(ts.isPropertyAssignment)
    .map((property) => [property.name.getText(sourceFile), property.initializer.getText(sourceFile)]));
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

test("applied history read failures show a separate accessible error instead of an empty state", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  assert.ok(start >= 0 && end > start, "the applied history section should stay identifiable");
  const section = source.slice(start, end);

  assert.match(section, /applications\.isError/);
  assert.match(section, /role="alert"/);
  assert.match(section, /暂时无法读取已应用的历史修改/);
  assert.ok(section.indexOf("applications.isError") < section.indexOf("applications.data?.length"), "the failed read must be handled before testing for an empty list");
});

test("applied history load stays distinct from a successfully empty list", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  const section = source.slice(start, end);

  const loadingIndex = section.indexOf("applications.isLoading");
  const errorIndex = section.indexOf("applications.isError");
  const emptyListIndex = section.indexOf("applications.data?.length");
  const emptyMessageIndex = section.indexOf("还没有已应用的历史修改");
  assert.ok(loadingIndex >= 0, "the section should have a loading branch");
  assert.match(section, /role="status"/);
  assert.match(section, /正在读取已应用的历史修改/);
  assert.ok(errorIndex > loadingIndex, "loading should be distinguished before the error branch");
  assert.ok(emptyListIndex > errorIndex, "the empty check should follow loading and error states");
  assert.ok(emptyMessageIndex > emptyListIndex, "the empty message should only appear after checking the loaded data length");
});

test("applied history read retry refetches and reports its pending state", () => {
  const start = source.indexOf('<SectionCard title="已应用的历史修改">');
  const end = source.indexOf("{open&&", start);
  const section = source.slice(start, end);

  assert.match(section, /onClick=\{\(\)\s*=>\s*void applications\.refetch\(\)\}/);
  assert.match(section, /disabled=\{applications\.isFetching\}/);
  assert.match(section, /applications\.isFetching\s*\?\s*"正在重试…"\s*:\s*"重试"/);
});

test("creating a request disables both creation buttons and shows progress text", () => {
  assertPendingButton(findButtonContaining("setOpen(true)"), "create", "正在创建…", "新建影响分析");
  assertPendingButton(findButtonContaining("创建请求"), "create", "正在创建…", "创建请求");
});

test("pending request creation keeps its dialog open and disables every control", () => {
  const dialog = findDialogContaining("新建历史改写");
  assert.ok(dialog, "the new-history-revision dialog should remain identifiable");

  for (const button of descendantButtons(dialog)) {
    const disabled = jsxAttribute(button, "disabled");
    assert.ok(disabled, `dialog button ${button.getText(sourceFile)} should be disabled while creation is pending`);
    assert.match(disabled.getText(sourceFile), /create\.isPending/,
      `dialog button ${button.getText(sourceFile)} should become available again when creation settles`);
  }

  for (const tagName of ["select", "textarea"]) {
    const controls = descendantElements(dialog, tagName);
    assert.ok(controls.length > 0, `the ${tagName} control should remain available in the creation dialog`);
    for (const control of controls) {
      const disabled = jsxAttribute(control, "disabled");
      assert.ok(disabled, `${tagName} should be disabled while the request is pending`);
      assert.match(disabled.getText(sourceFile), /create\.isPending/);
    }
  }

  const pendingStatus = descendantElements(dialog, "p").find((paragraph) =>
    jsxAttribute(paragraph, "role")?.initializer?.getText(sourceFile) === '"status"',
  );
  assert.ok(pendingStatus, "the pending creation dialog should announce progress with role=status");
  assert.match(pendingStatus.getText(sourceFile), /正在创建/);
});

test("failed request creation leaves the dialog open and restores retry controls", () => {
  const callbacks = mutationCallbacks("create");
  const onError = callbacks.get("onError");
  assert.ok(onError, "creation failure should keep a recovery callback");
  assert.match(onError, /创建失败/);
  assert.doesNotMatch(onError, /setOpen\(false\)/, "failure must not close the dialog so the author can retry");

  const dialog = findDialogContaining("新建历史改写");
  for (const button of descendantButtons(dialog)) {
    assert.match(jsxAttribute(button, "disabled")?.getText(sourceFile) || "", /create\.isPending/,
      "close, cancel, and retry controls should only be disabled for the active request");
  }
});

test("successful request creation keeps its existing close and refresh behavior", () => {
  const callbacks = mutationCallbacks("create");
  const onSuccess = callbacks.get("onSuccess");
  assert.ok(onSuccess, "successful creation should keep a completion callback");
  assert.match(onSuccess, /toast\.success\("历史改写请求已创建"\)/);
  assert.match(onSuccess, /setOpen\(false\)/, "success should close the creation dialog");
  assert.match(onSuccess, /invalidateQueries\(\{queryKey:\["retcon-requests",projectId\]\}\)/,
    "success should refresh the request list");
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
  assert.match(mutation, /\["retcon-plan",projectId,planId\]/);
  assert.match(mutation, /\["retcon-applications",projectId\]/);
  assert.match(mutation, /onError/);
  assert.match(mutation, /应用失败/);
});

test("impact plan query cache key includes the project ID", () => {
  const planViewStart = source.indexOf("export function RetconPlanView");
  assert.notEqual(planViewStart, -1);
  assert.match(source.slice(planViewStart), /query=useQuery\(\{queryKey:\["retcon-plan",projectId,planId\]/);
});

test("rollback success closes and refreshes while failure leaves the confirmation retryable", () => {
  const callbacks = mutationCallbacks("rollback");
  const onSuccess = callbacks.get("onSuccess");
  const onError = callbacks.get("onError");

  assert.ok(onSuccess, "a successful rollback should have a completion callback");
  assert.match(onSuccess, /setRollbackId\(null\)/, "success should close the confirmation dialog");
  assert.match(onSuccess, /\["retcon-applications",projectId\]/, "success should refresh applied rollback status");
  assert.match(onSuccess, /\["retcon-requests",projectId\]/, "success should refresh the request status");

  assert.ok(onError, "rollback failures should be reported");
  assert.match(onError, /toast\.error\(`回滚失败：/);
  assert.doesNotMatch(onError, /setRollbackId\(null\)/, "failure should leave the dialog available for retry");
  assert.match(source, /onClick=\{\(\)=>rollback\.mutate\(rollbackId\)\} disabled=\{rollback\.isPending\}/,
    "the retry action should be enabled again when the failed mutation settles");
});

test("pending impact application keeps every dialog control disabled and announces progress", () => {
  assertPendingDialog(findDialogContaining("确认应用历史修改"), "apply", "impact application");
});

test("pending rollback keeps every dialog control disabled and announces progress", () => {
  assertPendingDialog(findDialogContaining("回滚本次历史修改"), "rollback", "rollback");
});

test("failed impact application keeps the dialog available without optimistic data changes", () => {
  const callbacks = mutationCallbacks("apply");
  const failureHandler = callbacks.get("onError");
  assert.ok(failureHandler);
  assert.match(failureHandler, /应用失败/);
  assert.doesNotMatch(failureHandler, /setConfirmOpen\(false\)/);
  assert.doesNotMatch([...callbacks.values()].join(" "), /setQueryData|onMutate/);
  const successHandler = callbacks.get("onSuccess");
  assert.match(successHandler, /setConfirmOpen\(false\)/);
  assert.match(successHandler, /invalidateQueries\(\{queryKey:\["retcon-plan",projectId,planId\]\}\)/);
  assert.match(successHandler, /invalidateQueries\(\{queryKey:\["retcon-applications",projectId\]\}\)/);
});
