const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "ReplayWorkspace");
assert.ok(component, "replay workspace should remain a testable page component");

function queryKeyExpression() {
  let queryOptions;
  const findQuery = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "query"
      && node.initializer && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(sourceFile) === "useQuery") {
      queryOptions = node.initializer.arguments[0];
    }
    ts.forEachChild(node, findQuery);
  };
  findQuery(component);
  assert.ok(queryOptions && ts.isObjectLiteralExpression(queryOptions), "replay session query options should remain inspectable");
  const key = queryOptions.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "queryKey");
  assert.ok(key && ts.isPropertyAssignment(key), "replay session should declare a cache query key");
  return key.initializer.getText(sourceFile);
}

const keyCode = ts.transpileModule(`exports.key = (params) => (${queryKeyExpression()});`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const keyExports = {};
vm.runInNewContext(keyCode, { exports: keyExports });

let stepMutation;
let commitMutation;
let stepActionButton;
let commitConfirmationDialog;
const visit = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "step") stepMutation = node.initializer;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "commit") commitMutation = node.initializer;
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button" && node.getText(sourceFile).includes("step.mutate()")) stepActionButton = node;
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "div"
    && node.openingElement.attributes.properties.some((property) => ts.isJsxAttribute(property)
      && property.name.text === "className" && property.initializer?.getText(sourceFile) === '"dialog"')
    && node.getText(sourceFile).includes("确认采用新的历史")) commitConfirmationDialog = node;
  ts.forEachChild(node, visit);
};
visit(component);
assert.ok(stepMutation && ts.isCallExpression(stepMutation), "step mutation should be declared through useMutation");
assert.ok(commitMutation && ts.isCallExpression(commitMutation), "commit mutation should be declared through useMutation");
assert.ok(stepActionButton, "the replay step action button should remain identifiable");
assert.ok(commitConfirmationDialog, "the adopt-history confirmation dialog should remain identifiable");
const mutationOptions = stepMutation.arguments[0];
assert.ok(mutationOptions && ts.isObjectLiteralExpression(mutationOptions), "step mutation callbacks should stay inspectable");
const callbacks = Object.fromEntries(mutationOptions.properties
  .filter((property) => ts.isPropertyAssignment(property) && ["onMutate", "onSuccess", "onError"].includes(property.name.getText(sourceFile)))
  .map((property) => [property.name.getText(sourceFile), property.initializer.getText(sourceFile)]));
assert.ok(callbacks.onMutate && callbacks.onSuccess && callbacks.onError, "step mutation should clear, report, and recover through lifecycle callbacks");
const callbackCode = ts.transpileModule(`exports.callbacks = { onMutate: ${callbacks.onMutate}, onSuccess: ${callbacks.onSuccess}, onError: ${callbacks.onError} };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const commitOptions = commitMutation.arguments[0];
assert.ok(commitOptions && ts.isObjectLiteralExpression(commitOptions), "commit mutation callbacks should stay inspectable");
const commitCallbacks = Object.fromEntries(commitOptions.properties
  .filter((property) => ts.isPropertyAssignment(property) && ["onMutate", "onSuccess", "onError"].includes(property.name.getText(sourceFile)))
  .map((property) => [property.name.getText(sourceFile), property.initializer.getText(sourceFile)]));
assert.ok(commitCallbacks.onMutate && commitCallbacks.onSuccess && commitCallbacks.onError, "commit mutation should clear, report, and recover through lifecycle callbacks");
const commitCallbackCode = ts.transpileModule(`exports.callbacks = { onMutate: ${commitCallbacks.onMutate}, onSuccess: ${commitCallbacks.onSuccess}, onError: ${commitCallbacks.onError} };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function createCallbacks() {
  const events = { errors: [], invalidations: [] };
  const exports = {};
  vm.runInNewContext(callbackCode, {
    exports,
    Error,
    setStepError(value) { events.errors.push(value); },
    client: { invalidateQueries(value) { events.invalidations.push(value); } },
    params: { id: "synthetic-project", sessionId: "synthetic-session" },
  });
  return { events, ...exports.callbacks };
}

function createCommitCallbacks() {
  const events = { errors: [], confirmations: [], invalidations: [] };
  const exports = {};
  vm.runInNewContext(commitCallbackCode, {
    exports,
    setCommitError(value) { events.errors.push(value); },
    setConfirm(value) { events.confirmations.push(value); },
    client: { invalidateQueries(value) { events.invalidations.push(value); } },
    params: { id: "synthetic-project", sessionId: "synthetic-session" },
  });
  return { events, ...exports.callbacks };
}

function dialogButtons(dialog) {
  const buttons = [];
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") buttons.push(node);
    ts.forEachChild(node, visit);
  };
  visit(dialog);
  return buttons;
}

