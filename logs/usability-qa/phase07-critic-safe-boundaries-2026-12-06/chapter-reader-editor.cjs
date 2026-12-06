async (page) => {
  const projectId = "phase07-editor-viewport-fixture";
  const chapterId = "qa-chapter-001";
  const draftId = "qa-draft-001";
  const content = "合成章节文本用于章节阅读、编辑器状态和响应式尺寸验收。".repeat(420);
  const task = {
    id: "qa-task-001", number: 1, title: "合成章节", objective: "响应式编辑验收",
    conflict: "合成冲突", scene_beats: [], locked: true,
  };
  const row = {
    id: task.id, number: 1, title: task.title, task_locked: true, quality_status: "STALE",
    chapter: { id: chapterId, current_writer_draft_id: draftId, status: "DRAFT", word_count: content.length },
  };
  const draft = {
    id: draftId, version: 1, status: "DRAFT", word_count: content.length, origin: "WRITER",
    model: "Synthetic browser fixture", chapter_title: task.title, content, prose: content,
  };
  const evaluation = {
    enabled: true, status: "READY", chapters: [row],
    summary: { planned: 1, started: 1, approved: 0, quality_pass_rate: 0 },
  };

  await page.unroute("**/*").catch(() => undefined);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:8026") return route.continue();
    const path = url.pathname;
    if (path.endsWith("/long-form/evaluation")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(evaluation) });
    if (path.endsWith("/long-form/next")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ task }) });
    if (path.endsWith("/planning/plan")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ chapters: [task] }) });
    if (path.endsWith("/volumes")) return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    if (path.endsWith("/planning-task")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ task }) });
    if (path.endsWith("/writer/drafts")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: draftId, version: 1, status: "DRAFT", word_count: content.length, origin: "WRITER", title_candidate: task.title }]) });
    if (path.endsWith("/quality")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ effective_status: "NOT_RUN", current_assessment: null, findings: [] }) });
    if (path.endsWith(`/writer-drafts/${draftId}`)) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(draft) });
    if (path.endsWith("/auto-director/runs")) return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    if (path.endsWith("/ai-live/stream")) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: ready\ndata: {}\n\n" });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: projectId, name: "合成章节工作台" }) });
  });

  await page.setViewportSize({ width: 320, height: 1000 });
  await page.goto(`http://127.0.0.1:3026/projects/${projectId}/chapters`, { waitUntil: "domcontentloaded" });
  await page.locator(".prose-preview").waitFor({ state: "visible", timeout: 15000 });

  const reader = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    const editButton = page.getByRole("button", { name: "编辑正文" });
    await editButton.scrollIntoViewIfNeeded();
    reader.push(await page.evaluate(() => {
      const button = [...document.querySelectorAll("button")].find((item) => item.innerText.includes("编辑正文"));
      const rect = button?.getBoundingClientRect();
      return {
        width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
        readerVisible: Boolean(document.querySelector(".prose-preview")),
        editActionVisible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
      };
    }));
  }

  await page.setViewportSize({ width: 320, height: 1000 });
  await page.getByRole("button", { name: "编辑正文" }).click();
  const textarea = page.locator("#chapter-prose");
  await textarea.waitFor({ state: "visible" });
  const editor = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.getByRole("button", { name: "保存工作稿" }).scrollIntoViewIfNeeded();
    editor.push(await page.evaluate(() => {
      const text = document.querySelector("#chapter-prose");
      const button = [...document.querySelectorAll("button")].find((item) => item.innerText.includes("保存工作稿"));
      const rect = button?.getBoundingClientRect();
      return {
        width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
        textLength: text?.value.length ?? null,
        textareaWidthMatches: text ? text.scrollWidth <= text.clientWidth + 1 : false,
        saveActionVisible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
      };
    }));
  }

  await page.setViewportSize({ width: 320, height: 1000 });
  const menu = page.getByRole("button", { name: "打开导航" });
  await menu.click();
  const navOpen = await page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="项目导航"]');
    return Boolean(nav && getComputedStyle(nav).display !== "none" && getComputedStyle(nav).visibility !== "hidden");
  });
  await page.keyboard.press("Escape");
  const navClosedAndFocusRestored = await page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="项目导航"]');
    return Boolean(nav && getComputedStyle(nav).visibility === "hidden" && document.activeElement?.getAttribute("aria-label") === "打开导航");
  });

  await page.unroute("**/*");
  return JSON.stringify({
    fixture: "synthetic route fixtures", provider: "disabled", write_requests: 0,
    reader, editor,
    mobile_navigation: { width: 320, opened: navOpen, escape_closed_and_focus_restored: navClosedAndFocusRestored },
  });
}


