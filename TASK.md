# 任务：narrative

> 由自动助手生成于 2026-11-28。目标段是原始任务书，状态段每轮由 agent 更新。

## 当前用户最新执行指示（2026-12-05）

- 用户允许并要求按需并行使用多个子代理；原任务书中的“并发固定为1”“采用单 Agent”不再约束当前执行。仍需遵守阶段依赖、数据安全和验收要求。
- 已验证进展可以适当汇总，由子代理按一段时间的批次提交并推送到当前 GitHub 分支；推送后核验远端 HEAD 与本地一致。无需每个微小改动单独提交。禁止强推或改写远端历史。
- 推送范围限于已完成且通过相关验证的任务材料。不得上传 API Key、凭据、数据库、账本原始数据、Prompt/响应或私密小说正文，也不得上传临时截图和无关文件。
- 不再反复询问供应商账单或新增调用后的余额。用户会主动告知消费过高。不得因停止询问而绕过现有费用闸门、扩大本地限额或修改供应商账户设置。
- 当前线程已有每15分钟检查进展并上传的自动化；按该节奏或阶段性批次上传即可。

## 目标（原始任务书）

# AI Narrative World Engine：第七阶段长期实战升级计划

项目仓库：
https://github.com/hajimi1214/ai-narrative-world-engine

本次项目目标：

修复真实模型接入问题，升级实际创作能力，使用真实模型制作一部完整原创测试小说，并根据真实创作结果进一步改进 AI 小说引擎。

本次不是单纯的软件测试，而是一次完整的 AI 长篇小说实战。

==================================================
一、最高目标
==================================================

最终完成以下成果：

1. 真实模型成功接入。
2. 真实模型可以稳定完成小说生成。
3. 完成一套完整的原创测试小说设定。
4. 完成12章连续长篇小说初稿。
5. 完成人物、剧情、伏笔、时间线和世界状态审查。
6. 完成至少一轮有证据支持的文学修订。
7. 导出完整小说。
8. 根据实际生成中发现的问题升级引擎。
9. 形成完整的工程测试与文学质量报告。

小说暂定名称：

《潮汐回声》

目标规模：12章，约30000～40000中文字。

==================================================
二、执行纪律
==================================================

1. Codex 并发固定为1。
2. 所有工作严格串行。
3. 不同时运行多个 Codex 任务。
4. 优先复用当前已有架构。
5. 不为追求功能数量而增加无意义复杂度。
6. 不破坏原有小说数据、版本和数据库。
7. 不把 Fake Provider 结果冒充真实模型结果。
8. 不把 AI Critic 评分冒充真实读者评分。
9. 不提交、推送或公开 API Key。
10. 所有模型调用必须有真实记录。
11. 不允许伪造生成结果、测试结果或文学评价。
12. 发现问题先复现，再确定根因和修复方案。

允许使用作者已经配置的真实模型和现有账户额度进行本次测试及小说创作。

不得自动充值、购买套餐或修改供应商账户消费限制。

不得因为内部测试 token 额度而无故中断已经授权的合理实验，但必须记录实际用量、未知用量和供应商实际账单状态。

如果供应商账户拒绝请求、余额不足、费用不可确认或出现异常高额消耗，应暂停并报告，不得绕过供应商限制。

API Key 只允许从本地安全配置读取或通过项目现有密钥管理机制使用。

禁止在报告、日志、Prompt、Git 和代码中泄露密钥。

==================================================
三、第一阶段：修复真实模型认证
==================================================

当前已知错误：

MODEL_AUTH_FAILED

API Base URL：

https://newapi.moeraku.com/v1

Model ID：

deepseek-v4.1-flash

Provider：

OpenAI Compatible

首先进行深入诊断：

1. 检查 API Base URL 拼接。
2. 检查鉴权请求头。
3. 检查模型 ID 是否正确传递。
4. 检查兼容接口路径。
5. 检查请求体格式。
6. 检查服务商错误响应。
7. 检查 API Key 是否正确保存和解密。
8. 检查是否存在旧密钥、错误密钥或过期凭据。
9. 检查连接测试与实际 Writer 调用是否使用同一模型路由。
10. 检查错误是否被错误地归类为 MODEL_AUTH_FAILED。

不得通过关闭鉴权、跳过验证或使用 Fake Provider 伪造连接成功。

使用本地设置页安全输入新密钥。

首先发送最小中文测试请求。

认证失败时保留完整的非敏感错误证据，并提出修复建议。

完成标准：

真实模型能够正常返回有效中文内容，模型身份得到记录。

==================================================
四、第二阶段：真实模型能力验收
==================================================

在认证成功后，验证：

1. 普通文本生成。
2. 中文长文本生成。
3. 结构化输出。
4. JSON 解析。
5. 模型上下文处理。
6. Writer 输出协议。
7. Critic 审核。
8. 角色信息传递。
9. 错误重试。
10. token 用量记录。
11. 超时和中断处理。
12. 暂停和恢复。

重点发现 Fake Provider 与真实模型之间的差异。

真实模型未通过的能力不得标记为已验证。

必要时修复最小范围内的兼容性问题。

完成后形成真实模型能力验收报告。

==================================================
五、第三阶段：建立《潮汐回声》完整小说设定
==================================================

创作一部原创科幻悬疑小说。

基本设定：

一座位于海洋上的现代化城市即将迎来百年一遇的超级风暴。

城市预警系统连续发出三次互相矛盾的警报。

其中一份警报的生成时间，竟然早于城市预警系统正式建成的时间二十年。

年轻工程师负责调查事件。

她逐渐发现，城市的历史记录被人秘密修改。

更深层的真相涉及过去的一场灾难、一群幸存者以及她自己的家庭。

小说必须原创，不得照搬现有影视作品、小说或游戏的具体人物和情节。

建立：

1. 世界观档案。
2. 地理和城市设定。
3. 技术规则。
4. 历史事件。
5. 人物档案。
6. 人物关系。
7. 人物目标和秘密。
8. 人物知识边界。
9. 完整时间线。
10. 核心悬念。
11. 伏笔清单。
12. 结局设计。

主要人物控制在5～7人。

主视角固定为女主角的第三人称限知视角。

不允许无故切换视角。

人物必须拥有独立动机、选择和行为逻辑。

完成后先检查设定冲突，不要立即写正文。

==================================================
六、第四阶段：12章三幕式剧情规划
==================================================

第一幕：异常与调查。

第1～4章。

建立人物、世界、异常事件和主要悬念。

第二幕：秘密与代价。

第5～8章。

人物调查深入，关系变化，历史秘密逐渐揭露，冲突升级。

第三幕：真相与选择。

第9～12章。

揭示核心真相，人物面临重大选择，完成冲突解决和人物成长。

每章必须有：

- 章节目标；
- 核心冲突；
- 主要人物；
- 场景安排；
- 信息揭示；
- 人物变化；
- 新增事实；
- 伏笔；
- 需要回收的伏笔；
- 章节结尾吸引力。

必须保证整体故事具有明确的因果关系。

不得为了完成12章数量而加入无意义章节。

==================================================
七、第五阶段：真实模型连续创作
==================================================

使用已经验证的真实模型生成正文。

目标：

12章，每章约2500～3500中文字。

采用逐章生成方式。

每章完成后：

1. 保存草稿。
2. 保存正文版本。
3. 更新角色认知。
4. 更新世界状态。
5. 更新剧情线程。
6. 更新伏笔状态。
7. 更新时间线。
8. 执行事实校验。
9. 执行叙事视角校验。
10. 执行质量审核。
11. 保存章节指纹。
12. 确认章节状态后继续下一章。

禁止将未审核章节错误地当作正式采用章节。

每完成三章进行一次阶段性连续性检查。

任何时候都可以暂停并恢复。

生成失败不得丢失已经完成的章节。

如果真实模型无法满足要求，记录失败，不得用假正文填补。

==================================================
八、第六阶段：深度文学审校
==================================================

完成12章初稿后，进行整本小说审校。

重点检查：

人物：
- 人物是否鲜明；
- 人物是否具有主动性；
- 人物动机是否可信；
- 人物成长是否自然；
- 人物对白是否有辨识度。

剧情：
- 是否存在逻辑漏洞；
- 是否存在无意义情节；
- 冲突是否逐步升级；
- 悬念是否有效；
- 反转是否合理；
- 结局是否成立。

叙事：
- POV 是否一致；
- 是否存在信息泄漏；
- 是否存在重复解释；
- 是否存在时间线矛盾；
- 是否存在人物突然改变性格。

文学表达：
- 中文是否自然；
- 描写是否具体；
- 对白是否机械；
- 情绪是否可信；
- 是否存在模板化句式；
- 是否存在空洞的心理描写。

重点审查读者是否愿意继续阅读。

Critic 的评分只能作为辅助证据。

==================================================
九、第七阶段：针对性优化和重写
==================================================

根据审校结果确定最重要的文学问题。

优先修复：

1. 人物行为不可信。
2. 剧情因果不成立。
3. 人物知识和记忆错误。
4. 伏笔无法回收。
5. 叙事视角错误。
6. 人物对白雷同。
7. 文风机械。
8. 情感不足。
9. 章节节奏失衡。

每次修改必须保留原始版本。

比较修改前后的实际正文。

不得只因为 Critic 分数提高就认为文学质量提高。

对效果不佳的修改允许撤销。

==================================================
十、第八阶段：成书与完整验收
==================================================

完成最终修订后，导出：

1. 完整小说 Markdown。
2. 完整小说 TXT。
3. 小说人物设定集。
4. 世界观档案。
5. 时间线。
6. 伏笔回收表。
7. 章节摘要。
8. 版本记录。
9. 文学质量报告。
10. 真实模型运行报告。
11. 工程问题清单。
12. 下一轮升级路线图。

最终小说保存到独立实验目录，不覆盖作者原有作品。

建议实验目录：

phase07-runs/tidal-echo/

正文必须来自真实模型生成和经过记录的人工修订。

禁止使用占位文字冒充完整小说。

==================================================
十一、引擎升级原则
==================================================

整个过程中发现的问题，按照实际影响进行分类：

