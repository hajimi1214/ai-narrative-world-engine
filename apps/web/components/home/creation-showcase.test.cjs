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
  const timers = new Map();
  const document = {
    hidden: false,
    documentElement: { dataset: {} },
    addEventListener(name, callback) { documentListeners.set(name, callback); },
    removeEventListener(name, callback) { if (documentListeners.get(name) === callback) documentListeners.delete(name); },
  };
  let reducedMotion = false;
  let hookIndex = 0;
  let nextId = 0;
  let nextTimerId = 0;
  let currentTime = 0;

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

  function useRef(initialValue) {
    const index = hookIndex++;
    if (!(index in slots)) slots[index] = { kind: "ref", value: { current: initialValue } };
    return slots[index].value;
  }

  const iconNames = ["ArrowRight", "BookOpen", "Check", "ChevronLeft", "ChevronRight", "CircleCheck", "FileText", "GitBranch", "LoaderCircle", "Pause", "Play", "Radio", "ShieldCheck", "Sparkles", "Users"];
  const icons = Object.fromEntries(iconNames.map((name) => [name, function MockIcon() {}]));
  const jsx = (type, props) => ({ type, props: props || {} });
  const react = {
    useEffect,
    useId: () => `showcase-${++nextId}`,
    useRef,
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
          let inFlight = false;
          const poller = {
            options,
            disposed: false,
            paused: true,
            setPaused(value) { this.paused = value; },
            refresh() {
              if (this.disposed || this.paused || inFlight) return Promise.resolve();
              inFlight = true;
              const controller = new AbortController();
              controllers.add(controller);
              options.onState({ status: "syncing", lastUpdatedAt: null, retryAt: null, failures: 0 });
              return options.load(controller.signal).then(() => {
                if (!this.disposed && !controller.signal.aborted) options.onState({ status: "ready", lastUpdatedAt: Date.now(), retryAt: null, failures: 0 });
              }).catch(() => {
                if (!this.disposed && !controller.signal.aborted) options.onState({ status: "offline", lastUpdatedAt: null, retryAt: null, failures: 1 });
              }).finally(() => { inFlight = false; controllers.delete(controller); });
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
    document,
    window: {
      matchMedia(query) {
        assert.equal(query, "(prefers-reduced-motion: reduce)");
        return { matches: reducedMotion };
      },
    },
    setTimeout(callback, delay) {
      const id = ++nextTimerId;
      timers.set(id, { callback, dueAt: currentTime + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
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

  function unmount() {
    for (const slot of slots) slot?.cleanup?.();
  }

  function advanceTime(milliseconds) {
    const targetTime = currentTime + milliseconds;
    while (true) {
      const next = Array.from(timers.entries())
        .filter(([, timer]) => timer.dueAt <= targetTime)
        .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
      if (!next) break;
      const [id, timer] = next;
      timers.delete(id);
      currentTime = timer.dueAt;
      timer.callback();
    }
    currentTime = targetTime;
  }

  return {
    render, commitEffects, unmount, pollers, requests, document, documentListeners, timers, advanceTime,
    setReducedMotion(value) { reducedMotion = value; },
  };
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

function liveRetryButton(view) {
  return findNodes(view, (node) => node.type === "button"
    && ["立即重试", "正在重试…"].includes(childrenText(node)))[0];
}

function clickButton(button) {
  assert.ok(button, "expected the retry action to be visible");
  assert.notEqual(button.props.disabled, true, "a disabled retry action cannot be activated");
  button.props.onClick();
}

function selectedSceneLabel(view) {
  const selected = findNodes(view, (node) => node.props?.role === "tab" && node.props["aria-selected"] === true)[0];
  assert.ok(selected, "one creation stage should remain selected");
  return childrenText(selected);
}

function autoplayToggle(view) {
  return findNodes(view, (node) => node.type === "button"
    && node.props["aria-label"] === "自动轮播")[0];
}

function autoplayArea(view) {
  return findNodes(view, (node) => node.props?.className === "showcase-autoplay-area")[0];
}

function rerenderShowcase(harness) {
  const view = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  return view;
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

test("offline creation status shows accessible retry guidance without exposing API errors", async () => {
  const harness = createShowcaseHarness();
  harness.render(props("project-a", "run-a"));
  harness.commitEffects();

  const refresh = harness.pollers[0].refresh();
  const apiError = "private provider error detail";
  harness.requests[0].reject(new Error(apiError));
  await refresh;

  const offlineView = harness.render(props("project-a", "run-a"));
  const alert = findNodes(offlineView, (node) => node.props?.role === "alert")[0];
  assert.ok(alert, "offline state should be announced through an accessible alert");
  assert.match(childrenText(alert), /创作实况暂时无法同步/);
  assert.equal(childrenText(offlineView).includes(apiError), false, "raw API errors must not be rendered");
  assert.ok(liveRetryButton(offlineView), "offline state should offer an immediate retry");
});

test("manual retry remains disabled while pending and restores the live run on success", async () => {
  const harness = createShowcaseHarness();
  harness.render(props("project-a", "run-a"));
  harness.commitEffects();

  const failedRefresh = harness.pollers[0].refresh();
  harness.requests[0].reject(new Error("synthetic network error"));
  await failedRefresh;

  const offlineView = harness.render(props("project-a", "run-a"));
  clickButton(liveRetryButton(offlineView));
  const pendingView = harness.render(props("project-a", "run-a"));
  const pendingButton = liveRetryButton(pendingView);
  assert.ok(pendingButton, "retry affordance remains visible while the refresh is running");
  assert.equal(childrenText(pendingButton), "正在重试…");
  assert.equal(pendingButton.props.disabled, true);
  assert.equal(pendingButton.props["aria-busy"], true);
  assert.equal(harness.requests.length, 2, "clicking retry should start exactly one new request");
  pendingButton.props.onClick();
  assert.equal(harness.requests.length, 2, "a second activation while pending must not start another request");

  harness.requests[1].resolve({ id: "run-a", status: "RUNNING" });
  await flush();

  const readyView = harness.render(props("project-a", "run-a"));
  assert.equal(findNodes(readyView, (node) => node.props?.role === "alert").length, 0);
  assert.match(childrenText(readyView), /运行标记:run-a/);
  assert.match(childrenText(readyView), /已连接本地工作区/);
  assert.equal(liveRetryButton(readyView), undefined, "the retry action should disappear after success");
  assert.ok(findNodes(readyView, (node) => node.type === "a")
    .some((link) => link.props.href === "/projects/project-a/director?run_id=run-a"));
  const syncLabel = findNodes(readyView, (node) => node.type === "small" && node.props.title?.startsWith("最近同步"))[0];
  assert.ok(syncLabel, "successful sync should expose the latest sync time");
  assert.match(syncLabel.props.title, /最近同步 \d{2}:\d{2}:\d{2}/);
});

test("project changes and unmount abort pending manual retries and ignore late results", async () => {
  const harness = createShowcaseHarness();
  harness.render(props("project-a", "run-a"));
  harness.commitEffects();

  const firstRefresh = harness.pollers[0].refresh();
  harness.requests[0].reject(new Error("synthetic offline state"));
  await firstRefresh;
  clickButton(liveRetryButton(harness.render(props("project-a", "run-a"))));
  const lateRequest = harness.requests[1];

  harness.render(props("project-b", "run-b"));
  harness.commitEffects();
  const pollerB = harness.pollers[1];
  assert.equal(harness.pollers[0].disposed, true);
  assert.equal(lateRequest.options.signal.aborted, true, "switching projects should abort A's in-flight retry");

  const refreshB = pollerB.refresh();
  harness.requests[2].resolve({ id: "run-b", status: "RUNNING" });
  await refreshB;
  lateRequest.resolve({ id: "late-run-a", status: "FAILED" });
  await flush();
  const viewB = harness.render(props("project-b", "run-b"));
  assert.match(childrenText(viewB), /运行标记:run-b/);
  assert.equal(childrenText(viewB).includes("late-run-a"), false);
  assert.equal(findNodes(viewB, (node) => node.props?.role === "alert").length, 0);

  const pendingRefresh = pollerB.refresh();
  const unmountRequest = harness.requests[3];
  harness.unmount();
  assert.equal(pollerB.disposed, true);
  assert.equal(unmountRequest.options.signal.aborted, true, "unmount should abort the pending refresh");
  assert.equal(harness.documentListeners.has("visibilitychange"), false, "unmount should remove visibility polling listener");
  unmountRequest.reject(new Error("late failure after unmount"));
  await pendingRefresh;
});

test("autoplay has an accessible pause control and remains paused until explicitly resumed", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const initialScene = selectedSceneLabel(initialView);
  const pauseButton = autoplayToggle(initialView);

  assert.ok(pauseButton, "the carousel should expose an explicit autoplay control");
  assert.equal(findNodes(autoplayArea(initialView), (node) => node === pauseButton).length, 0,
    "the explicit control must remain outside the hover/focus-paused demo area so it can resume playback");
  assert.equal(pauseButton.props["aria-label"], "自动轮播");
  assert.equal(pauseButton.props["aria-pressed"], false);

  pauseButton.props.onClick();
  const pausedView = rerenderShowcase(harness);
  const resumeButton = autoplayToggle(pausedView);
  assert.equal(resumeButton.props["aria-label"], "自动轮播");
  assert.equal(resumeButton.props["aria-pressed"], true);
  assert.equal(harness.timers.size, 0, "explicit pause should clear the scheduled auto-advance timer");

  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "an explicitly paused carousel must not advance through elapsed timer intervals");
  harness.unmount();
});

test("resuming autoplay waits a fresh 5200ms before advancing", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const initialScene = selectedSceneLabel(initialView);
  autoplayToggle(initialView).props.onClick();
  const pausedView = rerenderShowcase(harness);
  autoplayToggle(pausedView).props.onClick();
  rerenderShowcase(harness);

  harness.advanceTime(5199);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "resume must wait a full interval instead of inheriting elapsed time from before pause");
  harness.advanceTime(1);
  assert.notEqual(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "auto-advance should occur once the resumed 5200ms interval completes");
  harness.unmount();
});

test("manual stage tabs remain usable while autoplay is paused", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  autoplayToggle(initialView).props.onClick();
  const pausedView = rerenderShowcase(harness);
  const tabs = findNodes(pausedView, (node) => node.props?.role === "tab");
  assert.equal(tabs.length, 3);
  tabs[1].props.onClick();

  const manuallySelectedView = rerenderShowcase(harness);
  assert.equal(selectedSceneLabel(manuallySelectedView), childrenText(tabs[1]));
  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), childrenText(tabs[1]),
    "manual selection should remain selected while the carousel is paused");
  harness.unmount();
});

