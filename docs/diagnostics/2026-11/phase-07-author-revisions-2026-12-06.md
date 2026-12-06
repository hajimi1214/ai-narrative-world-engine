# Phase 07 留痕正文修订

日期为2026年12月6日，时区为 Asia/Shanghai。

## 第1章 v35 已保存

第1章当前稿 v34 经逐句审阅后，仅对两段作有来源支持的收束。P005移除了无来源队列机制描述并保留状态未知，P022删除与P008完全重复的通知句。候选保留45段，其中43段原样不变，WriterWordCounter由2,973降至2,929，仍在2,700–3,600单位合同内。汉字数为2,697。

独立复核完成24项机械、上下文绑定和语义检查，正文与补丁正反重放一致，当前安全上下文重建与 v34 来源清单一致。通过正常 `AuthorDraftService.save` 保存并采用为 v35，重新连接读取确认正文、父版本和当前指针，其他章节指针、受保护表摘要和费用账本均未变化。无 Provider 调用。流程状态保持 `DRAFT`，正式质量评估为空，有效质量状态为 `NOT_ASSESSED`。

私有保存核验见 `evidence/author-edit-saves/chapter01-v35-20261206T110918Z/save-verification.json`。完整正文、补丁、候选和独立语义证据留在隔离实验工作区。

## 第4章 v4 已保存

第4章父稿 v3 为2,550个 WriterWordCounter 单位。候选保留46段，通过3处动作、感官及人物选择扩写补足篇幅，并收束证据范围。独立审查发现目录题名及时间码存放答复两项来源缺口，随后修正相关5段。

第二次独立复核通读父稿与最终稿全部46段，检查12处补丁、9个场景、18条回合、13项裁定和66条缺失信息。17项验收全部通过，修订范围内残留阻断和新增重大事实、技术、时间或 POV 风险均为0。12处补丁正反重放一致，34段逐字保留。文学比较确认两处扩写增加具体表现，另一处效果有限，行政问询重复仍需后续整章审校。

通过正常 `AuthorDraftService.save` 单事务保存并采用 v4。当前稿为2,835个 WriterWordCounter 单位、2,814个汉字，达到当前最低2,700单位的长度合同。重新连接读取确认保存正文与已审候选相等，父稿 v3 正文保留，版本链完整。Writer 草稿由83份增至84份，其他章节指针及受保护来源表摘要一致，账本摘要相同，Provider 调用数为0。

候选磁盘文件使用 CRLF，数据库正文按正常作者入口规范化为 LF。独立报告分别登记原始文件和规范化正文 SHA-256，保存时按规范化正文核验。第4章保存的流程状态为 `DRAFT/STALE`，当前质量评估为空，有效质量状态为 `NOT_ASSESSED`。

私有保存证据位于 `evidence/author-edit-saves/chapter04-v4-20261206T093509Z/save-verification.json`。第二独立语义与机械报告均位于 `evidence/literary-revisions/chapter04-v3-minimal-author-edit-20261206T082359Z/`。正式剧情覆盖、揭示最低证据及最终文学验收继续待办，保留的假说尚未提升为完成揭示。

## 第5章 v19 已保存

第5章 v18 的最小收束候选保留42段，9段内共12处补丁。新增P007/P010/P011经另一名审查员增量复核，删除无来源的穷尽成因断言，将记录生成与附件状态保留为待确认，并移除缺少证据的完成结果。既有时标保留，但未被认定为结构化时间线事实或附件完成时间。正式场景 `world_time` 仍为空。

独立复核确认12处补丁正向重放得到候选、逆向重放恢复父稿，数字序列不变。必需事件的既有语义审查结论为实质满足，整章正式审核仍待执行。通过正常 `AuthorDraftService.save` 保存并采用 v19，正文为2,876个 WriterWordCounter 单位、2,787个汉字。候选、绑定 payload 与实际落库正文 SHA-256 一致，重新连接读回通过，父稿 v18 保留。

Writer 草稿由85份增至86份。其他章节指针和87张受保护表摘要一致，费用账本摘要一致，Provider 调用数为0。第5章有效质量状态为 `NOT_ASSESSED`。