P0：数据安全、模型密钥泄漏、正式数据污染、严重状态错误。

P1：认证失败、人物认知错误、叙事视角错误、连续性断裂、恢复失败。

P2：人物塑造、剧情吸引力、文风、节奏和情感质量。

P3：界面美化、非必要优化和其他体验改进。

优先修复 P0、P1。

不要因为发现文学问题就立刻增加新 Agent。

必须判断问题究竟来自：

- 模型本身；
- Prompt；
- 上下文组织；
- 角色记忆；
- 世界状态；
- Writer；
- 导演；
- Critic；
- 系统架构；
- 作者提供的信息。

只实施有明确理由的改进。

==================================================
十二、最终验收
==================================================

必须分别给出：

ENGINEERING_STATUS
REAL_MODEL_STATUS
NOVEL_COMPLETION_STATUS
NARRATIVE_CONSISTENCY_STATUS
LITERARY_QUALITY_STATUS
EXPORT_STATUS

明确哪些已经完成，哪些没有完成。

最终交付：

一部完整的原创测试小说《潮汐回声》，以及一份真实、可追溯的引擎实战升级报告。

采用单 Agent、1并发。

所有阶段严格按顺序执行。

阶段验收后再进入下一阶段。

认证失败时停止后续真实生成，不得绕过认证。

不得自动发布版本，不得提交密钥。

完成最终验收后停止，等待作者决定下一步。

---

## 当前状态（自动生成，2026-12-06）

- 2026-12-06 11:41 +08:00：按「下一步」第1条推进 Provider-disabled 元数据审计，沿用 `USAGE_UNKNOWN` 费用闸门，真实模型继续暂停。合成回归先复现 JSON/CSV 检查后竞争覆盖（2 failed、4 passed），再将版本元数据改为同目录临时文件、flush/fsync、硬链接不覆盖发布；最终元数据/来源清单/结构化导出回归13 passed，Python编译和差异检查通过。Web测试22 passed、类型检查和生产构建通过。未调用真实Provider，未访问作者/创作数据库、实际账本、正文或凭据，未刷新实际导出。详见 `docs/diagnostics/2026-11/phase-07-version-metadata-no-clobber-audit-2026-12-06.md`；本轮仅本地提交，不push。JSON/CSV仍为逐文件发布，冲突失败不冒充两文件事务成功；全书任务未完成，不写DONE。
- 本轮响应式补充验收：六视口下合成书库空态、向导、章节阅读/编辑几何与主要动作可见性通过，320px项目导航Escape关闭和焦点恢复通过；加载/错误/保存重试脚本超时，相关流程不声称通过，编辑数据来自合成响应。自启API/Web及浏览器已关闭；脱敏证据见 `logs/usability-qa/phase07-metadata-publication-2026-12-06/report.md`。
- 用户报告已花费约 ¥23，认为偏高。供应商账单回执未在本机找到，费用字段仍为 `UNKNOWN`。
- Provider 账本约 82% 为输入 tokens，76 次调用超过 100,000 tokens。以约 ¥23 除以账本总 tokens 得到约 ¥1.54/百万记录 tokens，但这只是算术比值，不能代表真实费率或实际账单。
- 隔离运行按步骤阶段归属的用量中，QUALITY_REVIEW 为 40 次调用、4,821,405 tokens，QUALITY_REPAIR 为 32 次调用、3,876,131 tokens。合计占步骤账本已归属 tokens 的 73.0%，其中 86.8% 是输入 tokens，平均每次约 120,799 tokens，约为章节细化单次用量的 11.7 倍。运行账本仍有 36 次调用、1,632,696 tokens 未分配到步骤，不能据此精确计算账单占比。
- 旧连接报告曾记载作者确认供应商控制台限额不高于 ¥10、自动充值关闭，但无账单接口或回执验证。当前约 ¥23 的报告高于该历史数字，结算周期、统计范围和现行设置未知，不能判断原因或将旧限额当作当前保障。
- 真实模型调用保持暂停。没有追加模型请求，隔离服务已停止。
- 2026-12-05 14:24 +08:00：按「下一步」第1条维持 `USAGE_UNKNOWN` 费用闸门，真实模型调用继续暂停；在 Provider-disabled、隔离 SQLite 环境运行 provenance manifest 与结构化导出专项回归，4 passed。未触碰作者数据库、未调用真实 Provider、未读取小说正文或凭据。
- 2026-12-05 14:18 +08:00：执行「下一步」第1条，维持 `USAGE_UNKNOWN` 费用闸门关闭；使用项目 `.venv` 在隔离环境运行 provenance manifest 专项回归，3 passed。未触碰作者数据库、未调用真实 Provider、未改写导出。
- 2026-12-05 14:03 +08:00：执行「下一步」第1条，维持 `USAGE_UNKNOWN` 费用闸门关闭；尝试运行隔离的 provenance manifest 专项回归，但当前运行时缺少 `pytest`，系统 Python 缺少 `sqlalchemy`，测试在收集阶段失败，未触碰作者数据库、未调用真实 Provider、未改写导出。后续需在具备项目依赖的隔离环境重试。
- 2026-12-05 13:26 +08:00：按下一步第1条保持 `USAGE_UNKNOWN` 费用闸门关闭，未调用真实 Provider。完成只读元数据时效审计：11项来源文件哈希及 v8 计划绑定一致，但版本元数据（78份草稿）和进度快照（第6章仍报 PASS）已过期；隔离库已记录79份草稿且第6章v6为 `STALE`。不刷新导出，待获授权的后续成书导出时一并重建。详情见 `docs/diagnostics/2026-11/phase-07-version-metadata-freshness-audit-2026-12-05.md`。
- 2026-12-05 13:36 +08:00：完成下一步第1条的费用闸门复核。现有最新只读审计证据仍确认 `USAGE_UNKNOWN`，未见新的追加支出上限或可安全进行的独立元数据刷新；真实模型生成继续暂停，不重复询问账单，不调用 Provider，也不改写数据库/导出。既有元数据过期项留待授权后的成书导出统一重建。
- 2026-11-29 01:03 +08:00：复核「下一步」第1条，未收到新的追加支出上限；真实模型调用继续暂停，未发起 Provider 请求或产生新费用。
- 自动导演账本记录 13,542,214 tokens，Provider 调用账本记录 14,973,951 tokens。两种统计口径不能相加。历史记录没有 request ID 可关联，后续调用现会在运行、步骤和 attempt 用量账本中保留 Provider request ID。
- 已修复旧运行 `max_tokens: null` 被视为无限预算的问题，并修复重试步骤的用量汇总。
- Critic/Repair 合成提示词投影在 8 场景夹具下各减少 15,544 个字符，未据此声称真实 token 或费用节省。
- Critic 提示投影进一步移除了与独立审核合同重复的事件字段，固定合成夹具减少 748 个字符。事件合同仍完整传给 Critic，Repair 保留完整任务上下文。
- 响应式证据已更新到 `logs/usability-qa/phase07-responsive/report.md`。
- 增加重复任务字段去重之前的全量 API 离线套件结果为 1,559 passed、41 skipped、4,745 warnings，耗时 767 秒。Provider 与 embedding provider 已禁用，测试使用隔离 SQLite。此前复核还修复了作者指导窗口重试的步骤用量重复合并问题。Web 测试 22 passed，TypeScript 检查和生产构建通过。
- 提示投影专项回归 `test_quality_gate.py`、`test_writer.py`、`test_auto_director.py` 共 293 passed。
- 第1至3章质量通过。第4章仍为零字草稿，已有分支检查点，等待费用上限明确后再考虑真实生成。
- 本次续接在 `AI_PROVIDER=disabled`、隔离 SQLite 下复跑候选分支失败恢复与旧运行预算保护测试，8 passed。验证覆盖保留已提交场景前缀、退役失败候选、旧运行空预算采用 100,000 token 默认值，以及达到预算时恢复请求必须显式提高预算。没有触发真实 Provider 请求。
- 隔离工作区只读复核显示旧运行的 30 次修订额度已耗尽（30 个修订草稿、4 个额度耗尽检查点、1 个未提交检查点）。此前恢复请求可将上限提高到 50，新建运行入口上限为 10；随后创建/恢复接口和执行器曾统一限制为 10。2026-11-29 又根据历史 32 次修订调用、3,876,131 tokens 将自动导演每章修订硬上限进一步降到 2，创建、恢复请求都拒绝高于 2 的值，旧设置也会在执行时压到 2。已记录的 30 份历史修订不回退。针对 `STAGNATION_GUARD` 只提交部分场景便使自动导演运行失败的问题，现已改为保存场景检查点并暂停，继续时沿原分支恢复，不进入 Writer。此次修订上限变更后 `test_auto_director.py` 与 `test_author_recovery_stages.py` 共 82 passed、616 warnings，Provider 禁用、隔离 SQLite。追加费用上限仍未明确，因此真实模型调用继续暂停。
- 32 次质量修订 Provider 调用中，28 个修订步骤各调用一次，另 2 步各调用两次。只读校验元数据显示其中一份草稿失败并记录 `MODEL_OUTPUT_INVALID`，另一份通过校验；历史账本没有逐请求的格式解析/grounding 状态，无法确定通过的草稿为何调用两次。未读取输出正文。该限制已补入费用审计。
- Quality Repair 执行追踪现记录每个模型请求的序号、用途、request ID 与安全结果类别/错误码，不写入 prompt 或响应正文；无需迁移数据库。最终代码版本的 `test_quality_gate.py` 为 126 passed、542 warnings，Python 编译和差异检查通过。Ruff 当前未安装，未运行 lint。
- 通用追踪与恢复候选的 `test_recovery_candidate.py`、`test_world_version.py` 复测 60 passed、7 warnings，Provider 禁用。
- 成功 Provider 响应的 request ID 密钥脱敏定向回归通过（1 passed），使用 mock HTTP 响应，无真实请求。
- 本次继续在 Provider 与 embedding provider 禁用、隔离 SQLite 下运行 `test_phase1_model_gateway.py`，32 passed、15 warnings。没有真实模型请求，也没有新增供应商费用。
- 质量提示词投影现仅在 `writer_safe_context.planning_task` 与 `source_manifest.planning_task` 完全相同时省去后者副本。不同的历史任务及缺少 `scenes` 的旧 manifest 均保留原语义。`test_quality_gate.py`、`test_phase4_quality_continuity.py`、`test_writer.py`、`test_auto_director.py` 共 309 passed、1,151 warnings，Provider 禁用、隔离 SQLite。真实 token 节省未测量。
- 费用估算更正：按已完成 3 章对约 ¥23 做线性外推得到的后续约 ¥69 没有可靠预测依据，不用于预算。账本的 ¥300 是实验台账可录入的外层上限，发出请求前仍需账单核对、作者确认供应商账户限额与当前支出、并填写单次费用及 token 预留。当前条件未满足，实验未启动。
- 继续费用控制改进：此前 Worker 预算 guard 只检查已累计用量，不能拦截单次大提示词越过剩余预算。现在它在发请求前使用 `ContextBudgetController.estimate_tokens` 估算消息 tokens，并叠加现有章节输出预留；自动导演、规划、创作和运行时入口均传递提示词给 guard。该本地估算不是供应商 tokenizer 精确值，也不是人民币限额。隔离 SQLite、Provider 禁用下，最终版 `test_author_recovery_worker.py` 10 passed；相关预算、自动导演、规划和运行时测试 104 passed。Python 编译和差异检查通过，未发起真实模型请求。
- 2026-11-28 23:54：按「下一步」第1条继续暂停真实模型调用；本轮未收到新的追加支出上限，也未发起 Provider 请求。恢复条件仍是作者明确给出新的追加支出上限。
- 2026-11-29 00:03 +08:00：再次确认继续暂停真实模型调用；本轮未收到新的追加支出上限，未发起 Provider 请求。恢复条件仍是作者明确给出新的追加支出上限。

