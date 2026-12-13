# 中文长篇小说工作台使用指南

本指南面向本机单作者使用。主要流程是创建作品、选定方向、规划章节、生成或手改正文、审核采用、封卷、备份并导出。模型生成结果仍由作者决定是否采用。

## 1. 安装与启动

### 环境要求

- Windows 10/11
- Python 3.12
- Node.js 20 LTS
- pnpm 10
- uv 0.11 或兼容版本

首次安装在仓库根目录执行：

```powershell
py -3.12 -m pip install uv
uv sync --locked --extra test --python 3.12
cd apps/web
pnpm install --frozen-lockfile
cd ../..
```

双击 `start-platform.bat`，或在 PowerShell 运行 `.\start-platform.ps1`。启动器会准备本地 SQLite、执行兼容迁移、启动 API 和网页，并在服务未就绪时保留错误日志。

- 作者工作台地址为 `http://127.0.0.1:3000`
- API 健康检查为 `http://127.0.0.1:8000/health`
- 默认数据库为仓库根目录的 `narrative.db`
- 默认 AI 提供方是禁用状态，首次使用前不会自动发起模型调用

PostgreSQL 仅用于开发或专项环境。Compose 服务只绑定到本机地址，并要求在当前 shell 设置非空的 `POSTGRES_PASSWORD`。普通作者无需安装或启动 PostgreSQL。

已有数据库会先备份再升级。保留 `narrative.db`、生成的迁移备份和 `.env`。不要用测试数据库替换真实作品数据库。

## 2. 配置模型

首页的“测试模型”可在创建小说前验证连接。模型请求可能产生供应商费用。确认服务地址、模型名和供应商计费方式后再测试。

生成模型可在本机环境变量或项目的模型设置页配置。项目设置页可将密钥保存为本地加密凭据。保存项目密钥前，先在根目录运行一次：

```powershell
.\scripts\initialize-local-secrets.ps1
```

脚本会把生成的 Fernet 主密钥写入被 Git 忽略的 `.env`，不会把密钥值打印到终端。已配置的主密钥不会被覆盖。该密钥不能从作品备份中恢复。遗失后，已保存的项目密钥无法解密，因此应使用本机受保护的密码管理方式另存一份。

你也可以完全不把提供方密钥存入项目设置，而在启动平台前通过本机环境变量设置 `AI_API_KEY`。不要把真实密钥写进 `.env.example`、Git、截图或问题报告。

向量检索属于可选能力。没有配置 embedding 模型时，仍可使用基本规划和创作工作流。启用前在模型设置页单独测试向量服务。

## 3. 创建作品与确定方向

点击“开始新小说”，选择最接近手头材料的入口：

- **从一句灵感开始**：只有前提或冲突时使用
- **从已有大纲开始**：保留已有结构并补齐整本合同
- **从已有正文继续**：用已有片段规划后续长篇
- **导入世界观**：先建立世界边界
- **空白创作**：逐项填写主题、类型和主角

选择工作方式时：

- **作者主导卷级创作**适合持续写作。作者提供大方向，系统按卷生成当前章节窗口
- **自动导演**由系统推进更多规划与章节环节，默认仍需要作者确认整本方向
- **仅整本规划**先生成方向或规划，不启动连续正文生产

默认按有限 token 预算运行。预算耗尽时任务停在可恢复检查点。只有明确了解计费与运行范围后，才选择不限预算。系统拿不到用量时会标记为未知并预留预算，不能把该值视作供应商账单。

先检查书级前提、叙事视角、主角欲望、故事冲突、结局方向和禁止内容，再确认方向。模型生成的规划不是作者已经确认的设定。

## 4. 规划与连续写作

在整本规划中核对卷目标、故事弧、章节任务、必需事件、禁止揭示和伏笔。章节任务越具体，后续越容易定位偏差。修改书级方向后，应复核受影响的章节任务。

作者主导模式按滚动窗口生成任务。进入章节工作台后可预览 Writer 上下文、生成正文、运行质量检查、生成修复稿或直接编辑工作稿。质量状态和正式采用是两个不同状态。编辑正文会创建新版本，旧质量报告随稿件变化而过期。

作者手改前先暂停正在运行的自动任务。保存后重新运行质量检查，再批准或采用。旧稿仍保留在版本历史中。恢复历史稿会另存为新版本，不覆盖原历史。

“AI 实况”显示运行阶段、最近更新、失败状态和恢复入口。关掉浏览器不会主动取消本机任务。重启 API 后回到原项目导演台查看检查点。若显示等待重试、预算不足或需要作者处理，按页面给出的操作继续、提高预算、重试或接管。

