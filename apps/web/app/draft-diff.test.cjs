const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const source = fs.readFileSync(path.join(__dirname, "draft-diff.ts"), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const api = {};
vm.runInNewContext(code, { exports: api, Uint32Array, Math });
test("diff identifies preserved, removed and restored Chinese lines", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(api.compareDraftLines("开头\n旧句\n结尾", "开头\n新句\n结尾"))), [
    { kind: "same", text: "开头" }, { kind: "removed", text: "旧句" }, { kind: "added", text: "新句" }, { kind: "same", text: "结尾" },
  ]);
});
test("diff normalizes CRLF and keeps identical text unchanged", () => {
  assert.equal(api.compareDraftLines("甲\r\n乙\r\n", "甲\n乙\n").every((line) => line.kind === "same"), true);
});
test("large changed middles fall back to complete removed and added blocks", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(api.compareDraftLines("甲\n乙", "丙\n丁", 2))), [
    { kind: "removed", text: "甲\n乙" }, { kind: "added", text: "丙\n丁" },
  ]);
});
test("a local revision in a long chapter retains the changed sentence and both sides of context", () => {
  const oldLines = Array.from({ length: 460 }, (_, index) => `第 ${index + 1} 段原文`);
  const newLines = [...oldLines];
  newLines[230] = "第 231 段修订后的句子";
  assert.deepEqual(JSON.parse(JSON.stringify(api.compareDraftLines(oldLines.join("\n"), newLines.join("\n")))), [
    { kind: "same", text: oldLines.slice(0, 230).join("\n") },
    { kind: "removed", text: oldLines[230] },
    { kind: "added", text: newLines[230] },
    { kind: "same", text: oldLines.slice(231).join("\n") },
  ]);
});
test("identical long chapters remain unchanged after newline normalization", () => {
  const lines = Array.from({ length: 460 }, (_, index) => `第 ${index + 1} 段`);
  assert.deepEqual(JSON.parse(JSON.stringify(api.compareDraftLines(lines.join("\r\n"), lines.join("\n")))), [
    { kind: "same", text: lines.join("\n") },
  ]);
});
test("long-chapter insertions and deletions preserve empty lines and reconstruct both versions", () => {
  const oldLines = Array.from({ length: 460 }, (_, index) => `第 ${index + 1} 段`);
  for (const position of [0, 230, oldLines.length]) {
    const newLines = [...oldLines.slice(0, position), "", ...oldLines.slice(position)];
    for (const [before, after, changedKind] of [[oldLines, newLines, "added"], [newLines, oldLines, "removed"]]) {
      const changes = api.compareDraftLines(before.join("\n"), after.join("\n"));
      assert.deepEqual(Array.from(changes.filter((change) => change.kind !== "same"), (change) => ({ ...change })), [{ kind: changedKind, text: "" }]);
      assert.equal(changes.filter((change) => change.kind !== "added").map((change) => change.text).join("\n"), before.join("\n"));
      assert.equal(changes.filter((change) => change.kind !== "removed").map((change) => change.text).join("\n"), after.join("\n"));
    }
  }
});
test("a large rewritten middle retains the complete text and shared context", () => {
  const oldMiddle = Array.from({ length: 460 }, (_, index) => `旧段 ${index}`).join("\n");
  const newMiddle = Array.from({ length: 460 }, (_, index) => `新段 ${index}`).join("\n");
  const oldText = ["共同开头", oldMiddle, "共同结尾"].join("\n");
  const newText = ["共同开头", newMiddle, "共同结尾"].join("\n");
  assert.deepEqual(JSON.parse(JSON.stringify(api.compareDraftLines(oldText, newText))), [
    { kind: "same", text: "共同开头" },
    { kind: "removed", text: oldMiddle },
    { kind: "added", text: newMiddle },
    { kind: "same", text: "共同结尾" },
  ]);
});
test("fallback reconstructs Unicode and blank lines after CRLF normalization without allocating an LCS matrix", () => {
  const guardedApi = {};
  vm.runInNewContext(code, {
    exports: guardedApi,
    Uint32Array: class ThrowingUint32Array {
      constructor() { throw new Error("LCS matrix must not be allocated for fallback inputs"); }
    },
    Math,
  });
  const prefix = "序章🌊\n\n共同前缀第二行";
  const suffix = "共同后缀第一行\n\n尾声✨";
  const oldMiddle = ["旧段落甲", "", "旧段落乙🙂"];
  const newMiddle = ["新段落甲🌱", "", "新段落乙💡"];
  const oldText = `${prefix}\r\n${oldMiddle.join("\r\n")}\r\n${suffix}`;
  const newText = `${prefix}\n${newMiddle.join("\n")}\n${suffix}`;
  const changes = JSON.parse(JSON.stringify(guardedApi.compareDraftLines(oldText, newText, 1)));

  assert.deepEqual(changes, [
    { kind: "same", text: prefix },
    { kind: "removed", text: oldMiddle.join("\n") },
    { kind: "added", text: newMiddle.join("\n") },
    { kind: "same", text: suffix },
  ]);
  assert.equal(changes.filter((change) => change.kind !== "added").map((change) => change.text).join("\n"), oldText.replace(/\r\n?/g, "\n"));
  assert.equal(changes.filter((change) => change.kind !== "removed").map((change) => change.text).join("\n"), newText.replace(/\r\n?/g, "\n"));
});
