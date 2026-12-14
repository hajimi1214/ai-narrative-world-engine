# 本机离线十二章写作包

这个包只运行浏览器端写作工作台。正文、书名、导入文件和导出内容保存在当前浏览器配置的本机存储中；启动器不连接 API，不准备数据库，也不调用模型。

首次使用请先读 START-HERE.txt，需要逐项执行时再读 AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md。完整参数、来源校验、作者决定及质量状态边界以本 README 为准。

## 运行要求

- Windows 10/11。
- Python 3.10 或更新版本；安装包不捆绑 Python。
- 工作台网页已包含在包内的 `web/` 目录。安装 Python 后不需要 Node.js、pnpm、项目 `.venv`、API 服务或数据库。

## 启动与保存

1. 将整个压缩包解压到一个稳定的本机文件夹。不要只复制启动脚本；同目录的 `web/` 和校验器文件也要保留。
2. 双击 `start-offline-writing.cmd`。如果系统提示确认，请允许本机 Python 程序运行。
3. 启动器只监听 `127.0.0.1:8765`，不会开放到局域网，也不会自动打开浏览器。启动后在浏览器手动访问：

   `http://127.0.0.1:8765/offline-writing`

4. 在同一浏览器配置和该地址下写作。使用页面保存按钮或 `Ctrl+S` 保存；刷新或关闭页面后，重新打开相同地址即可恢复本机已保存内容。
5. 完成后回到启动器窗口按 `Ctrl+C` 停止本机页面服务。

浏览器本机存储按“浏览器配置 + 协议、主机和端口”隔离。请始终使用上述地址，不要改用其他端口、无痕窗口、其他浏览器配置或 `file://` 双击 HTML。清理浏览器站点数据会删除该地址下的本机稿。请定期导出备份。

如果 8765 端口正被占用，启动器会显示固定错误并退出，不会尝试其他端口，以免切换存储来源。关闭占用该端口的本机程序后再运行。

## 备份、恢复与导出

- 用“整书 JSON 备份”或“下载本机保存稿 ZIP”保存可恢复副本；通过“从 JSON / ZIP 恢复独立副本”导入。恢复会创建另一个本机稿，不覆盖原稿。
- 浏览器可直接恢复本工作台导出的四文件 ZIP，以及作者决定工具生成的 `candidate-handoff.zip`。若拿到《潮汐回声》十一文件完整交付 ZIP，请先解压，在“从 JSON / ZIP 恢复独立副本”中选择其中的 `book.json`。
- 恢复四文件 ZIP 时，工作台会核对 TXT、Markdown 和结构检查是否对应包内同一份整书 JSON。文件之间内容或计数不一致时拒绝恢复，请保留原包并从来源工作台重新导出。单独导入 JSON 仍只检查 JSON 本身的结构。
- 在“下载 TXT”“下载 Markdown”或“下载 EPUB 阅读版”中导出已保存内容。未保存的编辑不进入导出文件。
- 从完整平台迁移到离线包，或从离线包迁回完整平台时，必须在来源工作台先导出整书 JSON 或 ZIP，再在目标工作台选择该文件恢复。两处网页的本机存储来源不同，不会自动同步。

## 校验 ZIP

校验器接受两种固定格式：本工作台导出的四文件 ZIP（`manuscript.txt`、`manuscript.md`、`book.json`、`delivery-check.json`），以及《潮汐回声》十一文件完整交付 ZIP（另含 EPUB 和审读清单等资料）。它会核对 ZIP 完整性、十二章结构和各正文格式的一致性；十一文件格式的支持仅用于命令行校验，恢复方式见上文。

在命令提示符中运行以下命令可查看 JSON 校验结果：

```bat
validate-delivery.cmd "D:\Books\my-book.zip"
```

如果同时保存了“下载来源追踪收据”旁文件，可传入第二个参数，让校验器在结构检查外核对收据是否绑定到该 ZIP 中当前书名、章节标题、正文和保存时间：

```bat
validate-delivery.cmd "D:\Books\candidate.zip" "D:\Books\candidate-provenance-receipt.json"
```

