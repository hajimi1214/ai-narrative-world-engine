const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "planning-dirty.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(code, { exports: helper });

test("planning snapshots detect changes and become clean when restored", () => {
  const state = { plan: { macro_plan: { goal: "追查风暴" } } };
  const saved = helper.planningEditorSnapshot("macro", state);
  assert.notEqual(helper.planningEditorSnapshot("macro", { plan: { macro_plan: { goal: "掩盖真相" } } }), saved);
  assert.equal(helper.planningEditorSnapshot("macro", state), saved);
});

test("snapshots follow only the active editor and preserve setup form and premise", () => {
  const setup = helper.planningEditorSnapshot("setup", { form: { inspiration: "风暴" }, premise: "城市警报" });
  assert.notEqual(helper.planningEditorSnapshot("setup", { form: { inspiration: "风暴" }, premise: "家庭秘密" }), setup);

  const volume = helper.planningEditorSnapshot("volume", { volume: { id: "v1", title: "旧港" }, chapter: { id: "c1", title: "初见" } });
  assert.equal(helper.planningEditorSnapshot("volume", { volume: { id: "v1", title: "旧港" }, chapter: { id: "c1", title: "改过的章节" } }), volume);
});