自动跨卷默认关闭。要启用时，在作品级设置中打开后再确认下一卷的目标、冲突、结束状态和连续性承接。系统先封存当前卷并保存快照，再按同一自动运行的剩余预算推进。下一卷信息不完整时，运行会停在原检查点等待补充。

## 5. 审核、采用与封卷

质量报告可以包含必需剧情事件或伏笔回收的正文引用。检查引用是否对应当前稿件版本和实际情节，再决定是否批准。结构化状态和 Critic 的 PASS 都不能代替作者判断。

封卷前核对已采用章节、质量状态、正式世界状态、卷目标和伏笔证据。只有封存后生成的连续性快照才可作为跨卷承接依据。规划中写有结局，不代表正文已经实现该结局。

## 6. 备份、恢复与导出

在“小说安全”页导出项目备份。备份包含作品内容和历史信息，应视为私人创作资料。备份不包含模型 API 密钥，也不包含本机加密主密钥。

恢复时会创建恢复副本，不覆盖当前项目。恢复后先检查作品、章节、历史稿和卷快照，再从副本继续。存在未完成历史回放的项目目前可能无法导出项目 JSON 备份，页面会给出阻止原因。

若要在浏览器本机单独写作或从本机备份继续，从首页点击“本机十二章写作”进入工作台，也可直接打开 `/offline-writing`。选章节编辑后，用 `Ctrl+S`／`⌘S` 或页面保存按钮保存；刷新后可恢复本机已保存内容。点击“下载 EPUB 阅读版”可生成 EPUB 阅读候选，供兼容的电子书阅读器打开；它只包含已保存正文，空章会标出，书籍信息页保留 `NOT_ASSESSED` 与 `NOT_GRANTED`，不代表文学审校、正式批准或正式成稿。迁移或恢复时请使用“整书 JSON 备份”或“下载本机保存稿 ZIP”：文件只包含当前已保存的十二章数据，未保存编辑不包含其中。在“从 JSON / ZIP 恢复独立副本”中选择 JSON，或选择本工作台导出的 ZIP；其他 ZIP 请先解压，再选择其中的整书 JSON。恢复会新建本机副本，不覆盖原稿，也不会同步到项目正式正文。JSON 上限 16 MiB，ZIP 上限 49 MiB。工作台的状态检查只核对本机稿的章节结构，不代表连续性审校、文学质量批准或正式成稿。

### 独立离线写作包（Windows）

如需不启动完整平台即可使用本机写作工作台，可在仓库根目录用 Node.js 20 和已安装的项目 pnpm 依赖构建独立工具包：

```powershell
.\scripts\build-offline-writing-package.ps1 -OutputDirectory .\dist\offline-writing-toolkit
```

命令会新建 `dist\offline-writing-toolkit` 目录及相邻的 `dist\offline-writing-toolkit.zip`；目标路径须尚不存在。将 ZIP 解压到本机稳定目录，安装 Python 3.10 或更新版本后双击 `start-offline-writing.cmd`，再在浏览器打开 `http://127.0.0.1:8765/offline-writing`。此工具包不捆绑 Python；运行时不需要 Node.js、pnpm、项目 `.venv`、API、数据库或模型。请始终使用该固定地址和同一浏览器配置；本机稿保存在该地址的浏览器存储中。若从完整平台迁移或换浏览器，请先从来源工作台下载整书 JSON 或 ZIP，再在目标工作台恢复独立副本。要校验包内或下载的 ZIP，可在命令提示符运行 `validate-delivery.cmd "D:\Books\my-book.zip"`；它使用已安装的 Python 3.10 或更新版本，不需要仓库或 `.venv`。打包、启动和恢复步骤见[离线写作包说明](../distribution/offline-writing/README.zh-CN.md)。包内结构校验只报告结构状态和固定的 `NOT_ASSESSED`／`NOT_GRANTED`，不代表文学质量评估、正式批准或小说已完成。

上面的 `validate-delivery.cmd` 用于已解压的独立工具包；下方 `validate-offline-delivery.ps1` 命令是仓库开发者使用本地 `.venv` 的替代方式。

如需在本机检查已下载的整书 ZIP，请先按本指南“安装与启动”完成依赖安装，确认仓库根目录下已有 `.venv`，然后从仓库根目录运行以下 PowerShell 命令（将路径替换为 ZIP 所在路径）：

