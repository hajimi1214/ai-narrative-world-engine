const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "character-detail.tsx"), "utf8");
const sourceFile = ts.createSourceFile("character-detail.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findFunction(name) {
  let found;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found, `${name} should remain testable through its actual handler`);
  return found;
}

function findVariableInitializer(name) {
  let found;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found, `${name} should remain available to the save handler`);
  return found;
}

const lineItemsInitializer = findVariableInitializer("lineItems");
const voiceProfileValueInitializer = findVariableInitializer("voiceProfileValue");
const voiceProfileValueCompiled = ts.transpileModule(
  `const lineItems = ${lineItemsInitializer.getText(sourceFile)};\nconst voiceProfileValue = ${voiceProfileValueInitializer.getText(sourceFile)};\nexports.voiceProfileValue = voiceProfileValue;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const voiceHelpers = {};
vm.runInNewContext(voiceProfileValueCompiled, { exports: voiceHelpers });
const saveVoiceProfileCompiled = ts.transpileModule(
  `exports.saveVoiceProfile = ${findFunction("saveVoiceProfile").getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createVoiceSaveHarness(shared, characterId, voiceDraft) {
  const exports = {};
  vm.runInNewContext(saveVoiceProfileCompiled, {
    exports,
    characterId,
    voiceDraft,
    currentCharacterId: shared.currentCharacterId,
    voiceSaveRequest: shared.voiceSaveRequest,
    voiceProfileValue: voiceHelpers.voiceProfileValue,
    setVoiceSaving(value) { shared.saving = value; shared.savingUpdates.push(value); },
    setVoiceMessage(value) { shared.message = value; shared.messageUpdates.push(value); },
    setVoiceError(value) { shared.error = value; shared.errorUpdates.push(value); },
    setVoiceSavedSnapshot(value) { shared.savedSnapshot = value; shared.savedSnapshotUpdates.push(value); },
    api(path, options) {
      const request = deferred();
      shared.requests.push({ path, options, ...request });
      return request.promise;
    },
    queryClient: {
      invalidateQueries(options) {
        shared.invalidations.push(options);
        return Promise.resolve();
      },
    },
  });
  return exports.saveVoiceProfile;
}

function createVoiceSaveState() {
  return {
    currentCharacterId: { current: "character-a" },
    voiceSaveRequest: { current: 0 },
    savedSnapshot: "character-a-saved-profile",
    message: "",
    error: "",
    saving: false,
    requests: [],
    invalidations: [],
    savedSnapshotUpdates: [],
    messageUpdates: [],
    errorUpdates: [],
    savingUpdates: [],
  };
}

function switchVoiceSaveHarnessToCharacterB(shared) {
  shared.currentCharacterId.current = "character-b";
  shared.voiceSaveRequest.current += 1;
  shared.saving = false;
  shared.message = "";
  shared.error = "";
  shared.savedSnapshot = "character-b-saved-profile";
}

test("voice editor exposes unsaved state and avoids redundant saves", () => {
  assert.match(source, /const voiceProfileValue = \(draft: VoiceDraft\)/);
  assert.match(source, /const voiceProfileSnapshot = \(draft: VoiceDraft\) => JSON\.stringify\(voiceProfileValue\(draft\)\)/);
  assert.match(source, /有未保存的表达声线修改/);
  assert.match(source, /disabled=\{voiceSaving \|\| voiceProfileSnapshot\(voiceDraft\) === voiceSavedSnapshot\}/);
  assert.match(source, /voiceProfileSnapshot\(voiceDraft\) === voiceSavedSnapshot \? "已保存" : "保存表达声线"/);
});

test("voice editor freezes the draft while saving and records the sent profile", () => {
  assert.match(source, /setVoiceSavedSnapshot\(JSON\.stringify\(profile\)\)/);
  assert.equal((source.match(/disabled=\{voiceSaving\}/g) || []).length, 9);
});

test("voice profile save errors retry the save with the retained draft", () => {
  assert.match(source, /voiceError && <div className="error-state" role="alert"><span>\{voiceError\}<\/span><button type="button" className="button secondary" onClick=\{\(\) => void saveVoiceProfile\(\)\}>重试保存<\/button><\/div>/);
  assert.doesNotMatch(source, /voiceError && <ErrorState[^>]*retry=\{\(\) => setVoiceError\(""\)\}/);
});

test("a late character A save success cannot overwrite character B voice state", async () => {
  const shared = createVoiceSaveState();
  const draftA = { register: "A 的语域", diction: "A 的措辞", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const draftB = { register: "B 的语域", diction: "B 的措辞", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };

  const saveA = createVoiceSaveHarness(shared, "character-a", draftA);
  const pendingA = saveA();
  assert.equal(shared.requests[0].path, "/characters/character-a", "save URL must capture the character id at request start");

  switchVoiceSaveHarnessToCharacterB(shared);
  const saveB = createVoiceSaveHarness(shared, "character-b", draftB);
  const pendingB = saveB();
  assert.equal(shared.requests[1].path, "/characters/character-b");
  assert.deepEqual(JSON.parse(shared.requests[1].options.body), {
    voice_profile: JSON.parse(JSON.stringify(voiceHelpers.voiceProfileValue(draftB))),
  });
  assert.equal(shared.saving, true, "the current character request should remain pending");

  shared.requests[0].resolve({ ok: true });
  await pendingA;

  assert.equal(shared.savedSnapshot, "character-b-saved-profile");
  assert.equal(shared.message, "");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, true, "the stale success must not clear character B's pending state");
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([{ queryKey: ["character", "character-a"] }]), "the stale save should invalidate the character captured when it started");

  shared.requests[1].resolve({ ok: true });
  await pendingB;

  assert.equal(shared.savedSnapshot, JSON.stringify(voiceHelpers.voiceProfileValue(draftB)));
  assert.equal(shared.message, "表达声线已保存。之后写作将把这些设定作为对白风格参考。");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([
    { queryKey: ["character", "character-a"] },
    { queryKey: ["character", "character-b"] },
  ]));
});

test("a late character A save failure cannot replace character B voice state", async () => {
  const shared = createVoiceSaveState();
  const draftA = { register: "A 的旧设定", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const draftB = { register: "B 的当前设定", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };

  const pendingA = createVoiceSaveHarness(shared, "character-a", draftA)();
  switchVoiceSaveHarnessToCharacterB(shared);
  const pendingB = createVoiceSaveHarness(shared, "character-b", draftB)();

  shared.requests[0].reject(new Error("character A save failed"));
  await pendingA;

  assert.equal(shared.savedSnapshot, "character-b-saved-profile");
  assert.equal(shared.message, "");
  assert.equal(shared.error, "", "the stale error must not appear on character B");
  assert.equal(shared.saving, true, "the stale finally handler must not clear character B's pending state");
  assert.deepEqual(shared.savedSnapshotUpdates, []);
  assert.deepEqual(shared.messageUpdates, ["", ""]);
  assert.deepEqual(shared.errorUpdates, ["", ""]);
  assert.deepEqual(shared.savingUpdates, [true, true]);

  shared.requests[1].resolve({ ok: true });
  await pendingB;

  assert.equal(shared.savedSnapshot, JSON.stringify(voiceHelpers.voiceProfileValue(draftB)));
  assert.equal(shared.message, "表达声线已保存。之后写作将把这些设定作为对白风格参考。");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([{ queryKey: ["character", "character-b"] }]));
});
