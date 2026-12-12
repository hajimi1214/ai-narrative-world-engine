# 本机离线十二章写作包

这个包只运行浏览器端写作工作台。正文、书名、导入文件和导出内容保存在当前浏览器配置的本机存储中；启动器不连接 API，不准备数据库，也不调用模型。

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
- 浏览器可直接恢复本工作台导出的四文件 ZIP。若拿到《潮汐回声》十一文件完整交付 ZIP，请先解压，在“从 JSON / ZIP 恢复独立副本”中选择其中的 `book.json`；浏览器不直接恢复十一文件 ZIP。
- 在“下载 TXT”“下载 Markdown”或“下载 EPUB 阅读版”中导出已保存内容。未保存的编辑不进入导出文件。
- 从完整平台迁移到离线包，或从离线包迁回完整平台时，必须在来源工作台先导出整书 JSON 或 ZIP，再在目标工作台选择该文件恢复。两处网页的本机存储来源不同，不会自动同步。

## 校验 ZIP

校验器接受两种固定格式：本工作台导出的四文件 ZIP（`manuscript.txt`、`manuscript.md`、`book.json`、`delivery-check.json`），以及《潮汐回声》十一文件完整交付 ZIP（另含 EPUB 和审读清单等资料）。它会核对 ZIP 完整性、十二章结构和各正文格式的一致性；十一文件格式的支持仅用于命令行校验，恢复方式见上文。

在命令提示符中运行以下命令可查看 JSON 校验结果：

```bat
validate-delivery.cmd "D:\Books\my-book.zip"
```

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

要在网页工作台继续处理候选，先解压 `candidate-handoff.zip`，再在 `/offline-writing` 的“从 JSON / ZIP 恢复独立副本”处选择其中的 `candidate.zip`。恢复会新建副本，不覆盖来源稿。打开副本后检查并保存需要保留的内容，再下载新的 EPUB 阅读版。`candidate-status.json` 会列出没有随章节候选更新的来源附件。连续性清单、章节摘要、设定资料和旧 EPUB 的时效状态为 `NOT_REASSESSED`，须人工复核并按需重建。

决定工作区、替换正文、候选输出和交接 ZIP 均可能包含私人创作资料，只应保存在作者本机，切勿提交到 Git。工具不调用 API、模型或数据库，也不读取费用账本。它生成的候选仅通过结构检查，文学评估为 `NOT_ASSESSED`，质量批准为 `NOT_GRANTED`，不等于正式成稿或验收。

## 能力边界

此包是浏览器本地的离线工作台，不会同步到完整平台或其正式章节，也不提供 AI 写作、连续性审校、文学质量评估或正式章节批准。导出文件只是本机已保存稿；通过结构校验不代表小说已完成或适合发布。
