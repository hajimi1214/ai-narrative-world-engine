# Phase 07 《潮汐回声》实战升级阶段报告

本报告为阶段性记录，尚未完成最终验收。

本阶段报告于 2026-12-05 15:19 Asia/Shanghai 更新。隔离进度快照文件仍停留在 2026-12-04 20:27，早于第6章 v5–v8 修订。当前状态依据隔离数据库只读投影在内存中重算，未覆盖旧快照或来源完整性清单。主要依据是[当前有效状态矩阵](phase-07-acceptance-matrix-current-2026-12-03.md)、[2026-12-05当前状态与导出时效审计](phase-07-current-state-and-export-freshness-audit-2026-12-05.md)、现存快照及工程测试日志。

本报告汇总目前可验证的真实模型接入、工程改进、章节状态、费用闸门与已有导出。它不代替 12 章正文、全书连续性审查、文学修订及成书后的最终报告。

## 六项阶段状态

| 状态字段 | 当前值 | 依据与未完成项 |
|---|---|---|
| `ENGINEERING_STATUS` | `PARTIAL_PASS` | 已有 Provider-disabled API 全量回归、Web 测试、类型检查、生产构建和章节/恢复工作流浏览器验收。最新 API 全量测试为 1,704 passed、41 skipped。仍需完整阶段报告和后续创作中的实战验证。 |
| `REAL_MODEL_STATUS` | `CONNECTED_WITH_CAPABILITY_EVIDENCE_PAUSED` | 历史连接记录及六类能力测试为真实 Provider 接入提供证据；不代表 12 章稳定生成。当前费用闸门为 `USAGE_UNKNOWN`，后续请求暂停。 |
| `NOVEL_COMPLETION_STATUS` | `INCOMPLETE` | 12 章计划已批准。当前仅有第 1–7 章草稿，第 8 章无当前稿，第 9–12 章未完成。完整正文尚未导出。 |
| `NARRATIVE_CONSISTENCY_STATUS` | `PARTIAL_AND_OPEN` | 有章节级与结构化审计。世界时间、人物知识、实际伏笔证据及若干跨章锚点尚未完成审查。 |
| `LITERARY_QUALITY_STATUS` | `PARTIAL_AI_REVIEW` | 有章节级 AI Critic 评估和局部修订记录。没有全书文学审查、真人读者评价或全书前后修订对照。 |
| `EXPORT_STATUS` | `PARTIAL_METADATA_AND_PLAN_EXPORTS` | 隔离目录已有 10 项计划/结构化数据出口、README 索引和 v8 来源完整性清单，共 12 个文件。来源清单对 11 个既有文件记录 SHA-256，并区分 v8 计划标记与数据库快照；历史 foundation 包仍未认证到 v8。缺完整小说 Markdown/TXT、正文摘要及最终书目包。 |

## 真实模型接入与费用状态

历史账本和能力报告记录实际 Provider 调用，所测能力包括中文生成、较长中文生成、上下文回忆、JSON 契约、Writer 投影及 Critic 审核。证据边界见 `phase-07-real-model-capability-matrix-2026-12-01.md` 与 `phase-07-model-connection-report.md`。已有测试支持部分能力可用，不足以证明稳定完成整本长篇、稳定重试或超时恢复。

2026-12-04 20:27 快照显示本地追加费用闸门为 `USAGE_UNKNOWN`，峰值费率估算累计 ¥19.417538，未知用量预留 ¥0.564982，¥20 本地闸门下估算余量 ¥0.017480，无在途请求。供应商账单尚未更新，账户总额未对账。以上是本地估算与保留额，不是供应商逐笔账单。费用闸门没有被绕过，供应商账户限额和自动充值设置没有更改。

所有真实模型创作和正式 Critic 刷新仍须遵循现有账本闸门。账单问题不在本报告中重复向作者询问。

## 当前章节质量状态