- 2026-11-29：按「下一步」第1条继续暂停真实模型调用；本轮未收到新的追加支出上限，未发起 Provider 请求。恢复条件仍是作者明确给出新的追加支出上限。
- 2026-11-29 00:21 +08:00：完成「下一步」第1条；未收到新的追加支出上限，真实模型调用继续暂停。本轮未发起 Provider 请求，未产生新的模型调用费用。
- 2026-11-29 00:33 +08:00：完成「下一步」第1条；未收到新的追加支出上限，真实模型调用继续暂停。本轮未发起 Provider 请求，未产生新的模型调用费用。
- 2026-11-29 00:43 +08:00：完成「下一步」第1条；未收到新的追加支出上限，真实模型调用继续暂停。本轮未发起 Provider 请求，未产生新的模型调用费用。

- 2026-11-29 00:54 +08:00：再次完成「下一步」第1条；未收到新的追加支出上限，真实模型调用继续暂停。本轮未发起 Provider 请求，未产生新的模型调用费用。
- 2026-11-29：请求前 token 预算预检改动完成完整 API 离线回归，结果为 1,569 passed、41 skipped，退出码 0，耗时 574.14 秒。完整输出保存在 `logs/test-runs/phase07-api-suite-2026-11-29.log`。数据库为隔离 SQLite，Provider 与 embedding provider 禁用，没有真实模型请求。
- 本轮只改后端预算检查与文档，没有修改前端布局。六档视口和 token 预算暂停界面的最近浏览器验收沿用 `logs/usability-qa/continuous-writing-browser-0.2.0.json` 与 `logs/usability-qa/phase07-responsive/report.md`，没有在本轮重新启动浏览器环境。
- 真实模型创作仍待作者明确追加费用上限及账单核对。第4章尚未生成，整本小说目标仍未完成。
- 本轮将自动导演每章质量修订硬上限进一步降为2，来源是历史修订调用集中、用量偏高。定向测试 82 passed、616 warnings。若两轮后仍未通过质量审查，分支模式会暂停为 `QUALITY_REVIEW_REQUIRED`，需要作者处理后才能采用；上限不保证每章质量通过，也未实测人民币节省。
- 作者已明确授权后续模型调用追加费用最多 ¥20。供应商公开价格接口于 2026-11-28 更新当前模型峰时费率为输入 ¥2/百万 tokens、输出 ¥8/百万 tokens。隔离账本追加费用闸门已启用，固定 420 条旧调用作为新增额度基线。新请求按峰时费率与 50% 提示词估算缓冲预留，最初单请求输出上限为 8,192 tokens，后来 Writer 连续撞上限后已同步提高到 32,768。未知用量会锁住后续调用，额度达到 ¥20 时自动暂停。供应商账户限额未更改。
- 费用闸门覆盖 Tidal Echo Recorder 的普通与流式请求，也覆盖模型配置页的手动连接测试。未知账单待核对时所有调用入口锁定。价格估算使用输入 token 50% 余量、峰时单价和完整输出上限，供应商账户设置未触碰。
- 隔离运行元数据复核：第1–3章 `QUALITY_APPROVED`，第4章 `OPEN` 分支保留，运行停在 `CHAPTER_SCENE_NOT_COMMITTED`，累计 13,542,214 tokens。恢复接口已允许累计运行 token 预算高于旧运行已用量，当前恢复预设 20,000,000 tokens，Provider 费用闸门仍独立生效。
- 最新最终全量 API 离线回归用 `--cache-clear` 跑完，1,581 passed、41 skipped、4,746 warnings，退出码0，531.77秒。日志为 `logs/test-runs/phase07-final-engine-regression-2026-11-29.log`。费用暂停与 token 恢复输入六档视口浏览器检查通过，使用合成 API、Provider 禁用，证据为 `logs/usability-qa/phase07-cost-budget-responsive-2026-11-29.json`。
- Web 测试22 passed、TypeScript检查通过。标准 Next.js 构建在页面数据采集时因主机内存不足发生 OOM，因此随后用临时单 worker 设置重跑，生产构建退出码0，日志为 `logs/test-runs/web-production-build-bounded-workers-2026-11-29.log`。临时 `next.config.mjs` 设置已还原。
- 费用闸门专项44 passed，世界裁定、状态差异、场景提交与恢复组合专项249 passed。后续连接测试的费用预留、流式调用预算和场景恢复更改已纳入最新全量 API 套件。
- 2026-11-29 13:15 +08 的活动隔离账本快照估算新增费用约 ¥0.3355，预留 ¥0，余量约 ¥19.6645。该快照已被后续调用更新。
- 恢复前隔离运行保存的 `max_retries` 为 30。为控制本次检查点恢复次数，运行设置后来降为1。每章质量修订上限仍由代码限制为2。

## 最新状态（2026-11-29）

以下记录覆盖本文件上方关于真实模型尚未调用、8,192 输出上限、约 ¥0.3355 估算，以及 `max_retries:17` 的旧快照。

