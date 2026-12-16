const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "visual-experience.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "../../app/visual-refresh.css"), "utf8").replace(/\r\n/g, "\n");
const sourceFile = ts.createSourceFile("visual-experience.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const helperNames = ["readMotionPaused", "writeMotionPaused"];
const helperDeclarations = sourceFile.statements.filter((statement) =>
  ts.isFunctionDeclaration(statement) && helperNames.includes(statement.name?.text || ""),
);
assert.equal(helperDeclarations.length, helperNames.length, "motion preference storage helpers should remain testable");
const helperCompiled = ts.transpileModule(
  `${helperDeclarations.map((declaration) => declaration.getText(sourceFile)).join("\n")}\nexports.readMotionPaused = readMotionPaused; exports.writeMotionPaused = writeMotionPaused;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function loadHelpers(windowObject = {}) {
  const helpers = {};
  vm.runInNewContext(helperCompiled, { exports: helpers, window: windowObject });
  return helpers;
}

function compileExpression(expression) {
  return ts.transpileModule(`exports.run = ${expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const component = sourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "VisualExperience",
);
assert.ok(component, "the motion control component should remain available");

const effects = [];
const clickHandlers = [];
const collectComponentCallbacks = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[0] && ts.isArrowFunction(node.arguments[0])) {
    effects.push(node.arguments[0]);
  }
  if (ts.isJsxAttribute(node) && node.name.text === "onClick" && node.initializer && ts.isJsxExpression(node.initializer)
    && node.initializer.expression && ts.isArrowFunction(node.initializer.expression)) {
    clickHandlers.push(node.initializer.expression);
  }
  ts.forEachChild(node, collectComponentCallbacks);
};
collectComponentCallbacks(component);
assert.equal(effects.length, 2, "motion initialization and document synchronization effects should remain separate");
assert.equal(clickHandlers.length, 1, "the pause button should expose one toggle handler");

test("tablet motion control moves clear of form controls and hides while editing", () => {
  assert.ok(styles.includes("@media(min-width:561px) and (max-width:900px){\n  .motion-control{right:13px;bottom:12px}\n  body:has(#offline-note-body) .motion-control{position:absolute;top:112px;bottom:auto}\n}"));
  assert.ok(styles.includes("@media(max-width:900px){body:has(input:focus,textarea:focus,select:focus) .motion-control{visibility:hidden;opacity:0;pointer-events:none}}"));
});

test("motion preference reads fall back when localStorage access or getItem fails", () => {
  const throwingStorage = { getItem() { throw new Error("storage denied"); } };
  assert.equal(loadHelpers().readMotionPaused({ getItem: () => "true" }), true);
  assert.equal(loadHelpers().readMotionPaused({ getItem: () => null }), false);
  assert.equal(loadHelpers().readMotionPaused(throwingStorage), false);

  const deniedWindow = {};
  Object.defineProperty(deniedWindow, "localStorage", { get() { throw new Error("storage denied"); } });
  assert.equal(loadHelpers(deniedWindow).readMotionPaused(), false);
});

test("failed preference storage does not stop system reduced-motion initialization", () => {
  const events = [];
  const updates = [];
  const media = {
    matches: true,
    addEventListener(type, callback) { events.push(["listen", type, callback]); },
    removeEventListener(type, callback) { events.push(["remove", type, callback]); },
  };
  const windowObject = {
    matchMedia(query) {
      events.push(["matchMedia", query]);
      return media;
    },
  };
  Object.defineProperty(windowObject, "localStorage", { get() { throw new Error("storage denied"); } });
  const runtime = {};
  const compiled = ts.transpileModule(`exports.initialize = ${effects[0].getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports: runtime,
    window: windowObject,
    readMotionPaused: loadHelpers(windowObject).readMotionPaused,
    setPaused(value) { updates.push(["paused", value]); },
    setReduced(value) { updates.push(["reduced", value]); },
  });

  const cleanup = runtime.initialize();
  assert.deepEqual(updates, [["paused", false], ["reduced", true]]);
  assert.equal(events[0][0], "matchMedia", "system preference must still be queried after safe local preference reading");
  assert.equal(events[0][1], "(prefers-reduced-motion: reduce)");
  assert.equal(events[1][0], "listen", "the system preference change listener should be installed");
  media.matches = false;
  events[1][2]();
  assert.deepEqual(updates.at(-1), ["reduced", false]);
  cleanup();
  assert.equal(events.at(-1)[0], "remove", "unmount should remove the system preference listener");
});

test("motion preference writes tolerate storage failures and toggle state first", () => {
  const events = [];
  const windowObject = {};
  Object.defineProperty(windowObject, "localStorage", {
    get() {
      events.push("storage-access");
      return { setItem() { events.push("storage-write"); throw new Error("storage denied"); } };
    },
  });
  const helpers = loadHelpers(windowObject);
  assert.doesNotThrow(() => helpers.writeMotionPaused(true, { setItem() { throw new Error("storage denied"); } }));
  assert.doesNotThrow(() => helpers.writeMotionPaused(false));
  events.length = 0;

  const runtime = {};
  vm.runInNewContext(compileExpression(clickHandlers[0]), {
    exports: runtime,
    paused: false,
    setPaused(value) { events.push(`state:${value}`); },
    writeMotionPaused: helpers.writeMotionPaused,
  });
  assert.doesNotThrow(() => runtime.run());
  assert.deepEqual(events, ["state:true", "storage-access", "storage-write"]);
  assert.match(clickHandlers[0].getText(sourceFile), /setPaused\(next\);\s*writeMotionPaused\(next\)/);
});
