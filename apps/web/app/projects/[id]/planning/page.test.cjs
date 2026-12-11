const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

let loadInitializer;
const findLoad = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "load") {
    loadInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findLoad);
};
findLoad(sourceFile);
assert.ok(loadInitializer, "planning data should be loaded through a testable load handler");
const currentLoadGuard = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentPlanningLoad");
assert.ok(currentLoadGuard, "planning load freshness should use a testable project-and-request guard");
const guardExports = {};
const guardCompiled = ts.transpileModule(`${currentLoadGuard.getText(sourceFile)}\nexports.isCurrentPlanningLoad = isCurrentPlanningLoad;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(guardCompiled, { exports: guardExports });

function planningStateHelper(name) {
  let found;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found?.initializer, `${name} should remain testable`);
  return found;
}

const stateTextDeclaration = planningStateHelper("stateText");
const parseStateDeclaration = planningStateHelper("parseState");
const compiledStateHelpers = ts.transpileModule(
  `${stateTextDeclaration.getText(sourceFile)}\n${parseStateDeclaration.getText(sourceFile)}\nexports.stateText = stateText; exports.parseState = parseState;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const stateHelpers = {};
vm.runInNewContext(compiledStateHelpers, { exports: stateHelpers, Object, JSON, String });

function planningSearchFunction(name) {
  const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(declaration, `${name} should remain available for focused search tests`);
  return declaration.getText(sourceFile);
}

const compiledPlanningSearch = ts.transpileModule(
  `${planningSearchFunction("normalizePlanningSearch")}\n${planningSearchFunction("chapterMatchesPlanningNavigation")}\n${planningSearchFunction("filterPlanningNavigation")}\nexports.chapterMatchesPlanningNavigation = chapterMatchesPlanningNavigation; exports.filterPlanningNavigation = filterPlanningNavigation;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const planningSearchHelpers = {};
vm.runInNewContext(compiledPlanningSearch, { exports: planningSearchHelpers, String });

test("planning state text round-trips numeric, boolean, and nested JSON values without changing types", () => {
  const state = { count: 3, zero: 0, enabled: false, empty: null, nested: { pressure: 1.25 }, route: ["堤岸", { open: true }] };
  const parsed = stateHelpers.parseState(stateHelpers.stateText(state));

  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), state);
});

test("planning state parser preserves text and JSON-looking strings", () => {
  const state = {
    plain: "沿东侧堤岸继续调查",
    looksBoolean: "false",
    looksNumeric: "003",
    looksObject: "{not-json}",
  };
  const parsed = stateHelpers.parseState(stateHelpers.stateText(state));

  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), state);
});

test("planning state parser splits only at the first equals sign", () => {
  const parsed = stateHelpers.parseState("formula=level=high\nequation=tide=storm+1");

  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), { formula: "level=high", equation: "tide=storm+1" });
});

test("planning state parser keeps bare unquoted text as a string and ignores blank keys", () => {
  const parsed = stateHelpers.parseState("plain=沿东侧堤岸继续调查\n=3\n count = 0");

  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), { plain: "沿东侧堤岸继续调查", count: 0 });
});

test("planning state editor labels explain JSON value syntax", () => {
  assert.match(source, /起点状态[^\"]*JSON/);
  assert.match(source, /终点状态[^\"]*JSON/);
});

test("planning navigation search matches chapter number, title, summary, and objective", () => {
  const chapter = {
    number: 12,
    title: "Storm Warning",
    summary: "潮汐警报互相矛盾",
    objective: "找出旧防波堤的记录来源",
    conflict: "",
  };

  for (const query of ["12", "第 12 章", "storm warn", "潮汐 警报", "旧防波堤"]) {
    assert.equal(planningSearchHelpers.chapterMatchesPlanningNavigation(chapter, query), true, `query ${query} should match the chapter`);
  }
  assert.equal(planningSearchHelpers.chapterMatchesPlanningNavigation(chapter, "not present"), false);
  assert.equal(planningSearchHelpers.chapterMatchesPlanningNavigation(chapter, "   "), true, "empty search keeps every chapter");
});

test("planning navigation search retains matching volume and story-arc ancestors", () => {
  const volumes = [
    { id: "volume-1", number: 1, title: "第一卷" },
    { id: "volume-2", number: 2, title: "第二卷" },
  ];
  const arcs = [
    { id: "arc-11", number: 11, volume_number: 1, title: "第一弧" },
    { id: "arc-12", number: 12, volume_number: 1, title: "第二弧" },
    { id: "arc-21", number: 21, volume_number: 2, title: "第三弧" },
  ];
  const chapters = [
    { id: "chapter-1", number: 1, volume_number: 1, arc_number: 11, title: "开篇", summary: "风暴将至", objective: "建立调查", conflict: "" },
    { id: "chapter-2", number: 2, volume_number: 1, arc_number: 12, title: "Storm Warning", summary: "警报矛盾", objective: "调查旧堤记录", conflict: "" },
    { id: "chapter-3", number: 3, volume_number: 2, arc_number: 21, title: "回声", summary: "发现真相", objective: "完成选择", conflict: "" },
  ];

  const result = planningSearchHelpers.filterPlanningNavigation(chapters, volumes, arcs, "STORM");
  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map((chapter) => chapter.id))), ["chapter-2"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.volumes.map((volume) => volume.id))), ["volume-1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.arcs.map((arc) => arc.id))), ["arc-12"]);
  assert.equal(result.hasMatches, true);
});

test("planning navigation search by volume title reveals every chapter in that volume", () => {
  const volumes = [
    { id: "volume-1", number: 1, title: "潮汐之城" },
    { id: "volume-2", number: 2, title: "远海回声" },
  ];
  const arcs = [
    { id: "arc-11", number: 11, volume_number: 1, title: "警报" },
    { id: "arc-12", number: 12, volume_number: 1, title: "旧港" },
    { id: "arc-21", number: 21, volume_number: 2, title: "风暴" },
  ];
  const chapters = [
    { id: "chapter-1", number: 1, volume_number: 1, arc_number: 11, title: "三次警报", summary: "", objective: "", conflict: "" },
    { id: "chapter-2", number: 2, volume_number: 1, arc_number: 12, title: "旧港记录", summary: "", objective: "", conflict: "" },
    { id: "chapter-3", number: 3, volume_number: 2, arc_number: 21, title: "远海观测", summary: "", objective: "", conflict: "" },
  ];

  const result = planningSearchHelpers.filterPlanningNavigation(chapters, volumes, arcs, "潮汐之城");

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map((chapter) => chapter.id))), ["chapter-1", "chapter-2"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.volumes.map((volume) => volume.id))), ["volume-1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.arcs.map((arc) => arc.id))), ["arc-11", "arc-12"]);
  assert.equal(result.hasMatches, true);
});

test("planning navigation search by story-arc title reveals every chapter in that arc", () => {
  const volumes = [
    { id: "volume-1", number: 1, title: "潮汐之城" },
    { id: "volume-2", number: 2, title: "远海回声" },
  ];
  const arcs = [
    { id: "arc-11", number: 11, volume_number: 1, title: "警报背后的旧记录" },
    { id: "arc-12", number: 12, volume_number: 1, title: "旧港追查" },
    { id: "arc-21", number: 11, volume_number: 2, title: "另一座城市" },
  ];
  const chapters = [
    { id: "chapter-1", number: 1, volume_number: 1, arc_number: 11, title: "第一次警报", summary: "", objective: "", conflict: "" },
    { id: "chapter-2", number: 2, volume_number: 1, arc_number: 11, title: "档案馆", summary: "", objective: "", conflict: "" },
    { id: "chapter-3", number: 3, volume_number: 1, arc_number: 12, title: "另一条线索", summary: "", objective: "", conflict: "" },
    { id: "chapter-4", number: 4, volume_number: 2, arc_number: 11, title: "异城回声", summary: "", objective: "", conflict: "" },
  ];

  const result = planningSearchHelpers.filterPlanningNavigation(chapters, volumes, arcs, "旧记录");

  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters.map((chapter) => chapter.id))), ["chapter-1", "chapter-2"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.volumes.map((volume) => volume.id))), ["volume-1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.arcs.map((arc) => arc.id))), ["arc-11"]);
  assert.equal(result.hasMatches, true);
});

test("empty and unmatched planning searches preserve complete or empty navigation data", () => {
  const volumes = [{ id: "volume-1", number: 1, title: "第一卷" }];
  const arcs = [{ id: "arc-11", number: 11, volume_number: 1, title: "第一弧" }];
  const chapters = [{ id: "chapter-1", number: 1, volume_number: 1, arc_number: 11, title: "开篇", summary: "风暴将至", objective: "建立调查", conflict: "" }];

  const emptySearch = planningSearchHelpers.filterPlanningNavigation(chapters, volumes, arcs, "   ");
  assert.deepEqual(JSON.parse(JSON.stringify(emptySearch)), {
    chapters,
    volumes,
    arcs,
    hasMatches: true,
  });
  const unmatchedSearch = planningSearchHelpers.filterPlanningNavigation(chapters, volumes, arcs, "不存在");
  assert.deepEqual(JSON.parse(JSON.stringify(unmatchedSearch)), {
    chapters: [],
    volumes: [],
    arcs: [],
    hasMatches: false,
  });
});

test("planning request guards reject older work after returning to the same project", () => {
  assert.equal(guardExports.isCurrentPlanningLoad(4, 4, "project-a", "project-a"), true);
  assert.equal(guardExports.isCurrentPlanningLoad(3, 4, "project-a", "project-a"), false, "an earlier A request stays stale after an A→B→A switch");
  assert.equal(guardExports.isCurrentPlanningLoad(4, 4, "project-a", "project-b"), false);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createPlanningLoader(options = {}) {
  const calls = { apiPaths: [], busy: [], discardChecks: [], errors: [], loadErrors: [], loadPending: [], plans: [], premises: [], forms: [], messages: [], views: [], saved: [] };
  const params = { id: "project-a" };
  const currentProjectId = { current: "project-a" };
  const planningLoadRequest = { current: 0 };
  const state = {
    form: options.form || { inspiration: "当前未保存灵感" },
    premise: options.premise || "当前未保存故事种子",
  };
  const requests = new Map();
  for (const projectId of ["project-a", "project-b"]) {
    requests.set(`${projectId}:plan`, deferred());
    requests.set(`${projectId}:project`, deferred());
  }
  const compiled = ts.transpileModule(`exports.load = ${loadInitializer.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    Promise,
    params,
    currentProjectId,
    planningLoadRequest,
    isCurrentPlanningLoad: guardExports.isCurrentPlanningLoad,
    allowDiscard() { calls.discardChecks.push(true); return options.allowDiscardResult ?? true; },
    setBusy(value) { calls.busy.push(value); },
    setError(value) { calls.errors.push(value); },
    setLoadError(value) { calls.loadErrors.push(value); },
    setLoadPending(value) { calls.loadPending.push(value); },
    setPlan(value) { calls.plans.push(value); },
    setPremise(value) { calls.premises.push(value); state.premise = value; },
    setForm(value) { calls.forms.push(value); state.form = value; },
    setChapter() {},
    setVolume() {},
    setArc() {},
    setView(value) { calls.views.push(value); },
    setMessage(value) { calls.messages.push(value); },
    savedMacroPlan: { current: {} },
    markSaved(value) { calls.saved.push(value); },
    planningEditorSnapshot(...values) { return JSON.stringify(values); },
    blank: { inspiration: "", genre: "" },
    api(path) {
      calls.apiPaths.push(path);
      const projectId = path.split("/")[2];
      return requests.get(`${projectId}:${path.endsWith("/planning/plan") ? "plan" : "project"}`).promise;
    },
  });
  return { calls, load: exports.load, params, currentProjectId, planningLoadRequest, requests, state };
}

