# 第七阶段真实模型创作预检报告

预检日期为 2026-11-24。仓库版本为 0.4.0-rc.1，检查代码基线为提交 ff09f9d6522adff0659d82b1d5e229a7381f0bcb。

## 后续状态（2026-11-27）

本报告以下预检结论记录的是 2026-11-24 的代码状态，不能代表后续工作。之后新增了 `apps/api/scripts/run_phase07_chapter.py` 和 `apps/api/scripts/run_phase07_c_engine_chapter.py`，分别提供 A/B 与 C_ENGINE 的逐章运行入口，并加入隔离 Fake Provider 端到端验收。4 个任务 × 3 个条件 × 3 章的 36 个章节单元和 12 个三章窗口均已完成验证，涵盖预算检查点恢复、用量记录与正文 SHA-256。普通生成 provider 现支持从隔离环境配置并随 completion 请求发送 temperature、top-p、seed 和 max_tokens。29 项模型网关定向测试通过，覆盖 Settings 到请求体的采样参数传递、连接测试关闭采样参数，以及 disabled/unsupported provider、缺少 API key、凭据解密失败等调用前错误均记为 `NOT_SENT`。调用前失败的 `NOT_SENT` 已持久化到作者卷级运行及步骤记录；该修复后的四个相关 API 模块共 144 passed，随后分组 SQLite 全量回归为 1538 passed、41 skipped。后续加入跨站来源安全与 runtime-provenance 回归后，SQLite 各所属组复跑后的当前总计为 1541 passed、41 skipped。PostgreSQL 各所属组复跑后的当前总计为 1564 passed、18 skipped、0 errors；第二组 447 passed，第四组 506 passed，四组累计耗时 636.91 秒。PostgreSQL 专项 41 项通过，相关 SQLite 检索模块 136 项通过。完整 API 分组清单与逐组日志见 `logs/usability-qa/api-grouped-latest.json`、`api-postgres-full-latest.json` 及对应 PostgreSQL suite 报告。曾有单进程测试在 SQLite schema 初始化触发两次 MemoryError，相关模块单独复跑均通过。

这些离线实现与 Fake Provider 验收不等于真实 A/B/C 试验已经运行。真实试验仍未启动。供应商是否稳定支持 seed、模型标识是否对应不可变版本、真实服务故障后的暂停恢复、供应商费用对账、真实长篇连续性和读者评测仍未完成。采样参数请求传递已有实现与定向测试，但不等于供应商实际遵从或 seed 稳定性已验收。PostgreSQL-only 工程专项在临时 PostgreSQL 16.10 + pgvector 0.8.1 实例上通过 41 项；完整 API 测试也在启用 PostgreSQL 数据库后分组执行，64 个模块汇总为 1538 passed、41 skipped、0 failed。相关 SQLite 检索回归另有 136 项通过。所有 PostgreSQL 验收均使用临时 loopback-only QA cluster，未触碰作者/生产数据库。生产部署、真实负载及账单验收仍未进行。

2026-11-28 仅 schema 的评测准备回归从隔离 workspace 生成 `FROZEN` 记录，validator 通过，36 个章节单元全部保持 `NOT_STARTED`，未发送真实模型调用。冻结快照新增 Python/平台版本、依赖文件、API/Alembic 源码树、`alembic.ini`/迁移模板、A/B/C 入口文件的 SHA-256 及源码工作树 dirty 标志，并纳入冻结设计指纹。记录样例与散列明细见 `logs/usability-qa/literary-runtime-provenance-2026-11-28-final.json`。这一 schema 演练没有冻结真实模型实验，正式 Pilot manifest 仍为计划状态。

PostgreSQL 检索修复后首次单进程 API 全量运行有 1536 passed、41 skipped 和两个 SQLite schema 初始化 `MemoryError`；两个受影响模块复跑分别为 retcon replay 52 passed、writer 109 passed。随后将当前 64 个 API 测试模块交错分成四组顺序执行，累计 1538 passed、41 skipped、0 failed、0 errors，用时合计 558.83 秒。分组结果和单进程资源错误明细记录在 `logs/usability-qa/api-grouped-full-suite-2026-11-27.md`。

