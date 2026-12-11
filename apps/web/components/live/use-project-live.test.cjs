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
  const timers = [];
  const documentListeners = new Map();
  let hookIndex = 0;
  let documentHidden = false;
  let timerSequence = 0;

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
    emitOpen() { this.onopen?.(); }
    emitError() { this.onerror?.(); }
    emitSnapshot(sessions) {
      this.listeners.get("snapshot")?.({ data: JSON.stringify({ sessions }) });
    }
  }

  function setTimeoutMock(callback, delay) {
    const timer = { id: ++timerSequence, callback, delay, cleared: false, fired: false };
    timers.push(timer);
    return timer.id;
  }

  function clearTimeoutMock(id) {
    const timer = timers.find((item) => item.id === id);
    if (timer) timer.cleared = true;
  }

  function runNextTimer() {
    const timer = timers.find((item) => !item.cleared && !item.fired);
    if (!timer) return false;
    timer.fired = true;
    timer.callback();
    return true;
  }

  const pendingTimers = () => timers.filter((timer) => !timer.cleared && !timer.fired);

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
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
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

  function unmount() {
    for (const slot of slots) slot?.cleanup?.();
  }

  return { render, commitEffects, unmount, pollers, streams, requests, timers, pendingTimers, runNextTimer, setDocumentHidden: (value) => { documentHidden = value; } };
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

test("an SSE error closes the old stream and schedules only one delayed reconnect", () => {
  const harness = createHookHarness();
  harness.render("project-a");
  harness.commitEffects();
  const failedStream = harness.streams[0];

  failedStream.emitError();
  assert.equal(failedStream.closed, true, "the errored connection should be closed before reconnecting");
  assert.equal(harness.pollers[0].disposed, false, "SSE failure should retain the HTTP poller fallback");
  assert.equal(harness.pendingTimers().length, 1, "one reconnect should be scheduled for the failed stream");
  assert.ok(harness.pendingTimers()[0].delay > 0, "reconnect should use a non-zero backoff delay");

  failedStream.emitError();
  assert.equal(harness.pendingTimers().length, 1, "duplicate error events must not create concurrent reconnect timers");
  assert.equal(harness.runNextTimer(), true);
  assert.equal(harness.streams.length, 2, "the backoff timer should open exactly one replacement connection");
  assert.equal(harness.streams[1].closed, false);
});

test("a reconnected SSE stream restores live state on open and snapshot", () => {
  const harness = createHookHarness();
  harness.render("project-a");
  harness.commitEffects();
  harness.streams[0].emitError();
  harness.runNextTimer();
  const reconnectedStream = harness.streams[1];

  reconnectedStream.emitOpen();
  assert.equal(harness.render("project-a").streamState, "live", "a successful EventSource open restores live status");
  reconnectedStream.emitSnapshot([{ id: "recovered-session", status: "RUNNING" }]);
  const recovered = harness.render("project-a");
  assert.equal(recovered.streamState, "live");
  assert.deepEqual(ids(recovered.liveSessions), ["recovered-session"]);
  assert.equal(harness.pendingTimers().length, 0, "a healthy stream must not retain a reconnect timer");
});

test("project switch and unmount cancel pending SSE reconnect timers", () => {
  const harness = createHookHarness();
  harness.render("project-a");
  harness.commitEffects();
  harness.streams[0].emitError();
  assert.equal(harness.pendingTimers().length, 1);

  harness.render("project-b");
  harness.commitEffects();
  assert.equal(harness.pendingTimers().length, 0, "switching projects should clear A's reconnect timer");
  assert.equal(harness.runNextTimer(), false, "a stale project timer must not create another connection");
  assert.equal(harness.streams.length, 2, "only A's failed stream and B's initial stream should exist");

  harness.streams[1].emitError();
  assert.equal(harness.pendingTimers().length, 1);
  harness.unmount();
  assert.equal(harness.pendingTimers().length, 0, "unmount should clear pending reconnect work");
  assert.equal(harness.runNextTimer(), false, "unmounted hooks must not reconnect");
  assert.equal(harness.streams.length, 2);
});
