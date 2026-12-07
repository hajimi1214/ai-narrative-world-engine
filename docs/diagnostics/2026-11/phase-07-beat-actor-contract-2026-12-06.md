# Phase 07 节拍责任角色契约修复

初次记录为2026年12月6日，最后更新为2026年12月7日，时区为 Asia/Shanghai。

## 实战发现与根因

第3章 v15 的只读审计发现，正文15个段落涉及一名计划角色，而该章10个正式场景的参与者、性能参与者及行动回合均缺少该角色。保存稿的来源清单与正式记录一致，Writer 安全投影据此构造人物上下文。生成时计划与当前批准计划均包含该角色，因此问题发生在场景参与和节拍完成证据的生成、验证阶段。

导演将章节 `cast_refs` 用作候选角色范围，原有节拍覆盖检查接受引用、别名或文本匹配。具名角色承担的节拍缺少执行者约束，导致其他角色的记录也可能满足覆盖检查。相关实现位于 [director.py](../../../apps/api/app/director.py) 和 [autonomy.py](../../../apps/api/app/autonomy.py)。

## 当前实现

结构化 `scene_beats` 条目增加可选字段 `responsible_actor_ref`。字段值必须是本项目的角色 ID，且包含在章节 `cast_refs` 中。空值、其他项目角色、缺少 cast 绑定等情况返回 `PLAN_BEAT_ACTOR_REFERENCE_INVALID`，并附带字段路径。规范化的 `event_spec` 和 `event_contracts.scene_beats` 保留该字段。相关实现见 [planning.py](../../../apps/api/app/planning.py)。

计划范围再生成、章节任务 PATCH、计划批准、批准章节任务读取和即时生成任务入口均检查该显式角色约束。手工 API 入口通过 `PLAN_REFERENCE_INVALID` 响应携带具体引用错误。即时任务生成在保存任务前校验引用。实现见 [api.py](../../../apps/api/app/api.py) 和 [auto_director.py](../../../apps/api/app/auto_director.py)。

运行时按未完成节拍的责任角色聚焦任务，通过 `focus_scene_beat_actor_refs` 将当前角色要求传给导演。导演在当前场景候选中加入该聚焦角色。后续节拍的角色要求随进度单独安排。实现见 [autonomy.py](../../../apps/api/app/autonomy.py) 和 [director.py](../../../apps/api/app/director.py)。

显式责任节拍的完成证据要求同一条回合同时具有对应的 `scene_beat_refs` 引用和 `actor_character_id`。引用可以是该节拍的稳定 `event_ref`、标签或已声明别名，执行者还必须属于对应提案的 `participants` 及性能的 `participant_order`。未满足的责任以 `{event_ref, responsible_actor_ref}` 记录在 `uncovered_scene_beat_actors` 中。实现见 [autonomy.py](../../../apps/api/app/autonomy.py)。

## 阶段状态与兼容行为

中间场景缺少责任角色证据时保持 `IN_PROGRESS`，允许继续编排和暂存。最终章节验证仍缺少显式责任证据时，返回 `valid=False`、`status=IN_PROGRESS`、`chapter_complete=False`，调用方使用 `CHAPTER_TASK_CONTRACT_FAILED` 阻止章节完成。

字符串节拍和没有 `responsible_actor_ref` 的结构化节拍沿用现有引用、别名及文本覆盖规则。这类任务的报告沿用既有字段结构。实现复用现有计划 JSON 和回合记录。

## 独立审查与已完成验证

初版定向合成回归12/12通过，路由级定向用例7/7通过，覆盖角色引用、cast 绑定、旧计划兼容、导演聚焦、同回合执行证据、参与者约束和计划更新失败时的保存状态。这些记录对应当时版本。

独立审查随后复现并修复了完成谓词遗漏责任缺口、非分支多场景最终验证丢失历史证据、恢复入口跳过责任验证，以及自动读取批准计划时遗漏历史聚合的问题。当前普通推进和暂停恢复均按同一运行、同一项目、`COMMITTED` 状态及同一 `chapter_plan_id` 汇总证据。恢复时排除当前 performance，由验证器合并一次。隐式责任任务在聚焦之前解析实际批准任务，无责任字段的旧入口继续沿用原流程。

新增回归中的活动运行切换已加入显式 `flush()`，消除随机 UUID 更新顺序触发单活跃运行索引的测试前置问题。最终必要定向验证为 **10 passed、95 deselected，14.75秒**，覆盖隐式任务两场完成、普通与恢复入口跨章隔离、历史运行和项目隔离、未提交证据排除、中间继续和最终阻断。最终独立 diff 复审结论为可合入。相关用例见 [test_autonomous_world_loop.py](../../../apps/api/tests/test_autonomous_world_loop.py)。

Web 单元测试 **22/22通过**，TypeScript 和生产构建退出码均为0。构建仅使用临时环境参数，未修改构建配置。书库、新书向导、项目导航、阅读器与编辑器在320、390、768、1024、1440、1920 CSS px的核心205项与补充状态81项断言全部通过，涵盖长中文、加载、空态、失败重试、键盘焦点、弹窗和动效控制。56个 Web 源文件与验证基线一致，后续代码修改限于 API。向导截图已统一到表单顶部16 CSS px，六档输入可见且提交按钮可滚动到达。

上述工程验证均使用隔离合成数据，真实 Provider 调用为0。五个生产文件曾完成语法编译，最终改动由定向运行加载验证，`git diff --check` 通过。本地证据保存在受忽略的 `logs/usability-qa/phase07-responsible-actor-final-2026-12-07/`。

## 验收范围与剩余工作

- 完整 API 回归曾运行后中断，没有完整终态。隔离工作目录缺少 Alembic 相对输入造成的9项环境失败，补齐输入后定向9/9通过。按作者最新要求缩减重复测试，最终补丁采用必要定向回归和独立 diff 审查，未重跑完整 API suite。
- 浏览器验收采用独立合成数据库。新书创建没有实际提交，章节保存异常与重试使用合成路由响应。202文件摘要仅覆盖浏览器验收时段，后续 API 修复由单独的定向用例和复审覆盖。
- 第3章来源约束修订已通过 `AuthorDraftService.save` 保存为 v16，回读内容指纹与候选一致，质量状态为 `STALE`。私有阶段稿已刷新为当前已保存的7/12章，合计20,191个 WriterWordCounter 统计单位、19,354个汉字，Markdown 与 TXT 均完成逐章内容回读比对。第1、3、4、5、6章待新的质量评估，第8至12章未完成。