async function flushPromises() {
  await new Promise((resolve) => setImmediate(resolve));
}

function planningLoadRetryExpression() {
  let retryExpression;
  const visit = (node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
      && node.tagName.getText(sourceFile) === "ErrorState") {
      const retry = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute)
        && attribute.name.getText(sourceFile) === "retry");
      const expression = retry?.initializer && ts.isJsxExpression(retry.initializer) ? retry.initializer.expression : undefined;
      if (expression?.getText(sourceFile).includes("load")) retryExpression = expression.getText(sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(retryExpression, "a planning read error should expose an ErrorState retry wired to load");
  return retryExpression;
}

function invokePlanningLoadRetry(load) {
  const compiled = ts.transpileModule(`exports.retry = ${planningLoadRetryExpression()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {};
  vm.runInNewContext(compiled, { exports: runtime, load });
  return runtime.retry();
}

function resetProjectALoadRequests(harness) {
  harness.requests.set("project-a:plan", deferred());
  harness.requests.set("project-a:project", deferred());
}

async function failInitialPlanningLoad(harness) {
  harness.load(false);
  harness.requests.get("project-a:plan").reject(new Error("规划读取失败"));
  await flushPromises();
}

test("planning read failure retry calls load, shows loading, and restores the latest plan", async () => {
  const harness = createPlanningLoader();
  await failInitialPlanningLoad(harness);
  assert.match(harness.calls.loadErrors.at(-1) || harness.calls.errors.at(-1), /规划读取失败|无法读取规划/);

  resetProjectALoadRequests(harness);
  invokePlanningLoadRetry(harness.load);

  assert.deepEqual(harness.calls.apiPaths.slice(-2), ["/projects/project-a/planning/plan", "/projects/project-a"]);
  assert.equal(harness.calls.busy.at(-1), true, "retry must expose the loading state while both reads are pending");

  const plan = { id: "plan-reloaded", status: "DRAFT", framing: { inspiration: "重读后的灵感" }, chapters: [], volumes: [], arcs: [] };
  harness.requests.get("project-a:plan").resolve(plan);
  harness.requests.get("project-a:project").resolve({});
  await flushPromises();

  assert.equal(harness.calls.plans.at(-1), plan, "successful retry should publish the latest plan response");
  assert.equal(harness.calls.forms.at(-1).inspiration, "重读后的灵感");
  assert.equal(harness.calls.busy.at(-1), false);
  assert.equal(harness.calls.loadErrors.at(-1), "", "successful retry clears the read error");
});

test("a failed planning read retry preserves the error and keeps a usable retry action", async () => {
  const harness = createPlanningLoader();
  await failInitialPlanningLoad(harness);
  resetProjectALoadRequests(harness);
  invokePlanningLoadRetry(harness.load);

  harness.requests.get("project-a:plan").resolve({ plan: null });
  harness.requests.get("project-a:project").reject(new Error("再次读取项目数据失败"));
  await flushPromises();

  assert.match(harness.calls.loadErrors.at(-1) || harness.calls.errors.at(-1), /再次读取项目数据失败|无法读取规划/);
  assert.equal(harness.calls.busy.at(-1), false, "failed retry exits loading state");
  assert.ok(planningLoadRetryExpression(), "the read error keeps an actionable load retry attached");
});

test("cancelling the read retry confirmation preserves unsaved planning input", () => {
  const harness = createPlanningLoader({ allowDiscardResult: false });
  const before = JSON.stringify(harness.state);

  invokePlanningLoadRetry(harness.load);

  assert.deepEqual(harness.calls.discardChecks, [true], "retry must reuse the existing unsaved-change confirmation");
  assert.deepEqual(harness.calls.apiPaths, [], "cancelling confirmation must not reload or overwrite the form");
  assert.deepEqual(harness.calls.busy, []);
  assert.equal(JSON.stringify(harness.state), before);
});

test("generation and save errors are not wired to planning data reload", () => {
  for (const name of ["generate", "saveMacro", "saveChapter", "saveNode"]) {
    const operation = planningFunction(name);
    const catchIndex = operation.indexOf("catch");
    assert.ok(catchIndex >= 0, `${name} should keep its operation error handler`);
    assert.doesNotMatch(operation.slice(catchIndex), /\bload\s*\(/, `${name} errors must not reload and overwrite current planning input`);
  }

  assert.match(planningLoadRetryExpression(), /load\s*\(/, "the read error retry should call the planning loader");
});

test("planning volume tree exposes expanded state and controls a stable subtree", () => {
  assert.equal(sourceFile.parseDiagnostics.length, 0, "planning page TSX should parse");
  assert.match(source, /const isOpen = Boolean\(normalizedNavigationSearch\) \|\| Boolean\(open\[item\.number\]\)/);
  assert.match(source, /const childrenId = `plan-volume-\$\{plan\.id\}-\$\{item\.number\}-children`/);
  assert.match(source, /aria-expanded=\{isOpen\} aria-controls=\{childrenId\}/);
  assert.match(source, /<div id=\{childrenId\} className="tree-children" style=\{\{ display: isOpen \? undefined : "none" \}\}/);
  assert.match(source, /if \(selectNode\("volume", item\) && !normalizedNavigationSearch\) setOpen\(\(current\) => \(\{ \.\.\.current, \[item\.number\]: !current\[item\.number\] \}\)\)/);
});

test("selected chapter task links to its workbench only in chapter view", () => {
  assert.match(source, /action=\{view === "chapter" && chapter \? <Link className="button secondary" href=\{`\/projects\/\$\{params\.id\}\/chapters\?chapter_number=\$\{chapter\.number\}`\}>打开章节工作台<\/Link> : undefined\}/);
});

test("locked chapter task fields are read-only", () => {
  assert.match(source, /disabled=\{busy \|\| \(view === "chapter" && Boolean\(chapter\?\.locked\)\)\}/);
  assert.match(source, /\{chapter\.locked && <StatusBadge value="已锁定，不能直接修改" \/>\}/);
});

test("a late successful load from the previous project cannot overwrite the current planning page", async () => {
  const harness = createPlanningLoader();
  harness.load(false);
  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.load(false);

  harness.requests.get("project-b:plan").resolve({ plan: null });
  harness.requests.get("project-b:project").resolve({ story_seed: "B 项目的合成故事种子" });
  await flushPromises();

  assert.deepEqual(harness.calls.premises, ["B 项目的合成故事种子"]);
  assert.equal(harness.calls.forms.length, 1);
  assert.equal(harness.calls.forms[0].inspiration, "B 项目的合成故事种子");
  assert.deepEqual(harness.calls.busy, [true, true, false]);
  assert.deepEqual(harness.calls.errors.filter(Boolean), [], "loading clears any prior operation error without surfacing a stale request error");
  const afterCurrentProjectLoad = JSON.stringify(harness.calls);

  harness.requests.get("project-a:plan").resolve({ plan: null });
  harness.requests.get("project-a:project").resolve({ story_seed: "A 项目的过期合成故事种子" });
  await flushPromises();

  assert.equal(JSON.stringify(harness.calls), afterCurrentProjectLoad, "stale success and finally must not write project state or busy state");
});

test("a late failed load from the previous project cannot surface an error or clear current loading", async () => {
  const harness = createPlanningLoader();
  harness.load(false);
  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.load(false);

  harness.requests.get("project-a:plan").reject(new Error("旧项目请求失败"));
  await flushPromises();

  assert.deepEqual(harness.calls.errors.filter(Boolean), [], "stale failure must not surface on the current project");
  assert.deepEqual(harness.calls.busy, [true, true], "stale finally must not clear the current project's loading state");

  harness.requests.get("project-b:plan").resolve({ plan: null });
  harness.requests.get("project-b:project").resolve({ story_seed: "B 项目的合成故事种子" });
  await flushPromises();
  harness.requests.get("project-a:project").resolve({ story_seed: "A 项目的过期合成故事种子" });
  await flushPromises();

  assert.deepEqual(harness.calls.premises, ["B 项目的合成故事种子"]);
  assert.deepEqual(harness.calls.busy, [true, true, false]);
  assert.deepEqual(harness.calls.errors.filter(Boolean), []);
});

function planningFunction(name) {
  let found;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found, `${name} should remain testable`);
  return found.getText(sourceFile);
}

function macroFieldDisabledExpression() {
  let disabledExpression;
  const visit = (node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
      && node.tagName.getText(sourceFile) === "textarea") {
      const value = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute)
        && attribute.name.getText(sourceFile) === "value");
      const valueExpression = value?.initializer && ts.isJsxExpression(value.initializer) ? value.initializer.expression : undefined;
      if (valueExpression?.getText(sourceFile) === 'plan.macro_plan?.[key] || ""') {
        const disabled = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute)
          && attribute.name.getText(sourceFile) === "disabled");
        disabledExpression = disabled?.initializer && ts.isJsxExpression(disabled.initializer) ? disabled.initializer.expression : undefined;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(disabledExpression, "every macro field should be rendered by a textarea with a testable disabled gate");
  return disabledExpression.getText(sourceFile);
}

const macroDisabledExpression = macroFieldDisabledExpression();
const macroFieldDisabledCompiled = ts.transpileModule(
  `exports.isDisabled = (busy, plan) => (${macroDisabledExpression});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const macroFieldDisabledHelper = {};
vm.runInNewContext(macroFieldDisabledCompiled, { exports: macroFieldDisabledHelper });

const macroFieldCount = (() => {
  const macroGroupsDeclaration = planningStateHelper("macroGroups");
  const groups = macroGroupsDeclaration.initializer;
  assert.ok(ts.isArrayLiteralExpression(groups), "the macro editor should keep an explicit list of field groups");
  return groups.elements.reduce((total, group) => {
    if (!ts.isObjectLiteralExpression(group)) return total;
    const fields = group.properties.find((property) => ts.isPropertyAssignment(property)
      && property.name.getText(sourceFile) === "fields")?.initializer;
    return total + (fields && ts.isArrayLiteralExpression(fields) ? fields.elements.length : 0);
  }, 0);
})();

const compiledMacroSave = ts.transpileModule(`exports.saveMacro = ${planningFunction("saveMacro")};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function createMacroSaveHarness(status) {
  const calls = { api: [], busy: [], errors: [], messages: [], saved: [] };
  const plan = { id: "plan-a", status, macro_plan: { core_conflict: "合成冲突" } };
  const exports = {};
  vm.runInNewContext(compiledMacroSave, {
    exports,
    params: { id: "project-a" },
    planningLoadRequest: { current: 0 },
    currentProjectId: { current: "project-a" },
    isCurrentPlanningLoad: guardExports.isCurrentPlanningLoad,
    plan,
    setBusy(value) { calls.busy.push(value); },
    setError(value) { calls.errors.push(value); },
    api(path, options) { calls.api.push({ path, options }); return Promise.resolve({}); },
    savedMacroPlan: { current: {} },
    markSaved(value) { calls.saved.push(value); },
    planningEditorSnapshot(...values) { return JSON.stringify(values); },
    setMessage(value) { calls.messages.push(value); },
    Promise,
    JSON,
  });
  return { calls, saveMacro: exports.saveMacro };
}

test("approved macro fields and save control stay read-only while editable plans remain enabled", () => {
  assert.ok(macroFieldCount > 0, "the macro editor should expose its grouped story fields");
  assert.match(macroDisabledExpression, /busy\s*\|\|\s*plan\.status === "APPROVED"/);
  assert.equal(macroFieldDisabledHelper.isDisabled(false, { status: "APPROVED" }), true);
  assert.equal(macroFieldDisabledHelper.isDisabled(false, { status: "DRAFT" }), false);
  assert.equal(macroFieldDisabledHelper.isDisabled(true, { status: "DRAFT" }), true);

  assert.match(source, /plan\.status === "APPROVED" && <p className="muted" role="note">此整本规划已审批，不能直接修改。<\/p>/);
  assert.match(source, /已审批的整本规划为只读。/);
  assert.match(source, /<button onClick=\{\(\) => void saveMacro\(\)\} disabled=\{busy \|\| plan\.status === "APPROVED"\}><Save size=\{15\} \/>保存整本规划<\/button>/);
});

test("APPROVED saveMacro sends no PATCH and a draft plan remains saveable", async () => {
  const approved = createMacroSaveHarness("APPROVED");
  await approved.saveMacro();
  assert.deepEqual(approved.calls.api, [], "the handler must not send a PATCH for an approved plan");
  assert.deepEqual(approved.calls.busy, [], "a blocked approved save must not enter pending state");

  const draft = createMacroSaveHarness("DRAFT");
  await draft.saveMacro();
  assert.equal(draft.calls.api.length, 1);
  assert.equal(draft.calls.api[0].path, "/projects/project-a/planning/plans/plan-a");
  assert.equal(draft.calls.api[0].options.method, "PATCH");
  assert.deepEqual(JSON.parse(draft.calls.api[0].options.body), { macro_plan: { core_conflict: "合成冲突" } });
});

const planExportSource = fs.readFileSync(path.join(__dirname, "../../../planning-export.ts"), "utf8");
const planExportHelpers = {};
vm.runInNewContext(ts.transpileModule(planExportSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, { exports: planExportHelpers, Date });
const compiledDownloadApprovedPlan = ts.transpileModule([
  planningFunction("safePlanningProjectId"),
  `exports.downloadApprovedPlan = ${planningFunction("downloadApprovedPlan")};`,
].join("\n"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const compiledDownloadApprovedPlanMarkdown = ts.transpileModule([
  planningFunction("safePlanningProjectId"),
  `exports.downloadApprovedPlanMarkdown = ${planningFunction("downloadApprovedPlanMarkdown")};`,
].join("\n"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

function createPlanDownloadHarness(projectId, plan) {
  const calls = { blobs: [], errors: [], messages: [], clicked: 0, appended: 0 };
  const anchor = {
    href: "",
    download: "",
    click() { calls.clicked += 1; },
    remove() {},
  };
  class TestBlob {
    constructor(parts, options) { this.parts = parts; this.type = options.type; calls.blobs.push(this); }
  }
  const exports = {};
  vm.runInNewContext(compiledDownloadApprovedPlan, {
    exports,
    params: { id: projectId },
    plan,
    Blob: TestBlob,
    URL: {
      createObjectURL() { return `blob:${calls.blobs.length}`; },
      revokeObjectURL() {},
    },
    document: {
      createElement(name) { assert.equal(name, "a"); return anchor; },
      body: { appendChild() { calls.appended += 1; } },
    },
    setTimeout() {},
    buildApprovedPlanExport: planExportHelpers.buildApprovedPlanExport,
    setError(value) { calls.errors.push(value); },
    setMessage(value) { calls.messages.push(value); },
    JSON,
    Date,
  });
  return { calls, anchor, download: exports.downloadApprovedPlan };
}

function downloadedPlanPayload(harness) {
  assert.equal(harness.calls.blobs.length, 1);
  return JSON.parse(harness.calls.blobs[0].parts[0]);
}

function createPlanMarkdownDownloadHarness(projectId, plan) {
  const calls = { blobs: [], errors: [], messages: [], clicked: 0, appended: 0, api: [] };
  const anchor = { href: "", download: "", click() { calls.clicked += 1; }, remove() {} };
  class TestBlob {
    constructor(parts, options) { this.parts = parts; this.type = options.type; calls.blobs.push(this); }
  }
  const exports = {};
  vm.runInNewContext(compiledDownloadApprovedPlanMarkdown, {
    exports,
    params: { id: projectId },
    plan,
    Blob: TestBlob,
    URL: { createObjectURL() { return `blob:${calls.blobs.length}`; }, revokeObjectURL() {} },
    document: {
      createElement(name) { assert.equal(name, "a"); return anchor; },
      body: { appendChild() { calls.appended += 1; } },
    },
    setTimeout() {},
    buildApprovedPlanMarkdown: planExportHelpers.buildApprovedPlanMarkdown,
    setError(value) { calls.errors.push(value); },
    setMessage(value) { calls.messages.push(value); },
    api(...args) { calls.api.push(args); throw new Error("Markdown export must stay local"); },
  });
  return { calls, anchor, download: exports.downloadApprovedPlanMarkdown };
}

test("approved plan downloads include a safe project id so same-version projects remain distinguishable", () => {
  const plan = { id: "plan-1", version: 4, status: "APPROVED", macro_plan: { logline: "沿海城的合成规划" } };
  const first = createPlanDownloadHarness("tidal-echo", plan);
  const second = createPlanDownloadHarness("glass-harbor", plan);

  first.download();
  second.download();

  assert.equal(first.anchor.download, "approved-story-plan-tidal-echo-v4.json");
  assert.equal(second.anchor.download, "approved-story-plan-glass-harbor-v4.json");
  assert.notEqual(first.anchor.download, second.anchor.download);
  for (const [harness, projectId] of [[first, "tidal-echo"], [second, "glass-harbor"]]) {
    const payload = downloadedPlanPayload(harness);
    assert.equal(payload.schema_version, "approved-story-plan.v1");
    assert.equal(payload.project_id, projectId);
    assert.deepEqual(payload.plan, plan);
    assert.equal(harness.calls.blobs[0].type, "application/json;charset=utf-8");
  }
});

test("approved plan filenames strip path and unsafe project id characters and fall back for an empty safe id", () => {
  const plan = { id: "plan-2", version: 7, status: "APPROVED" };
  const pathLike = createPlanDownloadHarness("../books/潮汐?", plan);
  const noSafeCharacters = createPlanDownloadHarness("../潮汐/..", plan);

  pathLike.download();
  noSafeCharacters.download();

  assert.equal(pathLike.anchor.download, "approved-story-plan-books-v7.json");
  assert.doesNotMatch(pathLike.anchor.download, /[\\/]/);
  assert.equal(noSafeCharacters.anchor.download, "approved-story-plan-project-v7.json");
  assert.doesNotMatch(noSafeCharacters.anchor.download, /\.\./);
});

test("unapproved plan export keeps the approval gate and does not create a download", () => {
  const harness = createPlanDownloadHarness("tidal-echo", { id: "plan-3", version: 2, status: "DRAFT" });

  harness.download();

  assert.deepEqual(harness.calls.errors, ["", "仅已审批的全书规划可以导出。"]);
  assert.deepEqual(harness.calls.messages, [""]);
  assert.equal(harness.calls.blobs.length, 0);
  assert.equal(harness.calls.appended, 0);
  assert.equal(harness.calls.clicked, 0);
});

test("approved Markdown export downloads the current plan locally without mutating it", () => {
  const plan = {
    id: "plan-markdown", version: 5, status: "APPROVED", premise: "合成故事种子",
    framing: { target_chapters: 12 }, macro_plan: { logline: "合成整本方向" },
    volumes: [{ id: "volume-1", number: 1, title: "合成卷" }],
    arcs: [{ id: "arc-1", number: 1, volume_number: 1, title: "合成弧" }],
    chapters: [{ id: "chapter-1", number: 1, volume_number: 1, arc_number: 1, title: "合成任务" }],
  };
  const before = JSON.stringify(plan);
  Object.freeze(plan.volumes[0]); Object.freeze(plan.volumes);
  Object.freeze(plan.arcs[0]); Object.freeze(plan.arcs);
  Object.freeze(plan.chapters[0]); Object.freeze(plan.chapters);
  Object.freeze(plan);
  const harness = createPlanMarkdownDownloadHarness("tidal-echo", plan);

  harness.download();

  assert.equal(harness.calls.blobs.length, 1);
  assert.equal(harness.calls.blobs[0].type, "text/markdown;charset=utf-8");
  assert.match(harness.calls.blobs[0].parts[0], /合成故事种子/);
  assert.match(harness.calls.blobs[0].parts[0], /合成卷/);
  assert.match(harness.calls.blobs[0].parts[0], /合成弧/);
  assert.match(harness.calls.blobs[0].parts[0], /合成任务/);
  assert.equal(harness.anchor.download, "approved-story-plan-tidal-echo-v5.md");
  assert.equal(harness.calls.appended, 1);
  assert.equal(harness.calls.clicked, 1);
  assert.deepEqual(harness.calls.api, [], "the export must not make an additional request");
  assert.equal(JSON.stringify(plan), before, "the local export must not modify the loaded plan");
  assert.match(source, /plan\.status === "APPROVED" && <button className="secondary" onClick=\{downloadApprovedPlanMarkdown\} disabled=\{busy\}><FileText size=\{15\} \/>导出规划 Markdown<\/button>/);
});

test("draft planning has no Markdown export control and the handler refuses unapproved plans", () => {
  const harness = createPlanMarkdownDownloadHarness("tidal-echo", { id: "plan-draft", version: 2, status: "DRAFT" });

  harness.download();

  assert.match(source, /plan\.status === "APPROVED" && <button[^>]*downloadApprovedPlanMarkdown/);
  assert.doesNotMatch(source, /plan\.status !== "APPROVED" && <button[^>]*导出规划 Markdown/);
  assert.deepEqual(harness.calls.errors, ["", "仅已审批的全书规划可以导出。"]);
  assert.equal(harness.calls.blobs.length, 0);
  assert.equal(harness.calls.appended, 0);
  assert.equal(harness.calls.clicked, 0);
  assert.deepEqual(harness.calls.api, []);
});

test("planning mutations capture project request ownership before updating page state", () => {
  for (const name of ["generate", "saveMacro", "saveChapter", "saveNode", "regenerate", "approve"]) {
    const operation = planningFunction(name);
    assert.match(operation, /const projectId = params\.id/);
    assert.match(operation, /const requestId = \+\+planningLoadRequest\.current/);
    assert.match(operation, /isCurrentPlanningLoad\(requestId, planningLoadRequest\.current, projectId, currentProjectId\.current\)/);
    assert.match(operation, /if \(!isCurrentRequest\(\)\) return/);
    assert.match(operation, /catch \(reason\)\s*\{\s*if \(isCurrentRequest\(\)\)/);
    assert.match(operation, /finally\s*\{\s*if \(isCurrentRequest\(\)\) setBusy\(false\)/);
  }
});

function createChapterSaveHarness() {
  const calls = { busy: [], errors: [], chapters: [], plans: [], saved: [], messages: [], paths: [] };
  const request = deferred();
  const params = { id: "project-a" };
  const plan = { id: "plan-a", chapters: [{ id: "chapter-a", number: 1 }] };
  const chapter = { id: "chapter-a", number: 1, locked: false };
  const planningLoadRequest = { current: 0 };
  const currentProjectId = { current: "project-a" };
  const compiled = ts.transpileModule(`exports.saveChapter = ${planningFunction("saveChapter")};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const operationExports = {};
  vm.runInNewContext(compiled, {
    exports: operationExports,
    params,
    plan,
    chapter,
    planningLoadRequest,
    currentProjectId,
    isCurrentPlanningLoad: guardExports.isCurrentPlanningLoad,
    setBusy(value) { calls.busy.push(value); },
    setError(value) { calls.errors.push(value); },
    setChapter(value) { calls.chapters.push(value); },
    setPlan(value) { calls.plans.push(value); },
    markSaved(value) { calls.saved.push(value); },
    setMessage(value) { calls.messages.push(value); },
    planningEditorSnapshot(...values) { return JSON.stringify(values); },
    api(path) { calls.paths.push(path); return request.promise; },
  });
  return { calls, saveChapter: operationExports.saveChapter, planningLoadRequest, currentProjectId, request };
}

test("a late chapter save from project A cannot overwrite A after switching A→B→A", async () => {
  const harness = createChapterSaveHarness();
  const saving = harness.saveChapter(false);
  assert.deepEqual(harness.calls.paths, ["/projects/project-a/planning/plans/plan-a/chapters/chapter-a"]);

  harness.currentProjectId.current = "project-b";
  harness.planningLoadRequest.current += 1;
  harness.currentProjectId.current = "project-a";
  harness.planningLoadRequest.current += 1;
  harness.request.resolve({ id: "chapter-a", number: 1, locked: false, summary: "late response" });
  await saving;

  assert.deepEqual(harness.calls.chapters, []);
  assert.deepEqual(harness.calls.plans, []);
  assert.deepEqual(harness.calls.saved, []);
  assert.deepEqual(harness.calls.messages, []);
  assert.deepEqual(harness.calls.errors, [""], "the request clears old feedback before it starts and must not publish stale errors afterward");
  assert.deepEqual(harness.calls.busy, [true], "a stale action must not clear the current project's busy state");
});

function planningAutosaveEffect() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && node.arguments[0]?.getText(sourceFile).includes("queueSetupDraftSave")) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect && ts.isArrowFunction(effect), "setup draft autosave should remain testable");
  return effect.getText(sourceFile);
}

