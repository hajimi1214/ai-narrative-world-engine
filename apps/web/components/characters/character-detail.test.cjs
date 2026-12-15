const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "character-detail.tsx"), "utf8");
const sourceFile = ts.createSourceFile("character-detail.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const routeSource = fs.readFileSync(path.join(__dirname, "..", "..", "app", "projects", "[id]", "characters", "[characterId]", "page.tsx"), "utf8");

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

function findCharacterRefInitializers() {
  const refs = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && node.initializer && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(sourceFile) === "useRef") {
      refs.set(node.name.text, node.initializer.arguments[0]?.getText(sourceFile) || "null");
    }
    ts.forEachChild(node, visit);
  };
  visit(findFunction("CharacterDetail"));
  return refs;
}

const characterRefInitializers = findCharacterRefInitializers();

function createCharacterRefs(projectId = "project-a", characterId = "character-a") {
  const refs = {};
  for (const [name, initialValue] of characterRefInitializers) {
    const compiled = ts.transpileModule(`exports.value = ${initialValue};`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const initialized = {};
    vm.runInNewContext(compiled, { exports: initialized, projectId, characterId, Map, Set, Object, Number, String, Boolean, Array });
    refs[name] = { current: initialized.value };
  }
  return refs;
}

const ownershipHelperCompiled = ts.transpileModule(
  `${findFunction("isCharacterInProject").getText(sourceFile).replace(/^export\s+/, "")}\nexports.isCharacterInProject = isCharacterInProject;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const ownershipHelpers = {};
vm.runInNewContext(ownershipHelperCompiled, { exports: ownershipHelpers });
const memoryFilterHelperCompiled = ts.transpileModule(
  `${findFunction("filterCharacterMemories").getText(sourceFile).replace(/^export\s+/, "")}\nexports.filterCharacterMemories = filterCharacterMemories;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const memoryFilterHelpers = {};
vm.runInNewContext(memoryFilterHelperCompiled, { exports: memoryFilterHelpers });

const profileFieldsInitializer = findVariableInitializer("profileFields");
const visibleProfileFieldsInitializer = findVariableInitializer("visibleProfileFields");
const profileFieldsCompiled = ts.transpileModule(
  `exports.select = (data, profileFieldsExpanded) => {
    const profileFields = ${profileFieldsInitializer.getText(sourceFile)};
    const visibleProfileFields = ${visibleProfileFieldsInitializer.getText(sourceFile)};
    return { profileFields, visibleProfileFields };
  };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const profileFieldsHelper = {};
vm.runInNewContext(profileFieldsCompiled, { exports: profileFieldsHelper, Object });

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

function createVoiceSaveHarness(shared, projectId, characterId, voiceDraft) {
  const characterRefs = Object.fromEntries([...characterRefInitializers.keys()].map((name) => [name, shared.characterRefs[name]]));
  const exports = {};
  vm.runInNewContext(saveVoiceProfileCompiled, {
    exports,
    ...characterRefs,
    projectId,
    characterId,
    voiceDraft,
    characterBelongsToProject: true,
    voiceDraftMatchesCurrentCharacter: true,
    Error,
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
  const characterRefs = createCharacterRefs();
  return {
    characterRefs,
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
  shared.characterRefs.currentProjectId.current = "project-b";
  shared.characterRefs.currentCharacterId.current = "character-b";
  shared.characterRefs.voiceSaveRequest.current += 1;
  shared.saving = false;
  shared.message = "";
  shared.error = "";
  shared.savedSnapshot = "character-b-saved-profile";
}

function findVoiceLeaveGuardEffect() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
      && node.arguments[0] && node.arguments[0].getText(sourceFile).includes("beforeunload")) {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect, "voice edits should expose a testable beforeunload guard effect");
  return ts.transpileModule(`exports.guard = ${effect.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

function createVoiceLeaveGuardHarness(options = {}) {
  const draft = options.draft || {
    register: "克制直接",
    diction: "具体名词",
    sentence_length: "短句",
    rhythm: "先停顿再结论",
    directness: "直接",
    metaphor_style: "",
    dialogue_habits: "",
    verbal_tics: "",
    avoid: "",
  };
  const savedSnapshot = options.savedSnapshot ?? JSON.stringify(voiceHelpers.voiceProfileValue(draft));
  const listeners = { window: new Map(), document: new Map() };
  const confirmCalls = [];
  const historyCalls = [];
  const browserLocation = {
    href: "http://localhost/projects/book/characters/character-a?tab=voice",
    origin: "http://localhost",
    pathname: "/projects/book/characters/character-a",
    search: "?tab=voice",
  };
  const setLocation = (href) => {
    const resolved = new URL(href, browserLocation.href);
    browserLocation.href = resolved.href;
    browserLocation.origin = resolved.origin;
    browserLocation.pathname = resolved.pathname;
    browserLocation.search = resolved.search;
  };
  const addListener = (scope, type, listener) => {
    const callbacks = listeners[scope].get(type) || [];
    callbacks.push(listener);
    listeners[scope].set(type, callbacks);
  };
  const removeListener = (scope, type, listener) => {
    const callbacks = listeners[scope].get(type) || [];
    listeners[scope].set(type, callbacks.filter((callback) => callback !== listener));
  };
  const dispatch = (scope, type, event) => {
    for (const listener of [...(listeners[scope].get(type) || [])]) {
      listener(event);
      if (event.immediatePropagationStopped) break;
    }
  };
  class MockElement {
    constructor(anchor) { this.anchor = anchor; }
    closest() { return this.anchor; }
  }
  const windowObject = {
    location: browserLocation,
    history: {
      state: { entry: "voice" },
      pushState(...args) {
        historyCalls.push(args);
        if (typeof args[2] === "string") setLocation(args[2]);
        this.state = args[0];
      },
      replaceState(...args) {
        historyCalls.push(args);
        if (typeof args[2] === "string") setLocation(args[2]);
        this.state = args[0];
      },
    },
    confirm(message) { confirmCalls.push(message); return options.confirmResult ?? false; },
    addEventListener(type, listener) { addListener("window", type, listener); },
    removeEventListener(type, listener) { removeListener("window", type, listener); },
  };
  const documentObject = {
    addEventListener(type, listener) { addListener("document", type, listener); },
    removeEventListener(type, listener) { removeListener("document", type, listener); },
  };
  const runtime = {};
  vm.runInNewContext(findVoiceLeaveGuardEffect(), {
    exports: runtime,
    window: windowObject,
    document: documentObject,
    Element: MockElement,
    URL,
    voiceDraft: draft,
    voiceSavedSnapshot: savedSnapshot,
    voiceProfileSnapshot: (value) => JSON.stringify(voiceHelpers.voiceProfileValue(value)),
    voiceDirty: JSON.stringify(voiceHelpers.voiceProfileValue(draft)) !== savedSnapshot,
  });
  return {
    runtime,
    listeners,
    confirmCalls,
    historyCalls,
    window: windowObject,
    document: documentObject,
    dispatchWindow(type, event) { dispatch("window", type, event); },
    dispatchDocument(type, event) { dispatch("document", type, event); },
    setLocation,
    clickEvent(href, overrides = {}) {
      return {
        target: new MockElement({ href, target: "", hasAttribute(name) { return name === "download" && Boolean(overrides.download); } }),
        button: 0,
        defaultPrevented: false,
        immediatePropagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.immediatePropagationStopped = true; },
        ...overrides,
      };
    },
  };
}

test("project character route passes both project and character IDs", () => {
  assert.match(routeSource, /<CharacterDetail projectId=\{params\.id\} characterId=\{params\.characterId\} \/>/);
});

test("character detail returns to the current project's character library from all page states", () => {
  assert.match(source, /const backToLibrary = <Link className="button secondary" href=\{`\/projects\/\$\{projectId\}\/characters`\}>返回人物库<\/Link>/);
  assert.match(source, /if \(character\.isLoading\) return <main className="stack">\{backToLibrary\}<LoadingState \/><\/main>/);
  assert.match(source, /if \(character\.isError \|\| !characterBelongsToProject\) return <main className="stack">\{backToLibrary\}<ErrorState message="暂时无法读取人物数据。" retry=\{\(\) => void character\.refetch\(\)\} \/><\/main>/);
  assert.match(source, /if \(tab === "voice" && !voiceDraftMatchesCurrentCharacter\) return <main className="stack">\{backToLibrary\}<LoadingState \/><\/main>/);
  assert.match(source, /<PageHeader[^\n]*action=\{<div className="row">\{backToLibrary\}<StatusBadge/);
});

test("profile overview shows all fields up to eight without an expand control", () => {
  const fields = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`field-${index + 1}`, `value-${index + 1}`]));
  const result = profileFieldsHelper.select({ profile: fields }, false);

  assert.deepEqual(JSON.parse(JSON.stringify(result.profileFields)), Object.entries(fields));
  assert.deepEqual(JSON.parse(JSON.stringify(result.visibleProfileFields)), Object.entries(fields));
  assert.match(source, /profileFields\.length > 8 && <button/);
});

test("profile overview initially shows eight of more than eight fields and labels the control", () => {
  const fields = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`field-${index + 1}`, `value-${index + 1}`]));
  const result = profileFieldsHelper.select({ profile: fields }, false);

  assert.equal(result.visibleProfileFields.length, 8);
  assert.equal(result.profileFields.length, 9);
  assert.match(source, /const \[profileFieldsExpanded, setProfileFieldsExpanded\] = useState\(false\)/);
  assert.match(source, /profileFields\.length > 8 && <button type="button" className="secondary" aria-expanded=\{profileFieldsExpanded\} aria-controls=\{profileFieldsId\}/);
  assert.match(source, /\{profileFieldsExpanded \? "收起" : "显示全部"\}/);
});