- 费用上限为新增 ¥20。作者报告供应商账户总额从约 ¥23 增至 ¥24.5，即账户级增量 ¥1.50。账本用这一汇总增量解除未知状态与 ¥0.430474 预留，同时保留已确认用量峰值估算 ¥3.477696 作为保守额度占用，账面余量为 ¥16.522304。账户增量没有逐调用分配，也未证明未知请求本身恰好花费 ¥1.50。420 条旧调用仍单独归入授权前基线，供应商账户限额未更改。
- 未知用量来自 2026-11-29 15:42:42 +08 开始的一次 `deepseek-v4.1-flash-1017` 请求。内部调用标识为 `model-call-9c11df5cad884b91b86cd05a9d61d4f2--attempt-01`，失败码为 `MODEL_UPSTREAM_ERROR`，Provider 报告了一次调用但没有 request ID 或 usage。该调用在作者报告的账户总额变化期间内，已按账户级汇总对账。单次实际费用仍未知，没有将账户增量摊给该请求或把预留值记作实际费用。
- 已将 Critic 引用校验改为对唯一原文重算偏移，并只在模型提供的同长度区间与引用至少95%逐字符一致时，将引用规范为该区间的准确正文。未通过的必需事件报告可保存为 `REPAIR_REQUIRED`，但仍不能采用章节。自动导演的质量修订计数和历史修订草稿复用都已限定在当前章节，避免把前章草稿带入本章。
- 第4章 Writer 修订稿为2,550词，真实 Critic PASS 经完整质量审计和3项必需事件证据校验后，自动采用到分支并正式设为 `QUALITY_APPROVED`。该 Critic PASS 是对三份已记录真实响应的本地重放，不新增 Provider 请求；后续评分84的 PASS 由真实 Critic 调用产生。第4章正文指纹、Writer 采用状态、质量状态和分支关闭状态均已在隔离数据库核实。
- Critic 提示现对历史场景、角色决策和回忆上下文做紧凑投影；大段中文使用紧凑 UTF-8 JSON，修订稿输入估算由约56,000 tokens降至约23,000 tokens。`deepseek-v4.1-flash-1017` 的 Critic 请求按官方可选思考参数关闭 thinking，并把输出限制为12,288 tokens，费用预留按该上限执行。Writer 和其他模型角色不受此设置影响。三次高上限 Critic 输出为空、消耗32,768 completion tokens 的请求已保留真实账本记录，不删除。
- 第5章首次候选失败原因为 `IMPOSSIBLE_LOCATION`。角色正处在旧港务档案馆，导演提案要求前往潮镜调度中心；提案已经明确声明并授权参与者 TRANSITION，但角色校验仍按普通场景阻止异地决策。现已允许符合目的地及参与者校验的 TRANSITION 决策通过，普通异地场景仍阻止。候选重建后，转场场景成功提交。
- 第5章下一候选在一个 `INSPECT` 世界解析上返回 `WORLD_INFORMATION_MISSING`。只读复核显示该请求没有关联 Canon fact，4项未决信息与12条现有 Canon 没有词项交集。分支服务要求作者确认这类未知世界上下文，不能据此臆造事实。第5章分支保留1个已提交场景，运行状态为 `FAILED / CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED`，第5章尚未生成正文。作者已收到选择补充事实、改场景绕开未决检查，或暂停第5章的请求，等待回复。
- 当前隔离账本为 `ACTIVE`，新增授权后峰值费率估算 ¥5.603142，预留 ¥0，剩余额度 ¥14.396858，已有63次授权后调用，没有未对账未知用量和在途调用。¥24.5账户总额是作者报告的聚合账单，新增¥1.50未分摊到单次请求；前一个未知请求仍有单次成本不确定，但已按汇总账户对账覆盖。此后63次授权后调用的峰值估算已计入，供应商当前账户总额仍未刷新。
- Critic 诊断确认连续高输出由可选 thinking 占满 completion token 窗口引起。对 `deepseek-v4.1-flash-1017` 的 Critic 调用现使用官方 `thinking.type=disabled` 与12,288输出上限，并按此上限预留；非 Critic 调用仍使用原思考设置。Writer 保持32,768输出上限。
- 自动导演 Resume 路径会把显式扩大的 `max_retries` 转交给 Retry 检查点；恢复路由和边界回归通过。
- 最新全量 API 离线回归为1,604 passed、41 skipped。Critic 参数、费用预留和角色转场目标测试254 passed；转场、世界裁定和质量门专项267 passed；恢复重试预算定向测试4 passed。Web 测试22 passed，TypeScript 和单 worker 生产构建通过。全量 API 日志在 `logs/test-runs/phase07-final-current-engine-regression-2026-11-29.log`，第5章候选恢复记录在 `logs/test-runs/phase07-chapter5-transition-retry-2026-11-29.json`。
- 已检查供应商公开站点，发现 `/account/usage` 与 `/account/invoices` 用户中心路由；无认证 HTTP 只能返回应用壳，公开 OpenAPI 路径返回404，没有账单数值。Computer Use 无法验证当前浏览器 URL 是否允许。作者报告的 ¥24.5 是账户级总额，尚无单次请求明细。
- 2026-11-29 20:42 +08：作者再次报告供应商账户总额为 ¥24.5。隔离账本已记录从 ¥23 到 ¥24.5 的账户级增量 ¥1.50，没有分摊给单次请求。追加 ¥20 闸门仍为 `ACTIVE`，恢复前估算已用 ¥5.603142。
- 按作者“继续任务”的指示，针对第5章仅进行1次受控恢复。运行指引要求未获 Canon 支撑的信息继续保持未知，并将场景限制为已确认事实和角色可观察证据。质量修订上限设为2，本次恢复上限设为1次。
- 单次恢复新增15条已记录 Provider 调用，峰时费率估算新增 ¥0.696860。追加额度估算累计 ¥6.300002，预留 ¥0，剩余 ¥13.699998。没有未知或在途费用，供应商实际账单未按这15次调用核对。
- 第5章分支现在暂存6个场景，最新世界运行在8个场景预算内已提交5个后，仍因4项无 Canon 依据的信息停止为 `CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED`。第5章正文仍为0词，未采用正文。自动恢复次数已到4次上限，未再发起请求。继续需要作者补充事实、决定改写调查场景以绕开未决信息，或暂停本章。
- 重新读取隔离数据库中的最新 `UNRESOLVED` 世界裁定后，发现该条的 `missing_information` 实际有5项而非前面记录的4项，且关联 Canon facts 为0。已纠正此前数量并在聊天中告知作者，任务日志不保存具体小说内容。
- 本轮补做隔离 UI 验收，使用端口 8003/3003 的空白 QA 数据库和仅用于验收的合成项目，不访问作者数据库，也没有通过 UI 验收发起模型请求。首页、新书向导、项目总览和章节工作台在 320、390、768、1024、1440、1920 CSS px 的文档宽度均未超过视口；向导提交按钮经页面滚动后在六档视口均位于可视区域。320 px 项目导航打开后，Escape 可关闭并把焦点还给菜单按钮。
- 合成项目使用三章人工规划检查章节工作台，任务未锁定，尚无正文稿。章节工作台正常内容、长中文编辑器、加载及错误状态仍未验收。新书向导只检查了布局和按钮可达性，没有提交建书。
- 为补齐章节正常正文态，在独立 SQLite 和第二组 8004/3004 服务中建立了三章合成项目及5,926字合成中文稿，Provider 禁用。章节阅读页与编辑器在320、390、768、1024、1440、1920 px均无页面横向溢出；编辑框 `scrollWidth` 与 `clientWidth` 相同。320 px时四个可见章节操作都在视口内，高37 px；编辑后取消成功，未改动测试正文。合成项目不含私有小说内容。

## 最新接续状态（2026-12-02）

- 本节原始章节存储状态来自2026-12-02预算暂停检查点，后续有效状态以2026-12-03 `GET /quality` 新鲜度复核为准。数据库存储字段中第1–4、6–7章为采用稿和 `PASS`；有效状态为第1–4章 `STALE`、第6–7章 `PASS`。第5章 v18 有2,900 WriterWordCounter单位，最新正式评估 `CRITIC_OUTPUT_INVALID`；第8章为0字草稿，Auto Director 暂停在 `COST_BUDGET_EXCEEDED`。第9–12章尚无完成稿。
- 批准计划 v8 仍活动，v9 未批准。第4–6章日程冲突仍未解决，65个场景和67条活动时间线事件的 `world_time` 为空，人物知识表、卷连续性快照和伏笔台账均为空。第4章2,550低于配置下限2,700，因此有效质量状态为 `STALE`。完整小说、全文连续性审查和导出均未完成。
- 隔离 Auto Director 暂停于第8章，无 worker claim。最新章节运行累计576次调用、17,617,230 tokens；章8分支为空。API 和 Web 隔离服务已停止。
- 作者确认供应商¥29总额尚未更新，并明确要求不要重复询问，费用过高时会主动告知。当前授权账本为283次调用、5,520,692个确认 tokens、4次未知用量、无在途调用；峰值费率估算¥19.191928，未知用量预留¥0.564982，距现有¥20本地限额尚余¥0.243090。状态为 `USAGE_UNKNOWN`。最近两次成功调用已包含在这些数字中，合计36,897 tokens、估算¥0.103146；其后一次 `WORLD_RESOLVER` 请求在发往 Provider 前被费用闸门拒绝。未询问账单，未修改供应商限额或自动充值设置。
- 在 `test_auto_director.py` 的候选失败恢复测试中补入 `COST_BUDGET_EXCEEDED`，同时覆盖候选重启判定。Provider 禁用、内存 SQLite 定向测试13项通过，日志为 `logs/test-runs/phase07-cost-pause-candidate-restart-2026-12-02.log`。
- 第5章 v18 的只读确定性质量预览指纹匹配，2,900单位处于2,700–3,600配置范围。检测到1项 MAJOR 段落开头重复、2项 MINOR 句首重复，且唯一连续性阻塞为 `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`。一个必需事件有0个已验证事件，5个计划场景节拍均已覆盖；时间线错误和地点冲突计数为0。没有 Critic 评分或正式批准。脱敏结果见 `logs/test-runs/phase07-chapter5-v18-deterministic-preview-2026-12-02.log`。
- 第5章 v18 的 Critic 失败元数据为 `CRITIC_SOURCE_REF_INVALID`，三次尝试后仍失败，没有分数。代码审查未发现可见引用集合与白名单不一致，现有测试覆盖无效引用拒绝与修正。后续该错误仅在 assessment/trace 保存安全整数诊断，不写引用ID、prompt、response 或正文。质量门全套 Provider-disabled 测试152项通过，日志见 `logs/test-runs/phase07-quality-gate-safe-critic-failure-diagnostics-2026-12-02.log`。
- 续接详情见 `docs/diagnostics/2026-11/phase-07-budget-pause-checkpoint-2026-12-02.md`。

## 浏览器验收补充（2026-12-03）

- 隔离 Playwright 验收发现新书向导表单在异步提交失败后没有渲染 `workflowError`。`apps/web/app/page.tsx` 现将错误显示为 `role="alert"`，保留已创建的合成项目并允许从表单重试。
- Home/Library、新书表单错误态和提交加载态在320、390、768、1024、1440、1920 CSS px通过尺寸检查。错误提示、可重试提交按钮在六档尺寸均可见，输入控件无横向溢出。首次延迟失败与后续重试均使用合成 HTTP 503 路由，不触发 Provider。
- Tour 和模型设置对话框在六档尺寸均完整位于视口内；Escape 关闭后焦点返回打开按钮。未输入 API Key，也未提交连接测试。QA 数据库保留3个合成项目，0个 Auto Director 运行。
- `pnpm test` 22项通过，生产构建及类型检查通过。证据为 `logs/usability-qa/phase07-wizard-error-state-2026-12-03.md`、`.json`、`logs/test-runs/phase07-wizard-error-state-web-tests-2026-12-03.log` 和 `logs/test-runs/phase07-wizard-error-state-production-build-2026-12-03.log`。隔离 API/Web 服务已停止。
- 章节工作台用11,340字符合成章节在320、390、768、1024、1440、1920 CSS px重验。修复了移动断点下 `.app-shell` 固定高度/隐藏溢出导致页面无法滚动的缺陷，并让键盘焦点进入取消/保存区时滚动到视口中部。六档均无页面级横向溢出，长正文保存按钮均可见，焦点环可见。
- 章节加载状态、工作台503和重试、编辑取消确认、延迟保存状态、保存503后的内容保留与重试均经 Playwright 合成路由验收。小屏与平板导航可打开、由菜单按钮或遮罩关闭。模拟保存首次503、重试成功，没有请求真实 Provider；保存请求被浏览器路由截获，未改隔离库章节数据。
- 最新 Web 测试22项、TypeScript检查和生产构建通过。证据为 `logs/usability-qa/phase07-chapter-editor-responsive-2026-12-03.md`、`.json` 和 `.cjs`。隔离服务在验收后停止。

## 连续性数据回填审计（2026-12-03）

