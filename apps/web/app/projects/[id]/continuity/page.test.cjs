const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentSnapshotRequest");
const filterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "filterUnresolvedForeshadowings");
const timelineChapterDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "timelineEventChapterNumber");
assert.ok(declaration, "snapshot request currentness should stay testable");
assert.ok(filterDeclaration, "unresolved foreshadowing filtering should stay testable");
assert.ok(timelineChapterDeclaration, "timeline event source chapters should stay testable");
const compiled = ts.transpileModule(`${declaration.getText(sourceFile)}\n${filterDeclaration.getText(sourceFile)}\n${timelineChapterDeclaration.getText(sourceFile)}\nexports.isCurrentSnapshotRequest = isCurrentSnapshotRequest;\nexports.filterUnresolvedForeshadowings = filterUnresolvedForeshadowings;\nexports.timelineEventChapterNumber = timelineEventChapterNumber;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("only the latest volume snapshot request may update result or error state", () => {
  const firstRequest = 1;
  const latestRequest = 2;
  assert.equal(helper.isCurrentSnapshotRequest(firstRequest, latestRequest), false);
  assert.equal(helper.isCurrentSnapshotRequest(latestRequest, latestRequest), true);
  assert.match(source, /const requestId = \+\+snapshotRequestSequence\.current/);
  assert.match(source, /if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\)\) setSnapshot\(nextSnapshot\)/);
  assert.match(source, /catch \(reason: unknown\) \{\s*if \(isCurrentSnapshotRequest\(requestId, snapshotRequestSequence\.current\)\) setError/);
  assert.match(source, /useEffect\(\(\) => \(\) => \{ snapshotRequestSequence\.current \+= 1; \}, \[params\.id\]\)/);
});

test("starting another snapshot request keeps its loading state when an older request finishes", async () => {
  let readDeclaration;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "read") readDeclaration = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(readDeclaration, "volume snapshot read should remain testable");
  const readCompiled = ts.transpileModule(`exports.read = ${readDeclaration.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const requests = [];
  let loadingVolumeId = null;
  const runtime = {
    exports: {},
    params: { id: "test-project" },
    snapshotRequestSequence: { current: 0 },
    setLoadingVolumeId(value) { loadingVolumeId = value; },
    setError() {}, setSnapshot() {}, setUnresolvedForeshadowingQuery() {},
    api(path) {
      let resolve;
      const promise = new Promise((complete) => { resolve = complete; });
      requests.push({ path, resolve });
      return promise;
    },
    isCurrentSnapshotRequest: helper.isCurrentSnapshotRequest,
    ApiError: class ApiError extends Error {},
  };
  vm.runInNewContext(readCompiled, runtime);

  const first = runtime.exports.read({ id: "volume-a" });
  assert.equal(loadingVolumeId, "volume-a", "the selected volume should enter loading state immediately");
  const second = runtime.exports.read({ id: "volume-b" });
  assert.equal(loadingVolumeId, "volume-b", "the latest selection should own the loading state");
  requests[0].resolve({ snapshot: {} });
  await first;
  assert.equal(loadingVolumeId, "volume-b", "an obsolete request must not clear a newer selection's loading state");
  requests[1].resolve({ snapshot: {} });
  await second;
  assert.equal(loadingVolumeId, null, "the current request should clear its loading state when it settles");
});

test("only the selected snapshot card is disabled and marked busy while it loads", () => {
  assert.match(source, /const \[loadingVolumeId, setLoadingVolumeId\] = useState<string \| null>\(null\)/);
  assert.match(source, /const loading = loadingVolumeId === volume\.id; return <button type="button" className="world-card" key=\{volume\.id\} onClick=\{\(\) => void read\(volume\)\} disabled=\{loading\} aria-busy=\{loading\}/);
  assert.match(source, /loading \? "正在读取封存快照…" : volume\.status === "SEALED"/);
  assert.doesNotMatch(source, /disabled=\{Boolean\(loadingVolumeId\)\}/, "loading one snapshot should not lock every other volume card");
});

test("an empty unresolved-foreshadowing query keeps every record", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "alarm-origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, ""), records);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "   "), records);
});

test("unresolved-foreshadowing filtering matches case-insensitive Latin and Chinese keywords", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "Alarm-Origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "alarm"), [records[0]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "潮汐"), [records[1]]);
});

test("unresolved-foreshadowing filtering searches reference, evidence status, and chapter number", () => {
  const records = [
    { title: "旧警报", foreshadow_ref: "alarm-origin", evidence_status: "OPEN", chapter_number: 2 },
    { title: "潮汐回声", foreshadow_ref: "tide-echo", evidence_status: "MISSING", chapter_number: 7 },
  ];
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "tide-echo"), [records[1]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "missing"), [records[1]]);
  assert.deepEqual(helper.filterUnresolvedForeshadowings(records, "7"), [records[1]]);
});

test("the unresolved-foreshadowing filter resets when another volume snapshot is selected", () => {
  const readStart = source.indexOf("async function read(volume: Volume) {");
  const readEnd = source.indexOf("\n  async function downloadNarrativeLedger", readStart);
  assert.ok(readStart >= 0 && readEnd > readStart, "volume snapshot selection should stay a bounded operation");
  const read = source.slice(readStart, readEnd);
  assert.match(read, /setUnresolvedForeshadowingQuery\(\"\"\)/, "selecting a volume must clear the previous local filter");
});

test("a non-matching unresolved-foreshadowing query exposes an empty-result message", () => {
  assert.match(source, /没有匹配的未解决伏笔|未找到匹配的未解决伏笔/);
});

test("timeline events link to their direct chapter or fall back through the published scene map", () => {
  const chaptersByScene = new Map([["scene-1", 4], ["scene-2", 9]]);
  assert.equal(helper.timelineEventChapterNumber({ chapter_number: 2, scene_id: "scene-1" }, chaptersByScene), 2);
  assert.equal(helper.timelineEventChapterNumber({ scene_id: "scene-1" }, chaptersByScene), 4);
  assert.equal(helper.timelineEventChapterNumber({ chapter_number: 0, scene_id: "scene-2" }, chaptersByScene), 9);
  assert.equal(helper.timelineEventChapterNumber({ scene_id: "missing" }, chaptersByScene), null);
  assert.match(source, /const chapterNumber = timelineEventChapterNumber\(item, [A-Za-z]+\)/);
  assert.match(source, /continuityEvidenceChapterHref\(params\.id, chapterNumber\)/);
});