test("profile overview expansion toggles the visible fields and exposes the controlled list", () => {
  const fields = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`field-${index + 1}`, `value-${index + 1}`]));
  const result = profileFieldsHelper.select({ profile: fields }, true);
  assert.equal(result.visibleProfileFields.length, 12);

  const section = source.slice(source.indexOf('{tab === "overview"'), source.indexOf('{tab === "voice"'));
  assert.match(section, /<div id=\{profileFieldsId\} className="key-value-grid">\{visibleProfileFields\.map/);
  assert.match(section, /aria-controls=\{profileFieldsId\}/);
  assert.match(section, /onClick=\{\(\) => setProfileFieldsExpanded\(\(expanded\) => !expanded\)\}/);
  assert.match(section, /aria-expanded=\{profileFieldsExpanded\}/);
});

test("profile overview expansion only changes local display state", () => {
  const button = source.match(/<button type="button" className="secondary" aria-expanded=\{profileFieldsExpanded\}[\s\S]*?onClick=\{([^}]+(?:\([^}]*\)[^}]*)*)\}>\{profileFieldsExpanded \? "收起" : "显示全部"\}<\/button>/);
  assert.ok(button, "the expand action should remain an ordinary local button");
  assert.match(button[1], /setProfileFieldsExpanded\(\(expanded\) => !expanded\)/);
  assert.doesNotMatch(button[1], /api\(|fetch\(|setQueryData|PATCH|POST/);
  assert.match(source, /visibleProfileFields = profileFieldsExpanded \? profileFields : profileFields\.slice\(0, 8\)/);
});