```powershell
& .\scripts\validate-offline-delivery.ps1 -ArchivePath 'D:\Books\backup.zip'
```

启动器会调用项目 `.venv` 中的 Python 校验器；若虚拟环境不存在，会输出固定错误并以非零状态退出。校验器接受本工作台导出的四文件 Store ZIP，以及本项目含 EPUB 和六份审读/设定资料的固定十一文件交付 ZIP。两种格式都核对整书 JSON、TXT、Markdown 和交付检查的一致性；十一文件包还核对 EPUB 的十二章资源、阅读顺序和正文是否对应 JSON。校验不会把文件解压到磁盘，也不回显文件路径、书名或正文；附带清单的存在不代表其待核问题已经解决。旧版独立工具包需重新构建才会包含这一校验能力。

标准输出只包含 JSON 状态和汇总计数：`status`、`check_type`（固定为 `STRUCTURE_ONLY`）、`planned_chapter_count`（固定为 12）、`saved_chapter_count`、`missing_chapter_count`、`saved_character_count`、`literary_quality_status`（固定为 `NOT_ASSESSED`）和 `quality_approval`（固定为 `NOT_GRANTED`）。空白正文按缺章处理；字符数按 Unicode 码点计数。无法读取或结构不合规的 ZIP 返回固定错误状态 `INVALID_ARCHIVE`，不会输出异常详情。结构完整只表示通过结构检查，不代表连续性审校、文学质量批准或正式成稿。

### 连续性审读决定台账

《潮汐回声》作者套件中的 `连续性审读决定台账.csv` 绑定候选包内连续性清单的 SHA-256 和五个编号待核条目的行号。请先阅读清单和相关来源，再填写作者决定、证据来源、涉及章节和后续动作；台账不复制正文，也不会自动完成事实核实或章节修订。保留原有表头、条目 ID、清单哈希和行号；清单更新后须重新核对绑定。

在已解压的新版独立工具包目录打开命令提示符，运行：

```bat
validate-continuity-ledger.cmd "D:\Books\candidate.zip" "D:\Books\连续性审读决定台账.csv"
```

第一个参数须为含连续性清单的十一文件候选 ZIP，第二个参数为填写后的台账 CSV。`review_status` 只接受 `待作者审阅` 或 `作者确认关闭`；关闭项必须同时填写 `author_decision` 和 `evidence_source`。命令在本机校验候选包、清单哈希、五条行号、状态和关闭项必填字段；不会将候选包解压到磁盘，不联网，也不输出文件路径、书名、正文、作者决定或证据内容。程序只检查记录是否完整，不判断决定或证据是否正确。

有待审项时，结果为 `PENDING_AUTHOR_REVIEW`；五项均记录关闭决定时为 `AUTHOR_REVIEW_RECORDED_NOT_APPROVED`；无法读取、格式或绑定不合规时为 `INVALID_REVIEW_INPUT` 并以非零状态退出。输出始终保留 `NOT_ASSESSED`／`NOT_GRANTED`，因此台账全部关闭也不等于文学评估、质量批准或最终验收。旧版工具包须重新构建，才包含此命令。

### 将作者决定另存为章节候选

仓库内的 `scripts/apply_author_decisions.py` 可把作者在本机填写的决定与替换章节连接起来。它需要 Python 3.10 或更新版本，接受精确的四文件写作 ZIP 或十一文件整书 ZIP，不使用 API、模型、数据库或费用账本。C-01 至 C-05 对应连续性审读清单中的问题。十一文件整书 ZIP 含该清单，可从同一来源包阅读清单和相关正文。四文件写作 ZIP 不含清单，只有在作者另有对应问题及证据材料时才适合用于填写决定。工具会校验 ZIP 结构、来源包哈希和章节正文哈希，不会核验问题编号与清单的对应关系，也不会判断作者提供的依据是否充分或正确。先从仓库根目录准备一个新的决定目录：

```powershell
python .\scripts\apply_author_decisions.py prepare 'D:\Books\source.zip' 'D:\Books\decisions'
```

程序生成 `author-decisions.json` 和 `source-index.json`。前者的 C-01 至 C-05 默认均为 `UNDECIDED`；后者只列章节编号和正文哈希，供填写时核对。不要改动索引；应用决定时程序会核对索引与绑定的来源 ZIP。来源 ZIP 的 SHA-256 将决定文件绑定到这一版稿件。若使用十一文件整书 ZIP，请在本机阅读其中的连续性清单及相关正文；若使用四文件写作 ZIP，请先从其他材料核对对应问题及证据。程序不会替作者推断设定，也不会验证作者填写的依据是否成立。