也可直接运行 `python validate_offline_delivery.py "D:\Books\candidate.zip" --receipt "D:\Books\candidate-provenance-receipt.json"`。配对通过时 `check_type` 为 `STRUCTURE_AND_PROVENANCE`；任一内容已变、收据损坏或错配都会得到固定的 `INVALID_ARCHIVE` 结果。收据是可编辑的本机记录，不是数字签名、来源认证或质量批准；它只证明哈希与当前保存 ZIP 内容一致。

校验器只读取包内容，不解压文件、不启动 API 或模型。有效且完整的结构返回 `READY_FOR_STRUCTURAL_HANDOFF`；格式正确但有空白章节的包返回 `INCOMPLETE`；损坏或与导出内容不一致的包返回 `INVALID_ARCHIVE` 和非零退出码。结果只包含固定状态、章节数、Unicode 码点字符数及质量边界字段，不包含路径、书名或正文。`NOT_ASSESSED` 和 `NOT_GRANTED` 表示没有进行文学评估或正式批准。

也可以将 ZIP 文件直接拖放到 `validate-delivery.cmd` 图标上执行。此方式会打开一个命令窗口，显示结果后窗口随即关闭；需要查看或保存 JSON 时，请使用上面的命令提示符方式。该脚本不会暂停等待按键，并会保留校验器的退出码。

## 记录连续性审读决定

《潮汐回声》作者套件附有 `连续性审读决定台账.csv`。请先阅读候选 ZIP 中的 `全书连续性审读清单.md`，再在台账对应行填写作者决定、证据来源、涉及章节和后续动作。台账用清单 SHA-256 和行号绑定五个编号待核条目；它不会替作者判断事实或自动改写正文。重新生成清单后，应先核对行号和哈希，不能直接沿用旧绑定。

填写时保留 CSV 表头、条目 ID、清单哈希和行号。`review_status` 只接受 `待作者审阅` 或 `作者确认关闭`；标为关闭的条目须同时填写 `author_decision`（作者决定）和 `evidence_source`（证据来源）。关闭状态表示作者已记录处理决定，不表示程序验证了证据内容。

在已解压工具包目录的命令提示符中，传入十一文件候选 ZIP 和台账 CSV 两个路径：

```bat
validate-continuity-ledger.cmd "D:\Books\candidate.zip" "D:\Books\连续性审读决定台账.csv"
```

该命令先校验候选包，再核对清单哈希、五条行号、台账状态，以及关闭项是否填写决定和来源。它只在本机读取文件，不联网，不会将候选包解压到磁盘，也不显示路径、书名、正文或台账填写内容。结果只含固定状态与计数：有待审项时返回 `PENDING_AUTHOR_REVIEW`；五项均记录关闭决定时返回 `AUTHOR_REVIEW_RECORDED_NOT_APPROVED`；格式或绑定错误时返回 `INVALID_REVIEW_INPUT` 和非零退出码。文学评估始终为 `NOT_ASSESSED`，质量批准始终为 `NOT_GRANTED`，不会因台账全部关闭而授予批准。

## 应用作者决定并生成章节候选

工具包根目录包含 `apply_author_decisions.py` 和它使用的 `validate_offline_delivery.py`。在已解压的工具包目录打开命令提示符，准备作者决定工作区：

### 在网页中填写并保存决定

若要使用网页表单，在同一离线工作台地址打开 `/offline-writing`，并在“离线作者决定工作区”中选择同一组文件：原始来源 ZIP、由下方 `prepare` 命令生成的 `author-decisions.json` 和 `source-index.json`，然后点击“载入并恢复此来源工作区”。这三个文件必须对应同一次准备操作；表单会将决定记录中的来源 ZIP SHA-256 与所选 ZIP 比对，并检查索引包含 1–12 章。验证失败时不会载入或替换已有本机工作区。浏览器校验用于防止误把其他版本的决定套到当前来源；应用候选时，CLI 仍会逐章重新核对来源正文哈希。

表单按 C-01 至 C-05 显示决定、作者备注和替换章节字段。选项含 `UNDECIDED`、`DEFER`、`KEEP`、`REPLACE_CHAPTER`。点击“保存作者决定到本机”可保存未完成的填写，稍后在同一浏览器配置和工作台地址只需选择相同来源 ZIP，再点击“载入并恢复此来源工作区”，即可恢复按来源哈希隔离的本机草稿。浏览器本机存储不可用或保存失败时，页面会显示失败状态；不要把未确认保存成功的输入视为已备份。