test("character ownership accepts only an exact project and character match", () => {
  const character = { id: "character-a", project_id: "project-a", name: "Synthetic character" };
  assert.equal(ownershipHelpers.isCharacterInProject(character, "project-a", "character-a"), true);

  for (const invalid of [
    { ...character, project_id: "project-b" },
    { id: "character-a", name: "Missing project" },
    { project_id: "project-a", name: "Missing character" },
    { ...character, id: "character-b" },
    null,
    undefined,
    [],
  ]) {
    assert.equal(ownershipHelpers.isCharacterInProject(invalid, "project-a", "character-a"), false);
  }
  assert.equal(ownershipHelpers.isCharacterInProject(character, "", "character-a"), false);
  assert.equal(ownershipHelpers.isCharacterInProject(character, "project-a", ""), false);
});

test("character detail isolates all query caches and delays dependent reads until ownership is verified", () => {
  assert.match(source, /queryKey:\["character", projectId, characterId\]/);
  assert.match(source, /queryKey:\["knowledge", projectId, characterId\]/);
  assert.match(source, /queryKey:\["memories", projectId, characterId\]/);
  const ownershipCheck = source.indexOf("const characterBelongsToProject = isCharacterInProject(data, projectId, characterId)");
  const knowledgeQuery = source.indexOf("const knowledge = useQuery", ownershipCheck);
  const memoriesQuery = source.indexOf("const memories = useQuery", ownershipCheck);
  assert.ok(ownershipCheck >= 0 && knowledgeQuery > ownershipCheck && memoriesQuery > ownershipCheck);
  assert.match(source.slice(knowledgeQuery, source.indexOf(";", knowledgeQuery)), /enabled: characterBelongsToProject/);
  assert.match(source.slice(memoriesQuery, source.indexOf(";", memoriesQuery)), /enabled: characterBelongsToProject/);
});

