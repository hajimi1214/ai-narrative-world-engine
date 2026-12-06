# P1 Critic 安全投影修复后的最终 Web 验收

2026-12-06 使用新建合成 SQLite 数据库、独立 API 端口 8026、Web 端口 3026 和命名浏览器会话完成本轮验收。结果对应本目录保存的修复后源码哈希。

## 验收结果

- Web 单元测试 22 项通过，失败 0 项，退出码 0。
- TypeScript 类型检查通过，退出码 0。
- Web production build 通过，退出码 0。
- 浏览器程序断言 205 项通过，失败 0 项。
- 全部视口高度为 1000 CSS px，宽度覆盖 320、390、768、1024、1440、1920 CSS px。
- 书库空态、新书向导、章节阅读、章节编辑和项目导航通过各档宽度检查。
- 合成中文章节为 11,340 个 JavaScript 字符，各档宽度保留完整编辑值，编辑和保存操作可见。
- 320px 下验证加载、503 错误提示、重新加载、键盘可见焦点、取消确认保留与放弃、保存中禁用控件、失败后保留编辑值与启用重试，以及第二次保存成功。
- 320、390、768px 导航通过打开、开关关闭与背景关闭检查。320px 另外通过 Escape 关闭和焦点恢复检查。桌面宽度显示常驻导航。
- 各受检页面的 document、body 宽度等于视口宽度。书库可见控件的横向越界计数为 0。

## 源码一致性

起始快照时间为 2026-12-06 15:28:21 +08:00，结束快照时间为 2026-12-06 15:44:22 +08:00。开始、结束和汇总断言执行时再次计算的两份源码哈希一致。

| 文件 | SHA-256 |
| --- | --- |
| `apps/api/app/quality.py` | `8a0c5fc39f7810ab545251d3314d72d2f68fbffc3b785dd7f1cacec843efa333` |
| `apps/api/app/tidal_echo_connection.py` | `513cb3f14b168d5da67a4cae8212a612ee31addcad47bd61113472579ab31f56` |

原始快照分别保存在 `source-start.json` 和 `source-end.json`，`results.json` 包含快照和 `source_unchanged_during_acceptance=true`。

## 隔离与范围

Provider 和 embedding provider 均关闭，API 与 master key 环境变量设为空，dotenv 在应用数据库导入前关闭，实际创作工作区变量已清除。只使用本目录新建的 `synthetic.sqlite`，最终项目数为 0。

作者数据库访问、实际创作数据库访问、真实 Provider 调用和截图次数均为 0。

新书向导完成打开、布局和操作可见性检查，创建动作未提交。章节阅读、编辑和保存使用合成路由数据，保存响应依次拦截为 503 和 200。POV、可见来源证明和 Critic 边界投影的后端业务语义由独立 API 回归提供证据。

本轮通过 DOM 几何与交互断言完成受检页面验收。控制台记录 29 条合成项目 HTTP 错误，其中 3 条 503 来自刻意注入的加载与保存故障，26 条 404 来自释放路由后对合成项目的附属请求。全部错误均指向隔离 API 的合成项目 URL，统计见 `console-summary.json`。

状态脚本执行 1 次。CLI 首次返回时显示原生 confirm 快照，注册的处理器随后完成原脚本。通过浏览器 localStorage 读回完整结果后完成程序断言。

## 清理

命名浏览器会话 `phase07-critic-safe-20261206` 已关闭。本轮工具前台 API 与 Web 会话已中断。2026-12-06 15:44:21 +08:00 检查 8026、3026，剩余监听为 0。

## 可复核证据

- `results.json` 保存 205 项断言、全部浏览器结果、Web 检查退出码、源码快照和清理结果。
- `verify-results.py` 可重新执行结果断言，且会再次核对当前源码哈希。
- `library-wizard-result.json` 保存书库与向导六档宽度数据。
- `chapter-reader-editor-result.json` 保存阅读、编辑与 Escape 焦点恢复数据。
- `chapter-editor-states-result.json` 保存加载、错误、取消、保存重试、键盘与导航数据。
- `chapter-editor-states-readback-cli.log` 保存异步交互完成后的结果读回。
- `server.py` 和三个 `.cjs` 脚本记录本轮隔离配置与浏览器步骤。
- `startup-health.json`、`browser-close.log` 和 `cleanup-result.json` 保存服务启动与清理证据。
- `web-validation-result.json` 保存 Web 测试、类型检查与构建的退出码。
- `logs/test-runs/phase07-critic-safe-boundaries-web-tests-2026-12-06.log` 保存 22 项 Web 测试结果。
- `logs/test-runs/phase07-critic-safe-boundaries-typecheck-2026-12-06.log` 保存类型检查结果。
- `logs/test-runs/phase07-critic-safe-boundaries-build-2026-12-06.log` 保存 production build 结果。

本轮写入范围为 QA 证据目录与指定测试日志。
