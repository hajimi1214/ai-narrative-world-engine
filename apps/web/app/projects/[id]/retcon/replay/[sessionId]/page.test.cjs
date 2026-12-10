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

let stepMutation;
let stepActionButton;
const visit = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "step") stepMutation = node.initializer;
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button" && node.getText(sourceFile).includes("step.mutate()")) stepActionButton = node;
  ts.forEachChild(node, visit);
};
visit(component);
assert.ok(stepMutation && ts.isCallExpression(stepMutation), "step mutation should be declared through useMutation");
assert.ok(stepActionButton, "the replay step action button should remain identifiable");
const mutationOptions = stepMutation.arguments[0];
assert.ok(mutationOptions && ts.isObjectLiteralExpression(mutationOptions), "step mutation callbacks should stay inspectable");
const callbacks = Object.fromEntries(mutationOptions.properties
  .filter((property) => ts.isPropertyAssignment(property) && ["onMutate", "onSuccess", "onError"].includes(property.name.getText(sourceFile)))
  .map((property) => [property.name.getText(sourceFile), property.initializer.getText(sourceFile)]));
assert.ok(callbacks.onMutate && callbacks.onSuccess && callbacks.onError, "step mutation should clear, report, and recover through lifecycle callbacks");
const callbackCode = ts.transpileModule(`exports.callbacks = { onMutate: ${callbacks.onMutate}, onSuccess: ${callbacks.onSuccess}, onError: ${callbacks.onError} };`, {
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
    params: { sessionId: "synthetic-session" },
  });
  return { events, ...exports.callbacks };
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
    { queryKey: ["replay-session", "synthetic-session"] },
  ]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors.at(-1)), "执行下一步");
});

test("an unusable error value falls back to safe retry guidance", () => {
  const mutation = createCallbacks();
  mutation.onError({ message: "" });

  assert.deepEqual(mutation.events.errors, ["执行下一步失败，请重试。"]);
  assert.equal(labelExports.label({ isPending: false }, mutation.events.errors[0]), "重试下一步");
});