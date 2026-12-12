// Build only the existing offline workspace, without copying any author data.
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const repositoryRoot = path.resolve(__dirname, "..");
const webRoot = path.join(repositoryRoot, "apps", "web");
const buildRoot = path.join(webRoot, ".offline-writing-build");
const marker = path.join(buildRoot, ".offline-package-build");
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

function buildOfflineWritingStatic() {
  // Only a previous build made by this script can be replaced. Never clean a caller path.
  if (!buildRoot.startsWith(webRoot + path.sep) || path.basename(buildRoot) !== ".offline-writing-build") throw new Error("Invalid build directory");
  if (fs.existsSync(buildRoot)) {
    if (fs.lstatSync(buildRoot).isSymbolicLink() || !fs.existsSync(marker) || fs.readFileSync(marker, "utf8") !== "offline-package-build.v1\n") throw new Error("Build directory is not owned by this script");
    fs.rmSync(buildRoot, { recursive: true });
  }
  fs.mkdirSync(buildRoot, { recursive: true });
  fs.writeFileSync(marker, "offline-package-build.v1\n");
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
