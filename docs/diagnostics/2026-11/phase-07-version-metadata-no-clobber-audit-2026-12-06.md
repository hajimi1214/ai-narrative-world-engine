# Phase 07：版本元数据导出竞争覆盖审计

日期：2026-12-06（+08:00）。范围为 TASK.md「下一步」第1条允许独立完成的 Provider-disabled 工程与元数据审计。

## 结论与修复

- `export_tidal_echo_version_metadata.py` 原先先用 `exists()` 检查 JSON/CSV 目标，再用覆盖模式写入。另一进程在检查后发布目标时，本次导出仍会覆盖它。
- 先添加完全合成的竞争回归，JSON 和 CSV 两种情况均未抛出预期冲突异常：2 failed、4 passed。随后仅修改文件发布层，不改变查询、导出字段或费用闸门。
- 现在先将完整文件写入输出目录内的独立临时文件，flush/fsync 后通过 `os.link` 发布；目标已存在时拒绝覆盖，返回既有 `TIDAL_ECHO_VERSION_EXPORT_EXISTS` 错误。成功、冲突和其他发布异常均清理临时文件。
- 保留非空 CSV 的 UTF-8 BOM、正常 CRLF 换行，以及空 CSV 的0字节行为。JSON 使用 UTF-8，换行固定为 LF。

## 离线验证

在项目 `.venv` 中设置 `DATABASE_URL=sqlite://`、Provider/embedding disabled、空 API key，并在运行 pytest 前关闭 `Settings.model_config` 的 dotenv 读取。所有工作区及正文标记均由测试临时合成。

- 元数据导出、provenance manifest、结构化导出三份测试文件：**13 passed，23.71秒**。
- 新增回归覆盖：预存 JSON/CSV 的保护、检查后另一写入者发布 JSON/CSV 的竞争、fsync/link 失败时临时文件清理、空项目导出；成功路径同时检查 BOM、无双 CR 和无临时文件残留。
- 每个新增导出用例均核对合成 SQLite 文件的前后 SHA-256；竞争者写入的字节保持不变。原有正文标记不进入 JSON/CSV 的断言继续通过。
- 两份改动的 Python 文件编译通过，`git diff --check` 通过。独立只读复核未发现阻断问题。
- Web 单元测试 **22 passed**，TypeScript 检查及生产构建通过；未改动 UI 或服务接口。
- 在320/390/768/1024/1440/1920 CSS px下，合成环境的书库空态、新书向导、章节阅读器/编辑器宽度与主要动作可见性检查通过；320px项目导航的 Escape 关闭和焦点恢复通过。阅读/编辑使用浏览器合成响应，不代表后端保存验收。
- 旧加载/错误/保存重试脚本等待错误提示超时，相关状态保持未验证；合成项目的一次 PATCH 被403拒绝，无数据库变更。自启服务已关闭，8023/3023均无监听。详细范围和其他未覆盖项见响应式报告。

证据：

- `logs/test-runs/phase07-version-metadata-no-clobber-red-2026-12-06.log`
- `logs/test-runs/phase07-version-metadata-no-clobber-green-2026-12-06.log`
- `logs/test-runs/phase07-metadata-publication-web-2026-12-06.log`
- `logs/usability-qa/phase07-metadata-publication-2026-12-06/report.md`
- `logs/usability-qa/phase07-metadata-publication-2026-12-06/results.json`
- `logs/usability-qa/phase07-metadata-publication-2026-12-06/cleanup.json`

## 安全与完成边界

- 沿用已记录的 `USAGE_UNKNOWN` 费用闸门，真实模型继续暂停；本轮没有重查供应商账单或调用真实 Provider，也没有调整任何限额。
- 不访问作者数据库、隔离创作数据库、实际账本、凭据或私人正文；不刷新任何实际实验导出。仅操作仓库代码、文档及临时合成测试/QA 数据。
- 每份文件单独发布，JSON/CSV 两文件不是一个事务。若 JSON 已发布而 CSV 遇到竞争目标，本次调用会失败，已发布的完整 JSON 仍保留，竞争 CSV 不被覆盖；回归明确验证此行为。不会把这种部分发布报告为成功。
- 依赖输出文件系统支持硬链接；不支持时直接报错，不回退到可能覆盖目标的写法。
- 本轮不运行 API 全量套件，不据此更新全量回归结论；不认证历史导出的时效或实际章节质量。真实创作、审校与最终成书任务仍未完成，因此不在 TASK.md 首行写 `DONE`。
- 遵循本轮用户最新指示，仅创建本地提交，不 push。
