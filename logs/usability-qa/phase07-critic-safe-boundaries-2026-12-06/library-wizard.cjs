async (page) => {
  await page.goto("http://127.0.0.1:3026/", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "小说库" }).waitFor({ state: "visible", timeout: 15000 });
  await page.waitForTimeout(1500);
  const library = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    library.push(await page.evaluate(() => ({
      width: innerWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      visibleOffscreenControls: [...document.querySelectorAll("button,a,input,select,textarea,[role=button]")].filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return style.display !== "none" && style.visibility !== "hidden" && (rect.right > innerWidth + 1 || rect.left < -1);
      }).length,
    })));
  }
  await page.locator(".library-new").click();
  await page.waitForFunction(() => document.querySelectorAll(".new-world-layout").length === 1, { timeout: 10000 });
  const widths = [];
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    widths.push(await page.evaluate(() => {
      const wizard = document.querySelector(".new-world-layout");
      const rect = wizard?.getBoundingClientRect();
      return {
        width: innerWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        visible: Boolean(rect && rect.width > 0 && rect.height > 0),
        fitsViewportWidth: Boolean(rect && rect.left >= -1 && rect.right <= innerWidth + 1),
        submitVisible: [...(wizard?.querySelectorAll("button") || [])].some((button) => /创建|规划|下一步/.test(button.innerText) && button.getBoundingClientRect().width > 0),
      };
    }));
  }
  return JSON.stringify({ fixture: "synthetic home wizard", project_submitted: false, library, wizard: widths });
}


