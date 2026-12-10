const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["visibleSnapshots", "snapshotTypeLabel", "isCurrentSafetyRequest"].includes(statement.name?.text));
assert.equal(declarations.length, 3, "snapshot visibility, type labels, and request ownership helpers should stay testable");
const compiled = ts.transpileModule(declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

test("recovery point list shows eight by default and expands without reordering", () => {
  const snapshots = Array.from({ length: 9 }, (_, index) => ({ id: String(index + 1) }));
  assert.deepEqual(Array.from(helper.visibleSnapshots([], false)), []);
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots.slice(0, 8), false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, false)), snapshots.slice(0, 8));
  assert.deepEqual(Array.from(helper.visibleSnapshots(snapshots, true)), snapshots);
});

test("expand control appears only beyond eight and exposes its state to assistive technology", () => {
  assert.match(source, /snapshots\.length > 8 && <button type="button" className="secondary" aria-expanded=\{snapshotsExpanded\} aria-controls="recovery-snapshot-list"/);
  assert.match(source, /onClick=\{\(\) => setSnapshotsExpanded\(\(expanded\) => !expanded\)\}/);
  assert.match(source, /visibleSnapshots\(snapshots, snapshotsExpanded\)/);
});

test("snapshot type labels distinguish author and system snapshots and fail safely for new types", () => {
  const expected = {
    BASELINE: "作品恢复点",
    PRE_REVISION: "修订前状态",
    POST_REVISION: "修订后状态",
    ROLLBACK_POINT: "回滚点",
    PRE_REPLAY_COMMIT: "历史重演采用前",
    POST_REPLAY_COMMIT: "历史重演采用后",
    PRE_SCENE_COMMIT: "场景提交前",
    POST_SCENE_COMMIT: "场景提交后",
    PRE_SCENE_STATE: "场景状态变更前",
    POST_SCENE_STATE: "场景状态变更后",
  };

  for (const [type, label] of Object.entries(expected)) {
    assert.equal(helper.snapshotTypeLabel(type), label, `${type} should have a stable author-facing label`);
  }
  assert.equal(helper.snapshotTypeLabel("FUTURE_SNAPSHOT"), "历史状态");
  assert.equal(helper.snapshotTypeLabel(""), "历史状态");
});

test("snapshot section uses an accurate scope and keeps the author baseline action", () => {
  assert.match(source, /<SectionCard title="状态快照" description="快照记录不同操作前后的作品状态；可在这里记录作者恢复点并查看历史快照。">/);
  assert.match(source, /<strong>\{status\?\.snapshot_count \?\? "—"\}<\/strong><span> 个快照<\/span>/);
  assert.match(source, /当前恢复点：\{status\?\.current_checkpoint === true \? "已有" : status\?\.current_checkpoint === false \? "尚无" : "状态未知"\}/);
  assert.match(source, /snapshotTypeLabel\(snapshot\.snapshot_type\)/);
  assert.match(source, /body: JSON\.stringify\(\{ snapshot_type: "BASELINE" \}\)/);
  assert.match(source, /当前作品状态已记为恢复点/);
});