function planningSnapshot(form, premise) {
  return JSON.stringify({ view: "setup", form, premise });
}

function createPlanningAutosaveHarness(form = { inspiration: "initial" }, premise = "initial premise") {
  const calls = { statuses: [], errors: [], saved: [] };
  const requests = [];
  const timers = [];
  const params = { id: "project-a" };
  const formRef = { current: form };
  const premiseRef = { current: premise };
  const savedSnapshot = { current: planningSnapshot(form, premise) };
  const runtime = {
    exports: {},
    params,
    form,
    premise,
    plan: null,
    busy: false,
    formRef,
    premiseRef,
    currentProjectId: { current: params.id },
    autosaveRevision: { current: 1 },
    autosavePendingSaves: { current: new Map() },
    autosaveNeedsReconcile: { current: new Set() },
    autosaveQueue: { current: Promise.resolve() },
    planRef: { current: null },
    savedSnapshot,
    Promise,
    Date,
    window: {
      setTimeout(callback) { timers.push(callback); return timers.length; },
      clearTimeout() {},
    },
    planningEditorSnapshot(_view, values) { return planningSnapshot(values.form, values.premise); },
    setDraftSaveStatus(value) { calls.statuses.push(value); },
    setDraftSaveError(value) { calls.errors.push(value); },
    markSaved(value) { calls.saved.push(value); savedSnapshot.current = value; },
    api(path, options) {
      const request = deferred();
      requests.push({ path, options, ...request });
      return request.promise;
    },
  };
  const compiled = ts.transpileModule(
    `const queueSetupDraftSave = ${planningFunction("queueSetupDraftSave")}; const retrySetupDraftSave = ${planningFunction("retrySetupDraftSave")}; exports.queueSetupDraftSave = queueSetupDraftSave; exports.retrySetupDraftSave = retrySetupDraftSave; exports.autosaveEffect = ${planningAutosaveEffect()};`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  vm.runInNewContext(compiled, runtime);
  runtime.queueSave = runtime.exports.queueSetupDraftSave;
  runtime.retrySave = runtime.exports.retrySetupDraftSave;
  runtime.queueSetupDraftSave = runtime.exports.queueSetupDraftSave;
  runtime.runAutosaveEffect = runtime.exports.autosaveEffect;
  return { calls, requests, runtime, savedSnapshot, timers };
}

async function flushPlanningAutosave() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("initial setup draft autosave reports saving then saved only after the PATCH succeeds", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "合成灵感" }, "合成故事种子");
  const { runtime, requests, calls } = harness;
  const form = runtime.formRef.current;
  const premise = runtime.premiseRef.current;
  runtime.queueSave("project-a", 1, planningSnapshot(form, premise), form, premise);
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "saving");
  assert.equal(requests[0].path, "/projects/project-a");
  requests[0].resolve({ autonomy_settings: { existing: true } });
  await flushPlanningAutosave();

  assert.equal(requests[1].options.method, "PATCH");
  assert.deepEqual(JSON.parse(requests[1].options.body).autonomy_settings.planning_draft.form, { inspiration: "合成灵感" });
  assert.equal(JSON.parse(requests[1].options.body).autonomy_settings.planning_draft.premise, "合成故事种子");
  requests[1].resolve({});
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "saved");
  assert.deepEqual(calls.saved, [planningSnapshot(form, premise)]);
});

