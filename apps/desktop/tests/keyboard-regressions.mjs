import assert from "node:assert/strict";
import { createRequire } from "node:module";

// Run against the Next dev server with an existing Playwright installation.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.ORCHESTRATEX_PLAYWRIGHT ?? "playwright");
const browser = await chromium.launch({ executablePath: process.env.ORCHESTRATEX_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
  page.on("pageerror", (error) => console.error(error.stack));
  const origin = process.env.ORCHESTRATEX_TEST_URL ?? "http://localhost:3000";
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.addInitScript(() => {
    const project = "/demo/Keyboard test";
    const file = { name: "main.tex", path: `${project}/main.tex`, type: "file" };
    const threads = ["First request", "Second request"].map((title, index) => {
      const id = `demo-${index}`;
      return {
        summary: {
          id,
          title,
          projectPath: project,
          providerId: "codex",
          mode: "chat",
          status: "waiting_input",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messageCount: 0,
        },
        messages: [],
        tasks: [],
        pendingInteraction: {
          id: `approval-${index}`,
          threadId: id,
          kind: "approval",
          toolName: "Shell",
          command: `echo demo-${index}`,
          title: "",
          input: null,
          options: [],
        },
      };
    });
    localStorage.setItem("workspace-mode:chosen", "yes");
    window.isTauri = true;
    window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: "macos" };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.testDecisions = [];
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main", windowLabel: "main" },
      },
      transformCallback() {
        return 1;
      },
      unregisterCallback() {},
      convertFileSrc(file) {
        return file;
      },
      async invoke(command, args) {
        switch (command) {
          case "plugin:dialog|open":
            return project;
          case "set_project_path":
            return { path: project, files: [file], aliases: [] };
          case "plugin:path|resolve_directory":
            return "/demo";
          case "plugin:path|join":
            return args.paths.join("/");
          case "latex_detect_main_file":
            return { main_file: "main.tex", tex_files: ["main.tex"], needs_user_input: false };
          case "get_file_tree":
            return [file];
          case "read_file":
            return "\\documentclass{article}\n\\begin{document}\n\\section{Results}\nA test paragraph.\n\\end{document}";
          case "git_status":
            return { isRepo: false, changes: [] };
          case "latex_detect_compilers":
            return Object.fromEntries(
              ["latexmk", "pdflatex", "xelatex", "lualatex", "tectonic"].map((name) => [
                name,
                {
                  name,
                  available: name === "tectonic",
                  path: name === "tectonic" ? "/demo/tectonic" : null,
                },
              ]),
            );
          case "agent_list_providers":
            return [
              {
                id: "codex",
                name: "Codex",
                installed: true,
                authenticated: true,
                models: [],
              },
            ];
          case "agent_list_threads":
            return threads.map((thread) => thread.summary);
          case "agent_load_thread":
            return threads.find((thread) => thread.summary.id === args.threadId);
          case "agent_respond_interaction":
            window.testDecisions.push(args);
            return null;
          case "plugin:event|listen":
            return 1;
          default:
            return command.includes("list") ? [] : null;
        }
      },
    };
  });

  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(origin);
  await button("Open folder…").first().click();
  const quickInsert = page.getByRole("dialog", { name: "Quick insert" });
  const insertButton = button("Insert");
  const source = page.locator(".monaco-editor textarea").first();
  await source.focus();
  await insertButton.click();
  const firstInsert = quickInsert.getByRole("button", { name: "Table…" });
  const lastInsert = quickInsert.getByRole("button", { name: "Section" });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Table…");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await lastInsert.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await firstInsert.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press("Escape");
  await quickInsert.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.closest(".monaco-editor"));

  await button("Visual").click();
  const paragraph = page.getByText("A test paragraph.", { exact: true });
  await paragraph.click();
  const visualField = page.locator('[data-testid="visual-latex-editor"] textarea').last();
  await visualField.focus();
  await insertButton.click();
  await firstInsert.waitFor();
  await page.keyboard.press("Escape");
  await quickInsert.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    document.activeElement?.matches('[data-testid="visual-latex-editor"] textarea'),
  );

  await button("Chat").click();
  await button("Threads").click();
  await button("First request").click();
  const allow = button("Allow once");
  await allow.waitFor();
  await button("Show PDF").focus();
  await page.keyboard.press("Control+y");
  assert.deepEqual(await page.evaluate(() => window.testDecisions), []);

  await allow.focus();
  await allow.evaluate((element) => {
    const consume = (event) => {
      if (event.key.toLowerCase() !== "y") return;
      event.preventDefault();
      element.removeEventListener("keydown", consume);
    };
    element.addEventListener("keydown", consume);
  });
  await page.keyboard.press("Control+y");
  assert.deepEqual(await page.evaluate(() => window.testDecisions), []);

  await page.evaluate(() => {
    const cover = document.createElement("div");
    cover.id = "approval-cover";
    cover.style.cssText = "position: fixed; inset: 0; z-index: 100000";
    document.body.append(cover);
  });
  await page.keyboard.press("Control+y");
  assert.deepEqual(await page.evaluate(() => window.testDecisions), []);
  await page.evaluate(() => document.getElementById("approval-cover")?.remove());

  await page.keyboard.press("Control+y");
  const first = await page.evaluate(() => window.testDecisions);
  assert.equal(first.length, 1);
  assert.equal(first[0].threadId, "demo-0");
  assert.equal(first[0].response.decision, "allow_once");

  await button("Threads").click();
  await button("Second request").click();
  await button("Deny").focus();
  await page.keyboard.press("Control+n");
  const second = await page.evaluate(() => window.testDecisions);
  assert.equal(second.length, 2);
  assert.equal(second[1].threadId, "demo-1");
  assert.equal(second[1].response.decision, "deny");

  const score = button("Score");
  assert.equal(await score.getAttribute("aria-expanded"), "false");
  await score.focus();
  await page.keyboard.press("Control+Shift+j");
  const splitter = page.getByRole("separator", { name: "Resize Score" });
  await splitter.waitFor();
  assert.equal(await splitter.getAttribute("aria-valuenow"), "200");
  await splitter.focus();
  await page.keyboard.press("ArrowUp");
  assert.equal(await splitter.getAttribute("aria-valuenow"), "216");
  assert.equal(await page.evaluate(() => sessionStorage.getItem("chat-score-height")), "216");
  await page.keyboard.press("Control+Shift+j");
  await splitter.waitFor({ state: "hidden" });
  assert.equal(await score.evaluate((element) => element === document.activeElement), true);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("chat-score-visible")), "false");

  // The tray minimizes itself from its own header, from Escape, and from a double-click.
  await score.click();
  await splitter.waitFor();
  await button("Minimize Score").click();
  await splitter.waitFor({ state: "hidden" });
  assert.equal(await score.evaluate((element) => element === document.activeElement), true);
  await score.click();
  await splitter.focus();
  await page.keyboard.press("Escape");
  await splitter.waitFor({ state: "hidden" });
  await score.click();
  await splitter.dblclick();
  await splitter.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => sessionStorage.getItem("chat-score-visible")), "false");

  await button("Home").click();
  await page.getByRole("searchbox").fill("Keyboard");
  const clear = button("Clear");
  await clear.click();
  const dialog = page.getByRole("dialog", { name: "Clear recent projects?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "Clear recents" });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Cancel");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await confirm.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await cancel.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Clear");
  await clear.click();
  await confirm.focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await clear.count(), 0);
  console.log("Keyboard regression checks passed.");
} finally {
  await browser.close();
}