私有保存证据位于 `evidence/author-edit-saves/chapter05-author-edit-20261206T120359Z/save-verification.json`。独立复核及绑定 payload 位于 `evidence/semantic-reviews/chapter05-v18-hotfix-admission-20261206T100806Z/`。正文、补丁和来源内容继续保存在私有工作区。

## 第6章 v9 已保存

私有内部审阅实际覆盖第6章 v8 的32段、130句、18项未决裁定及92条缺失信息细节。审阅确认1项阻断级范围矛盾、2项主要证据边界风险，并记录其他范围歧义和次要问题。

修订候选实施32处句级替换，覆盖14段，保留32段和既有时间标记。独立复核通读原稿与候选，并检查12条 Canon、5条揭示约束、18项未决裁定和18条 POV 回合。6项目标问题完成收束，32处修改全部可接受，新增语义阻断和重大事实、技术结果、POV 或排程风险均为0。开篇的一项次要重复仍保留。

通过正常 `AuthorDraftService.save` 在单一事务中保存并采用 v9。WriterWordCounter 由3,191增至3,236单位，汉字计数由3,077增至3,131。父版 v8 正文保留，版本链完整。随后重新连接读取数据库，并由独立审查员把既有语义结论绑定到实际 v9 的正文摘要、当前指针及相同来源集合。

保存前已生成私有数据库备份。数据库内 Writer 草稿由82份增至83份。除章节、Writer 草稿与质量评估表外，其余表的逐行摘要相同，其他章节当前稿指针相同。费用账本摘要相同，Provider 调用数为0。

该次第6章保存后的流程状态为 `DRAFT`，保存的质量状态为 `STALE`，当前质量评估为空。正式质量审核仍待执行。

私有保存证据位于 `evidence/author-edit-saves/chapter06-v9-20261206T085956Z/save-verification.json`。独立落库绑定证据位于 `evidence/semantic-reviews/chapter06-v9-independent-persisted-review-binding-20261206T090441Z.json`。

## 第6章 v10 已保存

第6章 v9 的后续修订仅改变32段中的P001，明示批准任务及正式场景已有的地点。独立复核确认地点绑定、保存来源指纹与当前 Writer 上下文指纹一致。修订未新增出发、抵达、耗时或时间桥接，正式场景 `world_time` 仍为空。

通过正常 `AuthorDraftService.save` 保存并采用 v10，正文为3,240个 WriterWordCounter 单位、3,135个汉字。候选、绑定 payload 与落库正文 SHA-256 一致，重新连接读回通过，父稿 v9 保留。Writer 草稿由86份增至87份，其他章节指针、87张受保护表和费用账本摘要一致，Provider 调用数为0。

第6章有效质量状态仍为 `NOT_ASSESSED`。本次为已有地点的增量语义复核，正式整章质量审核继续待办。

私有保存证据位于 `evidence/author-edit-saves/chapter06-author-edit-20261206T120723Z/save-verification.json`。独立复核及绑定 payload 位于 `evidence/literary-revisions/chapters04-06-transition-semantic-review-20261206T100404Z/`。

## 第5至6章保存后预览

对保存后的 v19 与 v10 执行 `QualityGateService.preview` 只读预览。两章均没有当前正式评估，故有效质量状态仍为 `NOT_ASSESSED`。预览请求没有发起 Critic。

第5章 v19 的字数为2,876，处于2,700至3,600单位合同内。确定性风格提示为 `REPEATED_PARAGRAPH_OPENING` 1项和 `REPEATED_SENTENCE_PREFIX` 2项。必需事件 `ch05-hotfix-admission` 在独立语义复核中被判定为实质满足；只读预览因没有正式事件审核记录，仍返回1项 `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`。该提示不是正式质量否决。

第6章 v10 的字数为3,240，处于相同长度合同内。确定性风格提示为 `REPEATED_SENTENCE_PREFIX` 6项。两个必需事件尚无正式审核记录，预览返回2项 `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`。地点与批准计划中的既有地点相符，时间桥接仍保持未决，未提供出发、抵达、耗时或通知完成事实。

第5、6章预览前后 SQLAlchemy session 均无 dirty/new/deleted 对象，实验数据库 SHA-256 保持一致，未调用 Provider。

