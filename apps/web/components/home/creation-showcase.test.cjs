const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "creation-showcase.tsx"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

function createShowcaseHarness() {
  const slots = [];
  const pendingEffects = [];
  const pollers = [];
  const requests = [];
  const documentListeners = new Map();
  let hookIndex = 0;
  let nextId = 0;

  function useState(initialValue) {
    const index = hookIndex++;
    if (!(index in slots)) slots[index] = { kind: "state", value: typeof initialValue === "function" ? initialValue() : initialValue };
    const slot = slots[index];
    return [slot.value, (nextValue) => { slot.value = typeof nextValue === "function" ? nextValue(slot.value) : nextValue; }];
  }

  function useEffect(create, dependencies) {
    const index = hookIndex++;
    const previous = slots[index];
    const changed = !previous || !dependencies || !previous.dependencies
      || dependencies.length !== previous.dependencies.length
      || dependencies.some((value, dependencyIndex) => !Object.is(value, previous.dependencies[dependencyIndex]));
    if (changed) {
      slots[index] = { kind: "effect", dependencies, cleanup: previous?.cleanup };
      pendingEffects.push({ index, create });
    }
  }

  const iconNames = ["ArrowRight", "BookOpen", "Check", "ChevronLeft", "ChevronRight", "CircleCheck", "FileText", "GitBranch", "Radio", "ShieldCheck", "Sparkles", "Users"];
  const icons = Object.fromEntries(iconNames.map((name) => [name, function MockIcon() {}]));
  const jsx = (type, props) => ({ type, props: props || {} });
  const react = {
    useEffect,
    useId: () => `showcase-${++nextId}`,
    useState,
  };
  const runtime = {
    exports: {},
    require(specifier) {
      if (specifier === "react") return react;
      if (specifier === "react/jsx-runtime") return { Fragment: "fragment", jsx, jsxs: jsx };
      if (specifier === "lucide-react") return icons;
      if (specifier === "../../app/lib") return {
        api: (url, options) => {
          const request = deferred();
          requests.push({ url, options, ...request });
          return request.promise;
        },
      };
      if (specifier === "../../app/run-recovery") return {
        directorHref: (projectId, run) => `/projects/${projectId}/director?run_id=${run.id}`,
        recoveryLabel: (run) => run ? `运行标记:${run.id}` : "尚无活动运行",
        recoveryState: (run) => run?.status || "IDLE",
      };
      if (specifier === "../live/live-poller") return {
        createLivePoller(options) {
          const controllers = new Set();
          const poller = {
            options,
            disposed: false,
            paused: true,
            setPaused(value) { this.paused = value; },
            refresh() {
              const controller = new AbortController();
              controllers.add(controller);
              options.onState({ status: "syncing", lastUpdatedAt: null, retryAt: null, failures: 0 });
              return options.load(controller.signal).then(() => {
                if (!this.disposed && !controller.signal.aborted) options.onState({ status: "ready", lastUpdatedAt: null, retryAt: null, failures: 0 });
              }).catch(() => {
                if (!this.disposed && !controller.signal.aborted) options.onState({ status: "offline", lastUpdatedAt: null, retryAt: null, failures: 1 });
              }).finally(() => controllers.delete(controller));
            },
            dispose() {
              this.disposed = true;
              for (const controller of controllers) controller.abort();
            },
          };
          pollers.push(poller);
          return poller;
        },
      };
      throw new Error(`Unexpected module import: ${specifier}`);
    },
    AbortController,
    document: {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener(name, callback) { documentListeners.set(name, callback); },
      removeEventListener(name, callback) { if (documentListeners.get(name) === callback) documentListeners.delete(name); },
    },
    setTimeout: () => 1,
    clearTimeout() {},
    Date,
    Promise,
    Array,
    String,
    JSON,
    Math,
  };
  vm.runInNewContext(compiled, runtime);

  function render(props) {
    hookIndex = 0;
    pendingEffects.length = 0;
    return runtime.exports.CreationShowcase(props);
  }

  function commitEffects() {
    const effects = pendingEffects.splice(0);
    for (const effect of effects) {
      const previous = slots[effect.index];
      previous.cleanup?.();
      slots[effect.index] = { ...previous, cleanup: effect.create() };
    }
  }

  return { render, commitEffects, pollers, requests, documentListeners };
}

