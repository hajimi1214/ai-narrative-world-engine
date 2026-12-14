// Build only the existing offline workspace, without copying any author data.
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");

const repositoryRoot = path.resolve(__dirname, "..");
const webRoot = path.join(repositoryRoot, "apps", "web");
const buildDirectoryPattern = /^\.offline-writing-build(?:-[0-9a-f]{32})?$/;
const buildMarkerName = ".offline-package-build";
const buildMarkerContent = "offline-package-build.v1\n";
const sourceFiles = [
  "offline-package/entry.tsx",
  "components/chapters/offline-book-workspace.tsx",
  "components/chapters/offline-author-decisions.tsx",
  "components/chapters/offline-note-editor.tsx",
  "components/experience/visual-experience.tsx",
  "components/ui/primitives.tsx",
  "app/offline-notes.ts",
  "app/offline-book.ts",
  "app/offline-author-decisions.ts",
  "app/offline-book-delivery.ts",
  "app/offline-book-epub.ts",
  "app/draft-diff.ts",
  "app/globals.css",
  "app/visual-refresh.css",
];

function validateBuildRoot(candidate) {
  if (!path.isAbsolute(candidate)) throw new Error("Invalid build directory");
  const buildRoot = path.resolve(candidate);
  const parent = path.dirname(buildRoot);
  const correctParent = process.platform === "win32" ? parent.toLowerCase() === webRoot.toLowerCase() : parent === webRoot;
  if (!correctParent || !buildDirectoryPattern.test(path.basename(buildRoot))) throw new Error("Invalid build directory");
  for (let ancestor = buildRoot; ; ancestor = path.dirname(ancestor)) {
    let item;
    try { item = fs.lstatSync(ancestor); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (item && (item.isSymbolicLink() || !item.isDirectory())) throw new Error("Build directory must not traverse a link or file");
    if (path.dirname(ancestor) === ancestor) break;
  }
  return buildRoot;
}

function isOwnedBuildRoot(buildRoot) {
  const marker = path.join(buildRoot, buildMarkerName);
  if (!fs.existsSync(marker)) return false;
  const item = fs.lstatSync(marker);
  return item.isFile() && !item.isSymbolicLink() && fs.readFileSync(marker, "utf8") === buildMarkerContent;
}

function selectBuildRoot() {
  const requestedRoot = process.env.OFFLINE_WRITING_BUILD_ROOT;
  if (requestedRoot !== undefined) {
    const buildRoot = validateBuildRoot(requestedRoot);
    if (fs.existsSync(buildRoot) && !isOwnedBuildRoot(buildRoot)) throw new Error("Build directory is not owned by this script");
    return buildRoot;
  }
  const defaultRoot = validateBuildRoot(path.join(webRoot, ".offline-writing-build"));
  if (!fs.existsSync(defaultRoot) || isOwnedBuildRoot(defaultRoot)) return defaultRoot;
  let fallbackRoot;
  do { fallbackRoot = path.join(webRoot, `.offline-writing-build-${crypto.randomBytes(16).toString("hex")}`); }
  while (fs.existsSync(fallbackRoot));
  return validateBuildRoot(fallbackRoot);
}

function buildOfflineWritingStatic() {
  const buildRoot = selectBuildRoot();
  const marker = path.join(buildRoot, buildMarkerName);
  if (fs.existsSync(buildRoot)) {
    validateBuildRoot(buildRoot);
    if (!isOwnedBuildRoot(buildRoot)) throw new Error("Build directory is not owned by this script");
    fs.rmSync(buildRoot, { recursive: true });
  }
  fs.mkdirSync(buildRoot);
  fs.writeFileSync(marker, buildMarkerContent, { flag: "wx" });
  for (const file of sourceFiles) {
    const target = path.join(buildRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(webRoot, file), target);
  }
  const write = (name, content) => {
    const target = path.join(buildRoot, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write("package.json", JSON.stringify({ name: "narrative-offline-writing", private: true, version: "1.0.0" }));
  write("next.config.mjs", "export default { output: 'export', poweredByHeader: false, productionBrowserSourceMaps: false, experimental: { cpus: 2 } };\n");
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "es2020", lib: ["dom", "dom.iterable", "esnext"], strict: true, skipLibCheck: true, noEmit: true, esModuleInterop: true, module: "esnext", moduleResolution: "bundler", resolveJsonModule: true, isolatedModules: true, jsx: "preserve", plugins: [{ name: "next" }] }, include: ["**/*.ts", "**/*.tsx", ".next/types/**/*.ts"], exclude: ["node_modules"] }));
  write("app/layout.tsx", `import type { ReactNode } from "react";
import "./globals.css";
import "./visual-refresh.css";
import { VisualExperience } from "../components/experience/visual-experience";
export const metadata = { title: "本机十二章写作工作台", description: "本机保存、备份恢复与离线导出；不含模型或数据库服务。" };
export default function Layout({ children }: { children: ReactNode }) { return <html lang="zh-CN"><body>{children}<VisualExperience /></body></html>; }
`);
  write("app/offline-writing/page.tsx", 'import OfflinePackageEntry from "../../offline-package/entry";\nexport default function Page() { return <OfflinePackageEntry />; }\n');
  const nextCli = require.resolve("next/dist/bin/next", { paths: [webRoot] });
  const result = childProcess.spawnSync(process.execPath, [nextCli, "build", buildRoot], {
    cwd: webRoot,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Offline workspace static build failed");
  if (!fs.statSync(path.join(buildRoot, "out", "offline-writing.html")).isFile()) throw new Error("Offline workspace page was not exported");
}

if (require.main === module) {
  try { buildOfflineWritingStatic(); }
  catch { console.error("Offline workspace build failed. Check build diagnostics above."); process.exitCode = 1; }
}

module.exports = { sourceFiles, buildOfflineWritingStatic };