test("project read failure exposes a safe local error and leaves the setup draft dirty", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "保留灵感" }, "保留种子");
  const { runtime, requests, calls, savedSnapshot } = harness;
  savedSnapshot.current = planningSnapshot({ inspiration: "之前保存的灵感" }, "之前保存的种子");
  const currentSnapshot = planningSnapshot(runtime.formRef.current, runtime.premiseRef.current);
  runtime.queueSave("project-a", 1, currentSnapshot, runtime.formRef.current, runtime.premiseRef.current);
  await flushPlanningAutosave();
  requests[0].reject(new Error("synthetic private provider detail"));
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "failed");
  assert.match(calls.errors.at(-1), /自动保存失败/);
  assert.doesNotMatch(calls.errors.at(-1), /synthetic private provider detail/);
  assert.deepEqual(calls.saved, []);
  assert.notEqual(currentSnapshot, savedSnapshot.current, "failed edits must remain dirty against the last saved snapshot");
  assert.deepEqual(runtime.formRef.current, { inspiration: "保留灵感" });
  assert.equal(runtime.premiseRef.current, "保留种子");
});

test("draft PATCH failure remains visible without replacing the current edit", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "当前灵感" }, "当前种子");
  const { runtime, requests, calls, savedSnapshot } = harness;
  savedSnapshot.current = planningSnapshot({ inspiration: "之前保存的灵感" }, "之前保存的种子");
  const currentSnapshot = planningSnapshot(runtime.formRef.current, runtime.premiseRef.current);
  runtime.queueSave("project-a", 1, currentSnapshot, runtime.formRef.current, runtime.premiseRef.current);
  await flushPlanningAutosave();
  requests[0].resolve({ autonomy_settings: {} });
  await flushPlanningAutosave();
  requests[1].reject(new Error("synthetic private database detail"));
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "failed");
  assert.match(calls.errors.at(-1), /自动保存失败/);
  assert.doesNotMatch(calls.errors.at(-1), /synthetic private database detail/);
  assert.deepEqual(calls.saved, []);
  assert.notEqual(currentSnapshot, savedSnapshot.current);
  assert.deepEqual(runtime.formRef.current, { inspiration: "当前灵感" });
  assert.equal(runtime.premiseRef.current, "当前种子");
});