test("current recovery point distinguishes present, absent, and unreadable status", () => {
  let checkpointLabelExpression;
  const visit = (node) => {
    if (ts.isJsxExpression(node) && node.expression && ts.isConditionalExpression(node.expression)
      && node.expression.getText(sourceFile).includes("status?.current_checkpoint === true")
      && node.expression.getText(sourceFile).includes("status?.current_checkpoint === false")) {
      checkpointLabelExpression = node.expression;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(checkpointLabelExpression, "the recovery-point display should remain a directly testable conditional");
  const compiledLabel = ts.transpileModule(
    `exports.label = (status) => (${checkpointLabelExpression.getText(sourceFile)});`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  const label = {};
  vm.runInNewContext(compiledLabel, { exports: label });

  assert.equal(label.label({ current_checkpoint: true }), "已有");
  assert.equal(label.label({ current_checkpoint: false }), "尚无");
  for (const status of [null, undefined, {}, { current_checkpoint: null }]) {
    assert.equal(label.label(status), "状态未知", "unreadable or absent checkpoint status must not be reported as missing");
  }
});

test("late safety status requests and actions cannot publish across a project switch or over a newer request", () => {
  assert.equal(helper.isCurrentSafetyRequest(1, 2, "project-a", "project-a"), false, "a superseded refresh must not overwrite a newer one");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-a", "project-b"), false, "an old project response must not update the new project");
  assert.equal(helper.isCurrentSafetyRequest(2, 2, "project-b", "project-b"), true);
  assert.match(source, /return\s*\(\)\s*=>\s*\{\s*requestSequence\.current\s*\+=\s*1;\s*\};/);
  assert.match(source, /if\s*\(!isCurrentSafetyRequest\(requestId, requestSequence\.current, projectId, currentProjectId\.current\)\)\s*return;/g);
  assert.match(source, /loadedProjectId\s*!==\s*params\.id/);
  assert.match(source, /setStatus\(null\); setSnapshots\(\[\]\); setSnapshotsExpanded\(false\); setLoadedProjectId\(null\)/);
  assert.match(source, /const requestSequence = useRef\(0\); const actionSequence = useRef\(0\);/);
  assert.match(source, /actionSequence\.current \+= 1;\s*setBusy\(false\);/);
  assert.match(source, /setActiveAction\(null\);\s*setStatus\(null\)/, "project changes must clear the previous operation label");
  assert.match(source, /const projectId = params\.id; const actionId = \+\+actionSequence\.current; const isCurrentAction = \(\) => isCurrentSafetyRequest\(actionId, actionSequence\.current, projectId, currentProjectId\.current\)/g);
  assert.match(source, /if \(isCurrentAction\(\)\) setMessage\("备份已下载到本机/);
  assert.match(source, /if \(!isCurrentAction\(\)\) return; setMessage\("当前作品状态已记为恢复点/);
  assert.match(source, /if \(!isCurrentAction\(\)\) return; setMessage\("恢复副本已创建/);
  assert.match(source, /if \(isCurrentAction\(\)\) setError\(reason instanceof ApiError \? reason\.message : "导入失败/);
  assert.match(source, /finally \{ if \(isCurrentAction\(\)\) \{ setBusy\(false\); setActiveAction\(null\); \} \}/g);
});

test("backup, checkpoint, and import buttons show operation-specific pending labels and stay disabled", () => {
  const controls = [
    { idle: "下载备份", pending: "正在导出…", action: "download" },
    { idle: "记录当前状态", pending: "正在记录…", action: "checkpoint" },
    { idle: "选择备份文件", pending: "正在导入…", action: "import" },
  ];

  for (const control of controls) {
    const button = source.match(new RegExp(`<button[^>]*disabled=\\{busy\\}[^>]*>[\\s\\S]*?activeAction === "${control.action}" \\? "${control.pending}" : "${control.idle}"[\\s\\S]*?<\\/button>`));
    assert.ok(button, `${control.idle} must switch to its pending label and remain disabled while busy`);
  }
});

test("backup download keeps its object URL alive until after the browser handles the click", () => {
  const downloadStart = source.indexOf("const download = async");
  const checkpointStart = source.indexOf("const checkpoint = async", downloadStart);
  assert.ok(downloadStart >= 0 && checkpointStart > downloadStart, "the download handler should remain identifiable");
  const downloadHandler = source.slice(downloadStart, checkpointStart);
  const steps = [
    downloadHandler.indexOf("URL.createObjectURL(blob)"),
    downloadHandler.indexOf("anchor.href = url"),
    downloadHandler.indexOf("anchor.download = `小说备份-"),
    downloadHandler.indexOf("document.body.appendChild(anchor)"),
    downloadHandler.indexOf("anchor.click()"),
    downloadHandler.indexOf("anchor.remove()"),
    downloadHandler.indexOf("window.setTimeout(() => URL.revokeObjectURL(url), 1000)"),
  ];

  assert.ok(steps.every((step) => step >= 0), "download should attach, click, remove, then defer object URL cleanup");
  assert.ok(steps.every((step, index) => index === 0 || steps[index - 1] < step), "download steps should happen in browser-safe order");
  assert.doesNotMatch(downloadHandler, /URL\.revokeObjectURL\(url\)\s*;/, "the object URL must not be revoked synchronously");
});

test("safety actions expose one accessible status message for the active operation", () => {
  assert.match(source, /const actionStatusMessage = activeAction === "download" \? "正在导出备份…" : activeAction === "checkpoint" \? "正在记录恢复点…" : activeAction === "import" \? "正在导入备份…" : null/);
  assert.match(source, /actionStatusMessage && <p className="muted" role="status">\{actionStatusMessage\}<\/p>/);
});

test("failed safety reads keep recovery point values unknown instead of showing a false empty state", () => {
  assert.match(source, /<StatusBadge value=\{status \? status\.safe \? "安全" : "需要检查" : "状态未知"\} \/>/);
  assert.match(source, /\{status\?\.snapshot_count \?\? "—"\}/);
  assert.match(source, /最近一次：\{status \? dateText\(status\.last_snapshot_at\) : "暂不可用"\}/);
  assert.match(source, /: status \? <p className="muted safety-empty">还没有状态快照。下载备份时也会保留当前作品内容。<\/p> : <p className="muted safety-empty" role="status">无法读取快照列表，请重试刷新状态/);
});

test("safety status badge keeps known unsafe status distinct from an unreadable status", () => {
  assert.match(source, /status \? status\.safe \? "安全" : "需要检查" : "状态未知"/);
  assert.match(source, /status\.safe \? "安全" : "需要检查"/);
  assert.match(source, /: "状态未知"/);
});

test("each current safety operation sets and clears its matching pending state", () => {
  const operationLabels = [
    { name: "download", kind: "download" },
    { name: "checkpoint", kind: "checkpoint" },
    { name: "importBackup", kind: "import" },
  ];

  for (const operation of operationLabels) {
    let operationSource;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === operation.name) {
        operationSource = node.initializer?.getText(sourceFile);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    assert.ok(operationSource, `${operation.name} should remain a testable action handler`);
    assert.match(operationSource, new RegExp(`setActiveAction\\("${operation.kind}"\\)`), `${operation.name} should identify its active operation`);
    assert.match(operationSource, /finally \{ if \(isCurrentAction\(\)\) \{ setBusy\(false\); setActiveAction\(null\); \} \}/, `${operation.name} should clear pending feedback only for its current request`);
  }
});