test("mismatched character ownership uses a generic retry state before rendering entity details", () => {
  assert.match(source, /if \(character\.isError \|\| !characterBelongsToProject\) return <main className="stack">\{backToLibrary\}<ErrorState message="暂时无法读取人物数据。" retry=\{\(\) => void character\.refetch\(\)\} \/><\/main>/);
  const guard = source.indexOf("if (character.isError || !characterBelongsToProject)");
  const renderDetails = source.indexOf("<PageHeader title={data.name}");
  assert.ok(guard >= 0 && renderDetails > guard, "unowned response must be rejected before rendering the character name");
});

test("character memory search matches displayed content and time case-insensitively", () => {
  const memories = [
    { id: "memory-a", content: "Quiet Lantern", happened_at: "Night Market" },
    { id: "memory-b", content: "旧港的潮声", happened_at: "2025 年春末" },
  ];

  assert.deepEqual(JSON.parse(JSON.stringify(memoryFilterHelpers.filterCharacterMemories(memories, "  NIGHT mArKeT  "))), [memories[0]]);
  assert.deepEqual(JSON.parse(JSON.stringify(memoryFilterHelpers.filterCharacterMemories(memories, "QUIET"))), [memories[0]]);
  assert.deepEqual(JSON.parse(JSON.stringify(memoryFilterHelpers.filterCharacterMemories(memories, "潮声"))), [memories[1]]);
});

test("blank character memory search restores all entries and other fields are not searchable", () => {
  const memories = [
    { id: "memory-a", content: "Quiet Lantern", happened_at: "Night Market", world_time: "hidden-time", secret: "hidden-secret" },
    { id: "memory-b", content: "旧港的潮声", happened_at: "2025 年春末" },
  ];
  const filterCharacterMemories = memoryFilterHelpers.filterCharacterMemories;

  assert.deepEqual(JSON.parse(JSON.stringify(filterCharacterMemories(memories, ""))), memories);
  assert.deepEqual(JSON.parse(JSON.stringify(filterCharacterMemories(memories, "   "))), memories);
  assert.deepEqual(JSON.parse(JSON.stringify(filterCharacterMemories(memories, "hidden-time"))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(filterCharacterMemories(memories, "hidden-secret"))), []);
});