test("retry writes the latest form and premise after an earlier autosave fails", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "旧灵感" }, "旧种子");
  const { runtime, requests, calls } = harness;
  const oldForm = runtime.formRef.current;
  runtime.queueSave("project-a", 1, planningSnapshot(oldForm, runtime.premiseRef.current), oldForm, runtime.premiseRef.current);
  await flushPlanningAutosave();
  requests[0].reject(new Error("temporary project read failure"));
  await flushPlanningAutosave();

  runtime.formRef.current = { inspiration: "最新灵感", genre: "合成题材" };
  runtime.premiseRef.current = "最新故事种子";
  runtime.retrySave();
  await flushPlanningAutosave();
  const retryRead = requests.at(-1);
  assert.equal(retryRead.path, "/projects/project-a");
  retryRead.resolve({ autonomy_settings: {} });
  await flushPlanningAutosave();
  const retryPatch = requests.at(-1);
  const savedDraft = JSON.parse(retryPatch.options.body).autonomy_settings.planning_draft;
  assert.deepEqual(JSON.parse(JSON.stringify(savedDraft.form)), { inspiration: "最新灵感", genre: "合成题材" });
  assert.equal(savedDraft.premise, "最新故事种子");
  retryPatch.resolve({});
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "saved");
  assert.equal(calls.errors.at(-1), "");
  assert.deepEqual(calls.saved, [planningSnapshot(runtime.formRef.current, runtime.premiseRef.current)]);
});