- 批准计划 v8 有10个唯一伏笔创建引用和9个回收引用，9个回收项均能匹配创建项。已采用章节1–4、6–7对应8项创建声明、4项回收声明。计划声明不证明实际正文已出现伏笔，且创建事件未纳入必需事件 Critic 审核，因此没有从计划填充 `ForeshadowingLedger`。
- 隔离库有65个场景、67条时间线事件的 `world_time` 为空，项目 `current_world_time` 为空；角色知识和知识搜索索引均为0行，角色记忆477行。计划锚点无法推出逐场景具体时间，记忆也不能自动提升为角色已知事实。本轮未回填小说状态数据。
- 第6章已采用正文的无正文文本回显扫描发现20个与未决信息词项重叠的段落候选，其中9段还含通用肯定词，无法据此判断这些句子是无依据断言。结论仍为语义未决，不能把“18项结构化裁定保持 unresolved”扩写成“正文已完成未知边界审计”。
- 进一步两次独立逐项审查仍无法把92条 `missing_information` 与正文段落对应，也无法归类为事实、转述、推测、明确不确定或未涉及。章节状态仍保持原值；无依据断言未证实，但也未被排除。结构化质量 PASS 不替代这一正文级语义审查。无正文的审计记录见 `docs/diagnostics/2026-11/phase-07-chapter6-unresolved-boundary-audit-2026-12-03.md`。
- 本次重做审计核验了当前v4稿与章节指纹一致、32个非空段落及18项 `UNRESOLVED`，但在不把正文回显到工具输出/日志的限制下，语义分类覆盖率仍为0/18：明确保留未知0，明确断言0，转述0，推测0，无法判定18。该结果不证明正文尊重或违反未知边界；没有写入正文或更新质量状态。

## 第5章必需事件证据审计（2026-12-03）

- 当前活动计划仍是批准的 v8。第5章只有一个必需事件 `ch05-hotfix-admission`，五项场景节拍。v9 的额外 `ch05-trace-preserved` 事件未获批准，不能据此补入热修复版本号或签署时间。
- 只读检查确认第5章当前 v18 为2,900 WriterWordCounter单位，章节 `DRAFT / STALE`，v18 是 `AUTHOR_EDIT / ADOPTED`，父版本 v16 保留。隔离库中许峤的场景对话结构有签署、热修复、承认、分歧等线索，一条回合包含四类线索；这支持事件可能已写入场景记录。当前性能回合没有关联该必需事件引用，这些线索不构成正式事件审查，质量数据仍是0项已验证事件。
- 隐去正文的段落结构筛查将两个段落标为语义不明，无法代替逐句复核。v18 最新评估 `CRITIC_OUTPUT_INVALID`，没有分数、有效发现或活动评估。因此保留 v18 与版本链，不作没有依据的改写，也不提升质量状态。脱敏审计见 `docs/diagnostics/2026-11/phase-07-chapter5-v18-event-evidence-audit-2026-12-03.md`。
- 重读隔离库确认第6章场景改写已经完成并采用。当前章节为 `QUALITY_APPROVED / PASS`、2,799单位，活动质量评估86分，采用分支有9个场景；18项世界裁定仍为 `UNRESOLVED`，objective facts、state effects 和 Canon 引用均为0。第6章不是当前待办项。

## 第4至6章时间窗口敏感度复核（2026-12-03）

- v8窗口为第4章10:00–11:30、第5章11:30–12:30、第6章12:30–14:30。段落级审查确认第4章v3第28段的11:12标记仍对应档案地点；第19段的离场提示没有明确时刻或地点关联。按约40分钟行程推算，若11:12后出发则约11:52抵达，但文本未确认离场的实际时刻。
- 第5章v18第2、11、15段有11:31、11:40、11:47时刻；没有一处把这些时刻关联到档案馆、潮镜调度中心或行程。第6段的2分钟、22分钟时长未共享可确认的起止点，因此不能再把它们合并为连续29分钟流程。
- 如果这些时刻对应调度中心活动，条件上可能早于约11:52抵达下界；但文本没有建立地点关联，故不能确认发生时间冲突，也不能确认正文完整呈现出发—抵达顺序。具体出发、到达、时刻地点归属继续保留未知。未改场景时间、批准计划或采用v9。详细证据见 `docs/diagnostics/2026-11/phase-07-chapter4-5-text-time-anchor-audit-2026-12-03.md`。
- 第4–6章当前27个场景和29条活动时间线事件的 `world_time` 全空。逐场景时间仍未知，早期脱敏敏感度计算见 `docs/diagnostics/2026-11/phase-07-chapter4-6-schedule-sensitivity-2026-12-03.md`。

## 第4章长度质量门核验（2026-12-03）

- 第4章现有草稿2,550 WriterWordCounter单位，当前 v8 项目范围为2,700–3,600。其活动 PASS assessment 保存的是旧 `novel-continuity-v2` 报告，该协议没有长度检查，因而历史审计仍可回放通过。
- 引擎现已在当前 v3 长度门覆盖无规划任务的情况，并在质量新鲜度独立检查当前渲染范围。旧 PASS 超出当前长度合同会变为有效新鲜度不通过；再次评估会先将旧活动审批置为 stale，再按当前 v3 门运行。已保留历史报告原语义，未伪造或覆盖旧评估。
- 回归验证：质量门155项、Authoring/Writer 121项通过。SQLite 只读核验确认第4章有效状态为 stale，且行数未变化。隔离数据库仍存有旧 `QUALITY_APPROVED / PASS` 字段，本轮没有执行状态写入或 Critic 调用。
- 当前第4章仍需修订以达到最低2,700单位，且需要后续新鲜质量评估和正式批准。脱敏工程记录见 `docs/diagnostics/2026-11/phase-07-quality-length-contract-hardening-2026-12-03.md`。

## 全章评估新鲜度复核（2026-12-03）

- 隔离库 `GET /quality` 只读核验结果为：第1–4章存储字段仍是 `QUALITY_APPROVED / PASS`，但有效状态均为 `STALE`；第5章最新评估为 `FAILED` 且无分数；第6–7章有效 `PASS`；第8章 `NOT_ASSESSED` 且无当前稿。
- 第1–3章当前章源和结构指纹仍匹配，POV、渲染配置、写作Bible指纹也匹配；当前章节任务仅四个计划身份字段与草稿时任务不同，但将旧任务替换回当前 Writer 上下文后仍不能重现旧上下文指纹，说明尚有其它上下文差异未能从保存元数据单独定位。服务按 `WRITER_SOURCE_CHANGED` 保守置为有效 `STALE`。不手工重绑历史评估到新计划。
- 第4章还额外有2,550单位低于2,700下限。新鲜度接口现在将这一独立原因显式返回。Chapter/assessment/draft/finding 行数在SQLite只读检查前后不变。
- 第1–4章需要基于当前Writer上下文重建/重新评估后才能恢复有效通过状态；这可能需要真实Writer/Critic调用。保持费用闸门，不用Fake Provider刷新正式质量状态。第6–7章无需因本检查重新生成。
- 进一步只读比较第1–3章的11月26日快照确认：第1章在最早快照中已由当前新鲜度检查判为 `WRITER_SOURCE_CHANGED`，当时保存的 v5 计划身份字段仍匹配；第1–2章随后 plan fingerprint 在同 ID/版本/任务下变化，第3章则在这些字段匹配时仍旧 stale。用当前代码比较各快照的组件哈希时，最早基线之后唯一变化组件为 `planning_task`；但最早快照中的整体验证已失配，至少有一项更早组件差异缺少历史数据可核验。额外重建 saved manifest、saved task、titleless兼容及组合候选均未匹配历史指纹。保存的 Writer 指纹没有完整上下文分量快照，故不能归因单一字段或重绑旧评估。详见 `docs/diagnostics/2026-11/phase-07-chapter1-3-context-snapshot-audit-2026-12-03.md`。
- 脱敏只读结果见 `docs/diagnostics/2026-11/phase-07-current-quality-freshness-audit-2026-12-03.md`。

## 长篇有效质量状态修复（2026-12-03）