## 结论

**预检阻断，未发送真实模型请求。**

当前没有来自作者的真实模型供应商、精确模型版本和费用上限授权。仓库根目录存在 .env，但为遵守不读取密钥的要求，本次没有读取其内容。当前进程中 AI_PROVIDER、AI_API_KEY、AI_CREDENTIAL_MASTER_KEY 环境变量名均未设置，常见本地推理服务命令不可用，端口 11434 与 1234 也没有服务监听。这些检查不能证明 .env 或项目配置数据库没有密钥，只表示本次不能安全确认可用路由。

另外，现有实验和创作入口不能执行用户要求的公平 A/B/C 对照。不得绕过本阶段停止条件，使用模型 UI、Fake Provider 或手工改写条件来填补结果。

## 配置与路由

- 目前支持 disabled 和 openai_compatible 两种生成 provider，代码默认 provider 为 disabled。默认模型名 deepseek-v4-pro 是配置默认值，不能视为当前项目实际模型。
- 项目设置入口为 http://127.0.0.1:3000/projects/{项目ID}/model-config。支持共享模型或分角色模型路由。全自动 Writer 的本次实际路由由项目模型配置和运行设置共同决定。本次未访问作者数据库，实际路由未知。
- 项目 API 密钥设计为通过 AI_CREDENTIAL_MASTER_KEY 加密保存。仓库快速指南指向 scripts/initialize-local-secrets.ps1 与项目模型设置页。不得把 API key 粘贴到聊天或评测记录。启动服务前配置 .env，再在本地模型配置页录入 provider 地址、模型 ID 和密钥。
- 用户发起真实“测试生成连接”本身会产生 provider 请求，可能计费。本次未触发该操作。

## 固定模型与采样控制

ModelRouter 可为 Character、World、Director、Repair、Writer、Critic 解析角色模型，项目也可使用一个共享模型。版本号、供应商快照或模型权重身份由外部 provider/model 标识保证，客户端没有独立校验模型不可变性的能力。

当前 ProjectModelConfig 没有 temperature、top_p 或 seed 字段。OpenAI-compatible completion 请求体只提交 model、messages 和 stream。因此不能通过现有正常入口冻结用户要求的采样参数或 seed。仅记录 prompt/model 指纹不能补足这一点。

## 用量、预算与恢复

- Provider 会记录供应商响应中可识别的 prompt_tokens、completion_tokens、total_tokens 或 tokens。缺少 usage 时将调用分类为 UNKNOWN。
- 自动导演与作者卷级运行有 token 预算、未知用量预留、暂停/重试检查点和恢复路径。Fake Provider 测试覆盖未知用量预留、预算耗尽恢复、退避和检查点恢复。
- token 预算是引擎的本地请求边界，不是美元/人民币费用上限。供应商并发计费、内部重试和未返回响应的请求都需对照供应商账单；当前项目没有强制供应商账单额度的接口。
- 普通章节 Writer 路由本身通过 Provider 调用，但一次直接 WriterProjectionService.render 不等同于自动导演的运行级预算护栏。真实实验若调用多个创作角色，每章可能出现不止一次模型请求，必须先定义运行入口和调用总预算。
- 真实 provider 下的暂停、失败、重试与恢复尚未执行。Fake Provider 回归不能作为真实 provider 的恢复证据。

## A/B/C 条件可执行性

研究协议冻结了 A（基础大纲写作）、B（相同基础 Writer 加记忆与摘要）和 C（完整世界引擎）的定义。当前代码中的 A_BASELINE、B_MEMORY、C_ENGINE 条件逻辑只存在于离线实验记录验证与分析模块，没有创作编排入口可按条件启用或禁用对应机制。