test("hover pauses autoplay and leaving hover restarts a full interval", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const initialScene = selectedSceneLabel(initialView);
  autoplayArea(initialView).props.onMouseEnter();
  rerenderShowcase(harness);

  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "hovering the demo content should keep automatic stage changes paused");
  autoplayArea(rerenderShowcase(harness)).props.onMouseLeave();
  rerenderShowcase(harness);
  harness.advanceTime(5199);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene);
  harness.advanceTime(1);
  assert.notEqual(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "leaving hover should start a fresh auto-advance interval");
  harness.unmount();
});

test("keyboard focus pauses autoplay until focus leaves the demo content", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const initialScene = selectedSceneLabel(initialView);
  const area = autoplayArea(initialView);
  area.props.onFocusCapture();
  rerenderShowcase(harness);

  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "keyboard focus inside the demo content should pause automatic changes");
  autoplayArea(rerenderShowcase(harness)).props.onBlurCapture({
    currentTarget: { contains: () => false },
    relatedTarget: null,
  });
  rerenderShowcase(harness);
  harness.advanceTime(5200);
  assert.notEqual(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "leaving the focused demo content should resume with a fresh interval");
  harness.unmount();
});

test("hidden pages, global motion pause, and reduced-motion preference block autoplay", () => {
  const harness = createShowcaseHarness();
  const initialView = harness.render(props("project-a", "run-a"));
  harness.commitEffects();
  const initialScene = selectedSceneLabel(initialView);

  harness.document.hidden = true;
  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene, "hidden tabs must not auto-advance");
  harness.document.hidden = false;

  harness.document.documentElement.dataset.motion = "paused";
  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene, "the global motion control must pause auto-advance");
  harness.document.documentElement.dataset.motion = "running";

  harness.setReducedMotion(true);
  harness.advanceTime(10400);
  assert.equal(selectedSceneLabel(rerenderShowcase(harness)), initialScene, "prefers-reduced-motion must block auto-advance");
  harness.setReducedMotion(false);
  harness.advanceTime(5200);
  assert.notEqual(selectedSceneLabel(rerenderShowcase(harness)), initialScene,
    "autoplay remains available after the motion preference is changed back");
  harness.unmount();
});
