const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "character-detail.tsx"), "utf8");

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
