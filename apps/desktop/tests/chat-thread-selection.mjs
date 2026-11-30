import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.ORCHESTRATEX_PLAYWRIGHT ?? "playwright");
const origin = process.env.ORCHESTRATEX_TEST_URL ?? "http://localhost:3000";
// Run against the Next dev server using the existing Playwright browser harness.
const project = join(homedir(), "Library/Caches/OrchestraTeX/screenshot-demo");
const browser = await chromium.launch({ executablePath: process.env.ORCHESTRATEX_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1512, height: 960 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.addInitScript((project) => {
    localStorage.setItem("workspace-mode:last", "chat");
    localStorage.setItem("workspace-mode:chosen", "yes");
    sessionStorage.setItem("chat-score-visible", "true");
    const file = { name: "main.tex", path: `${project}/main.tex`, type: "file" };
    const now = Date.now();
    const threads = Array.from({ length: 36 }, (_, index) => {
      const id = `thread-${index}`;
      return {
        summary: {
          id,
          projectPath: project,
          title: `Research thread ${index}`,
          providerId: "codex",
          mode: "chat",
          status: index === 0 ? "running" : "idle",
          parentThreadId: index % 6 === 5 ? `thread-${index - 1}` : null,
          lineageKind: index % 6 === 5 ? "delegate" : null,
          createdAt: now - index * 60000,
          updatedAt: now - index * 1000,
          messageCount: 180,
        },
        messages: Array.from({ length: 180 }, (_, turn) => ({
          id: `${id}-message-${turn}`,
          role: turn % 2 ? "assistant" : "user",
          providerId: "codex",
          createdAt: now - (180 - turn) * 1000,
          changedFiles: [],
          parts: [
            {
              id: "text",
              type: "text",
              text:
                `Transcript ${index} message ${turn}\n\n` +
                "Reviewed the **measurement table** and the methods appendix. ".repeat(12) +
                "\n\n| Trial | Estimate |\n| --- | --- |\n| A | 14.2 |\n| B | 15.1 |",
            },
          ],
        })),
        tasks: [],
      };
    });
    const callbacks = new Map();
    const listeners = new Map();
    let callbackId = 0;
    window.demo = {
      slowLoad: null,
      slowSettled: false,
      emit(payload) {
        for (const [id, event] of listeners)
          if (event === "agent-event") callbacks.get(id)?.({ id, event, payload });
      },
      score() {
        for (const thread of threads) {
          for (let index = 0; index < 3; index++) {
            window.demo.emit({
              type: "partUpdated",
              threadId: thread.summary.id,
              messageId: thread.messages.at(-1).id,
              part: {
                id: `read-${index}`,
                type: "tool",
                callId: `read-${index}`,
                tool: "read",
                status: "completed",
                input: { path: file.path },
              },
            });
          }
        }
      },
    };
    window.isTauri = true;
    window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: "macos" };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main", windowLabel: "main" },
      },
      transformCallback(callback) {
        callbacks.set(++callbackId, callback);
        return callbackId;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      async invoke(command, args = {}) {
        window.demo.ready = true;
        switch (command) {
          case "plugin:event|listen":
            listeners.set(args.handler, args.event);
            return args.handler;
          case "plugin:event|unlisten":
            listeners.delete(args.eventId);
            return;
          case "plugin:dialog|open":
            return project;
          case "plugin:path|resolve_directory":
            return project;
          case "plugin:path|join":
            return args.paths.join("/");
          case "set_project_path":
            return { path: project, files: [file], aliases: [] };
          case "get_file_tree":
            return [file];
          case "read_file":
            return "\\documentclass{article}\n\\begin{document}Demo\\end{document}";
          case "git_status":
            return { isRepo: false, changes: [] };
          case "latex_detect_main_file":
            return { main_file: "main.tex", needs_user_input: false };
          case "latex_detect_compilers":
            return Object.fromEntries(
              ["latexmk", "pdflatex", "xelatex", "lualatex", "tectonic"].map((name) => [
                name,
                { name, available: name === "tectonic" },
              ]),
            );
          case "agent_list_providers":
            return [
              { id: "codex", name: "Codex", installed: true, authenticated: true, models: [] },
            ];
          case "orchestration_list_threads":
          case "agent_list_threads":
            return threads.map((thread) => thread.summary);
          case "agent_load_thread":
            if (args.threadId === "thread-1") {
              await new Promise((resolve) => {
                window.demo.slowLoad = resolve;
              });
              window.demo.slowSettled = true;
            } else {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            if (args.threadId === "thread-6") throw new Error("Demo transcript unavailable");
            return structuredClone(threads.find((thread) => thread.summary.id === args.threadId));
          default:
            return command.includes("list") ? [] : null;
        }
      },
    };
  }, project);

  const rail = page.getByRole("complementary", { name: "Project threads" });
  const row = (index) =>
    rail.getByRole("button", { name: `Research thread ${index}`, exact: true });
  const content = (index, message = 179) =>
    page.getByText(`Transcript ${index} message ${message}`, { exact: false });
  await page.goto(origin);
  await page.waitForFunction(() => window.demo.ready);
  await page
    .getByRole("button", { name: /Open folder/ })
    .first()
    .click();
  const chat = page.getByRole("button", { name: "Chat", exact: true });
  if (await chat.isVisible()) await chat.click();
  await page.addStyleTag({ content: "nextjs-portal { display: none }" });
  await row(2).waitFor();
  await content(0).waitFor();
  await page.evaluate(() => window.demo.score());
  await page
    .getByRole("region", { name: "Agent activity timeline" })
    .getByRole("button", { name: /Research thread .* · 3 activities/ })
    .first()
    .waitFor();

  if (process.env.ORCHESTRATEX_MEASURE) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const traceEvents = [];
    const traceFinished = process.env.ORCHESTRATEX_TRACE
      ? new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve))
      : null;
    if (traceFinished) {
      cdp.on("Tracing.dataCollected", ({ value }) => traceEvents.push(...value));
      await cdp.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing" });
    }
    for (const index of [2, 3, 4, 2, 3, 4, 2, 3, 4]) {
      const target = row(index);
      await target.evaluate((element, index) => {
        element.addEventListener(
          "click",
          () => {
            performance.clearMarks();
            performance.mark("thread-click");
            const observer = new MutationObserver(() => {
              const highlighted = element.getAttribute("aria-current") === "true";
              const content = [...document.querySelectorAll("p")].some((node) =>
                node.textContent.startsWith(`Transcript ${index} message 179`),
              );
              if (highlighted && !performance.getEntriesByName("thread-highlight").length)
                performance.mark("thread-highlight");
              if (content && !performance.getEntriesByName("thread-content").length)
                performance.mark("thread-content");
              if (highlighted && content) observer.disconnect();
            });
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ["aria-current"],
            });
          },
          { capture: true, once: true },
        );
      }, index);
      const before = await cdp.send("Performance.getMetrics");
      await target.click();
      await content(index).waitFor();
      const after = await cdp.send("Performance.getMetrics");
      const timing = await page.evaluate(() => {
        const start = performance.getEntriesByName("thread-click")[0].startTime;
        return ["thread-highlight", "thread-content"].map((name) =>
          Math.round(performance.getEntriesByName(name)[0].startTime - start),
        );
      });
      const taskDuration = (sample) =>
        sample.metrics.find(({ name }) => name === "TaskDuration").value;
      console.log(
        JSON.stringify({
          thread: index,
          highlight: timing[0],
          content: timing[1],
          mainThreadMs: Math.round((taskDuration(after) - taskDuration(before)) * 1000),
        }),
      );
    }
    if (traceFinished) {
      await cdp.send("Tracing.end");
      await traceFinished;
      await writeFile(
        join(project, "chat-thread-selection-trace.json"),
        JSON.stringify({ traceEvents }),
      );
    }
  }

  if (process.env.ORCHESTRATEX_MEASURE !== "baseline") {
    // The status line is part of the selection target.
    await row(3).getByText("Done", { exact: false }).click();
    await content(3).waitFor();
    assert.equal(await row(3).getAttribute("aria-current"), "true");

    await row(0).click();
    await content(0).waitFor();
    // Switch again while a transcript request and the previous stream are active.
    await row(1).click();
    assert.equal(await row(1).getAttribute("aria-current"), "true");
    await page.evaluate(() =>
      window.demo.emit({
        type: "partDelta",
        threadId: "thread-0",
        messageId: "thread-0-message-179",
        partId: "text",
        partType: "text",
        delta: " Streaming update.",
      }),
    );
    await row(2).click();
    await content(2).waitFor();
    await page.evaluate(() => window.demo.slowLoad());
    await page.waitForFunction(() => window.demo.slowSettled);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(await row(2).getAttribute("aria-current"), "true");
    assert.equal(await content(1).count(), 0);
    await row(3).focus();
    await page.keyboard.press("Enter");
    await content(3).waitFor();
    assert.equal(await row(3).getAttribute("aria-current"), "true");

    await page.setViewportSize({ width: 960, height: 760 });
    const toggle = page.getByRole("button", { name: "Threads", exact: true });
    await rail.waitFor({ state: "hidden" });
    await toggle.click();
    await row(6).click();
    await page.getByText("Demo transcript unavailable", { exact: false }).waitFor();
    assert.equal(await row(3).getAttribute("aria-current"), "true");
    await row(2).focus();
    await page.keyboard.press("Space");
    await rail.waitFor({ state: "hidden" });
    assert.equal(await toggle.evaluate((element) => element === document.activeElement), true);
    await content(2).waitFor();
    assert.equal(await content(2, 145).count(), 0);
    const earlier = page.getByRole("button", { name: "Show earlier messages" });
    await earlier.click();
    await content(2, 145).waitFor();
    console.log("Chat thread selection passed");
  }
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
}