test("a successful stale save cannot mark edits made while its PATCH was pending as saved", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "旧灵感" }, "旧种子");
  const { runtime, requests, calls, savedSnapshot } = harness;
  const oldForm = runtime.formRef.current;
  const oldSnapshot = planningSnapshot(oldForm, runtime.premiseRef.current);
  runtime.queueSave("project-a", 1, oldSnapshot, oldForm, runtime.premiseRef.current);
  await flushPlanningAutosave();
  requests[0].resolve({ autonomy_settings: {} });
  await flushPlanningAutosave();

  runtime.formRef.current = { inspiration: "新灵感" };
  runtime.premiseRef.current = "新种子";
  runtime.autosaveRevision.current = 2;
  calls.statuses.push("waiting");
  requests[1].resolve({});
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "waiting");
  assert.deepEqual(calls.saved, []);
  assert.equal(savedSnapshot.current, oldSnapshot, "the old successful request must not advance the saved snapshot");
  assert.notEqual(planningSnapshot(runtime.formRef.current, runtime.premiseRef.current), savedSnapshot.current);
});

test("planning page renders automatic setup draft progress and retry feedback", () => {
  assert.match(source, /draftSaveStatus === "waiting"/);
  assert.match(source, /draftSaveStatus === "saving"/);
  assert.match(source, /初始设定草稿已保存/);
  assert.match(source, /draftSaveStatus === "failed"/);
  assert.match(source, /retrySetupDraftSave/);
  assert.match(source, /draftSaveError/);
  assert.match(source, /role="status"/);
});

