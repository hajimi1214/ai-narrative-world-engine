const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const vm = require("node:vm");

const componentPath = path.join(__dirname, "offline-prose-search.tsx");
const componentSource = fs.readFileSync(componentPath, "utf8");
const componentFile = ts.createSourceFile(componentPath, componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pagePath = path.join(__dirname, "../../app/projects/[id]/chapters/page.tsx");
const pageSource = fs.readFileSync(pagePath, "utf8");

function findFunction(name) {
  let found;
  const visit = (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(componentFile);
  assert.ok(found, `expected ${name} declaration`);
  return found;
}

function compileHelper() {
  const source = findFunction("literalProseMatches").getText(componentFile);
  const compiled = ts.transpileModule(`${source}\nexports.literalProseMatches = literalProseMatches;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports });
  return exports.literalProseMatches;
}

const literalProseMatches = compileHelper();

function walk(tree, callback) {
  if (Array.isArray(tree)) {
    for (const child of tree) walk(child, callback);
    return;
  }
  if (!tree || typeof tree !== "object") return;
  callback(tree);
  walk(tree.children, callback);
}

function textOf(tree) {
  if (Array.isArray(tree)) return tree.map(textOf).join("");
  if (tree && typeof tree === "object") return textOf(tree.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}

function createComponentHarness(initialProps) {
  const renderFunction = (() => {
    const source = findFunction("OfflineProseSearch").getText(componentFile);
    const compiled = ts.transpileModule(`${source}\nexports.render = OfflineProseSearch;`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
    }).outputText;
    const exports = {};
    const hookState = [];
    let hookIndex = 0;
    const context = {
      exports,
      literalProseMatches,
      React: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) },
      useMemo: (callback) => callback(),
      useRef: (initial) => {
        const index = hookIndex++;
        if (!hookState[index]) hookState[index] = { current: initial };
        return hookState[index];
      },
      useState: (initial) => {
        const index = hookIndex++;
        if (!hookState[index]) hookState[index] = typeof initial === "function" ? initial() : initial;
        return [hookState[index], (value) => { hookState[index] = typeof value === "function" ? value(hookState[index]) : value; }];
      },
    };
    vm.runInNewContext(compiled, context);
    return { render: context.exports.render, hookState, resetHooks: () => { hookIndex = 0; } };
  })();
  const onChange = initialProps.onChange;
  let props = { ...initialProps };
  props.onChange = (nextText) => {
    onChange?.(nextText);
    props.text = nextText;
  };
  const textarea = {
    value: props.text,
    selection: null,
    scrollTop: 0,
    clientHeight: 120,
    focused: false,
    focus() { this.focused = true; focusTarget = this; },
    setSelectionRange(start, end) { this.selection = [start, end]; },
  };
  const search = {
    focused: false,
    focus() { this.focused = true; focusTarget = this; },
  };
  let focusTarget = null;
  const windowValue = { getComputedStyle: () => ({ lineHeight: "20px" }) };
  const documentValue = { getElementById: (id) => id === props.textareaId ? textarea : null };
  let tree;
  // Compile again with the DOM globals and stable hooks, keeping the state above.
  const runtime = (() => {
    const source = findFunction("OfflineProseSearch").getText(componentFile);
    const compiled = ts.transpileModule(`${source}\nexports.render = OfflineProseSearch;`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
    }).outputText;
    const exports = {};
    const hookState = [];
    let hookIndex = 0;
    const rerender = () => {
      hookIndex = 0;
      tree = exports.render(props);
      walk(tree, (node) => {
        if (node.props?.id === `${props.textareaId}-search`) node.props.ref.current = search;
      });
      textarea.value = props.text;
      return tree;
    };
    const rerenderAfterState = () => rerender();
    vm.runInNewContext(compiled, {
      exports,
      literalProseMatches,
      React: { createElement: (type, nodeProps, ...children) => ({ type, props: nodeProps || {}, children }) },
      useEffect: () => { hookIndex += 1; },
      useMemo: (callback) => { hookIndex += 1; return callback(); },
      useRef: (initial) => {
        const index = hookIndex++;
        if (!hookState[index]) hookState[index] = { current: initial };
        return hookState[index];
      },
      useState: (initial) => {
        const index = hookIndex++;
        if (!hookState[index]) hookState[index] = typeof initial === "function" ? initial() : initial;
        return [hookState[index], (value) => { hookState[index] = typeof value === "function" ? value(hookState[index]) : value; }];
      },
      document: documentValue,
      window: windowValue,
    });
    return { rerender, rerenderAfterState };
  })();
  runtime.rerender();
  function nodeById(id) {
    let found;
    walk(tree, (node) => { if (!found && node.props?.id === id) found = node; });
    assert.ok(found, `expected node ${id}`);
    return found;
  }
  function button(label) {
    let found;
    walk(tree, (node) => { if (!found && node.type === "button" && textOf(node).includes(label)) found = node; });
    assert.ok(found, `expected button ${label}`);
    return found;
  }
  function inputByLabel(label) {
    function search(node, labels = []) {
      if (Array.isArray(node)) {
        for (const child of node) { const result = search(child, labels); if (result) return result; }
        return null;
      }
      if (!node || typeof node !== "object") return null;
      const currentLabels = node.type === "label" ? [...labels, node] : labels;
      if (node.type === "input" && (node.props?.["aria-label"] === label || currentLabels.some((item) => textOf(item).includes(label)))) return node;
      return search(node.children, currentLabels);
    }
    const found = search(tree);
    assert.ok(found, `expected input with accessible label ${label}`);
    return found;
  }
  function hasButton(label) {
    let found = false;
    walk(tree, (node) => { if (node.type === "button" && textOf(node).includes(label)) found = true; });
    return found;
  }
  return {
    get tree() { return tree; },
    textarea,
    searchElement: search,
    search: () => nodeById(`${props.textareaId}-search`),
    button,
    hasButton,
    status: () => nodeById(`${props.textareaId}-search-status`),
    focus: () => focusTarget,
    rerender: (nextProps = {}) => { props = { ...props, ...nextProps }; runtime.rerender(); },
    dispatch(node, event) { node.props.onKeyDown?.(event); runtime.rerenderAfterState(); },
    changeSearch(value) { const node = nodeById(`${props.textareaId}-search`); node.props.onChange({ target: { value } }); runtime.rerenderAfterState(); },
    changeReplacement(value) { inputByLabel("替换为").props.onChange({ target: { value } }); runtime.rerenderAfterState(); },
    inputByLabel,
  };
}

function keyEvent(overrides = {}) {
  return {
    key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false,
    defaultPrevented: false, nativeEvent: { isComposing: false },
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
}

test("literal matching is exact, case-sensitive, non-overlapping, and UTF-16 indexed", () => {
  const matches = (text, query) => JSON.parse(JSON.stringify(literalProseMatches(text, query)));
  assert.deepEqual(matches("🌊潮🌊潮", "🌊潮"), [
    { start: 0, end: 3 }, { start: 3, end: 6 },
  ]);
  assert.deepEqual(matches("A.a A.a", "A.a"), [
    { start: 0, end: 3 }, { start: 4, end: 7 },
  ]);
  assert.deepEqual(matches("Aa aa", "aa"), [{ start: 3, end: 5 }]);
  assert.deepEqual(matches("aaaa", "aa"), [{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  assert.deepEqual(matches("任何内容", ""), []);
});

test("component wiring keeps the chapter offline editor isolated and keyed by project/chapter", () => {
  assert.match(pageSource, /<OfflineProseSearch\s+key=\{`\$\{params\.id\}:\$\{planChapter\.id\}`\}/);
  assert.match(pageSource, /<OfflineProseSearch[\s\S]*text=\{offlineContent\}[\s\S]*textareaId="offline-chapter-prose"/);
  assert.match(pageSource, /<textarea id="offline-chapter-prose"/);
  assert.match(componentSource, /setSelectionRange\(match\.start, match\.end\)/);
  assert.match(componentSource, /textarea\.value !== text/);
  assert.match(componentSource, /onClick=\{\(\) => navigate\(-1\)\}/);
  assert.match(componentSource, /onClick=\{\(\) => navigate\(1\)\}/);
  assert.doesNotMatch(componentSource, /localStorage|fetch\(|api\s*\(/);
});

test("keyboard navigation cycles, preserves search focus, handles Shift+Enter, and does not alter prose", () => {
  const harness = createComponentHarness({ text: "甲\n潮汐\n乙潮汐", textareaId: "offline-chapter-prose" });
  harness.changeSearch("潮汐");
  const original = harness.textarea.value;
  const first = keyEvent();
  harness.dispatch(harness.search(), first);
  assert.equal(first.defaultPrevented, true);
  assert.deepEqual(harness.textarea.selection, [2, 4]);
  assert.equal(harness.focus(), harness.searchElement, "keyboard navigation should return focus to search input");
  assert.equal(harness.textarea.value, original);
  const previous = keyEvent({ shiftKey: true });
  harness.dispatch(harness.search(), previous);
  assert.deepEqual(harness.textarea.selection, [6, 8], "Shift+Enter should navigate to the previous match");
  const repeated = keyEvent({ repeat: true });
  harness.dispatch(harness.search(), repeated);
  assert.equal(repeated.defaultPrevented, true);
  assert.deepEqual(harness.textarea.selection, [6, 8], "repeat must not navigate");
});

test("button navigation focuses the textarea, sets selection, and wraps to the next match", () => {
  const harness = createComponentHarness({ text: "甲\n潮汐\n乙潮汐", textareaId: "offline-chapter-prose" });
  harness.changeSearch("潮汐");
  harness.button("下一处").props.onClick();
  harness.rerender();
  assert.equal(harness.focus(), harness.textarea);
  assert.deepEqual(harness.textarea.selection, [2, 4]);
  assert.match(textOf(harness.status()), /1 \/ 2 处/);
  harness.button("下一处").props.onClick();
  harness.rerender();
  assert.deepEqual(harness.textarea.selection, [6, 8]);
  harness.button("下一处").props.onClick();
  harness.rerender();
  assert.deepEqual(harness.textarea.selection, [2, 4], "next should cycle back to the first match");
});

test("query/text changes reset the current match and disabled mode exposes no action", () => {
  const harness = createComponentHarness({ text: "潮汐潮汐", textareaId: "offline-chapter-prose" });
  harness.changeSearch("潮汐");
  harness.button("下一处").props.onClick();
  harness.rerender();
  assert.match(textOf(harness.status()), /1 \/ 2/);
  harness.changeSearch("潮");
  assert.match(textOf(harness.status()), /共 2 处，尚未定位/);
  harness.rerender({ text: "潮汐" });
  assert.match(textOf(harness.status()), /共 1 处，尚未定位/);
  harness.rerender({ disabled: true });
  assert.equal(harness.button("下一处").props.disabled, true);
  assert.equal(harness.search().props.disabled, true);
  const before = harness.textarea.selection;
  harness.button("下一处").props.onClick();
  harness.rerender();
  assert.deepEqual(harness.textarea.selection, before, "disabled navigation must not change selection");
});

test("replace current match updates once, and a second replacement replaces the one-shot undo snapshot", () => {
  const onChangeCalls = [];
  const harness = createComponentHarness({ text: "潮汐照亮海岸", textareaId: "offline-chapter-prose", onChange: (nextText) => onChangeCalls.push(nextText) });
  harness.changeSearch("照亮");
  harness.button("下一处").props.onClick();
  harness.rerender();
  harness.inputByLabel("替换为");
  harness.changeReplacement("映亮");
  harness.button("替换当前一处").props.onClick();
  assert.deepEqual(onChangeCalls, ["潮汐映亮海岸"]);
  harness.rerender();
  harness.changeSearch("映亮");
  harness.button("下一处").props.onClick();
  harness.rerender();
  harness.changeReplacement("辉映");
  harness.button("替换当前一处").props.onClick();
  assert.equal(onChangeCalls.at(-1), "潮汐辉映海岸");
  harness.rerender();
  harness.button("撤销替换").props.onClick();
  assert.equal(onChangeCalls.at(-1), "潮汐映亮海岸", "undo after a second replacement should restore the immediately previous text");
  harness.rerender();
  assert.equal(harness.button("撤销替换").props.disabled, true, "one-shot undo must be cleared after use");
});

test("empty replacement deletes only the selected match and one undo restores it", () => {
  const onChangeCalls = [];
  const harness = createComponentHarness({ text: "潮汐照亮海岸", textareaId: "offline-chapter-prose", onChange: (nextText) => onChangeCalls.push(nextText) });
  harness.changeSearch("照亮");
  harness.button("下一处").props.onClick();
  harness.rerender();
  harness.changeReplacement("");
  harness.button("替换当前一处").props.onClick();
  assert.deepEqual(onChangeCalls, ["潮汐海岸"]);
  harness.rerender();
  harness.button("撤销替换").props.onClick();
  assert.deepEqual(onChangeCalls, ["潮汐海岸", "潮汐照亮海岸"]);
});

test("ordinary text changes invalidate undo", () => {
  const onChangeCalls = [];
  const harness = createComponentHarness({ text: "潮汐照亮海岸", textareaId: "offline-chapter-prose", onChange: (nextText) => onChangeCalls.push(nextText) });
  harness.changeSearch("照亮");
  harness.button("下一处").props.onClick();
  harness.rerender();
  harness.changeReplacement("映亮");
  harness.button("替换当前一处").props.onClick();
  harness.rerender({ text: "作者后来修改的正文" });
  assert.equal(harness.button("撤销替换").props.disabled, true, "undo is valid only for the exact post-replacement text");
  harness.button("撤销替换").props.onClick();
  assert.deepEqual(onChangeCalls, ["潮汐映亮海岸"]);
});

test("disabled mode never calls onChange for replacement or undo", () => {
  const onChangeCalls = [];
  const harness = createComponentHarness({ text: "潮汐照亮海岸", textareaId: "offline-chapter-prose", onChange: (nextText) => onChangeCalls.push(nextText) });
  harness.changeSearch("照亮");
  harness.button("下一处").props.onClick();
  harness.rerender();
  harness.changeReplacement("映亮");
  harness.button("替换当前一处").props.onClick();
  harness.rerender();
  assert.equal(onChangeCalls.length, 1, "the enabled action should make one replacement");
  harness.rerender({ disabled: true });
  assert.equal(harness.button("替换当前一处").props.disabled, true);
  assert.equal(harness.button("撤销替换").props.disabled, true);
  harness.button("替换当前一处").props.onClick();
  harness.button("撤销替换").props.onClick();
  assert.deepEqual(onChangeCalls, ["潮汐映亮海岸"]);
});