也可以在新版离线工作台的“作者决定工作区”表单中填写，而不直接编辑 JSON。打开 `/offline-writing` 后，选择原始 `source.zip`、同一次 `prepare` 生成的 `author-decisions.json` 与 `source-index.json`。页面会确认决定 JSON 所绑定的来源 ZIP SHA-256 与所选来源一致，并检查索引章节结构；更换来源版本时需重新载入相匹配的决定文件，避免把旧决定误用到新稿。逐项选择状态、填写 `author_note`，需要时录入替换章文本。决定草稿保存在当前浏览器配置的 IndexedDB 中，保存成功后刷新或重新打开相同来源即可恢复；导出工作区 ZIP 可备份或带到另一浏览器恢复。该导入、保存和导出只处理决定工作区副本，不写来源 ZIP 或正式章节。

需要回看 C-01 至 C-05 的原稿位置时，可在已载入来源后选择“C-01–C-05 原稿回看索引” JSON。索引必须绑定当前来源 ZIP 的 SHA-256；工作台只显示其章节/段落位置，选择位置按钮后在当前页面本机回看对应段落。页面会明确提示“仅供人工回看，不代表证据或已核实”。这些位置按来源哈希独立保存在本机 IndexedDB，不属于作者决定；它们以及回看的段落不会写入决定草稿 JSON 或 CLI 决定工作区 ZIP。换用另一来源时，只显示该来源匹配的索引，不会把旧版本位置套用到新稿。索引文件可选；不导入也能照常填写、保存和导出决定。

未完成的填写也可以点击“下载填写草稿 JSON”另存为本机文件；即使浏览器存储失败，当前备注和未完成替换稿仍可通过这个入口带走。下载不会清除页面的未保存状态。恢复时先选择相同来源 ZIP，再从决定工作区导入入口选择草稿 JSON，继续填写并显式保存。文件损坏或来源哈希不匹配会被拒绝，当前工作区保持不变。这种 JSON 是网页填写备份，不是 CLI 的 `author-decisions.json`；要生成候选，仍需完成填写、保存并导出 CLI 工作区 ZIP。

决定表可保存不完整草稿；但导出给 CLI 的工作区前，任何 `REPLACE_CHAPTER` 都必须填写有效替换稿：第 3 章不可替换、同一章不能重复指定、文本须非空、与来源正文不同且 UTF-8 编码不超过 16 MiB。浏览器负责来源 SHA 与索引结构的匹配检查；运行 `apply_author_decisions.py apply` 时，CLI 仍会重新验证来源正文哈希和替换稿，才会在指定的新输出目录中创建候选。导出的 ZIP 解压到新目录后，可沿用以下命令，确保 JSON、索引和替换 TXT 都在同一目录：

```powershell
Expand-Archive -LiteralPath 'D:\Books\decision-workspace.zip' -DestinationPath 'D:\Books\decision-workspace'
python .\scripts\apply_author_decisions.py apply 'D:\Books\source.zip' 'D:\Books\decision-workspace\author-decisions.json' 'D:\Books\candidate-01'
```

恢复已保存草稿时，只选同一来源 ZIP 再点击“载入并恢复此来源工作区”即可；从备份恢复时，选择原始来源 ZIP 后点击“导入已导出的决定工作区”并选择工作区 ZIP，随后保存到本机。此表单不会判断决定依据是否正确，也不会自动应用未决事项。文学评估始终为 `NOT_ASSESSED`，质量批准始终为 `NOT_GRANTED`。独立工具包中的同一流程、ZIP 保存与恢复说明见[离线写作包说明](../distribution/offline-writing/README.zh-CN.md)。

每项 `resolution` 可填 `UNDECIDED`（尚未决定或尚未审完）、`DEFER`（已审阅，但明确留待以后决定）、`KEEP`（作者决定维持现状，不按此条改稿）或 `REPLACE_CHAPTER`（作者提供替换章节）。例如，不含正文的决定条目如下：

```json
{
  "issue_id": "C-01",
  "resolution": "DEFER",
  "chapter_number": null,
  "expected_body_sha256": null,
  "replacement_file": null,
  "author_note": "等核实来源后再决定"
}
```

如需替换，将完整章节正文保存为决定文件同目录的 UTF-8 TXT，再填写该项的 `chapter_number`、从索引复制的 `expected_body_sha256` 和仅含文件名的 `replacement_file`；例如 `chapter-02.txt`。`author_note` 留作本机说明。第 3 章在此流程中冻结，不能替换；同一章只能指定一次替换。不要将私人决定文件或替换正文提交到 Git，也不要将正文粘贴到命令行。