需要回看 C-01 至 C-05 的原稿位置时，可在来源工作区载入后，选择“C-01–C-05 原稿回看索引（可选）” JSON。索引必须绑定当前来源 ZIP 的 SHA-256；导入后可展开对应事项的位置列表，再点章节和段落按钮，在当前页面查看该段。页面会说明这些位置“仅供人工回看，不代表证据或已核实”，作者需自行判断。规范化后的位置按来源 SHA-256 独立保存在本机，刷新并载入相同来源时可恢复；它们和回看的段落不会写入作者决定草稿 JSON 或 CLI 决定工作区 ZIP。 C-01 至 C-05 的固定问题摘要只在程序内置的 v12 来源 SHA-256 精确匹配时显示；其哈希匹配不是数字签名或来源认证，摘要仅为待核提示。位置索引严格拒绝额外问题文本字段，保持其“仅位置、不含摘录”格式。更换来源后只会使用 SHA-256 匹配的新索引；该索引可选，不导入也能照常填写、保存和导出决定。

填写尚未完成或本机保存失败时，可点击“下载填写草稿 JSON”将当前输入另存为文件，包括未选定章节、尚未写完的替换稿和作者备注。下载成功不会把页面标记为“本机草稿已保存”。离开前请确认文件已由浏览器保存。以后在工作台选择同一来源 ZIP，再从决定工作区的导入入口选择该草稿 JSON，即可恢复继续填写。导入后仍需显式保存到本机。来源不匹配或文件损坏时，当前输入会保留。便携草稿 JSON（`author-decision-draft.json`）总量最多 82 MiB，作者备注没有单独的 1 MiB 字段上限。它只用于网页恢复，不能直接传给 CLI apply。完成填写并保存后，再导出下述 CLI 工作区 ZIP。草稿文件含私人输入，应保存在本机，不纳入 Git。

需要替换章节时，选择对应章节并输入完整 UTF-8 文本。第 3 章不可替换，同一章节不可由两个决定项重复替换。正文须非空、与来源正文不同，且不超过 16 MiB。未完成的替换草稿可以保存在本机，但导出决定工作区前必须满足这些条件。保存后点击“导出 CLI 决定工作区 ZIP”下载备份。在另一浏览器中先选择原始来源 ZIP，再点击“导入已导出的决定工作区”选择该工作区 ZIP，即可恢复。这条路径无需重新准备决定 JSON，导入后仍须点击本机保存。网页导出的工作区 ZIP 可直接传给 CLI，无需解压。请保留 ZIP 内的固定文件名。

应用网页中填写的决定仍由作者明确运行下方的 CLI。网页不会写回来源 ZIP、覆盖章节或自动生成正式稿。CLI 工作区 ZIP 总量最多 82 MiB，其中 `author-decisions.json` 成员最多 82 MiB，`source-index.json` 成员最多 1 MiB。旧式散文件方式仍受支持，单独传入的 `author-decisions.json` 与 `source-index.json` 仍各自最多 1 MiB。在工具包根目录打开命令提示符，将路径替换为实际位置后运行以下命令。

```bat
python apply_author_decisions.py apply "D:\Books\source.zip" "D:\Books\author-decision-workspace.zip" "D:\Books\candidate-output"
```

上例第二个参数是网页下载的工作区 ZIP 原文件。最后一个参数必须指向尚不存在的新输出目录。若有有效 `REPLACE_CHAPTER`，CLI 会生成候选及 `candidate-handoff.zip`。没有替换时只记录决定，不产生章节候选。后续可在网页入口将 `candidate-handoff.zip` 恢复为新的独立本机稿，具体流程见下文。整个过程的文学评估始终为 `NOT_ASSESSED`，质量批准始终为 `NOT_GRANTED`。

### 一键运行准备、应用与结构检查

在 Windows 工具包根目录打开命令提示符，可使用打包内的 `run-author-decision-flow.cmd` 串起整个本机流程：

