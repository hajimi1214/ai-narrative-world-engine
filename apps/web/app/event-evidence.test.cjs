const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "event-evidence.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const findingCode = ts.transpileModule(fs.readFileSync(path.join(__dirname, "finding-span.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const findingApi = {};
vm.runInNewContext(findingCode, { exports: findingApi, Number });
const api = {};
vm.runInNewContext(code, {
  exports: api,
  require: (id) => id === "./finding-span" ? findingApi : require(id),
});

test("confirmed evidence is actionable only for the matching draft and exact quote", () => {
  const prose = "她把铜钥匙攥进掌心，转身离开。";
  const review = { confirmed: true, start_offset: 1, end_offset: 9, excerpt: "把铜钥匙攥进掌心" };
  assert.deepEqual(JSON.parse(JSON.stringify(api.assessEventEvidence(prose, review, true))), {
    status: "CONFIRMED", span: { start: 1, end: 9 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(api.assessEventEvidence("新正文", review, true))), {
    status: "INVALID_EVIDENCE", span: null,
  });
});

test("unconfirmed and stale event reviews never authorize a text jump", () => {
  const review = { confirmed: false, start_offset: 0, end_offset: 3, excerpt: "钥匙" };
  assert.equal(api.assessEventEvidence("拿到钥匙", review, true).status, "NOT_CONFIRMED");
  assert.deepEqual(JSON.parse(JSON.stringify(api.assessEventEvidence("拿到钥匙", { ...review, confirmed: true }, false))), {
    status: "STALE", span: null,
  });
});

test("event evidence maps code-point offsets after supplementary characters", () => {
  const prose = "她举起🧭，把钥匙交给守门人。";
  const excerpt = "把钥匙交给守门人";
  const start = Array.from(prose.slice(0, prose.indexOf(excerpt))).length;
  const result = api.assessEventEvidence(prose, {
    confirmed: true,
    start_offset: start,
    end_offset: start + Array.from(excerpt).length,
    excerpt,
  }, true);
  assert.equal(result.status, "CONFIRMED");
  assert.equal(prose.slice(result.span.start, result.span.end), excerpt);
});

test("every required event and foreshadow payoff gets a row even when review is missing", () => {
  const result = api.requiredEventEvidenceRows({
    must_events: ["找到钥匙"],
    event_contracts: { must_events: [{ event_ref: "key-found", label: "找到钥匙", aliases: [] }] },
    foreshadow_payoff: [{ foreshadow_ref: "letter-mark", label: "回收信件缺口" }],
  }, [{
    requirement_ref: "must_events:key-found",
    requirement_type: "must_events",
    event_ref: "key-found",
    label: "找到钥匙",
    confirmed: true,
    start_offset: 4,
    end_offset: 8,
    excerpt: "找到钥匙",
  }]);
  const rows = JSON.parse(JSON.stringify(result.rows));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].review.confirmed, true);
  assert.equal(rows[1].requirement_type, "foreshadow_payoff");
  assert.equal(rows[1].label, "回收信件缺口");
  assert.equal(rows[1].review, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result.unmatchedReviews)), []);
});

test("a conflicting requirement reference cannot be reassigned by a matching label", () => {
  const review = {
    requirement_type: "must_events",
    requirement_ref: "must_events:another-event",
    label: "找到钥匙",
    confirmed: true,
    start_offset: 0,
    end_offset: 4,
    excerpt: "找到钥匙",
  };
  const result = api.requiredEventEvidenceRows({
    must_events: [{ event_ref: "key-found", label: "找到钥匙" }],
  }, [review]);

  assert.equal(result.rows[0].review, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result.unmatchedReviews)), [review]);
});

test("a conflicting event reference without a requirement type cannot be reassigned by label", () => {
  const review = {
    event_ref: "another-event",
    label: "找到钥匙",
    confirmed: true,
    start_offset: 0,
    end_offset: 4,
    excerpt: "找到钥匙",
  };
  const result = api.requiredEventEvidenceRows({
    must_events: [{ event_ref: "key-found", label: "找到钥匙" }],
  }, [review]);

  assert.equal(result.rows[0].review, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result.unmatchedReviews)), [review]);
});

test("pending evidence keeps missing, unconfirmed, invalid, and unknown rows while hiding confirmed rows", () => {
  const rows = [
    { id: "confirmed", review: { confirmed: true, start_offset: 0, end_offset: 2, excerpt: "钥匙" } },
    { id: "missing", review: null },
    { id: "unconfirmed", review: { confirmed: false, start_offset: 0, end_offset: 2, excerpt: "钥匙" } },
    { id: "invalid", review: { confirmed: true, start_offset: 0, end_offset: 2, excerpt: "信件" } },
    { id: "unknown", status: "FUTURE_STATUS", review: null },
  ];

  const pending = api.pendingEventEvidenceRows(rows, "钥匙交回。", true);

  assert.deepEqual(pending.map((row) => row.id), ["missing", "unconfirmed", "invalid", "unknown"]);
});

test("stale reviews remain pending even when their saved excerpt otherwise matches", () => {
  const rows = [{
    id: "stale",
    review: { confirmed: true, start_offset: 0, end_offset: 2, excerpt: "钥匙" },
  }];

  assert.deepEqual(api.pendingEventEvidenceRows(rows, "钥匙交回。", false).map((row) => row.id), ["stale"]);
});

test("empty pending result is empty for no rows or only confirmed evidence", () => {
  assert.deepEqual(api.pendingEventEvidenceRows([], "钥匙交回。", true), []);
  assert.deepEqual(api.pendingEventEvidenceRows([
    { id: "confirmed", review: { confirmed: true, start_offset: 0, end_offset: 2, excerpt: "钥匙" } },
  ], "钥匙交回。", true), []);
});

test("pending evidence filtering preserves row order and does not mutate source rows", () => {
  const rows = [
    Object.freeze({ id: "first", review: null }),
    Object.freeze({ id: "second", review: { confirmed: true, start_offset: 0, end_offset: 2, excerpt: "钥匙" } }),
    Object.freeze({ id: "third", review: { confirmed: false } }),
  ];
  Object.freeze(rows);

  const pending = api.pendingEventEvidenceRows(rows, "钥匙交回。", true);

  assert.deepEqual(pending.map((row) => row.id), ["first", "third"]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].review, null);
});