test("memory search is local, scoped to the memory tab, and distinguishes no matches from no records", () => {
  assert.equal((source.match(/api\(`\/characters\/\$\{characterId\}\/memories`\)/g) || []).length, 1);
  assert.match(source, /queryKey:\["memories", projectId, characterId\]/);
  assert.match(source, /filterCharacterMemories\(memories\.data \|\| \[\], memoryQuery\)/);
  assert.match(source, /没有匹配结果/);
  assert.match(source, /暂无记忆记录/);
  assert.match(source, /<p role="status" aria-live="polite">显示 \{visibleMemories\.length\} \/ \{memories\.data\.length\} 条记忆<\/p>/);
  assert.match(source, /const hasMemoryFilter = memoryQuery\.trim\(\)\.length > 0/);
  assert.match(source, /\{hasMemoryFilter && <button type="button" className="secondary" onClick=\{\(\) => setMemoryFilter\(\{ projectId, characterId, query: "" \}\)\}>清除筛选<\/button>\}/);
  assert.match(source, /filterCharacterMemories\(memories\.data \|\| \[\], memoryQuery\)[\s\S]*?清除筛选/);
  assert.match(source, /aria-label="筛选人物记忆"/);
  assert.match(source, /setMemoryFilter\(\{ projectId, characterId, query: event\.target\.value \}\)/);
  assert.match(source, /const memoryQuery = memoryFilter\.projectId === projectId && memoryFilter\.characterId === characterId \? memoryFilter\.query : ""/);
  assert.match(source, /useEffect\(\(\) => \{\s*setMemoryFilter\(\{ projectId, characterId, query: "" \}\);\s*setProfileFieldsExpanded\(false\);\s*\}, \[projectId, characterId\]\)/);
  const memoryTabStart = source.indexOf('{tab === "memory"');
  const memoryTabEnd = source.indexOf('{tab === "relationships"', memoryTabStart);
  assert.ok(memoryTabStart >= 0 && memoryTabEnd > memoryTabStart);
  assert.match(source.slice(memoryTabStart, memoryTabEnd), /visibleMemories\.map\(item => <article[\s\S]*?<strong>\{item\.content\}<\/strong><small>\{item\.happened_at \|\| "时间未记录"\}<\/small>/);
  assert.doesNotMatch(source.slice(0, memoryTabStart), /aria-label="筛选人物记忆"/);
  assert.doesNotMatch(source.slice(memoryTabEnd), /aria-label="筛选人物记忆"/);
});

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

test("synchronous re-entry through the same voice save handler sends one PATCH", async () => {
  const shared = createVoiceSaveState();
  const draft = { register: "同一渲染的声线", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const save = createVoiceSaveHarness(shared, "project-a", "character-a", draft);

  const firstSave = save();
  const repeatedEvent = save();

  assert.equal(shared.requests.length, 1, "two synchronous calls through one render handler must issue a single PATCH");
  assert.equal(shared.requests[0].path, "/characters/character-a");
  assert.equal(shared.requests[0].options.method, "PATCH");
  shared.requests[0].resolve({ ok: true });
  await Promise.all([firstSave, repeatedEvent]);
});

test("a settled voice save releases its lock for the next edited draft", async () => {
  const shared = createVoiceSaveState();
  const firstDraft = { register: "第一次保存", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const firstSave = createVoiceSaveHarness(shared, "project-a", "character-a", firstDraft);
  const pendingFirstSave = firstSave();

  shared.requests[0].resolve({ ok: true });
  await pendingFirstSave;

  const nextDraft = { ...firstDraft, register: "修改后再次保存" };
  const nextSave = createVoiceSaveHarness(shared, "project-a", "character-a", nextDraft);
  const pendingNextSave = nextSave();

  assert.equal(shared.requests.length, 2, "a settled save must release the lock for a later edited draft");
  assert.deepEqual(JSON.parse(shared.requests[1].options.body), {
    voice_profile: JSON.parse(JSON.stringify(voiceHelpers.voiceProfileValue(nextDraft))),
  });
  shared.requests[1].resolve({ ok: true });
  await pendingNextSave;
});

test("a failed voice save releases its lock so the retained draft can be retried", async () => {
  const shared = createVoiceSaveState();
  const draft = { register: "失败后保留", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const save = createVoiceSaveHarness(shared, "project-a", "character-a", draft);
  const failedSave = save();

  shared.requests[0].reject(new Error("temporary save failure"));
  await failedSave;

  assert.equal(shared.error, "temporary save failure");
  const retrySave = createVoiceSaveHarness(shared, "project-a", "character-a", draft);
  const retriedSave = retrySave();

  assert.equal(shared.requests.length, 2, "a failed request must release its lock for retry");
  assert.equal(shared.saving, true, "the retry should restore the pending state");
  shared.requests[1].resolve({ ok: true });
  await retriedSave;
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
});

test("a late character A save success cannot overwrite character B voice state", async () => {
  const shared = createVoiceSaveState();
  const draftA = { register: "A 的语域", diction: "A 的措辞", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const draftB = { register: "B 的语域", diction: "B 的措辞", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };

  const saveA = createVoiceSaveHarness(shared, "project-a", "character-a", draftA);
  const pendingA = saveA();
  assert.equal(shared.requests[0].path, "/characters/character-a", "save URL must capture the character id at request start");

  switchVoiceSaveHarnessToCharacterB(shared);
  const saveB = createVoiceSaveHarness(shared, "project-b", "character-b", draftB);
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
  const duplicateSaveB = saveB();
  assert.equal(shared.requests.length, 2, "character A's stale finally must not release character B's save lock");
  await duplicateSaveB;
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([{ queryKey: ["character", "project-a", "character-a"] }]), "the stale save should invalidate the project and character captured when it started");

  shared.requests[1].resolve({ ok: true });
  await pendingB;

  assert.equal(shared.savedSnapshot, JSON.stringify(voiceHelpers.voiceProfileValue(draftB)));
  assert.equal(shared.message, "表达声线已保存。之后写作将把这些设定作为对白风格参考。");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([
    { queryKey: ["character", "project-a", "character-a"] },
    { queryKey: ["character", "project-b", "character-b"] },
  ]));
});

test("a late character A save failure cannot replace character B voice state", async () => {
  const shared = createVoiceSaveState();
  const draftA = { register: "A 的旧设定", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const draftB = { register: "B 的当前设定", diction: "", sentence_length: "", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };

  const pendingA = createVoiceSaveHarness(shared, "project-a", "character-a", draftA)();
  switchVoiceSaveHarnessToCharacterB(shared);
  const saveB = createVoiceSaveHarness(shared, "project-b", "character-b", draftB);
  const pendingB = saveB();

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
  const duplicateSaveB = saveB();
  assert.equal(shared.requests.length, 2, "character A's stale failure and finally must not release character B's save lock");
  await duplicateSaveB;

  shared.requests[1].resolve({ ok: true });
  await pendingB;

  assert.equal(shared.savedSnapshot, JSON.stringify(voiceHelpers.voiceProfileValue(draftB)));
  assert.equal(shared.message, "表达声线已保存。之后写作将把这些设定作为对白风格参考。");
  assert.equal(shared.error, "");
  assert.equal(shared.saving, false);
  assert.equal(JSON.stringify(shared.invalidations), JSON.stringify([{ queryKey: ["character", "project-b", "character-b"] }]));
});

test("unsaved voice changes block browser unload", () => {
  const draft = { register: "克制直接", diction: "具体名词", sentence_length: "短句", rhythm: "先停顿再结论", directness: "直接", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const page = createVoiceLeaveGuardHarness({ draft, savedSnapshot: "older-profile-snapshot" });
  page.runtime.guard();
  const event = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };

  page.dispatchWindow("beforeunload", event);

  assert.equal(event.prevented, true, "a dirty voice profile must request the browser's unload confirmation");
  assert.equal(event.returnValue, "");
});

test("clean voice profile does not block browser unload or same-origin navigation", () => {
  const page = createVoiceLeaveGuardHarness();
  page.runtime.guard();
  const unload = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };

  page.dispatchWindow("beforeunload", unload);
  const click = page.clickEvent("http://localhost/projects/book/chapters");
  page.dispatchDocument("click", click);

  assert.equal(unload.prevented, false);
  assert.equal(unload.returnValue, undefined);
  assert.equal(page.confirmCalls.length, 0, "a clean voice profile must not prompt before navigation");
});

test("cancelling same-origin navigation stops Next navigation and retains the dirty voice guard", () => {
  const page = createVoiceLeaveGuardHarness({ savedSnapshot: "older-profile-snapshot", confirmResult: false });
  page.runtime.guard();
  let nextNavigationCalls = 0;
  page.document.addEventListener("click", () => { nextNavigationCalls += 1; });
  const click = page.clickEvent("http://localhost/projects/book/chapters");

  page.dispatchDocument("click", click);

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(click.defaultPrevented, true);
  assert.equal(click.immediatePropagationStopped, true, "cancel must stop later Next navigation handlers");
  assert.equal(nextNavigationCalls, 0);
});

test("unsaved voice changes guard navigation to the character library", () => {
  const page = createVoiceLeaveGuardHarness({ savedSnapshot: "older-profile-snapshot", confirmResult: false });
  page.runtime.guard();
  const click = page.clickEvent("http://localhost/projects/project-a/characters");

  page.dispatchDocument("click", click);

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(click.defaultPrevented, true);
  assert.equal(click.immediatePropagationStopped, true);
  assert.match(source, /href=\{`\/projects\/\$\{projectId\}\/characters`\}>返回人物库<\/Link>/);
});

test("confirming same-origin navigation allows the original route change", () => {
  const page = createVoiceLeaveGuardHarness({ savedSnapshot: "older-profile-snapshot", confirmResult: true });
  page.runtime.guard();
  let nextNavigationCalls = 0;
  page.document.addEventListener("click", () => { nextNavigationCalls += 1; });
  const click = page.clickEvent("http://localhost/projects/book/chapters");

  page.dispatchDocument("click", click);

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(click.defaultPrevented, false);
  assert.equal(click.immediatePropagationStopped, false);
  assert.equal(nextNavigationCalls, 1);
});

test("cancelling browser back restores the character voice page location", () => {
  const page = createVoiceLeaveGuardHarness({ savedSnapshot: "older-profile-snapshot", confirmResult: false });
  page.runtime.guard();
  page.setLocation("http://localhost/projects/book/chapters");
  const event = { immediatePropagationStopped: false, stopImmediatePropagation() { this.immediatePropagationStopped = true; } };

  page.dispatchWindow("popstate", event);

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(event.immediatePropagationStopped, true);
  assert.equal(page.historyCalls.at(-1)[2], "http://localhost/projects/book/characters/character-a?tab=voice");
});

test("successful voice save releases the unload guard", async () => {
  const draft = { register: "更新后的语域", diction: "具体名词", sentence_length: "短句", rhythm: "", directness: "", metaphor_style: "", dialogue_habits: "", verbal_tics: "", avoid: "" };
  const initialSavedSnapshot = "older-profile-snapshot";
  const dirtyPage = createVoiceLeaveGuardHarness({ draft, savedSnapshot: initialSavedSnapshot });
  const cleanup = dirtyPage.runtime.guard();
  const shared = createVoiceSaveState();
  shared.savedSnapshot = initialSavedSnapshot;
  const saving = createVoiceSaveHarness(shared, "project-a", "character-a", draft)();
  assert.equal(shared.requests.length, 1);

  shared.requests[0].resolve({ ok: true });
  await saving;
  cleanup();

  const savedPage = createVoiceLeaveGuardHarness({ draft, savedSnapshot: shared.savedSnapshot });
  savedPage.runtime.guard();
  const unload = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };
  savedPage.dispatchWindow("beforeunload", unload);

  assert.equal(shared.savedSnapshot, JSON.stringify(voiceHelpers.voiceProfileValue(draft)), "successful save records the exact current profile snapshot");
  assert.equal(unload.prevented, false, "the guard must be removed after the saved snapshot matches the draft");
  assert.equal(savedPage.confirmCalls.length, 0);
});

function findJsxAttribute(element, name) {
  return element.openingElement.attributes.properties.find((attribute) =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name);
}

let characterTabsInitializer;
let characterTabNavigation;
const characterTabPanels = [];
const findCharacterTabs = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "tabs") characterTabsInitializer = node.initializer;
  if (ts.isJsxElement(node)) {
    const opening = node.openingElement;
    const className = findJsxAttribute(node, "className");
    if (opening.tagName.getText(sourceFile) === "nav" && className?.initializer?.getText(sourceFile) === '"detail-tabs"') characterTabNavigation = node;
    if (findJsxAttribute(node, "role")?.initializer?.text === "tabpanel") characterTabPanels.push(node);
  }
  ts.forEachChild(node, findCharacterTabs);
};
findCharacterTabs(sourceFile);
while (characterTabsInitializer && (ts.isAsExpression(characterTabsInitializer) || ts.isParenthesizedExpression(characterTabsInitializer))) {
  characterTabsInitializer = characterTabsInitializer.expression;
}
assert.ok(characterTabsInitializer && ts.isArrayLiteralExpression(characterTabsInitializer), "character detail tab order should remain source-defined");
assert.ok(characterTabNavigation, "character detail tab navigation should remain testable from its JSX");