| 章节 | 当前有效状态 | 当前 Writer 稿 | WriterWordCounter | 关联 assessment | 分数 | 限制 |
|---:|---|---:|---:|---:|---:|---|
| 1 | `STALE` | v34 | 2,973 | v11 | 84 | assessment 的来源上下文已变化 |
| 2 | `STALE` | v2 | 2,803 | v7 | 92 | assessment 的来源上下文已变化 |
| 3 | `STALE` | v15 | 2,948 | v15 | 90 | assessment 的来源上下文已变化 |
| 4 | `STALE` | v3 | 2,550 | v7 | 84 | 来源上下文已变化，且当前字数低于长度合同 |
| 5 | `FAILED` | v18 | 2,900 | v17 | 无有效分数 | 最新评估失败，不可将历史分数当作通过 |
| 6 | `NOT_ASSESSED` | v8 AUTHOR_EDIT | 3,191 | — | — | v4–v7 历史稿均保留。v8 当前正式评估为空；存储 quality_status 为 `STALE`。待完整语义复核和正式重评。 |
| 7 | `PASS` | v2 | 2,800 | v1 | 82 | 通过当前结构化质量门，不代替全书审校 |
| 8 | `NOT_ASSESSED` | 无 | 无 | 无 | — | 没有当前 Writer 草稿 |

表中分数来自 AI Critic，属于辅助审核记录，不是读者评分，也不能单独证明文学质量。第 1–4 章存储的旧 `PASS` 已过期，按当前 Writer source 不计入有效通过数。第6章的 v4 `PASS` 及 v5–v7 历史评估均不能用于新 v8。

2026-12-04 对第 5–7 章另行运行只读确定性预览。第 5 章预览命中重复段落开头、重复句首和必需事件审核输入缺失。第 6、7 章预览各命中 6 项确定性发现，并分别记录 20、8 项连续性发现，其中包含重复句首、必需事件审核输入缺失和世界裁决溯源信息缺失。第 5 章正式状态为 `FAILED`；第6章 v4 预览时的旧正式状态为 `PASS`，人工采用 v5–v8 后实时有效状态为 `NOT_ASSESSED`；第7章仍为 `PASS`。这些预览没有 Critic 审核载荷，不能替代或改写正式评估。分项规则码及隔离只读执行证据见 `phase-07-chapter5-deterministic-preview-2026-12-04.md` 和 `phase-07-chapters6-7-deterministic-preview-2026-12-04.md`。

第 1–4 章另做纯确定性风格规则检查，分别有 3、6、2、3 项轻微 `REPEATED_SENTENCE_PREFIX` 发现。完整质量/连续性预览因 Writer source 新鲜度验证返回 `WRITER_SOURCE_CHANGED` 而不可用；第 4 章还保留 `QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE` 原因码。四章有效正式状态均仍为 `STALE`。本次风格检查不改变章节或审核记录，完整质量预览的连续性指标也未被推断。详见 `phase-07-chapters1-4-deterministic-preview-2026-12-04.md`。

2026-12-04 对 Auto Director 的暂停检查点恢复流程修复了凭据错误后的已保存场景恢复。针对性 Auto Director 测试为 92 passed。通过正常恢复入口，第 8 章检查点在恢复窗口内产生 6 次确认用量调用，共计 62,612 tokens，按本地峰值费率估算 ¥0.225610。章节级“保留未知”策略已附加到后续恢复请求，但现存 `UNRESOLVED` 记录早于此授权，且没有作者接受标记，故尚未验证该策略在新生成裁决上的执行效果。世界审计另有一个已验证但尚未应用的 StateDeltaBatch；分支仍未提交场景，当前第 8 章仍无 Writer 草稿。下一次调用需要预留 ¥0.065448，高于当时剩余的 ¥0.017480，运行遂在本地闸门处暂停。详见 `phase-07-auto-director-credential-checkpoint-recovery-2026-12-04.md`。

当前保存的第 1–7 章草稿合计 20,165 个 WriterWordCounter 单位。按目标 30,000–40,000 规模粗略比较约为下限的 67.2%、上限的 50.4%，仍差 9,835 单位才达到下限。该合计包含第 1–4 章过期评估稿、第5章失败稿和第6章尚未正式重评的新稿，不能视为已通过质量审查的小说正文规模。WriterWordCounter 将中日韩汉字逐字计数，并将连续 ASCII 字母/数字串各计一个单位，不计标点与空白；它近似但不等同于任务所说的中文字符数。