填写后，使用另一个尚不存在的目录生成结果：

```powershell
python .\scripts\apply_author_decisions.py apply 'D:\Books\source.zip' 'D:\Books\decisions\author-decisions.json' 'D:\Books\candidate-01'
```

有有效替换时，结果目录包含 `candidate.zip`、`decision-result.json`、`candidate-status.json`、`README.txt` 和 `candidate-handoff.zip`。交接 ZIP 内共四个文件：标准四文件候选包 `candidate.zip`，以及 `decision-result.json`、`candidate-status.json` 和 `README.txt`。候选 ZIP 只含同步更新的 `book.json`、TXT、Markdown 与结构检查。`candidate-status.json` 会列出来源包里未随候选更新的配套文件名，并标记为 `NOT_REASSESSED`；四文件来源没有配套文件时标记为 `NOT_INCLUDED`。这些附件不会被当作新候选的已更新资料。

收到交接 ZIP 后，先解压到新目录，再在浏览器打开 `/offline-writing`，导入其中的 `candidate.zip` 以恢复为独立本机副本。检查并保存候选后，可从工作台重新生成 EPUB。按 `candidate-status.json` 人工复核并按需要重建连续性清单、摘要和设定资料，再用于后续交付。例如可在 PowerShell 解压：

```powershell
Expand-Archive -LiteralPath 'D:\Books\candidate-handoff.zip' -DestinationPath 'D:\Books\candidate-handoff'
```

原书和正式项目章节不会自动更新。交接包只完成结构检查，文学评估为 `NOT_ASSESSED`，质量批准为 `NOT_GRANTED`。结果记录不包含正文或作者备注。

没有 `REPLACE_CHAPTER` 时，只生成决定结果，状态为 `DECISIONS_RECORDED`，不制造一份看似修订过的稿件。来源哈希、章节哈希、文件格式或目标目录不合规时，程序以固定错误状态退出，不覆盖原稿或已有结果。命令输出不显示路径、书名、正文或异常详情。生成候选只代表执行了显式替换；未决事项仍未决，文学评估和质量批准仍为 `NOT_ASSESSED`／`NOT_GRANTED`。

CLI 校验所需的短时私有临时文件会建在所选新输出目录的父目录，并在命令结束时自动清理；无需更改 Windows 的 `TEMP`／`TMP` 环境变量。请选择空间充足且可写入的目标目录。

章节工作台可导出整本或当前卷为 UTF-8 TXT 或 Markdown。可以导出全部已保存正文，也可以筛选为仍通过当前质量审核的稿件。对外发布前，请检查章节顺序、标题、未批准草稿和作品中包含的敏感资料。

除数据库和项目备份外，另行保护 `.env` 中的 `AI_CREDENTIAL_MASTER_KEY`。迁移备份不会替代定期异地备份。

## 7. 常见恢复方式

| 状态 | 操作 |
| --- | --- |
| 模型连接失败 | 检查提供方、地址、模型名、密钥和网络，再手动重试连接 |
| 正在等待自动重试 | 查看预计重试时间。不要重复创建相同任务 |
| 预算耗尽 | 查看已确认用量和未知用量预留，决定是否提高预算后从检查点继续 |
| 质量未通过 | 查看引用和问题正文，编辑或生成修复稿，再运行审核 |
| 来源或指纹过期 | 刷新工作台并重新检查当前大纲、正文和审核状态 |
| API 连接暂断 | 检查 `logs/api.error.log`，恢复服务后回到原运行查看检查点 |
| 密钥库无法解密 | 使用首次配置时保存的主密钥。备份无法替代主密钥 |

不要手工修改数据库来绕过运行状态或质量门。若出现无法恢复的错误，先复制数据库和日志到安全位置，再提交不含小说内容和密钥的错误说明。

## 8. 能力边界

- 软件运行正确、事件证据齐全和质量门通过不等于小说具有文学感染力。
- 当前没有真实读者盲评或跨条件 A/B/C 文学对照结果，不能声称本引擎比简单写作流程写得更好。
- 模型可能误判人物动机、因果、视角和中文语气。作者仍负责最终方向、关键角色决定和发布正文。
- token 预算使用提供方用量或本地保守预留，不是实际账单上限。
- 本地单用户和 SQLite 是本候选版本的支持目标。生产 PostgreSQL、多用户协作、云部署和跨设备同步没有在此候选版本验证。