test("a clean saved setup snapshot with no in-flight save does not schedule a PATCH", () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "已保存灵感" }, "已保存种子");
  harness.runtime.runAutosaveEffect();

  assert.equal(harness.timers.length, 0);
  assert.equal(harness.requests.length, 0);
});

test("reverting to the saved snapshot during an in-flight PATCH queues a compensating save", async () => {
  const harness = createPlanningAutosaveHarness({ inspiration: "已保存灵感" }, "已保存种子");
  const { runtime, timers, requests, calls } = harness;
  runtime.form = { inspiration: "临时编辑" };
  runtime.formRef.current = runtime.form;
  runtime.premise = "临时故事种子";
  runtime.premiseRef.current = runtime.premise;
  runtime.runAutosaveEffect();
  timers.shift()();
  await flushPlanningAutosave();
  requests[0].resolve({ autonomy_settings: {} });
  await flushPlanningAutosave();
  assert.equal(requests[1].options.method, "PATCH");

  runtime.form = { inspiration: "已保存灵感" };
  runtime.formRef.current = runtime.form;
  runtime.premise = "已保存种子";
  runtime.premiseRef.current = runtime.premise;
  runtime.runAutosaveEffect();
  timers.shift()();
  requests[1].resolve({});
  await flushPlanningAutosave();

  assert.equal(requests[2].path, "/projects/project-a", "the queued compensation should read the project after the old PATCH ends");
  requests[2].resolve({ autonomy_settings: {} });
  await flushPlanningAutosave();
  assert.equal(requests[3].options.method, "PATCH");
  const compensatedDraft = JSON.parse(requests[3].options.body).autonomy_settings.planning_draft;
  assert.deepEqual(JSON.parse(JSON.stringify(compensatedDraft.form)), { inspiration: "已保存灵感" });
  assert.equal(compensatedDraft.premise, "已保存种子");
  requests[3].resolve({});
  await flushPlanningAutosave();

  assert.equal(calls.statuses.at(-1), "saved");
  assert.deepEqual(calls.saved, [planningSnapshot(runtime.formRef.current, runtime.premiseRef.current)]);
});

