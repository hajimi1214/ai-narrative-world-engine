# 全局纪律（每个会话都必须遵守）

## 一、看图之前先缩图（硬性）

- 禁止对大于 500 KB 的图片直接调用 `view_image`。
- 先用 Pillow 在 Codex 运行时 Python 生成缩略图：

```powershell
$PY = "C:\Users\30317\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
$T  = "C:\Users\30317\.codex\tools\thumb.py"

# 单图 → 900px 宽的 JPEG
& $PY $T "D:\path\.thumbs\one.jpg" "D:\path\a.png" --width 900

# 多图评审（优先用这个）→ 一张拼图代替 N 张
& $PY $T "D:\path\.thumbs\sheet.jpg" a.png b.png c.png --cols 3 --width 1500
```

- 评审一批图片（PPT、海报、UI 稿、设计稿）时一律拼图，最多 3 列，不逐张看。
- 缩略图统一放目标目录的 `.thumbs\` 中。

## 二、看图额度

- 单个会话累计 `view_image` 不超过 25 次。
- 第 20 次时主动提醒用户换会话，并先写清当前结论。
- 不要用 `view_image` 做“再确认一眼”；能用脚本断言的就用脚本。

## 三、生成图不要回喂

- AI 生成的成图只用于最终交付；评审一律看缩略图。
- 比较多版时，拼图里按 `01/02/03` 编号，不重复贴同一张原图。

## 四、会话体积红线

- 用户走的是第三方中转 `api.rtoc.cc`，请求体上限只有几十 MB；超限会返回 413 并可能导致会话不可用。
- 会话一旦卡在 413：让用户完全退出 Codex，再执行：

```powershell
& $PY "C:\Users\30317\.codex\tools\rollout_trim.py" "<rollout.jsonl 路径>" --in-place
```

- 脚本先将原文件备份到 `D:\AI\codex_rollout_backup\`，重开 Codex 后原会话即可继续。

## 五、其它

- 不要把 API key 写进代码、日志或回复里；本机已有明文泄露历史。

---

# Project working rules

## Custom agent roles

- 后续拆分任务时，优先使用 `C:\Users\30317\.codex\agents` 中配置的11个自定义角色，按任务职责选择对应配置。
- 新启动子代理时，明确传入对应的 `agent_type`，角色名称以配置文件中的 `name` 为准。
- 若当前客户端启动接口未暴露 `agent_type`，如实说明工具限制并继续可完成的在途任务。任务名称或提示词中的角色描述不得被报告为已传入该参数。

## Every upgrade includes responsive acceptance

The author requires screen adaptation on every upgrade. Preserve this requirement across future sessions.

- Verify the live app at 320, 390, 768, 1024, 1440 and 1920 CSS pixels. Cover the library, new-book wizard, project navigation, chapter reader/editor and every changed page.
- No page-level horizontal overflow, clipped actions, overlapping text, inaccessible dialogs or off-screen menus. Wide data tables may scroll inside their own labeled region.
- Verify mobile navigation, long Chinese text, forms, keyboard focus, loading/empty/error states and the normal content state. Touch controls must remain usable.
- Poll real backend state without overlapping requests; pause unnecessary work in hidden tabs, abort on unmount, show failure/last-sync state and allow retry.
- Use the airy blue/white visual system inspired by the supplied VelaMost reference. Motion must support reading: transform/opacity animation, an explicit pause control, and `prefers-reduced-motion` support. Avoid flashing and heavy continuous effects.
- Use consistent Lucide icons or native SVG. Never replace product icons with emoji.
- Browser-test changed journeys with an isolated database, then run relevant tests, type checking and the production build. Keep viewport checks and useful QA evidence in `logs/usability-qa`; record limitations honestly.
- Review image batches as numbered contact sheets with at most three columns. Generate thumbnails under `.thumbs` before viewing; never view images over 500 KB directly. At most 25 image views per session; remind the user at 20.
- Never print API keys or read private novel content into logs. Do not use the author's database for automated tests or UI previews.