const characterTabKeys = characterTabsInitializer.elements.map((entry) => {
  assert.ok(ts.isArrayLiteralExpression(entry) && ts.isStringLiteral(entry.elements[0]), "each character tab should have a stable string key");
  return entry.elements[0].text;
});
const characterTabHelperSource = `${findFunction("characterTabKeyboardTarget").getText(sourceFile).replace(/^export\s+/, "")}
exports.characterTabKeyboardTarget = characterTabKeyboardTarget;`;
const characterTabHelperCompiled = ts.transpileModule(`const tabs = ${JSON.stringify(characterTabKeys.map((key) => [key]))};\n${characterTabHelperSource}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const characterTabHelpers = {};
vm.runInNewContext(characterTabHelperCompiled, { exports: characterTabHelpers });

const onKeyDownAttribute = findJsxAttribute(characterTabNavigation, "onKeyDown");
assert.ok(onKeyDownAttribute?.initializer && ts.isJsxExpression(onKeyDownAttribute.initializer) && onKeyDownAttribute.initializer.expression,
  "the tablist keyboard handler should remain available from its JSX");
const compiledTablistKeyHandler = ts.transpileModule(
  `exports.handle = ${onKeyDownAttribute.initializer.expression.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function createTabKeyboardHarness(currentTab, key) {
  const selected = [];
  const focused = [];
  const prevented = [];
  const tabRefs = { current: new Map(characterTabKeys.map((tabKey) => [tabKey, { focus() { focused.push(tabKey); } }])) };
  const exports = {};
  vm.runInNewContext(compiledTablistKeyHandler, {
    exports,
    tab: currentTab,
    characterTabKeyboardTarget: characterTabHelpers.characterTabKeyboardTarget,
    tabRefs,
    setTab(value) { selected.push(value); },
  });
  const event = { key, preventDefault() { prevented.push(key); } };
  exports.handle(event);
  return { selected, focused, prevented };
}

test("character tablist uses tab semantics and links each tab to its panel", () => {
  assert.equal(findJsxAttribute(characterTabNavigation, "role")?.initializer?.text, "tablist");
  assert.equal(characterTabPanels.length, characterTabKeys.length, "every character tab should have one labelled panel");
  const tabButton = characterTabNavigation.openingElement.parent.children.find((node) => ts.isJsxExpression(node));
  assert.ok(tabButton, "the tablist should render tabs from the shared tab definitions");
  assert.match(tabButton.getText(sourceFile), /role="tab"/);
  assert.match(tabButton.getText(sourceFile), /aria-selected=\{tab === key\}/);
  assert.match(tabButton.getText(sourceFile), /aria-controls=\{`\$\{tabListId\}-panel-\$\{key\}`\}/);
  assert.match(tabButton.getText(sourceFile), /id=\{`\$\{tabListId\}-tab-\$\{key\}`\}/);
  assert.match(tabButton.getText(sourceFile), /tabIndex=\{tab === key \? 0 : -1\}/);

  for (const panel of characterTabPanels) {
    const panelId = findJsxAttribute(panel, "id")?.initializer?.getText(sourceFile) || "";
    const labelledBy = findJsxAttribute(panel, "aria-labelledby")?.initializer?.getText(sourceFile) || "";
    assert.match(panelId, /tabListId}-panel-/);
    assert.match(labelledBy, /tabListId}-tab-/);
    assert.ok(findJsxAttribute(panel, "hidden"), "inactive tab panels should be hidden");
  }
});

