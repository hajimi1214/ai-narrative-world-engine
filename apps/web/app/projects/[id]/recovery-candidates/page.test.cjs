const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");

test("recovery candidates distinguish loading, read failure, empty results, and available results", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /setLoadState\(\{ projectId, status: "failed", error:/);
  assert.match(source, /state\.status === "loading" \? <LoadingState \/> : state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/> : items\.length \?/);
  assert.match(source, /<EmptyState title="当前没有待处理的恢复候选"/);
});

test("project changes and later responses cannot publish stale recovery candidates", () => {
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(requestId !== requestSequence\.current\) return;[\s\S]*setItems\(nextItems\)/);
  assert.match(source, /if \(requestId !== requestSequence\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{ requestSequence\.current \+= 1; \};/);
  assert.match(source, /loadState\.projectId === params\.id \? loadState : \{ projectId: params\.id, status: "loading" as const \}/);
});

test("the heading exposes a manual refresh that is disabled while loading", () => {
  assert.match(source, /import \{ RefreshCw \} from "lucide-react"/);
  assert.match(source, /<button className="secondary" onClick=\{\(\) => void load\(\)\} disabled=\{state\.status === "loading"\}><RefreshCw size=\{15\} \/>刷新<\/button>/);
  assert.match(source, /state\.status === "failed" \? <ErrorState[^>]+retry=\{\(\) => void load\(\)\} \/>/);
});