function planningNavigationSource() {
  const navigationStart = source.indexOf('<SectionCard title="规划导航"');
  const editorStart = source.indexOf('<div className="planning-editor-stack">', navigationStart);
  assert.ok(navigationStart >= 0 && editorStart > navigationStart, "the plan tree should remain bounded separately from the editor");
  return source.slice(navigationStart, editorStart);
}

function planningNavigationSearchInput() {
  const navigationStart = source.indexOf('<SectionCard title="规划导航"');
  const editorStart = source.indexOf('<div className="planning-editor-stack">', navigationStart);
  let searchInput;
  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(sourceFile) === "input"
      && node.getText(sourceFile).includes('type="search"')
      && node.getStart(sourceFile) >= navigationStart && node.getEnd() <= editorStart) {
      searchInput = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(searchInput, "the planning navigation should expose its own search input");
  return searchInput;
}

test("navigation search matches chapter number and text metadata while retaining matching ancestors", () => {
  const navigation = planningNavigationSource();
  assert.match(navigation, /<input[^>]*type="search"/);
  for (const fieldName of ["number", "title", "summary", "objective"]) {
    assert.match(source, new RegExp(`chapter(?:Item|Record|Candidate)?\\.${fieldName}\\b`), `${fieldName} should be searchable`);
  }
  assert.match(navigation, /filteredNavigation\.volumes\.map/, "matching chapters should remain grouped by their volume");
  assert.match(navigation, /filteredNavigation\.arcs\.filter/, "matching chapters should retain their story-arc parent");
  assert.match(navigation, /chapterList\(/, "the tree should render matching chapters within their parent arc");
});

test("navigation search leaves chapter selection and editor state untouched", () => {
  const input = planningNavigationSearchInput();
  const onChange = input.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onChange");
  const expression = onChange?.initializer && ts.isJsxExpression(onChange.initializer) ? onChange.initializer.expression?.getText(sourceFile) : "";
  assert.match(expression, /set\w+\(event\.target\.value\)/, "typing should update only the navigation query");
  assert.doesNotMatch(expression, /setPlan|setChapter|setVolume|setArc|setView|selectNode|markSaved/);
  const navigation = planningNavigationSource();
  assert.match(navigation, /selectNode\("chapter", chapterItem\)/, "selecting a chapter should keep the existing editor selection flow");
  const snapshot = planningStateHelper("currentSnapshot").initializer.getText(sourceFile);
  assert.doesNotMatch(snapshot, /navigationSearch/, "navigation input must not enter the saved editor snapshot");
  assert.match(source, /const dirty = currentSnapshot !== savedSnapshot\.current/, "search must not change the editor save status");
  assert.match(source, /field\("本章摘要", chapter\.summary/);
  assert.match(source, /saveChapter\(false\)/, "the existing chapter editor save action should remain available");
});

test("searching keeps matching volume and story-arc rows expanded", () => {
  const navigation = planningNavigationSource();
  let isOpenInitializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "isOpen") {
      isOpenInitializer = node.initializer?.getText(sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.ok(isOpenInitializer, "each volume should expose its expanded state");
  assert.match(isOpenInitializer, /open\[item\.number\]/);
  assert.match(isOpenInitializer, /navigationSearch|normalizedNavigationSearch|filteredNavigation/, "a non-empty search should expand the matching parent rows");
  assert.match(navigation, /aria-expanded=\{isOpen\}/);
});

test("navigation search can clear unmatched queries and leaves the complete tree available when empty", () => {
  const navigation = planningNavigationSource();
  assert.match(navigation, /没有匹配/);
  const input = planningNavigationSearchInput();
  const onChange = input.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onChange");
  const expression = onChange?.initializer && ts.isJsxExpression(onChange.initializer) ? onChange.initializer.expression?.getText(sourceFile) : "";
  const setter = expression.match(/\b(set\w+)\(/)?.[1];
  assert.ok(setter, "the navigation search should have an isolated state setter");
  assert.match(navigation, new RegExp(`${setter}\\(\\s*""\\s*\\)`), "the clear control should reset only the navigation search");
  assert.match(navigation, /type="search"/);
  assert.match(navigation, /filteredNavigation\.volumes\.map\(/, "an empty query should restore all volume nodes");
  assert.match(navigation, /filteredNavigation\.arcs\.filter\(/, "an empty query should restore all story arcs");
  assert.match(source, /chapterList\(item\.number, arcItem\.number\)/, "an empty query should restore all planned chapter nodes");
});