- 章节总览现按当前Writer草稿ID和正文指纹查找质量评估，并执行 freshness 校验。仅有效 `PASS` 计入通过率；过期评估显示 `STALE`，当前草稿没有匹配评估时显示 `NOT_ASSESSED`。陈旧评分和原因码不再显示。已开始但未评估的章节计入需处理，未开始章节不计入。
- 章节详情对过期评估显示重新审核提示。章节对象原有 `quality_status` 保持存储值，并增加 `effective_quality_status`；工作台读取顶层有效状态。
- 修复“下一章”游标跳过最高编号空章节的问题：最高活动章节未通过当前有效质量门时，工作台继续指向该章；最新章 fresh `PASS` 后再前进到下一计划项。实际隔离库只读调用返回第8章 `NOT_ASSESSED / CHAPTER_SOURCE_NOT_READY`，不再误指第9章。较早章节陈旧状态仍由总览单独显示。
- 章节详情将存储的流程状态标签改为“工作流记录”，避免把留存的 `QUALITY_APPROVED` 误当成当前质量通过。六档联测确认旧存储值与 `STALE` 质量徽标明确并列。
- 新 Writer、作者编辑/恢复和备份重基稿在原有 `source_manifest` 中记录 Writer-context 顶层组件的 namespaced 哈希；QualityRepair继承快照。整体指纹协议及值不变，quality freshness API 只返回白名单组件名，prompt projection 去掉诊断字段。没有历史组件快照的旧稿继续报告通用 `WRITER_SOURCE_CHANGED`，不自动重绑。
- 修复已批准窗口计划可被直接传入 `refine_window_plan` 后原地重写的 P1 风险。当前无版本级历史任务解析路径，因此 approved plan 在模型调用前拒绝输入变化，保留计划/任务/指纹并显式报错；避免悄然使既有 Writer context stale。合成回归锁定该不变式，详见 `docs/diagnostics/2026-11/phase-07-approved-plan-mutation-guard-2026-12-03.md`。
- 对批准的 v8 计划执行只读结构核验：12章任务字段、必需事件/节拍、锁定状态和非空时间/起止锚点均完整；但11个相邻边界仅共享1个状态键，第9章该键存在一处差异，且存在32个前章独有结束键、23个后章独有起始键。键不匹配不等同语义冲突，但表明机器可检查的跨章状态衔接较稀疏。详见 `docs/diagnostics/2026-11/phase-07-approved-v8-plan-structure-audit-2026-12-03.md`。未改已批准计划。
- 状态边界进一步只读列键名：第1→8、9→12的10个边界没有重名共享键；第8→9仅共享 `official_report` 且值不相等；总计32个前章 end-only 键和23个后章 start-only 键。已输出无状态值的边界表 `docs/diagnostics/2026-11/phase-07-approved-v8-state-boundary-key-audit-2026-12-03.md` 和可重复只读脚本 `apps/api/scripts/audit_tidal_echo_plan_state_boundaries.py`，JSON见隔离实验 `output/approved-v8-state-boundary-audit.json`。该差异是复核线索而非语义冲突证明，计划未被改写。
- 本轮 Provider-disabled 全量 API 回归1678项通过、41项跳过；定向 Writer/作者改稿/质量/备份/长篇回归304项通过。全量记录见 `logs/test-runs/phase07-full-provider-disabled-api-regression-2026-12-03-context-components.log`。Web 22项测试通过；章节页最新生产构建成功，使用临时单worker配置后已移除该配置。合成数据、真实本地评估 API 与章节页浏览器联测在320、390、768、1024、1440、1920像素通过，移动/平板导航切换正常，无横向溢出。浏览器捕获的2条错误来自无关`/retcon`后台预取资源不足，页面回退导航成功；章节工作台和长篇API无页面错误。详见 `docs/diagnostics/2026-11/phase-07-long-form-effective-quality-status-2026-12-03.md` 与 `logs/usability-qa/phase07-long-form-effective-status-2026-12-03.md`。
- 本轮对 Tidal Echo 隔离 SQLite 使用只读 URI 和 `query_only=ON` 复核：8章、78个Writer草稿、64项评估、1个运行、129个步骤；第1–4章有效状态 `STALE`、第5章 `FAILED`、第6–7章 `PASS`、第8章 `NOT_ASSESSED` 且无当前稿。Auto Director 为 `PAUSED / COST_BUDGET_EXCEEDED`，用量账本仍标记 `USAGE_UNKNOWN`。检查前后表行数一致，未读取正文或提示词，未调用 Provider。
- 从隔离 Tidal Echo DB 只读导出78条 Writer 版本与64项质量审核元数据至 `phase07-runs/tidal-echo/output/tidal-echo-version-metadata.json/.csv`，字段不含章节正文/提示词/响应；导出脚本 `apps/api/scripts/export_tidal_echo_version_metadata.py`，结构核验确认共78行且正文类字段集合为空。完整小说 Markdown/TXT 和其余书目仍待创作与审校。
- 新续写游标在合成数据库的真实 API 与浏览器联测通过，六个视口均显示下一项为第8章和来源未就绪状态，正文详情显示 `NOT_ASSESSED`。长篇工作流8项测试通过，记录在 `logs/test-runs/phase07-long-form-next-resume-regression-2026-12-03.log`。更新后的 QA 证据在 `logs/usability-qa/phase07-long-form-effective-status-2026-12-03.md`。
- 在 Tidal Echo 独立实验目录生成了版本元数据 JSON 与 CSV，列出78条 Writer 版本、父子版本、状态、字数与关联审核记录；查询只选元数据列，校验输出不含正文/提示词/响应字段。章节8尚无 Writer 版本记录。导出路径为 `phase07-runs/tidal-echo/output/tidal-echo-version-metadata.json` 和 `.csv`，导出脚本为 `apps/api/scripts/export_tidal_echo_version_metadata.py`。这是版本记录交付，完整小说与其余成书材料仍未完成。
- 从隔离 DB 导出权威的已批准 v8 计划至 `phase07-runs/tidal-echo/output/chapter-plan-v8-approved.json`，核验含12章、1卷、3弧及所有必需章节字段。旧 workspace `chapter-plan.json` 仍为较早版本，比较发现其与DB当前v8在第3、5、6章元数据有差异，故没有复制旧文件覆盖权威出口。Story Bible、timeline、角色关系、伏笔、设定冲突文件无可验证的v8绑定，本轮未将其冒充为当前正式导出。详见 `docs/diagnostics/2026-11/phase-07-foundation-export-freshness-audit-2026-12-03.md`。
- 基于上述批准v8计划另外导出12项 `planned-chapter-summaries-v8.json`，逐项标记 `realized_prose_summary: false` 和 `summary_status: PLANNED_NOT_REALIZED_PROSE`。这是计划摘要交付，不能替代已完成章节正文的剧情摘要。
- 增加可重复的只读阶段快照脚本 `apps/api/scripts/export_tidal_echo_progress_snapshot.py`，输出当前有效章节质量状态、连续性结构计数、最新运行暂停状态、本地费用闸门值与现有导出文件清单；不包含小说正文、提示词、模型响应或密钥。生成的 `phase07-runs/tidal-echo/output/phase07-progress-snapshot.json` 核验为第1–4章 `STALE`、第5章 `FAILED`、第6–7章 `PASS`、第8章 `NOT_ASSESSED`，Auto Director `PAUSED/COST_BUDGET_EXCEEDED`，本地费用闸门 `USAGE_UNKNOWN`、预留后余额约¥0.243090。脚本只读隔离 SQLite 并原子写入快照。
- 导出隔离 DB 的结构化参考资料：人物档案7份、世界实体8条、Canon事实12条、剧情线程4条；当前时间线清单65个场景/67项活动事件，但逐场景与逐事件 world_time 全空；实际伏笔台账0条，v8计划声明的创建/回收项分列且不冒充正文证据。数据库导出字段不含章节正文、提示词、响应和角色记忆。产物及限制见 `phase07-runs/tidal-echo/output/README-structured-reference-exports.md` 与 `docs/diagnostics/2026-11/phase-07-structured-reference-exports-2026-12-03.md`，可重跑脚本为 `apps/api/scripts/export_tidal_echo_structured_reference_materials.py`。

## 续接验收（2026-12-03）

- 用户明确要求不要反复询问供应商账单总额，并表示费用过高时会主动告知。账单尚未更新的状态保留为 `USAGE_UNKNOWN`，本轮不再追问，也不修改供应商账户设置。
- 重新运行只读进度快照脚本，修正其输出文件清单落后于结构化资料导出的情况。快照记录的11个文件与实验输出目录11个文件逐项一致；章节有效状态仍为第1–4章 `STALE`、第5章 `FAILED`、第6–7章 `PASS`、第8章 `NOT_ASSESSED`。过程未写入数据库、未读取正文、未调用 Provider。详情见 `docs/diagnostics/2026-11/phase-07-progress-snapshot-export-2026-12-03.md`。
- 本轮 Web 复验结果为 `pnpm test` 22项通过，`pnpm exec tsc --noEmit` 和 `pnpm build` 均通过，摘要见 `logs/test-runs/phase07-web-post-plan-guard-recheck-2026-12-03.log`。随后全量 Provider-disabled API 套件1,679项通过、41项跳过；PostgreSQL专属测试会在SQLite环境下由条件跳过。全量日志见 `logs/test-runs/phase07-full-provider-disabled-api-regression-post-approved-plan-guard-2026-12-03.log`。静态隔离检查未发现测试直连外网，测试仅使用 Provider mock/disabled、内存SQLite或临时库。
- 对历史大输入来源做了独立代码与统计复核。已知的 Critic/Repair 重复场景清单、重复任务事件字段与高修订上限已有投影和上限修复；未发现新的可安全确认的大型重复输入来源。真实 Provider 暂停期间无法测量实际 token 节省，未追加未经证据支持的提示词改动。
- 对结构化导出做无内容回显的格式验收：9个 JSON 全部解析成功，版本元数据 CSV 为78行、20列；README 中明确列出的10个交付文件与实际导出文件逐项匹配。为消除 CSV 扩展名简称的歧义，已将 README 改为完整 CSV 文件名。正文、提示词和响应未读取到输出。
- 13:43重新读取隔离账本并刷新进度快照：费用闸门仍为 `USAGE_UNKNOWN`，供应商总额未对账，无在途请求；11个导出文件清单仍精确匹配。章节有效状态没有变化。本轮未发起 Provider 请求，也不再向用户询问账单。
- 对第6章“保留未知”恢复流程做了引擎旁路审计，发现通用 RecoveryCandidate adopt 路径会将结构有效的 `UNRESOLVED` world resolution 改标为 `VALID`，未检查章节级授权。现已在通用 adopt 路由拒绝所有 unresolved 世界结果，并在候选列表、详情及执行追踪 action projection 隐藏 `ADOPT`；保留 unresolved 的章节分支仍使用原有运行/计划/章节/分支绑定授权路径。新增回归验证返回409且不改候选状态。另新增时间未知回归，确保 `current_world_time=None` 时提交的 Scene 与 TimelineEvent 均保持 `None`。相关定向测试110项通过；最新全量 API 回归1,681项通过、41项跳过。诊断及日志见 `docs/diagnostics/2026-11/phase-07-unresolved-recovery-candidate-guard-2026-12-03.md`、`logs/test-runs/phase07-full-provider-disabled-api-regression-post-unresolved-guard-2026-12-03.log`。

## 续接浏览器验收（2026-12-03）

- 对恢复中心列表与详情页先以隔离 mock、再以新建的合成 SQLite 数据库及真实本地 API 完成 Playwright 浏览器验收。`UNRESOLVED` 候选不显示“采用”，仍显示手动修改/放弃；320、390、768、1024、1440、1920 CSS px均无页面横向溢出，键盘焦点进入“放弃”操作时会滚动至可见区域，最终浏览器控制台无错误/警告。只使用合成数据与 GET 请求，Provider 和 embedding provider 禁用，未访问作者数据库或 Tidal Echo 实验库。记录见 `logs/usability-qa/phase07-unresolved-recovery-2026-12-03.md`。

## 续接账本闸门审计（2026-12-03）