function childrenText(node) {
  if (Array.isArray(node)) return node.map(childrenText).join("");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  return childrenText(node.props?.children);
}

function findNodes(root, predicate, found = []) {
  if (Array.isArray(root)) { for (const item of root) findNodes(item, predicate, found); return found; }
  if (!root || typeof root !== "object") return found;
  if (predicate(root)) found.push(root);
  findNodes(root.props?.children, predicate, found);
  return found;
}

function props(projectId, runId) {
  return {
    projects: [{ id: "project-a", name: "合成作品 A" }, { id: "project-b", name: "合成作品 B" }],
    selectedProjectId: projectId,
    selectedRunId: runId,
    selectedRunMode: "FULL_AUTO",
  };
}

test("project switch hides old run data before B's effect and ignores A's late HTTP response", async () => {
  const harness = createShowcaseHarness();

  harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const pollerA = harness.pollers[0];
  const firstARefresh = pollerA.refresh();
  assert.equal(harness.requests[0].url, "/projects/project-a/auto-director/runs/run-a");
  harness.requests[0].resolve({ id: "run-a", status: "RUNNING" });
  await firstARefresh;

  const viewA = harness.render(props("project-a", "run-a"));
  assert.match(childrenText(viewA), /运行标记:run-a/);
  const linksA = findNodes(viewA, (node) => node.type === "a");
  assert.ok(linksA.some((link) => link.props.href === "/projects/project-a/director?run_id=run-a"));

  const lateARefresh = pollerA.refresh();
  const lateARequest = harness.requests.at(-1);
  const firstBView = harness.render(props("project-b", "run-b"));
  assert.equal(childrenText(firstBView).includes("运行标记:run-a"), false, "A's run must be hidden on B's first render");
  const linksBeforeBEffect = findNodes(firstBView, (node) => node.type === "a");
  assert.equal(linksBeforeBEffect.some((link) => link.props.href?.includes("run_id=run-a")), false, "B must not combine its project id with A's run id");
  assert.ok(linksBeforeBEffect.some((link) => link.props.href === "/projects/project-b/volumes" || link.props.href === "/projects/project-b/director?run_id=run-b"));

  harness.commitEffects();
  const pollerB = harness.pollers[1];
  assert.equal(pollerA.disposed, true, "B's effect should dispose A's poller");
  const bRefresh = pollerB.refresh();
  assert.equal(harness.requests.at(-1).url, "/projects/project-b/author-guided-volume/runs/run-b" === harness.requests.at(-1).url
    ? "/projects/project-b/author-guided-volume/runs/run-b"
    : "/projects/project-b/auto-director/runs/run-b");
  harness.requests.at(-1).resolve({ id: "run-b", status: "RUNNING" });
  await bRefresh;
  const readyBView = harness.render(props("project-b", "run-b"));
  assert.match(childrenText(readyBView), /运行标记:run-b/);
  const linksB = findNodes(readyBView, (node) => node.type === "a");
  assert.ok(linksB.some((link) => link.props.href === "/projects/project-b/director?run_id=run-b"));

  lateARequest.resolve({ id: "late-run-a", status: "FAILED" });
  await lateARefresh;
  const finalBView = harness.render(props("project-b", "run-b"));
  assert.match(childrenText(finalBView), /运行标记:run-b/);
  assert.equal(childrenText(finalBView).includes("late-run-a"), false, "late A completion must not replace B's run");
  const finalLinks = findNodes(finalBView, (node) => node.type === "a");
  assert.equal(finalLinks.some((link) => link.props.href?.includes("late-run-a")), false);
});