test("left and right arrows select, focus, and wrap between character tabs", () => {
  const cases = [
    { currentTab: "overview", key: "ArrowRight", expected: "voice" },
    { currentTab: "memory", key: "ArrowLeft", expected: "knowledge" },
    { currentTab: "overview", key: "ArrowLeft", expected: "developer" },
    { currentTab: "developer", key: "ArrowRight", expected: "overview" },
  ];
  for (const item of cases) {
    const result = createTabKeyboardHarness(item.currentTab, item.key);
    assert.deepEqual(result.selected, [item.expected], `${item.key} from ${item.currentTab} should select the adjacent tab`);
    assert.deepEqual(result.focused, [item.expected], "focus should follow the selected tab");
    assert.deepEqual(result.prevented, [item.key], "handled tab navigation should prevent page scrolling");
  }
});

test("Home and End select and focus the first and last character tabs", () => {
  for (const item of [
    { currentTab: "memory", key: "Home", expected: characterTabKeys[0] },
    { currentTab: "voice", key: "End", expected: characterTabKeys.at(-1) },
  ]) {
    const result = createTabKeyboardHarness(item.currentTab, item.key);
    assert.deepEqual(result.selected, [item.expected]);
    assert.deepEqual(result.focused, [item.expected]);
    assert.deepEqual(result.prevented, [item.key]);
  }
});

