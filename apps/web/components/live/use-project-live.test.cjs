const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "use-project-live.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

function createHookHarness() {
  const slots = [];
  const pendingEffects = [];
  const pollers = [];
  const streams = [];
  const requests = [];
  const documentListeners = new Map();
  let hookIndex = 0;
  let documentHidden = false;

  function useState(initialValue) {
    const index = hookIndex++;
    if (!(index in slots)) slots[index] = { kind: "state", value: typeof initialValue === "function" ? initialValue() : initialValue };
    const slot = slots[index];
    return [slot.value, (nextValue) => { slot.value = typeof nextValue === "function" ? nextValue(slot.value) : nextValue; }];
  }

  function useRef(initialValue) {
    const index = hookIndex++;
    if (!(index in slots)) slots[index] = { kind: "ref", value: { current: initialValue } };
    return slots[index].value;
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

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      this.onopen = null;
      this.onerror = null;
      streams.push(this);
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    close() { this.closed = true; }
    emitSnapshot(sessions) {
      this.listeners.get("snapshot")?.({ data: JSON.stringify({ sessions }) });
    }
  }

  const mockDocument = {
    get hidden() { return documentHidden; },
    addEventListener(name, callback) { documentListeners.set(name, callback); },
    removeEventListener(name, callback) { if (documentListeners.get(name) === callback) documentListeners.delete(name); },
  };

  const react = { useState, useRef, useEffect };
  const exports = {};
  const runtime = {
    exports,
    require(specifier) {
      if (specifier === "react") return react;
      if (specifier === "../../app/lib") return { apiUrl: "http://synthetic.invalid", api: (url, options) => {
        const request = deferred();
        requests.push({ url, options, ...request });
        return request.promise;
      } };
      if (specifier === "./live-poller") return { createLivePoller: (options) => {
        const controllers = new Set();
        const poller = {
          options,
          controllers,
          disposed: false,
          paused: true,
          setPaused(value) { this.paused = value; },
          refresh() {
            const controller = new AbortController();
            controllers.add(controller);
            options.onState({ status: "syncing", lastUpdatedAt: null, retryAt: null, failures: 0 });
            return options.load(controller.signal).then(() => {
              if (!this.disposed && !controller.signal.aborted) options.onState({ status: "ready", lastUpdatedAt: "synthetic-poll-time", retryAt: null, failures: 0 });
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
      } };
      throw new Error(`Unexpected module import: ${specifier}`);
    },
    AbortController,
    EventSource: MockEventSource,
    document: mockDocument,
    Date: { now: () => 1700000000000 },
    JSON,
    Promise,
    Error,
  };
  vm.runInNewContext(compiled, runtime);

  function render(projectId) {
    hookIndex = 0;
    pendingEffects.length = 0;
    return exports.useProjectLive(projectId);
  }

  function commitEffects() {
    const effects = pendingEffects.splice(0);
    for (const effect of effects) {
      const previous = slots[effect.index];
      previous.cleanup?.();
      slots[effect.index] = { ...previous, cleanup: effect.create() };
    }
  }

  return { render, commitEffects, pollers, streams, requests, setDocumentHidden: (value) => { documentHidden = value; } };
}

function ids(value) {
  return JSON.parse(JSON.stringify(value.map((item) => item.id)));
}

function resolveProjectBatch(harness, startIndex, projectId) {
  const batch = harness.requests.slice(startIndex, startIndex + 3);
  assert.equal(batch.length, 3, `${projectId} poll should request all three live sources`);
  for (const request of batch) assert.match(request.url, new RegExp(`/projects/${projectId}/`));
  const payloads = [
    [{ id: `execution-${projectId}` }],
    [{ id: `run-${projectId}`, status: "RUNNING" }],
    [{ id: `session-${projectId}`, status: "RUNNING" }],
  ];
  batch.forEach((request, index) => request.resolve(payloads[index]));
  return batch;
}

test("switching projects masks the old live snapshot before the new effect runs", async () => {
  const harness = createHookHarness();
  harness.render("project-a");
  harness.commitEffects();
  const pollerA = harness.pollers[0];

  const initialARefresh = pollerA.refresh();
  resolveProjectBatch(harness, 0, "project-a");
  await initialARefresh;
  pollerA.options.onState({ status: "offline", lastUpdatedAt: "project-a-last-sync", retryAt: 123, failures: 4 });
  harness.streams[0].emitSnapshot([{ id: "stream-session-project-a", status: "RUNNING" }]);

  const readyAView = harness.render("project-a");
  assert.deepEqual(ids(readyAView.execution), ["execution-project-a"]);
  assert.deepEqual(ids(readyAView.autoRuns), ["run-project-a"]);
  assert.deepEqual(ids(readyAView.liveSessions), ["stream-session-project-a"]);
  assert.equal(readyAView.sync.status, "offline");
  assert.equal(readyAView.streamState, "live");
  assert.equal(readyAView.lastStreamAt, 1700000000000);

  const staleARefresh = pollerA.refresh();
  const staleARequestStart = harness.requests.length - 3;
  const projectBViewBeforeEffect = harness.render("project-b");

  assert.deepEqual(ids(projectBViewBeforeEffect.execution), [], "execution from A must be hidden in B's first render");
  assert.deepEqual(ids(projectBViewBeforeEffect.autoRuns), [], "auto runs from A must not create B links/actions");
  assert.deepEqual(ids(projectBViewBeforeEffect.liveSessions), [], "live sessions from A must not be rendered for B");
  assert.deepEqual(JSON.parse(JSON.stringify(projectBViewBeforeEffect.sync)), {
    status: "paused", lastUpdatedAt: null, retryAt: null, failures: 0,
  }, "B must receive an empty sync state before its effect runs");
  assert.equal(projectBViewBeforeEffect.streamState, "connecting", "A's SSE state must not appear in B");
  assert.equal(projectBViewBeforeEffect.lastStreamAt, null, "A's last SSE timestamp must not appear in B");

  harness.commitEffects();
  const pollerB = harness.pollers[1];
  assert.equal(pollerA.disposed, true, "committing B must clean up A's poller");
  assert.equal(harness.streams[0].closed, true, "committing B must close A's stream");

  resolveProjectBatch(harness, staleARequestStart, "project-a");
  await staleARefresh;
  harness.streams[0].emitSnapshot([{ id: "late-session-project-a", status: "RUNNING" }]);
  const emptyBView = harness.render("project-b");
  assert.deepEqual(ids(emptyBView.execution), []);
  assert.deepEqual(ids(emptyBView.autoRuns), []);
  assert.deepEqual(ids(emptyBView.liveSessions), []);
  assert.deepEqual(JSON.parse(JSON.stringify(emptyBView.sync)), {
    status: "paused", lastUpdatedAt: null, retryAt: null, failures: 0,
  });
  assert.equal(emptyBView.streamState, "connecting");

  const bRefresh = pollerB.refresh();
  resolveProjectBatch(harness, harness.requests.length - 3, "project-b");
  await bRefresh;
  harness.streams[1].emitSnapshot([{ id: "stream-session-project-b", status: "RUNNING" }]);
  const readyBView = harness.render("project-b");
  assert.deepEqual(ids(readyBView.execution), ["execution-project-b"]);
  assert.deepEqual(ids(readyBView.autoRuns), ["run-project-b"]);
  assert.deepEqual(ids(readyBView.liveSessions), ["stream-session-project-b"]);
  assert.equal(readyBView.streamState, "live");
  assert.equal(readyBView.lastStreamAt, 1700000000000);
});