function stepButtonExpression() {
  const expression = stepActionButton.children.find((child) => ts.isJsxExpression(child) && child.expression)?.expression;
  assert.ok(expression, "step button should render its state through an inspectable expression");
  return expression.getText(sourceFile);
}

const buttonLabelCode = ts.transpileModule(`exports.label = (step, stepError) => (${stepButtonExpression()});`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const labelExports = {};
vm.runInNewContext(buttonLabelCode, { exports: labelExports });

const pageCompiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function createReplayPage(status, cursor = 0, queue = [{ scene_id: "scene-1", sequence: 1, mode: "REPLAY", reason: "synthetic" }]) {
  const exports = {};
  const state = [];
  let stateIndex = 0;
  const jsxRuntime = {
    Fragment: "Fragment",
    jsx(type, props) { return { type, props: props || {} }; },
    jsxs(type, props) { return { type, props: props || {} }; },
  };
  vm.runInNewContext(pageCompiled, {
    exports,
    require(name) {
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "react") return { useState(initial) { const index = stateIndex++; state[index] ??= initial; return [state[index], (value) => { state[index] = value; }]; } };
      if (name === "next/link") return { default: "a" };
      if (name === "@tanstack/react-query") return {
        useQuery: () => ({ data: { status, cursor, queue }, isLoading: false, isError: false, isFetching: false, refetch() {} }),
        useMutation: () => ({ mutate() {}, isPending: false }),
        useQueryClient: () => ({ invalidateQueries() {} }),
      };
      if (name.endsWith("/lib")) return { api() { throw new Error("page rendering must not call API"); } };
      throw new Error(`Unexpected module: ${name}`);
    },
  });
  return exports.default({ params: { id: "synthetic-project", sessionId: "synthetic-session" } });
}

function renderedText(node) {
  if (Array.isArray(node)) return node.map(renderedText).join("");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  return renderedText(node.props?.children);
}

function renderedButtons(node, result = []) {
  if (Array.isArray(node)) { for (const child of node) renderedButtons(child, result); return result; }
  if (!node || typeof node !== "object") return result;
  if (node.type === "button") result.push(node);
  renderedButtons(node.props?.children, result);
  return result;
}

function renderedLinks(node, result = []) {
  if (Array.isArray(node)) { for (const child of node) renderedLinks(child, result); return result; }
  if (!node || typeof node !== "object") return result;
  if (node.type === "a") result.push(node);
  renderedLinks(node.props?.children, result);
  return result;
}

test("a rejected step displays its error and offers an explicit retry", () => {
  const mutation = createCallbacks();
  mutation.onError(new Error("synthetic replay failure"));

  assert.deepEqual(mutation.events.errors, ["synthetic replay failure"]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors.at(-1)), "重试下一步");
  assert.match(source, /stepError && <p className="field-error" role="alert">\{stepError\}<\/p>/);
  assert.match(source, /disabled=\{step\.isPending\}/);
});

test("the pending step is disabled and has an in-progress label", () => {
  const mutation = createCallbacks();

  assert.equal(labelExports.label({ isPending: true }, ""), "正在执行下一步…");
  assert.match(source, /onClick=\{\(\) => step\.mutate\(\)\} disabled=\{step\.isPending\}/);
  assert.match(source, /{step\.isPending \? "正在执行下一步…"/);
});

test("retry clears the prior error before sending another step", () => {
  const mutation = createCallbacks();
  mutation.onError(new Error("previous failure"));
  mutation.onMutate();

  assert.deepEqual(mutation.events.errors, ["previous failure", ""]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors.at(-1)), "执行下一步");
});