- C 可由现有完整自动创作链路提供部分对应机制，包括角色行动、候选章节分支、Writer、Critic、审核与采用。它可能同时涉及 Director、Character、World、Writer、Critic 和 Repair 多个角色路由调用。
- 现有创作运行没有“基础大纲但关闭正式世界和 Critic”的 A 模式，也没有“复用同一基础 Writer、开启前文摘要和角色记忆但关闭正式世界”的 B 模式。
- Writer 正常流程需要已发生场景和章节任务。手工构造合成场景或直接绕过创作链路调用 Writer，不足以代表协议定义的 A/B 条件。
- 因此目前无法在相同模型、输入、预算和重试规则下公平执行 A/B/C。预检期间没有搭建新引擎或更改条件定义。

## 36 个生成单元与现有评测记录格式

用户要求按 4 task × 3 condition × 3 chapter = 36 个章节生成单元分别记录状态、尝试、用量和正文 SHA-256。第四阶段实验模板及 validator 则把一个 task × condition 作为一条 output，并将评测单位定义为三章连续窗口，总计 12 条 output。它没有逐章运行状态和逐章正文哈希字段。

应在冻结原有任务和量表的前提下，先确认未来实验记录如何同时保留“每章 36 项运行账”和“每任务条件一个三章盲评窗口”。当前没有新增或重解释样本模板。

## 无费用验证

以下测试使用隔离 SQLite、Fake Provider、mocked HTTP 或合成输入，没有真实 provider 请求：

- 模型路由、密钥预检、read-only 连接测试、usage 分类：17 passed。
- 自动导演未知用量、预算恢复、退避与 checkpoint 暂停恢复：6 passed。
- Writer 来源前置条件与 prompt 指纹一致性：2 passed。
- 既有文学试点状态和完整 task-condition grid 检查：2 passed。

运行环境使用 AI_PROVIDER=disabled、空合成 key 和独立临时 SQLite 文件。没有读取仓库根目录 .env，没有连接或查询作者数据库，没有访问本机供应商服务。

## 尚需作者确认

1. **供应商及模型授权。** 指定 provider、模型的不可变版本/完整模型 ID，以及首轮测试和后续实验允许使用的总费用上限与币种。真实测试连接也是一次可能计费的请求。
2. **本机配置。** 将 provider/model 与密钥留在本机 .env 或工作台配置。不要在聊天中发送 API key。本次由于没有读取 .env 或作者数据库，无法确认已有安全配置。
3. **A/B/C 执行前提。** 确认是否允许在现有架构中增加最小条件开关/记录支持。当前条件不能由正常入口公平执行。本次不会为了开始实验而改写条件定义或伪造可比运行。
4. **读者资源。** 完整实验正文生成后需要至少两位独立中文母语读者。若届时尚未安排，可以只准备盲评包，并将 HUMAN_READER_STATUS 保持 NOT_EVALUATED。

## 预检状态

- ENGINEERING_STATUS: PRECHECK_PARTIAL。代码路由、token 分类、运行级预算/恢复与文学记录工具由离线测试覆盖；A/B/C 创建路径和真实 provider 的恢复未验收。
- REAL_MODEL_STATUS: BLOCKED_NOT_AUTHORIZED_AND_UNCONFIRMED。真实 provider/model 配置无法安全确认，且未给定费用上限授权。
- LITERARY_QUALITY_STATUS: NOT_EVALUATED。无真实正文或读者数据。
- HUMAN_READER_STATUS: NOT_COLLECTED。
- COST_STATUS: UNKNOWN_NOT_AUTHORIZED。内部 token 边界不能等同供应商费用上限。
- RELEASE_READINESS: BLOCKED_FOR_PHASE_07_CLAIMS。没有真实长篇与读者质量证据，不能声称已证明引擎具有长篇创作价值。

完成无费用预检后即停止。未发送真实模型调用，未修改 pilot-manifest.json、评分量表或实验条件，未接触作者作品数据库，未提交或推送任何内容。
