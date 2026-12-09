const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = new Map(sourceFile.statements
  .filter((statement) => ts.isFunctionDeclaration(statement) && statement.name)
  .map((statement) => [statement.name.text, statement]));
const requiredFunctions = [
  "hasSupportedWorldResolutionContract",
  "normalizeWorldResolutionCostPreflight",
  "canConfirmBookCompletion",
  "bookCompletionConfirmationMessage",
  "chapterWorkbenchHref",
  "acquireOperationLockToken",
  "releaseOperationLockToken",
];
for (const name of requiredFunctions) assert.ok(declarations.has(name), `${name} should remain defined in the page`);
const compiled = ts.transpileModule(requiredFunctions
  .map((name) => `export ${declarations.get(name).getText(sourceFile)}`)
  .join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const ready = {
  version: "world-resolver-cost-preflight-v1",
  eligible: true,
  reason_code: "READY_FOR_SINGLE_REQUEST",
  estimated_input_tokens: 1200,
  max_output_tokens: 2048,
  has_claim: false,
  lease_active: false,
  in_flight_call: false,
};

test("preflight only passes for exact version and clear claim, lease, and in-flight flags", () => {
  assert.equal(helper.normalizeWorldResolutionCostPreflight(ready).eligible, true);
  for (const field of ["version", "eligible", "has_claim", "lease_active", "in_flight_call"]) {
    const value = { ...ready, [field]: field === "version" ? "future-version" : field === "eligible" ? 1 : true };
    assert.equal(helper.normalizeWorldResolutionCostPreflight(value).eligible, false, field);
  }
  assert.equal(helper.normalizeWorldResolutionCostPreflight(null).eligible, false);
});

test("checkpoint contract marker must match the supported backend contract", () => {
  assert.equal(helper.hasSupportedWorldResolutionContract({
    available: true,
    contract_version: "author-guided-world-resolution.v1",
  }), true);
  for (const contractVersion of [undefined, "author-guided-world-resolution.v0", "future-version"]) {
    assert.equal(helper.hasSupportedWorldResolutionContract({ available: true, contract_version: contractVersion }), false);
  }
  assert.equal(helper.hasSupportedWorldResolutionContract({ available: false }), false);
});

test("preflight display keeps only sanitized reason and server-redacted estimates", () => {
  const display = helper.normalizeWorldResolutionCostPreflight({
    ...ready,
    reason_code: "READY_FOR_SINGLE_REQUEST",
    provider: "private-provider",
    model: "private-model",
    base_url: "https://host.invalid/private/path?key=secret",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(display)), {
    eligible: true,
    reasonCode: "READY_FOR_SINGLE_REQUEST",
    estimatedInputTokens: 1200,
    maxOutputTokens: 2048,
  });
  const invalid = helper.normalizeWorldResolutionCostPreflight({
    ...ready,
    reason_code: "route=https://host.invalid/private",
    estimated_input_tokens: Number.MAX_SAFE_INTEGER + 1,
  });
  assert.equal(invalid.eligible, false);
  assert.equal(invalid.reasonCode, "PREFLIGHT_RESPONSE_INVALID");
  assert.equal(invalid.estimatedInputTokens, null);
  const unsupported = helper.normalizeWorldResolutionCostPreflight({ ...ready, version: "future-version" });
  assert.equal(unsupported.reasonCode, "PREFLIGHT_VERSION_UNSUPPORTED");
  assert.equal(unsupported.estimatedInputTokens, null);
  assert.equal(unsupported.maxOutputTokens, null);
});

test("book completion can only be confirmed from an explicit PROPOSED response", () => {
  assert.equal(helper.canConfirmBookCompletion({ status: "PROPOSED" }), true);
  for (const proposal of [
    { status: "NOT_READY" },
    { status: "AUTHOR_CONFIRMED" },
    { status: "COMPLETED" },
    { status: "proposed" },
    {},
    null,
    [],
    "PROPOSED",
  ]) {
    assert.equal(helper.canConfirmBookCompletion(proposal), false, JSON.stringify(proposal));
  }
});

test("completion result reports the contract as completed only for boolean true", () => {
  const completed = helper.bookCompletionConfirmationMessage({ book_completed: true });
  assert.match(completed, /完结/);
  assert.doesNotMatch(completed, /保持开放/);

  const stillOpen = helper.bookCompletionConfirmationMessage({ book_completed: false });
  assert.match(stillOpen, /保持开放/);
  assert.doesNotMatch(stillOpen, /已完结/);
});

test("malformed completion result does not claim the book is complete or echo server text", () => {
  for (const value of [null, undefined, [], {}, { book_completed: "true", next_action: "PRIVATE_RESPONSE_MUST_NOT_RENDER" }, { book_completed: 1 }]) {
    const message = helper.bookCompletionConfirmationMessage(value);
    assert.equal(typeof message, "string");
    assert.ok(message.length > 0);
    assert.doesNotMatch(message, /已完结/);
    assert.doesNotMatch(message, /PRIVATE_RESPONSE_MUST_NOT_RENDER/);
  }
});

test("chapter workbench deep link only accepts positive safe chapter numbers", () => {
  assert.equal(helper.chapterWorkbenchHref("book", 4), "/projects/book/chapters?chapter_number=4");
  assert.equal(helper.chapterWorkbenchHref("book", null), "/projects/book/chapters");
  for (const chapterNumber of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4", NaN]) {
    assert.equal(helper.chapterWorkbenchHref("book", chapterNumber), "/projects/book/chapters");
  }
  assert.match(source, /chapterWorkbenchHref\(params\.id, statusForRun\?\.current_chapter_number\)/);
});

test("operation lock blocks duplicate writes and can only be released by its owner", () => {
  const first = helper.acquireOperationLockToken(null);
  assert.ok(first);
  assert.equal(helper.acquireOperationLockToken(first), null);

  const second = helper.acquireOperationLockToken(null);
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(helper.releaseOperationLockToken(first, second), first);
  assert.equal(helper.releaseOperationLockToken(second, first), second);
  assert.equal(helper.releaseOperationLockToken(second, second), null);
});