test("step success clears the error and refreshes replay state", () => {
  const mutation = createCallbacks();
  mutation.onError(new Error("previous failure"));
  mutation.onSuccess();

  assert.deepEqual(mutation.events.errors, ["previous failure", ""]);
  assert.deepEqual(mutation.events.invalidations.map((value) => JSON.parse(JSON.stringify(value))), [
    { queryKey: JSON.parse(JSON.stringify(keyExports.key({ id: "synthetic-project", sessionId: "synthetic-session" }))) },
  ]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors.at(-1)), "执行下一步");
});

test("an unusable error value falls back to safe retry guidance", () => {
  const mutation = createCallbacks();
  mutation.onError({ message: "" });

  assert.deepEqual(mutation.events.errors, ["执行下一步失败，请重试。"]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors[0]), "重试下一步");
});

test("the replay-session cache key includes project and session identifiers", () => {
  const projectAKey = JSON.parse(JSON.stringify(keyExports.key({ id: "project-a", sessionId: "session-1" })));
  const projectBKey = JSON.parse(JSON.stringify(keyExports.key({ id: "project-b", sessionId: "session-1" })));

  assert.ok(projectAKey.includes("project-a"), "the cache key must identify project A");
  assert.ok(projectAKey.includes("session-1"), "the cache key must identify the replay session");
  assert.notDeepEqual(projectAKey, projectBKey, "the same session id under another project must not share cached data");
});

test("a replay query failure offers retry without rendering the raw API error", () => {
  const errorStart = source.indexOf("if (query.isError)");
  const errorEnd = source.indexOf("const data = query.data", errorStart);
  assert.ok(errorStart >= 0 && errorEnd > errorStart, "the replay query error branch should remain identifiable");
  const errorBranch = source.slice(errorStart, errorEnd);

  assert.match(errorBranch, /暂时无法读取历史重演状态|无法读取历史重演状态/, "show a generic replay status message");
  assert.match(errorBranch, /重试/, "provide a visible retry action");
  assert.match(errorBranch, /query\.refetch\(\)|refetch\(\)/, "retry should refetch the replay session");
  assert.doesNotMatch(errorBranch, /query\.error.{0,100}message|ApiError|error as ApiError/, "do not display provider or API error text directly");
});

test("successful replay steps invalidate the same project-scoped cache entry", () => {
  const mutation = createCallbacks();
  mutation.onSuccess();

  assert.equal(mutation.events.invalidations.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(mutation.events.invalidations[0].queryKey)),
    JSON.parse(JSON.stringify(keyExports.key({ id: "synthetic-project", sessionId: "synthetic-session" }))),
  );
});

test("pending adopt-history confirmation stays open, disables controls, and announces progress", () => {
  const attributes = commitConfirmationDialog.openingElement.attributes.properties;
  const ariaBusy = attributes.find((property) => ts.isJsxAttribute(property) && property.name.text === "aria-busy");
  assert.equal(ariaBusy?.initializer?.getText(sourceFile), "{commit.isPending}");

  const buttons = dialogButtons(commitConfirmationDialog);
  assert.equal(buttons.length, 2, "the dialog should retain cancel and confirm controls while pending");
  for (const button of buttons) {
    const disabled = button.openingElement.attributes.properties.find((property) => ts.isJsxAttribute(property) && property.name.text === "disabled");
    assert.equal(disabled?.initializer?.getText(sourceFile), "{commit.isPending}", "cancel and confirm must both be disabled during the commit");
  }
  assert.ok(buttons.some((button) => button.getText(sourceFile).includes("取消")));
  assert.match(commitConfirmationDialog.getText(sourceFile), /<p role="status">正在采用新的历史，请稍候。<\/p>/);
  assert.match(commitConfirmationDialog.getText(sourceFile), /commit\.isPending \? "正在采用…" : "确认采用"/);
});

