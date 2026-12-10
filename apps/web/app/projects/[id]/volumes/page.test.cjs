const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["volumeActionSubmittedMessage", "volumesForProject"].includes(statement.name?.text));
assert.equal(declarations.length, 2, "volume action feedback and project ownership should stay testable");
const compiled = ts.transpileModule(`const noVolumes = []; ${declarations.map((declaration) => `exports.${declaration.name.text} = ${declaration.getText(sourceFile)}`).join("; ")}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const chapterLinkSource = fs.readFileSync(path.join(__dirname, "../../../continuity-evidence-links.ts"), "utf8");
const chapterLinkCompiled = ts.transpileModule(chapterLinkSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const chapterLinkHelper = {};
vm.runInNewContext(chapterLinkCompiled, { exports: chapterLinkHelper });

test("volume actions report distinct submitted feedback", () => {
  assert.equal(helper.volumeActionSubmittedMessage(2, "start"), "第 2 卷已提交开始请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "continue"), "第 2 卷已提交继续请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "extend"), "第 2 卷已提交扩展请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "seal"), "第 2 卷已提交封存请求。");
});

test("volume data is hidden until it belongs to the current project and draft restore uses only that data", () => {
  const projectAVolumes = [{ id: "volume-a" }];
  assert.deepEqual(Array.from(helper.volumesForProject("project-a", "project-a", projectAVolumes)), projectAVolumes);
  assert.deepEqual(Array.from(helper.volumesForProject("project-b", "project-a", projectAVolumes)), []);
  assert.match(source, /const projectVolumes = volumesForProject\(params\.id, loadedProjectId, volumes\)/);
  assert.match(source, /if \(editingVolumeId \|\| restoredDraftRef\.current \|\| !projectVolumes\.length\) return;/);
  assert.match(source, /for \(const volume of projectVolumes\)/);
  assert.match(source, /restoredDraftRef\.current = false;/);
  assert.match(source, /setEditingVolumeId\(null\);\s*setPlanDraft\(\{ goal: "", conflict: "", closingState: "\{\}" \}\)/);
  assert.match(source, /if \(loadedProjectId !== params\.id && !\(syncProjectId === params\.id && projectSync\.status === "offline"\)\) return <LoadingState \/>/);
  assert.match(source, /if \(!cancelled\) \{ setSync\(state\); setSyncProjectId\(projectId\); \}/);
  assert.match(source, /const projectSync = syncProjectId === params\.id \? sync : initialSyncState/);
});

test("volume action clears stale feedback and reports success before refreshing", () => {
  const start = source.indexOf("async function action(");
  const end = source.indexOf("async function startNextVolume", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "volume action should remain easy to identify");
  assert.ok(action.indexOf('setError("")') < action.indexOf("try {"));
  assert.ok(action.indexOf('setMessage("")') < action.indexOf("try {"));
  assert.ok(action.indexOf("await api(") < action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))"));
  assert.ok(action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))") < action.indexOf("pollerRef.current?.refresh()"));
  assert.match(action, /catch \(reason: unknown\):?\s*\{\s*showActionError\(reason, "卷操作失败"\);/);
  assert.doesNotMatch(action, /catch \(reason: unknown\)[\s\S]*?setMessage\(/);
});

test("a volume window links to its first chapter for a positive safe integer", () => {
  assert.equal(
    chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", 12),
    "/projects/synthetic-project/chapters?chapter_number=12",
  );
  assert.equal(
    chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", Number.MAX_SAFE_INTEGER),
    `/projects/synthetic-project/chapters?chapter_number=${Number.MAX_SAFE_INTEGER}`,
  );
  assert.match(source, /continuityEvidenceChapterHref\(\s*params\.id,\s*window\.start_chapter_number,\s*\)/);
  assert.match(source, /chapterHref \? \(\s*<Link className="button secondary" href=\{chapterHref\}>\s*打开首章/);
});

test("invalid volume window chapter numbers do not render a chapter link", () => {
  for (const chapterNumber of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "12", NaN, undefined]) {
    assert.equal(chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", chapterNumber), null, String(chapterNumber));
  }
  assert.match(source, /\{\s*chapterHref\s*\?\s*\([\s\S]*?打开首章[\s\S]*?<\/Link>\s*\)\s*:\s*null\s*\}/);
});

test("volume window chapter links remain plain navigation without an action handler", () => {
  const linkStart = source.indexOf('<Link className="button secondary" href={chapterHref}>');
  const linkEnd = source.indexOf("</Link>", linkStart);
  assert.ok(linkStart >= 0 && linkEnd > linkStart, "the chapter link should remain a normal Link element");
  assert.doesNotMatch(source.slice(linkStart, linkEnd), /onClick=/);
  assert.match(source.slice(linkStart, linkEnd), /href=\{chapterHref\}/);
});
