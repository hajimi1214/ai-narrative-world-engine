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