test("failed adopt-history commit leaves the dialog retryable without optimistic cache updates", () => {
  const mutation = createCommitCallbacks();
  mutation.onMutate();
  mutation.onError(new Error("synthetic commit failure"));

  assert.deepEqual(mutation.events.errors, ["", "采用新的历史失败，请重试。"]);
  assert.deepEqual(mutation.events.confirmations, [], "failure must not close the confirmation dialog");
  assert.deepEqual(mutation.events.invalidations, [], "failure must not pretend local replay data changed");
  assert.doesNotMatch(commitCallbacks.onError, /setConfirm\(false\)|invalidateQueries|setQueryData/);
  assert.doesNotMatch(commitCallbacks.onMutate, /setConfirm\(false\)|invalidateQueries|setQueryData/);
  assert.match(commitConfirmationDialog.getText(sourceFile), /commitError && <p className="field-error" role="alert">\{commitError\}<\/p>/);
  assert.match(commitConfirmationDialog.getText(sourceFile), /disabled=\{commit\.isPending\}>\{commit\.isPending \? "正在采用…" : "确认采用"\}/,
    "the confirm action should become available again after the failed request settles");
});

test("successful adopt-history commit closes the dialog and invalidates the current replay session", () => {
  const mutation = createCommitCallbacks();
  mutation.onSuccess();

  assert.deepEqual(mutation.events.confirmations, [false]);
  assert.deepEqual(mutation.events.invalidations.map((value) => JSON.parse(JSON.stringify(value))), [
    { queryKey: JSON.parse(JSON.stringify(keyExports.key({ id: "synthetic-project", sessionId: "synthetic-session" }))) },
  ]);
  assert.deepEqual(mutation.events.errors, []);
});

test("a completed replay explains its terminal state and hides the next-step action", () => {
  const page = createReplayPage("COMPLETED", 1);

  assert.match(renderedText(page), /历史重演已完成。/);
  const returnLink = renderedLinks(page).find((link) => renderedText(link).includes("返回历史改写列表"));
  assert.ok(returnLink, "a completed replay should offer an accessible link back to the retcon list");
  assert.equal(returnLink.props.href, "/projects/synthetic-project/retcon");
  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), false);
  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("采用新的历史")), false,
    "a completed session must not imply a second adoption action");
});

test("blocked and aborted replays offer a return link while a running replay does not", () => {
  const running = createReplayPage("RUNNING", 0);
  assert.equal(
    renderedLinks(running).some((link) => renderedText(link).includes("返回历史改写列表")),
    false,
    "a replay that can still advance should not show a terminal-state return link",
  );

  for (const status of ["BLOCKED", "ABORTED"]) {
    const page = createReplayPage(status, 1);
    const returnLink = renderedLinks(page).find((link) => renderedText(link).includes("返回历史改写列表"));
    assert.ok(returnLink, `${status} replay should offer a way back to the retcon list`);
    assert.equal(returnLink.props.href, "/projects/synthetic-project/retcon");
    assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), false);
  }
});

test("a ready running replay keeps its adopt action and no terminal return link", () => {
  const page = createReplayPage("RUNNING", 1);

  assert.equal(
    renderedLinks(page).some((link) => renderedText(link).includes("返回历史改写列表")),
    false,
  );
  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), false);
  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("采用新的历史")), true,
    "a fully processed running replay should preserve its existing author adoption action");
});

test("a blocked replay keeps its existing stopped-state explanation and hides the next-step action", () => {
  const page = createReplayPage("BLOCKED", 0);
  const text = renderedText(page);

  assert.match(text, /历史重演已停止/);
  assert.match(text, /需要人工检查/);
  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), false);
});

test("a running replay with remaining queue entries can still advance", () => {
  const page = createReplayPage("RUNNING", 0);

  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), true);
});

test("an aborted replay is terminal and does not offer another step", () => {
  const page = createReplayPage("ABORTED", 0);

  assert.equal(renderedButtons(page).some((button) => renderedText(button).includes("执行下一步")), false);
});