```bat
run-author-decision-flow.cmd "D:\Books\source.zip" "D:\Books\author-decisions.json" "D:\Books\flow-output"
```

第三个参数必须是尚不存在的新输出根目录，且其父目录必须已存在并可写。包装器创建该目录，再在其下准备来源绑定工作区，再应用作者决定；若生成 `candidate.zip`，会立即调用同包结构校验器。只记录决定时输出 `DECISIONS_RECORDED_NO_CANDIDATE_QUALITY_NOT_GRANTED`；生成候选且结构检查通过时输出 `CANDIDATE_STRUCTURALLY_CHECKED_QUALITY_NOT_GRANTED`。后者只表示结构检查通过，不是文学评估或质量批准。来源包不会被修改；候选可能含私人正文，请只保存在本机。
### 命令行准备与应用

```bat
python apply_author_decisions.py prepare "D:\Books\source.zip" "D:\Books\decision-workspace"
```

来源必须是本工作台导出的四文件 ZIP，或含正文、EPUB 和审读附件的十一文件完整交付 ZIP。准备命令会在新目录中生成 `author-decisions.json` 和 `source-index.json`。前者预置 C-01 至 C-05 五项 `UNDECIDED`；后者只包含章节编号和对应正文 SHA-256。来源 ZIP 的 SHA-256 会绑定决定文件。目标工作区必须尚不存在，且其父目录必须已存在。

C-01 至 C-05 对应连续性审读问题。十一文件 ZIP 内含连续性审读清单，可从同一来源包查看问题及正文。四文件 ZIP 不含清单，只有在作者已从其他材料取得相应问题和证据时才适合处理这些编号。程序只校验 ZIP 格式和哈希，不会验证问题编号与清单的对应关系，也不会判定作者提供的证据是否充分或正确。

在本机编辑 `author-decisions.json` 中的五项。每项 `resolution` 可用以下值：

- `UNDECIDED`：尚未审阅或决定。
- `DEFER`：已审阅，但明确留待以后决定。
- `KEEP`：作者决定维持当前章节，不按此项改稿。
- `REPLACE_CHAPTER`：作者提供完整章节替换稿。

需要替换时，将完整替换章节另存为决定 JSON 同目录下的 UTF-8 `.txt` 文件，并在对应条目填写 `chapter_number`、从 `source-index.json` 复制的该章 `expected_body_sha256`，以及仅含文件名的 `replacement_file`，例如 `chapter-02.txt`。替换正文必须非空且不超过 16 MiB。第 3 章在此流程中冻结；同一章只能替换一次。`author_note` 仅作本机记录，不会进入候选结果。

应用决定并写入另一个尚不存在的结果目录：

```bat
python apply_author_decisions.py apply "D:\Books\source.zip" "D:\Books\decision-workspace\author-decisions.json" "D:\Books\candidate-output"
```

至少有一项有效替换时，结果目录包含四文件候选 `candidate.zip`、`decision-result.json`、`candidate-status.json`、`README.txt` 和外层交接包 `candidate-handoff.zip`。如果没有 `REPLACE_CHAPTER`，只记录决定，不生成候选。命令只输出固定状态与计数，不输出路径、书名、正文或异常详情。

CLI 校验所需的短时私有临时文件会建在所选新输出目录的父目录，并在命令结束时自动清理；无需调整 Windows 的 `TEMP` 或 `TMP`。请选择空间充足且可写入的目标目录。

在网页工作台继续处理候选时，按以下步骤完成交接。

1. 启动本机工具包，打开 `/offline-writing`，在“从 JSON / ZIP 恢复独立副本”处直接选择 `candidate-handoff.zip`。
2. 工作台检查交接包格式、候选 ZIP 的 SHA-256、作者决定记录和未批准状态，再恢复为独立本机副本。点击“打开恢复副本”进入该书稿。
3. 逐章核对替换内容，按需要编辑并保存。导出只使用本机已保存内容，尚未保存的编辑需要先保存。
4. 下载整书 JSON 或本机保存稿 ZIP 留存可恢复副本，并按需下载 TXT、Markdown 和新的 EPUB 阅读版。
5. 保留原来的交接 ZIP 和决定工作区。工作台恢复的是候选书稿，后续导出的四文件 ZIP 不包含原作者决定记录和来源附件。