test("unhandled keys keep their browser behavior and do not change the selected tab", () => {
  const result = createTabKeyboardHarness("overview", "Enter");
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.focused, []);
  assert.deepEqual(result.prevented, []);
});

test("mouse activation keeps the existing tab selection behavior", () => {
  const tabMap = characterTabNavigation.children.find((node) => ts.isJsxExpression(node) && node.expression
    && ts.isCallExpression(node.expression) && node.expression.expression.getText(sourceFile) === "tabs.map");
  assert.ok(tabMap && ts.isCallExpression(tabMap.expression), "tab buttons should continue to come from the shared map");
  const callback = tabMap.expression.arguments[0];
  assert.ok(callback && ts.isArrowFunction(callback));
  let button;
  const findButton = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") button = node;
    ts.forEachChild(node, findButton);
  };
  findButton(callback.body);
  assert.ok(button, "each tab should render a button");
  const onClick = findJsxAttribute(button, "onClick")?.initializer;
  assert.ok(onClick && ts.isJsxExpression(onClick) && onClick.expression);
  const compiledClick = ts.transpileModule(`exports.click = ${onClick.expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const clickExports = {};
  const selected = [];
  vm.runInNewContext(compiledClick, { exports: clickExports, key: "memory", setTab(value) { selected.push(value); } });
  clickExports.click();
  assert.deepEqual(selected, ["memory"]);
});