## 已验证的工程改进

- 修复长篇章节总览以过期 `PASS` 计算通过率的问题，并修复续写游标跳过最高编号空章节的问题。
- 为 Writer source manifest 增加上下文分量诊断；旧草稿没有历史组件快照时仍以保守方式判断新鲜度。
- 为已批准窗口计划增加原地变更保护，避免同一计划版本静默改变既有章节上下文。
- 为 Tidal Echo 模型账本增加环境旁路保护。禁用账本的旧环境开关不再关闭 recorder；同时配置两个实验账本根时，项目连接测试在创建 Provider 前拒绝请求。
- 对跨进程费用预留增加测试，能力调用与连接测试同时争用同一预算时，只有预算允许的预留能成功。未知用量仍保留预算。
- 修复 `UNRESOLVED` world resolution 可携带状态效果的校验遗漏。现在未知结论若带客观事实或状态效果会被拒绝，不生成 StateDeltaBatch。恢复候选的通用采用入口也要求章节范围授权，未授权的 unresolved 候选不能被改标为有效。
- 未知 `world_time` 在正常场景提交和时间线事件中保持为空，不从系统时钟或场景序号推算。
- 2026-12-04 最新完整 Provider-disabled API 回归为 1,704 passed、41 skipped，退出码 0，运行时间 550.20 秒。日志见 `logs/test-runs/phase07-full-provider-disabled-api-regression-post-writer-pov-fix-2026-12-04.log`。Auto Director 专项测试为 92 passed，覆盖恢复检查点错误分类。
- 修复 Auto Director Writer handoff 在运行级 foundation 仍绑定旧 POV 角色时覆盖当前章节计划 POV 的问题。现在章节计划提供 POV 引用时交由 `WriterPOVResolver` 解析，保留显式作者角色选择；无章节计划 POV 时才回退 foundation 默认。`tests/test_auto_director.py` 与 `tests/test_writer.py` 合计 204 passed，其中包括 C_ENGINE 三章端到端回归，结果见 `logs/test-runs/phase07-writer-pov-plan-reference-2026-12-04.log`。API 全量套件暂未在该小改动后重跑。
- Web 回归为 22 passed，TypeScript 检查和生产构建通过。恢复中心列表和详情页以隔离合成 SQLite 与本地 API 在 320、390、768、1024、1440、1920 CSS px 验收，未见页面横向溢出或 unresolved 候选“采用”操作。库/首页、新建向导、章节阅读器与编辑器及卷导演台已于 2026-12-04 使用合成夹具补做六档视口检查。完整页面映射、交互范围和限制见 `logs/usability-qa/phase07-responsive-coverage-2026-12-04.md`。详见 `logs/test-runs/phase07-web-post-plan-guard-recheck-2026-12-03.log`、`logs/usability-qa/phase07-unresolved-recovery-2026-12-03.md`、`logs/usability-qa/phase07-volume-director-responsive-rerun-2026-12-04.md`、`logs/usability-qa/phase07-responsive-rerun-2026-12-04/chapter-editor-synthetic-rerun.json` 和 `logs/usability-qa/phase07-responsive-rerun-2026-12-04/library-wizard-rerun.md`。

自动化测试使用内存 SQLite 或测试专用临时目录；审计未访问作者数据库。详细有效质量状态和工程审计分别见 `phase-07-current-quality-freshness-audit-2026-12-03.md`、`phase-07-long-form-effective-quality-status-2026-12-03.md`、`phase-07-spend-ledger-bypass-hardening-2026-12-03.md` 与 `phase-07-unresolved-world-effects-guard-2026-12-03.md`。

## 已有实验导出

