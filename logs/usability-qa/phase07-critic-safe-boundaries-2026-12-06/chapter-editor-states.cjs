async (page) => {
  const projectId = "phase07-editor-state-fixture";
  const chapterId = "qa-chapter-001";
  const draftId = "qa-draft-001";
  const content = "合成章节文本用于章节阅读、编辑器状态和响应式尺寸验收。".repeat(420);
  const task = {
    id: "qa-task-001",
    number: 1,
    title: "合成章节任务",
    objective: "响应式编辑验收",
    conflict: "合成冲突",
    scene_beats: [],
    locked: true,
  };
  const row = {
    id: task.id,
    number: 1,
    title: "合成章节",
    task_locked: true,
    quality_status: "STALE",
    chapter: {
      id: chapterId,
      current_writer_draft_id: draftId,
      status: "DRAFT",
      word_count: content.length,
    },
  };
  const evaluation = {
    enabled: true,
    status: "READY",
    chapters: [row],
    summary: { planned: 1, started: 1, approved: 0, quality_pass_rate: 0 },
  };
  const draft = {
    id: draftId,
    version: 1,
    status: "DRAFT",
    word_count: content.length,
    origin: "WRITER",
    model: "Synthetic browser fixture",
    chapter_title: "合成章节",
    content,
    prose: content,
  };
  let evaluationCalls = 0;
  let evaluationReady = false;
  let saveCalls = 0;
  const writerEditResponseStatuses = [];

  await page.unroute("**/*");
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    const path = requestUrl.pathname;
    if (requestUrl.origin !== "http://127.0.0.1:8026") {
      return route.continue();
    }

    if (path.endsWith("/long-form/evaluation")) {
      evaluationCalls += 1;
      if (!evaluationReady) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ detail: { message: "合成工作台暂不可用" } }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(evaluation),
      });
    }
    if (path.endsWith("/long-form/next")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ task }) });
    }
    if (path.endsWith("/planning/plan")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ chapters: [task] }) });
    }
    if (path.endsWith("/volumes")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    }
    if (path.endsWith("/planning-task")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ task }) });
    }
    if (path.endsWith("/writer/drafts")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([{ id: draftId, version: 1, status: "DRAFT", word_count: content.length, origin: "WRITER", title_candidate: "合成章节" }]),
      });
    }
    if (path.endsWith("/quality")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ effective_status: "NOT_RUN", current_assessment: null, findings: [] }) });
    }
    if (path.endsWith(`/writer-drafts/${draftId}`)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(draft) });
    }
    if (path.endsWith("/writer/edit")) {
      saveCalls += 1;
      writerEditResponseStatuses.push(saveCalls === 1 ? 503 : 200);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (saveCalls === 1) {
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ detail: { message: "合成保存服务暂不可用" } }),
        });
      }
      const payload = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...draft,
          id: payload.base_draft_id,
          version: 2,
          status: "DRAFT",
          origin: "AUTHOR_EDIT",
          word_count: payload.content.length,
          content: payload.content,
          prose: payload.content,
          content_fingerprint: "synthetic-qa-edit",
        }),
      });
    }
    if (path.endsWith("/auto-director/runs")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    }
    if (path.endsWith("/ai-live/stream")) {
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: ready\ndata: {}\n\n" });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: projectId, name: "合成章节状态验收", calls: [], steps: [] }) });
  });

  await page.setViewportSize({ width: 320, height: 1000 });
  await page.goto(`http://127.0.0.1:3026/projects/${projectId}/chapters`, { waitUntil: "domcontentloaded" });
  await page.locator(".loading-state").waitFor({ state: "visible", timeout: 5000 });
  const loading = await page.evaluate(() => ({
    width: innerWidth,
    visible: Boolean(document.querySelector(".loading-state")),
    pageWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  const initialError = page.locator('.error-state[role="alert"]');
  await initialError.waitFor({ state: "visible", timeout: 10000 });
  const errorState = {
    visible: await initialError.isVisible(),
    accessible: (await initialError.getAttribute("role")) === "alert",
    messageVisible: (await initialError.innerText()).includes("合成工作台暂不可用"),
  };
  evaluationReady = true;
  await page.getByRole("button", { name: "重新加载" }).click();
  await page.locator(".prose-preview").waitFor({ state: "visible", timeout: 15000 });

  const readerViewports = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    const editButton = page.getByRole("button", { name: "编辑正文" });
    await editButton.scrollIntoViewIfNeeded();
    readerViewports.push(await page.evaluate(() => {
      const button = [...document.querySelectorAll("button")].find((node) => node.innerText.includes("编辑正文"));
      const rect = button?.getBoundingClientRect();
      return {
        width: innerWidth,
        pageWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        readerVisible: Boolean(document.querySelector(".prose-preview")),
        editActionVisible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
      };
    }));
  }

  await page.setViewportSize({ width: 320, height: 1000 });
  await page.getByRole("button", { name: "编辑正文" }).click();
  const textarea = page.locator("#chapter-prose");
  await textarea.waitFor({ state: "visible" });
  const editorViewports = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.getByRole("button", { name: "保存工作稿" }).scrollIntoViewIfNeeded();
    editorViewports.push(await page.evaluate(() => {
      const button = [...document.querySelectorAll("button")].find((node) => node.innerText.includes("保存工作稿"));
      const rect = button?.getBoundingClientRect();
      const textareaElement = document.querySelector("#chapter-prose");
      return {
        width: innerWidth,
        pageWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        textLength: textareaElement?.value.length,
        saveVisible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
        saveTop: rect ? Math.round(rect.top) : null,
      };
    }));
  }

  await page.setViewportSize({ width: 320, height: 1000 });
  await textarea.fill(`${await textarea.inputValue()}\n合成键盘焦点标记`);
  await textarea.scrollIntoViewIfNeeded();
  await textarea.focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(500);
  const cancelFocus = await page.evaluate(() => {
    const rect = document.activeElement?.getBoundingClientRect();
    return {
      focusedControl: document.activeElement?.innerText?.trim(),
      visible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
      top: rect ? Math.round(rect.top) : null,
      bottom: rect ? Math.round(rect.bottom) : null,
      pageScrollY: scrollY,
      outlineStyle: getComputedStyle(document.activeElement).outlineStyle,
    };
  });
  await page.keyboard.press("Tab");
  await page.waitForTimeout(500);
  const saveFocus = await page.evaluate(() => {
    const rect = document.activeElement?.getBoundingClientRect();
    return {
      focusedControl: document.activeElement?.innerText?.trim(),
      visible: Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight),
      top: rect ? Math.round(rect.top) : null,
      bottom: rect ? Math.round(rect.bottom) : null,
      pageScrollY: scrollY,
      outlineStyle: getComputedStyle(document.activeElement).outlineStyle,
    };
  });
  const keyboardFocus = { cancel: cancelFocus, save: saveFocus };

  await textarea.fill(`${await textarea.inputValue()}\n合成取消确认标记`);
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "取消修改" }).click();
  const cancelDismiss = await page.evaluate(() => ({
    editorPreserved: Boolean(document.querySelector("#chapter-prose")),
    textPreserved: document.querySelector("#chapter-prose")?.value.includes("合成取消确认标记"),
  }));
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "取消修改" }).click();
  await textarea.waitFor({ state: "hidden" });
  const cancelAccept = { editorClosed: !(await textarea.isVisible()), readerVisible: await page.locator(".prose-preview").isVisible() };

  await page.getByRole("button", { name: "编辑正文" }).click();
  await textarea.waitFor({ state: "visible" });
  await textarea.fill(`${await textarea.inputValue()}\n合成保存重试标记`);
  const saveButton = page.getByRole("button", { name: "保存工作稿" });
  await saveButton.evaluate((button) => button.click());
  await page.waitForTimeout(150);
  const saveLoading = await page.evaluate(() => ({
    textareaDisabled: document.querySelector("#chapter-prose").disabled,
    saveDisabled: [...document.querySelectorAll("button")].find((button) => button.innerText.includes("保存工作稿")).disabled,
    cancelDisabled: [...document.querySelectorAll("button")].find((button) => button.innerText.includes("取消修改")).disabled,
  }));
  const saveError = page.locator('.error-state[role="alert"]');
  await saveError.waitFor({ state: "visible", timeout: 10000 });
  const saveFailure = await page.evaluate(() => ({
    alertAccessible: document.querySelector('.error-state[role="alert"]')?.getAttribute("role") === "alert",
    editorPreserved: Boolean(document.querySelector("#chapter-prose")),
    contentPreserved: document.querySelector("#chapter-prose")?.value.includes("合成保存重试标记"),
    retryEnabled: ![...document.querySelectorAll("button")].find((button) => button.innerText.includes("保存工作稿")).disabled,
  }));
  await saveButton.evaluate((button) => button.click());
  await textarea.waitFor({ state: "hidden", timeout: 15000 });
  const saveRetry = {
    calls: saveCalls,
    editorClosed: !(await textarea.isVisible()),
    successVisible: await page.getByText("修改已保存为新的工作稿").count() > 0,
  };

  const navigation = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    const menu = page.locator(".mobile-menu");
    const menuVisible = await menu.isVisible();
    let opened = null;
    let closedByToggle = null;
    let closedByBackdrop = null;
    if (width <= 900) {
      await menu.click();
      opened = await page.locator(".sidebar").evaluate((node) => node.classList.contains("drawer-open"))
        && (await menu.getAttribute("aria-expanded")) === "true";
      await menu.click();
      closedByToggle = !(await page.locator(".sidebar").evaluate((node) => node.classList.contains("drawer-open")));
      await menu.click();
      await page.locator(".drawer-backdrop").click({ position: { x: width - 10, y: 500 } });
      closedByBackdrop = !(await page.locator(".sidebar").evaluate((node) => node.classList.contains("drawer-open")));
    }
    navigation.push(await page.evaluate((state) => ({
      width: innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      ...state,
    }), { menuVisible, opened, closedByToggle, closedByBackdrop }));
  }

  await page.unroute("**/*");
  const result = {
    loading,
    errorState,
    readerViewports,
    editorViewports,
    keyboardFocus,
    cancelDismiss,
    cancelAccept,
    saveLoading,
    saveFailure,
    saveRetry,
    navigation,
    providerDisabled: true,
    writerEditIntercepted: saveCalls > 0,
    writerEditResponseStatuses,
  };
  await page.evaluate((value) => localStorage.setItem("phase07-chapter-editor-qa", JSON.stringify(value)), result);
  return JSON.stringify(result);
}