#### 随保存稿保留候选来源收据

恢复过候选交接包的书稿，可用“下载来源追踪收据”另存 `candidate-provenance-receipt.json`。先完成编辑并保存，再下载整书 JSON 或本机保存稿 ZIP 和这份收据，将它们配对保留。收据是独立旁文件，不会加入四文件 ZIP；它只记录来源指纹和候选状态，不包含正文、文件路径或作者备注。尚未保存的编辑不会进入收据。

在另一浏览器或设备恢复时，先在“恢复来源追踪收据（可选）”选择配对收据，再通过“从 JSON / ZIP 恢复独立副本”选择书稿 JSON 或 ZIP。收据上限为 16 KiB。工作台仅在书名、章节编号、章节标题、正文和保存时间均匹配时，为新副本附加来源记录；导出时间 `exported_at` 不参与匹配。错配或来源冲突会在写入新副本前拒绝本次恢复，已有书稿和来源记录保留。没有收据时仍可按原格式恢复书稿，但普通 JSON / ZIP 不会继承此前副本的来源记录。

修改书名或章节并保存后，旧收据不再匹配，须重新下载保存稿及对应收据；仅重新导出、保存内容和保存时间均未变化时，可继续使用原收据。收据保留原来源包及原候选包的指纹，后续编辑稿不能据此称为未经改动的原候选。收据本身可编辑，不是数字签名或来源认证，也不授予质量批准；文学评估仍为 `NOT_ASSESSED`，质量批准仍为 `NOT_GRANTED`。

若导入提示恢复失败，请保留原包，核对它是否由作者决定工具完整生成，并重新选择该包。检查失败时不会创建恢复副本。普通四文件 ZIP 和整书 JSON 仍可通过同一入口恢复。

### 使用图形启动器应用网页决定

作者决定直接启动包还附带 `2-apply-author-decisions.cmd`。双击它，在文件选择框中选择网页的“导出 CLI 决定工作区 ZIP”下载文件；该 ZIP 可直接选择，无需解压或改名。程序会在启动器所在目录新建 `candidate-output-随机编号` 结果目录，不覆盖已有结果。

- 若结果状态为 `CANDIDATE_CREATED`，打开该结果目录中的 `candidate-handoff.zip`，按上面的步骤在工作台恢复为独立副本，然后检查、编辑并保存。
- 若结果状态为 `DECISIONS_RECORDED`，表示没有有效章节替换；结果目录只有 `decision-result.json`，不会生成候选 ZIP。
- 如果 Python 没有图形文件选择器，启动器会提示将 ZIP 拖入命令窗口或键入 ZIP 路径并按 Enter。若结果提示框不可用，命令窗口会显示固定的成功或失败说明；成功说明会给出结果目录名和下一步操作，不显示绝对路径或异常详情。文件选择框中正常点“取消”会直接退出，不应用决定。

应用失败时请保留来源 ZIP 和决定工作区，核对后重试。结果目录名不含正文；但 `candidate-handoff.zip`、`candidate.zip` 和 `decision-result.json` 可能包含私人创作内容，应只保存在作者本机，不要上传或提交到 Git。

`candidate-status.json` 会列出没有随章节候选更新的来源附件，工作台导入后也会提示该列表。连续性清单、章节摘要、设定资料和旧 EPUB 的时效状态为 `NOT_REASSESSED`，须人工复核并按需重建。四文件来源包没有这些配套资料。候选导入与再次导出均保留文学评估 `NOT_ASSESSED`、质量批准 `NOT_GRANTED` 的边界。

决定工作区、替换正文、候选输出和交接 ZIP 均可能包含私人创作资料，只应保存在作者本机，切勿提交到 Git。工具不调用 API、模型或数据库，也不读取费用账本。它生成的候选仅通过结构检查，文学评估为 `NOT_ASSESSED`，质量批准为 `NOT_GRANTED`，不等于正式成稿或验收。

## 能力边界

此包是浏览器本地的离线工作台，不会同步到完整平台或其正式章节，也不提供 AI 写作、连续性审校、文学质量评估或正式章节批准。导出文件只是本机已保存稿；通过结构校验不代表小说已完成或适合发布。
