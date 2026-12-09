const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");

test("candidate detail distinguishes loading, failure with retry, and loaded content", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /if \(state\.status === "loading"\) return <LoadingState \/>;/);
  assert.match(source, /if \(state\.status === "failed"\) return <main className="stack"><ErrorState message=\{state\.error \|\| [^}]+\} retry=\{\(\) => void load\(\)\} \/><\/main>;/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "ready" \}\)/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "failed", error:/);
});

test("project or candidate changes and stale requests cannot publish old detail", () => {
  assert.match(source, /const routeKey = `\$\{params\.id\}\\u0000\$\{params\.candidateId\}`/);
  assert.match(source, /const state = loadState\.routeKey === routeKey \? loadState : \{ routeKey, status: "loading" as const \}/);
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*setData\(candidate\); setVersions\(history\)/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{ requestSequence\.current \+= 1; \};/);
});