- 只读审计发现 `TIDAL_ECHO_PROVIDER_LEDGER_DISABLED=1` 可使公共 Provider 工厂在活动 Tidal Echo workspace 下跳过记账包装；另发现同时设置 Tidal Echo 和文学实验 ledger 根时，项目连接测试会优先走文学实验账本。现已移除工厂的环境变量绕过、在 Tidal Echo 启动脚本清除该变量，并让项目级连接测试在 ledger 根冲突时 Provider 创建前返回 `TIDAL_ECHO_LEDGER_CONFIGURATION_CONFLICT`。新增回归锁定两条拒绝行为。
- 同次并发预留审计确认连接测试和能力调用共享跨进程文件锁，额度检查、增加预留和原子账本替换都在锁内；未知用量保留额度。本轮未发现可绕过本地限额的竞态，但目前缺少直接的并发多进程回归测试。
- 已增加 Windows/跨平台可运行的双进程回归，令普通 capability 调用和连接测试并发争用一个不足以覆盖两笔预留的账本；验证仅一个预留成功、另一个被额度检查拒绝、账本预留不超限。该测试连续三次单测通过，只使用临时账本文件，不访问 Provider 或数据库。初次回归的一个失败来自测试断言未兼容连接入口包装后的 `COST_BUDGET_EXCEEDED`，已修正测试夹具并复跑确认。
- 定向 Provider-disabled API 测试54项通过；费用预留并发单测连续三次通过。随后针对第6章未知状态修复后，当前全量 API 测试1,685项通过、41项跳过。最新全量日志见 `logs/test-runs/phase07-full-provider-disabled-api-regression-final-unresolved-state-guard-2026-12-03.log`，账本闸门审计见 `docs/diagnostics/2026-11/phase-07-spend-ledger-bypass-hardening-2026-12-03.md`。未调用 Provider、未写入 Tidal Echo DB、未读取密钥或小说正文。

## 续接未知世界状态保护（2026-12-03）

- 复核发现 world-resolution constraint checker 只要求 `UNRESOLVED` 没有 objective facts，却漏掉 `state_effects` 约束。现已要求此结论同时没有 objective facts 和 state effects；仍需列出 missing information。合成回归验证有效路径状态效果会被标记为拒绝，并且运行时不生成 StateDeltaBatch。
- 世界裁决、自动世界循环与场景提交定向测试173项通过；最新完整全量 Provider-disabled API 套件1,685项通过、41项跳过，耗时665.61秒，退出码0。此前一次全量运行的输出捕获在12%处中断，无最终摘要，不计入通过证据。报告与最终完整日志见 `docs/diagnostics/2026-11/phase-07-unresolved-world-effects-guard-2026-12-03.md` 和 `logs/test-runs/phase07-full-provider-disabled-api-regression-final-unresolved-state-guard-2026-12-03.log`。测试使用合成夹具和SQLite，没有调用 Provider、访问Tidal Echo/作者数据库或读取小说正文。

## 续接阶段报告骨架（2026-12-03）

- 新增 `docs/diagnostics/2026-11/phase-07-interim-experience-upgrade-report-2026-12-03.md`，汇总当前六项阶段状态、真实模型/费用闸门、章节有效审核、工程回归证据、已有导出和未完成工作，并明确标注为阶段性报告。所有章节状态按当前有效评估口径，分数仅作 AI Critic 辅助证据。
- 报告对应的只读快照于21:00刷新，费用闸门仍为 `USAGE_UNKNOWN`，估算与预留后仅余¥0.243090，无在途请求。未发起 Provider 请求，没有重复询问账单。完整小说、全书审校、文学修订及成书后最终报告仍未完成。

## 续接资料版本绑定与报告时效（2026-12-04）

- 重新刷新隔离进度快照至09:20，11项文件清单与输出目录一致；费用闸门和章节有效状态未变。没有模型请求。
- Foundation manifest 精确匹配到计划 v5，状态为 `ARCHIVED`，而当前最新批准版本为 v8。设定档案属于旧版绑定，不能认证为当前 v8 资料。计划与明确标为计划摘要的文件才显式绑定 v8。已收窄结构化导出诊断、阶段报告和验收矩阵。
- 阶段报告时间更新至2026-12-04 09:20。API 最新全量回归与Web/类型/构建日志仍为2026-12-03日期；恢复中心六视口验收范围仅为该页面的列表和详情，不代表所有项目页已在该轮复测。

## 续接字数进度核验（2026-12-04）

- 09:10 隔离快照仍显示 `USAGE_UNKNOWN`、供应商总额未对账、无在途请求；章节有效状态为1–4 `STALE`、5 `FAILED`、6–7 `PASS`、8 `NOT_ASSESSED`，11项导出清单与输出目录一致。本轮没有 Provider 调用。
- 只读聚合当前 Writer 草稿计数：第1–7章合计19,773个 WriterWordCounter 单位；第8章无当前稿。按30,000–40,000目标规模粗略比较为下限65.9%、上限49.4%，但总数包含第1–4章过期审核稿及第5章失败评估稿，不能当作通过质量审查的正文长度。计数协议是CJK字逐个计数、连续ASCII字母/数字串每串计1，故与“中文字数”只是近似比较。详见阶段性报告当前章节质量表。本审计未读取正文。
- 09:15 再刷新进度快照，费用状态、章节有效状态、19,773计数单位和11项导出清单均与09:10/09:07核验一致。阶段报告和验收矩阵核验时刻已更新至09:15。未调用 Provider。
- 09:20快照复核后，在当前后端改动工作树上重新验证Web：`pnpm test` 22项通过，`pnpm exec tsc --noEmit` 通过，`pnpm build` 成功，摘要见 `logs/test-runs/phase07-web-post-unresolved-state-hardening-2026-12-04.log`。未访问数据库或调用 Provider。
- 20:27续接只读核验：隔离进度快照与新鲜数据库状态投影一致，来源清单11个哈希、README和输出目录清单均匹配。最新 Provider-disabled API 回归为1,703 passed、41 skipped。已更新验收矩阵与阶段报告中的快照时间和回归结果，未访问章节正文或调用 Provider。
- 新增 foundation/v8 交叉核对报告：旧 foundation 包绑定已归档 v5；当前 v8 的实体、角色、Canon 与故事线 ID 覆盖各缺一项；F02 没有 v8 payoff 声明，旧时间线无可匹配结构化 v8 事件的 ID。未据此推断实质设定矛盾，也未改动批准计划或导出。
- 后续只读核对发现 v8 有7条 active角色记录、仅6个唯一姓名值，其中两个不同ID档案同名且非姓名字段不同。批准计划在12章中均引用其中一条，另一条的4条决策均为 `REJECTED`/`SUPERSEDED`、4次 LLM 性能记录均为 `INVALIDATED`，且无场景执行绑定。该记录疑似来自失效历史尝试，但身份与来源尚未证实，未合并或停用，详见 `phase-07-foundation-v8-cross-reference-audit-2026-12-04.md`。
- 进一步确认预 v8 Auto Director 运行上下文仍保留旧 foundation POV ID，而当前批准计划与第8章运行配置使用 v8 POV 引用。Writer handoff 曾让运行级 foundation 默认覆盖章节任务引用；已改为先尊重用户显式选择，章节计划存在 POV 时由 Writer resolver 解析，计划无 POV 时才回退旧 foundation 默认。`tests/test_auto_director.py` 与 `tests/test_writer.py` 共204 passed，包括三章 C_ENGINE 集成回归；日志为 `logs/test-runs/phase07-writer-pov-plan-reference-2026-12-04.log`。该补丁后未重跑 API 全量套件，未改实验数据库或小说数据。
- 2026-12-04 22:25 后续 Provider-disabled 全量 API 回归覆盖 POV handoff 修复，结果为1,704 passed、41 skipped，耗时550.20秒、退出码0。测试使用 `DATABASE_URL=sqlite://`、Provider/embedding disabled、dotenv disabled及空 API key 环境，未发起真实模型请求或访问实验数据库。日志见 `logs/test-runs/phase07-full-provider-disabled-api-regression-post-writer-pov-fix-2026-12-04.log`。
- 对第4–5章当前 Writer 稿做了只读时间/转场语义审阅：确认两处移动缺少离场或抵达桥接，但未发现明确时间矛盾；18个场景的 `world_time` 为空，不能独立核实移动可行性。未改写正文或质量状态，见 `phase-07-chapters4-5-temporal-transition-review-2026-12-04.md`。
- 第6章v4采用稿的只读语义审计覆盖18条未决裁定，分为6项混合处理、9项明确保留未知/等待核验、3项正文未触及。P30的确定性历史年份判断与P18的来源未知陈述冲突。按作者此前“改写场景并保留未知”的指示，经 `AuthorDraftService.save` 先后创建第6章v5、v6两个单事务手工修订，并保留历史版本。当前v6 ID `536815da-5fbe-4be4-bd92-ee766b8f2f0b`，3,077计数单位，父版本v5；质量状态 `STALE`、当前 assessment ID 为空。两次修订均未调用Provider，账本哈希未变。v6完整句级语义复核及费用闸门允许后的正式重评仍待完成，详见 `phase-07-chapter6-unresolved-boundary-semantic-audit-2026-12-04.md`。
- v6后隔离库当前Writer草稿总数为79份，1–7章当前稿共20,051计数单位；12/03的版本元数据导出（78份）和20:27进度快照早于这些编辑，最终成书导出时需重新生成版本元数据、进度快照并重建来源清单/README索引。
- 用户此前要求每次推进都上传GitHub，之后补充允许由子代理按一段时间汇总提交。已创建15分钟一次的当前线程自动化，检查任务改动、运行相关测试并提交推送安全的代码/报告进展；不上传密钥、数据库、私有正文或临时截图。当前分支为 `main`，上游为 `origin/main`。
- 2026-12-05 15:50 +08:00 已将本轮152个安全项目文件（代码、测试、阶段报告和测试日志）提交并推送到 `origin/main`，提交 `4031681`；推送后本地与远端 HEAD 一致。密钥扫描未发现凭据，SQLite、实验账本、私有章节草稿和临时截图均未纳入该提交。工作区仍留有若干未上传的历史草稿/材料文件，待逐项确认不含私人正文后再按用户要求上传。
- 依据v7独立语义复审的剩余范围风险，经唯一正规手工入口创建第6章v8，ID `2d30a5bd-5398-491d-9727-e41f44cebb57`，父v7，3,191计数单位；仅修订P12-S3、P28-S5、P32-S4，v4–v7历史保留。v8已采用，质量为 `STALE`，尚无新正式评估，账本无新增调用。v8独立语义复核进行中。
- 当前v8独立语义复核只完成了结构与词面核验：18/18裁定ID对应第6章`UNRESOLVED`记录，但语义审查员没有读取正文。因此v8句级语义状态保持未核实，不以词面扫描冒充通过。原因是本项目指令禁止把私人正文写入工具输出/日志，现有安全复审执行路径未能同时满足不输出正文与模型内部审阅。详情已写入第6章语义审计和验收矩阵。
- 当前只读隔离数据库投影（2026-12-05 15:19）：第1–4章`STALE`、第5章`FAILED`、第6章`NOT_ASSESSED`、第7章`PASS`、第8章`NOT_ASSESSED`；当前草稿7章共20,165计数单位、数据库内草稿共82份。账本仍`USAGE_UNKNOWN`，估算¥19.417538、预留¥0.564982、限额¥20，无在途调用。版本元数据78条、进度快照及清单均早于v5–v8，需要最终导出时同步重建。