## 正式审校费用闸门

第6章 v9 在采用分支来源链路修复前的只读预览返回6项 `REPEATED_SENTENCE_PREFIX`、2项 `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED` 和18项 `WORLD_RESOLUTION_LINEAGE_MISSING`。修复后以同一保存稿重新预览，18项已由v4确认符合作者授权的保留未知路径，剩余连续性发现为2项 `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`。两次预览均未创建正式评估。第7章在v4连续性协议下的预览保留5项必需事件待审，没有世界裁定来源缺失发现。

按正常 Critic 路由构造实际完整提示，并通过现有估算与预留函数计算单次请求。输入估计为23,467 tokens。保留完整输入时，即使输出上限仅为1 token，所需预留也为70,410微元，默认12,288输出 tokens 时为168,706微元。当前可预留余量为17,448微元，因此这次完整正式审校受现有额度约束。

上述核验使用 SQLite 只读 URI 和 `query_only=ON`，数据库与账本摘要前后一致，Provider 调用数为0。最小中文连接测试已通过，其单独证据见 `phase-07-minimal-real-model-authentication-2026-12-06.md`。

第4章 v4 的实际完整 Critic 提示估计为23,435输入 tokens，单次请求保留1个输出 token仍需预留70,314微元，默认输出上限时为168,610微元。该章只读预览返回3项句首重复提示及3项必需事件待审提示。两章预览均未产生正式质量评估。

## 当前版本与七章工作稿导出

此前在私有 `export-snapshots/20261206T093656Z/` 新建数据库备份快照，并复用现有导出程序生成版本元数据 JSON/CSV、有效质量进度快照和来源清单。该历史快照收录84份 Writer 草稿、64条质量审核与8条章节记录。11项来源摘要及12份产物库存当时均核验通过。

最新私有结构化快照位于 `export-snapshots/20261206T121218Z/`，第1至7章 Markdown/TXT 工作稿位于 `working-manuscript-snapshots/20261206T121218Z/`。快照汇总87份 Writer 草稿、64条质量审核与8条章节记录。7章保存正文合计20,431个 WriterWordCounter 单位、19,596个汉字。

独立只读复验44/44通过、0失败，覆盖11项来源摘要、12份结构化产物、4份工作稿文件及6项清单绑定。以只读快照数据库调用原生导出重建的 Markdown/TXT 与已保存工作稿逐字节匹配。快照只包含七章工作稿；第8至12章未完成，正式审核、全书连续性审查、最终文学修订及完整成书导出仍待完成。

较早的 `export-snapshots/20261206T093656Z/` 元数据收录84份 Writer 草稿、64条质量审核及8条章节记录，其相应工作稿导出合计20,495个 WriterWordCounter 单位、19,662个汉字。该旧快照早于第1章 v35、第5章 v19和第6章 v10，不代表当前采用版本。

| 章节 | 当前版本 | 有效质量状态 |
|---|---|---|
| 第1章 | v35 AUTHOR_EDIT | NOT_ASSESSED |
| 第2章 | v2 | STALE |
| 第3章 | v15 | STALE |
| 第4章 | v4 AUTHOR_EDIT | NOT_ASSESSED |
| 第5章 | v19 AUTHOR_EDIT | NOT_ASSESSED |
| 第6章 | v10 AUTHOR_EDIT | NOT_ASSESSED |
| 第7章 | v2 | STALE |
| 第8章 | 无当前稿 | NOT_ASSESSED |

来源结构化支持材料保留各自原有导出时间。9:36快照生成时，原实验数据库、账本和当时的导出摘要一致。12:12工作稿快照的章节指针、质量状态和正文导出经只读复验。完整小说与最终批准稿导出仍待后续创作、审核和修订。

## 完成范围

批准的剧情计划仍为 v8。第1章 v35、第4章 v4、第5章 v19与第6章 v10的正文修订和版本保存已完成，整本文学审校、正式质量批准、第8至12章创作及完整成书导出继续保留待办。

本文仅公开修订范围、计数、流程状态及证据索引。正文、句级补丁、来源细节、数据库备份和逐调用费用记录保存在私有隔离工作区。