隔离 Tidal Echo 输出目录含 12 个文件，其中 10 项为数据/计划出口，另有 README 索引和 v8 来源完整性清单。数据出口包括批准 v8 计划、标明非正文摘要的 12 章计划摘要、2026-12-03 导出的 78 条 Writer 版本 JSON/CSV 元数据、7 份人物结构化档案、世界实体与 Canon 摘要、65 个场景与 67 条时间线事件的结构化清单、伏笔状态、计划边界审计和进度快照。10 个 JSON 均可解析，CSV 为 78 行、20 列。第6章v5–v8手工修订后，当前隔离数据库共有82条 Writer 草稿；现有版本元数据和20:27进度快照早于这些修订，需要在成书前重建并同步来源清单。来源清单记录 11 个既有文件的 SHA-256，核验时 0 项哈希不匹配，目录、README 与快照所记录的输出清单一致。它区分显式绑定批准计划 ID/版本/指纹的计划和世界档案，标记 v8 版本的结构化快照，以及未绑定 v8 的版本/运行状态快照。`foundation-manifest.json` 仍指向已归档 v5，且 2/5 文件摘要和 4 类记录覆盖存在缺口，来源清单将其标记为未对 v8 认证。该资料没有冒充完整正文或由正文验证的全书时间线。

逐场景和逐事件 `world_time` 均为空，人物知识记录与正式伏笔台账为空。计划中的伏笔声明没有被提升为正文铺设或回收证据。章节摘要导出明确标记为计划摘要。新增的 foundation/v8 交叉核对确认旧包仍绑定归档 v5，四类 ID 覆盖各少一项，F02 无 v8 payoff 声明，旧时间线也没有与结构化事件直接对应的 ID。另发现两个 active 角色记录同名且档案字段不同，v8 计划仅引用其中一个。另一个只出现在已失效且无场景执行绑定的历史尝试中，身份和来源仍未确认。详细差异见 `phase-07-foundation-v8-cross-reference-audit-2026-12-04.md`。

第4–5章只读语义审阅在两处转场发现缺失的离场/移动/抵达叙述。可见时间标记仍落在批准 v8 章节窗口内，没有发现明确时间矛盾；18个场景的 `world_time` 均为空，因此无法独立核验移动可行性。未据此改写正文。细节见 `phase-07-chapters4-5-temporal-transition-review-2026-12-04.md`。

第6章只读语义审计覆盖 v4 的18条未决裁定，结果为6项混合处理、9项保留未知或等待核验、3项正文未触及。针对复核发现的边界风险，依作者此前指示通过正式手工修订入口创建 v5–v8 并保留历史版本。v8 当前采用、计数3,191，存储 quality_status `STALE`、实时有效状态 `NOT_ASSESSED`。独立复审确认18/18裁定ID仍为 `UNRESOLVED`，但未读取正文，因此v8语义状态保持未核实；正式质量重评待费用闸门允许。详情见 `phase-07-chapter6-unresolved-boundary-semantic-audit-2026-12-04.md`。

输出索引为 `phase07-runs/tidal-echo/output/README-structured-reference-exports.md`，来源完整性清单为 `tidal-echo-export-provenance-manifest-2026-12-04.json`。完整导出边界见 `phase-07-structured-reference-exports-2026-12-03.md`、`phase-07-foundation-export-freshness-audit-2026-12-03.md` 和 `phase-07-foundation-v8-provenance-coverage-audit-2026-12-04.md`。实验目录位于本机 LocalAppData 下，与作者原作品隔离。

## 未完成工作

- 根据现有本地费用闸门恢复真实 Provider 工作，逐章完成并刷新评估第 8–12 章；另按当前 Writer 上下文重建并审核第 1–5 章，满足第 4 章长度合同并处理第 5 章失败状态。
- 取得足够正文证据完成全书人物知识、因果、伏笔、时间线、世界状态和第 6 章未知边界的连续性审查。
- 完成全书文学审读和至少一轮保留原稿、可比较的证据支持修订。AI Critic 不代替真人读者评价。
- 导出完整 Markdown/TXT 小说、正文版章节摘要、最终人物设定集、世界档案、时间线、伏笔回收表、版本记录、文学质量报告、真实模型运行报告、工程问题清单和下一轮路线图。
- 最终核验六项状态并形成成书后的最终报告。当前仓库中的本文件和验收矩阵均为阶段性记录。

## 最终状态结论

目前有真实模型连接和局部能力证据，有多项工程问题修复及回归验证，也有批准的 12 章计划和结构化参考出口。完整小说、全书审校、证据支持修订及最终导出尚未完成，因此不能将本报告标记为最终报告，不能把最终验收状态改为通过。