## 续接版本元数据完整性审计（2026-12-03）

- 对隔离 Tidal Echo 版本元数据导出和进度快照做只读一致性核验：78条记录与计数吻合（8章、78份 Writer 草稿、64项质量审核）；第1–7章各有且仅有一份当前草稿，未发现重复当前稿或父版本不早于子版本的异常。
- 两份导出均声明 `content_included: false`。进度快照显示费用闸门仍为 `USAGE_UNKNOWN`、在途调用为0；真实模型生成保持暂停。本轮仅检查已有导出，不查询或写入数据库、不调用 Provider、不读取小说正文、密钥或凭据。
- 限制：本次是导出级核验，不是数据库即时查询，也不重新判断审核新鲜度；导出时间为2026-12-03 09:50:33 +08:00。证据见 `docs/diagnostics/2026-11/phase-07-version-metadata-integrity-audit-2026-12-03.md`。

## 续接元数据时效复核（2026-12-05）

- 对隔离工作区现存来源完整性清单进行只读复核：11个已登记文件均存在且SHA-256匹配；使用项目Python环境调用清单构建逻辑只读核对当前已批准计划，v8计划ID/版本/指纹仍与导出绑定一致。未写入清单或导出。
- 发现版本元数据仍是2026-12-03导出，记录78份Writer草稿；此前已记录第6章v5、v6修订后隔离库共有79份草稿。进度快照时间为2026-12-04 20:27:16 +08:00，其中第6章 `effective_quality_status` 仍显示 `PASS`，但当前v6状态已是 `STALE`。因此原清单哈希完整只证明快照文件未被更改，不代表快照与当前数据库新鲜度一致；版本元数据与进度快照需要在后续成书导出时重建。
- 全程未调用Provider、未读取正文/凭据、未写入数据库或实验导出。详细脱敏证据见 `docs/diagnostics/2026-11/phase-07-version-metadata-freshness-audit-2026-12-05.md`。费用闸门仍为 `USAGE_UNKNOWN`，真实模型生成继续暂停。

## Continuation metadata audit (2026-12-05)

- Read-only review of `apps/api/scripts/export_tidal_echo_progress_snapshot.py` confirms `REAL_MODEL_STATUS=CONNECTED_WITH_CAPABILITY_EVIDENCE_PAUSED` records prior connection/capability evidence while validation is paused; it does not claim a live model call. This is consistent with the `USAGE_UNKNOWN` spend gate, so no code change or snapshot refresh is warranted.
- Reviewed only the status assignment and existing task record; no manuscript text, credentials, ledger detail, database, Provider, or export was accessed. The spend gate remains closed.

## 下一步

1. 截至2026-12-04 20:27，现有费用闸门为 `USAGE_UNKNOWN`，且预留后仅余¥0.017480。保持真实模型生成暂停在该闸门，继续可独立完成的 Provider-disabled 工程与元数据审计，不重复询问账单。
2. 费用闸门允许后重建第1–4章当前Writer上下文并重新评估；第4章先达到至少2,700 WriterWordCounter单位。针对批准 v8 的第5章必需事件重跑正式质量审核；第6章v8的语义状态仍未核实，须完成安全语义复核后再重评。第4至6章排程仍未解决，日期不明信息继续保留未知，不擅自批准 v9 或选定时间方案。
3. 费用闸门允许后从第8章继续真实模型创作，逐章审核，每三章检查连续性，完成第8–12章。
4. 完成整本审校、证据支持的修订、独立实验目录导出和最终验收报告。
5. 已完成并验证的任务进展可由子代理定期汇总提交并推送到当前 GitHub 分支；每次推送后核验远端 HEAD，不得强推或改写远端历史。

## 约束

- 只改本任务范围内的文件，不动其他项目
- 每次只推进一件事，做完就更新「当前状态」
- 全部完成：在本文件第一行写 DONE

- 2026-12-05 13:47:48 +08:00：按下一步第1条保持 USAGE_UNKNOWN 费用闸门关闭，真实模型生成继续暂停；在 Provider-disabled、隔离 SQLite 环境运行 apps/api/tests/test_tidal_echo_connection.py，22项通过（5条既有弃用警告）。未调用真实 Provider，未访问/写入作者数据库或导出，也未读取正文/凭据。

## 续接元数据导出边界测试（2026-12-05）

- 新增 `apps/api/tests/test_tidal_echo_metadata_exports.py`，使用完全合成的临时 SQLite 覆盖版本元数据 JSON/CSV 与进度快照导出。断言导出字段边界、行数、未评估状态和本地费用状态，并确认合成正文标记、正文/prompt/response 字段不会出现在导出中。
- 在 Provider-disabled 环境运行元数据、provenance manifest 和结构化导出回归，6 passed。测试确认临时 SQLite 文件哈希未变化；没有调用 Provider、访问实验数据库或读取实际小说正文/账本/凭据。

## 续接恢复检查点与第5章状态核验（2026-12-05）

- Auto Director 的第8章恢复检查点因 `MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED` 被正确阻断；记录显示 Provider 调用和 token 均为0，9个场景提交数为0。代码已将此凭据错误分类为需作者处理并保留检查点。本机保险库恢复前不重试该检查点。
- Provider 和 embedding provider 均禁用、使用测试内存 SQLite 复跑恢复定向回归，15 passed、79 deselected；没有连接实验库或调用真实模型。
- 第5章 v18 的正式审核失败码为 `CRITIC_OUTPUT_INVALID`，失败范围是 Critic 的来源引用协议验证，经3次尝试仍失败。12月4日确定性预览记录为 `PASS` 且有3项发现，正式审核状态仍为 `FAILED`，后续需在闸门允许时重跑。未读取正文、未改数据库或导出。

## 续接未跟踪材料安全筛查（2026-12-05）

- 只读筛查未跟踪诊断文件后，没有发现能够确认适合直接公开的旧报告。部分材料涉及小说内容/引文，模型与工程报告涉及 Provider 请求或费用语境，价格/支出报告包含账单信息。
- 未打开章节草稿、修订候选或计划候选；临时 Playwright 图片和未经确认的进度笔记继续留在工作区。未批量暂存文件，也未改动这些材料。

## 续接第5–6章确定性预览（2026-12-05）

- 在隔离实验数据库的只读连接上重跑第5章 v18 与第6章 v8 的 `QualityGateService.preview`。第5章返回3项确定性发现和1项连续性发现，第6章返回6项确定性发现和20项连续性发现。规则码及指纹见 `phase-07-chapters5-6-deterministic-preview-2026-12-05.md`。
- 同一只读快照确认第5章有效状态仍为 `FAILED`，第6章 v8 仍为 `NOT_ASSESSED`；费用闸门 `USAGE_UNKNOWN`，在途调用为0。预览没有生成正式评估，18项 Canon 裁定的语义状态仍未核实。
- Provider 与 embedding provider 均禁用，数据库启用 `PRAGMA query_only=ON`。正文及 finding excerpt 仅在预览服务内部读取，没有序列化到终端、文件或日志；章节指针、草稿/审核行数不变，ORM unit of work 保持干净。

## 续接第1–7章确定性预览状态复核（2026-12-05）

- 在同一隔离只读环境对第1–7章当前采用稿重跑结构化预览。第1–4章均因 `WRITER_SOURCE_CHANGED` 无法生成预览报告；第5章为3项确定性/1项连续性发现，第6章为6/20，第7章为6/8。
- 当前有效状态为第1–4章 `STALE`、第5章 `FAILED`、第6章 `NOT_ASSESSED`、第7章 `PASS`。规则码、指纹及只读边界见 `phase-07-chapters1-7-deterministic-preview-2026-12-05.md`。该预览不替代正式质量评估或第6章未知裁定语义复核。
- Provider/embedding 均禁用，7章指针和计数未变化，ORM unit of work 清洁。脱敏状态投影仍显示费用闸门 `USAGE_UNKNOWN`、在途调用为0，未输出账单明细或正文摘录。

## 续接第1–4章 Writer 上下文时效审计（2026-12-05）

- 第1–4章当前稿 v34/v2/v15/v3 的章节来源指纹仍与当前来源匹配，但重建的 Writer 上下文指纹均不匹配；四稿均缺少可用于定位差异的上下文分项指纹。不能通过直接覆盖指纹来解除 `STALE`，否则会掩盖生成时上下文与当前上下文的差异。
- 后续需在费用闸门允许后按当前 Writer 上下文重新生成或校验并正式评估。第4章还需先达到至少2,700 WriterWordCounter单位。脱敏结构审计见 `phase-07-chapters1-4-writer-context-freshness-audit-2026-12-05.md`。
- 审计使用 Provider-disabled、隔离数据库只读连接，未读出正文或写入数据库。用户最新上传节奏为可积累一段时间后交子代理批量提交推送，现有15分钟自动检查继续有效。
