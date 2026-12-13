<div align="center">

# OrchestraTeX

**Local-first LaTeX editor with Overleaf-style live preview and a multi-agent workspace**

[![License: MIT](https://img.shields.io/badge/License-MIT-f0c000?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/-macOS-111111?style=flat-square&logo=apple&logoColor=white)](https://github.com/sdotvenk/OrchestraTeX/releases)
[![Windows](https://img.shields.io/badge/-Windows-0078D4?style=flat-square&logo=windows11&logoColor=white)](https://github.com/sdotvenk/OrchestraTeX/releases)
[![Linux](https://img.shields.io/badge/-Linux-333333?style=flat-square&logo=linux&logoColor=white)](https://github.com/sdotvenk/OrchestraTeX/releases)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org/)

[Developer Guide](docs/dev.md) · [Design C](docs/design-c/README.md) · [Based on LMMs-Lab Writer](archive/lmms-lab-writer/README_ORIGINAL.md)

</div>

> [!NOTE]
> **OrchestraTeX is no longer in active development.** 0.3.0 is the final feature release. The code stays MIT-licensed and open here, and pull requests are still welcome.

<div align="center">
<img src="docs/imgs/dock.png" alt="Source, a docked Claude Code thread that delegated to Codex and Grok, and the live PDF" width="900">
</div>

---

Claude Code, OpenAI Codex, Grok and OpenCode work on your paper like Overleaf collaborators. Their edits show up in the source with Keep and Undo, the PDF rebuilds as they work, and every turn lands in Git history. Everything runs on your machine through the CLIs you're already signed in to.

## Write with agents in the document

Agent edits are attributed in the gutter and can be kept or undone one at a time. The PDF shows when it's behind, and SyncTeX jumps in both directions. The Score drawer plots what each thread read, edited, compiled and waited on. In Chat mode it opens as a tray under the conversation that you can resize, or minimize with its caret button, `Esc`, or a double-click on the grip.

<div align="center">
<img src="docs/imgs/write.png" alt="Chat mode with a thread, the live PDF and the Score tray" width="900">
</div>

## Orchestrate threads across harnesses

Threads are grouped by project, with filters for running and waiting work. One Model · Effort chip opens the harness, model, effort, Build/Plan mode, access and workspace settings. A lead thread can delegate to any other harness as a child thread, so Claude can hand the bibliography to Codex and the algebra to Grok. In the composer, `@thread` attaches another thread's latest answer as context or sends your message straight to that thread. The inspector shows checkout, working changes, the last build and the delegation tree.

<div align="center">
<img src="docs/imgs/agents.png" alt="Composer @-mention menu offering agents and other threads" width="900">
</div>

## Build, diagnose, fix

Recompile and the engine menu live on the preview: latexmk, pdfLaTeX, XeLaTeX, LuaLaTeX and Tectonic. Live preview works with all of them: drafts run a single fast pass of the selected engine (or latexmk's engine), seeded with the aux files from the last full build so references stay resolved. Problems link to the line and can be handed to an agent. Renaming a file offers to update its `\input` references.

<div align="center">
<img src="docs/imgs/build.png" alt="Problems drawer with latexmk warnings and Go to line" width="900">
</div>

## History you can restore

Every agent turn is a checkpoint you can diff, restore or revert hunk by hunk. Stage and commit with an AI-written message and agent trailers, label versions, and push.

<div align="center">
<img src="docs/imgs/history.png" alt="History with checkpoints, an inline diff and the commit panel" width="900">
</div>

## Usage across harnesses

Limit windows, tokens by harness and model, cache share and the heaviest threads. Quotas a provider doesn't report are shown as unknown, not zero.

## Set up in one place

Home lists recent projects with their thread state, detects or installs a LaTeX distribution (TinyTeX, Tectonic, BasicTeX, MacTeX, MiKTeX, TeX Live) and checks each agent CLI.

<div align="center">
<img src="docs/imgs/home.png" alt="Home with recent projects, LaTeX detection and agent CLI checks" width="900">
</div>

## Lux and Nocturne

<div align="center">
<table>
<tr>
<td align="center"><strong>Lux</strong></td>
<td align="center"><strong>Nocturne</strong></td>
</tr>
<tr>
<td><img src="docs/imgs/write.png" alt="Lux theme"></td>
<td><img src="docs/imgs/nocturne.png" alt="Nocturne theme with three-pane source, thread and PDF"></td>
</tr>
</table>
</div>

Auto follows the system appearance. Wide windows can show source, thread and PDF side by side.

The screenshots above were taken from the 0.3.0 app running on Linux.

## Windows and Linux

macOS, Windows and Linux builds come from the same code, on x64 and ARM64. On Windows and Linux the app draws its own title bar with platform-style window controls; set `ORCHESTRATEX_NATIVE_TITLEBAR=1` to use the system frame instead. Agent CLIs are found in the places their installers put them (npm, pnpm, Volta, Scoop, WinGet, Chocolatey, `~/.local/bin` and each CLI's own folder), and npm's `.cmd` wrappers on Windows are unwrapped so prompts never pass through `cmd.exe`.

<div align="center">
<img src="docs/imgs/windows.png" alt="OrchestraTeX on Windows with drawn window controls" width="900">
</div>

---

## Agent runtime

The Rust backend (`apps/desktop/src-tauri/src/commands/agent/`) talks to locally installed, signed-in CLIs over stdin/stdout, so your own subscriptions and limits apply.

1. **Claude Code (`claude.rs`)**: `claude -p --input-format stream-json --output-format stream-json …`. Live model and permission changes, streaming, slash commands, question, plan and tool approval cards, cost and context tracking, rate-limit windows, forking and `/compact`.
2. **OpenAI Codex (`codex.rs`)**: JSON-RPC 2.0 over `codex app-server --stdio` with a dedicated process for each dispatch. Model list, reasoning effort, thread start/resume/fork/compact, turn steer and interrupt, input and approval cards, token usage and rate-limit windows.
3. **Grok (`acp.rs`)**: the Agent Client Protocol over `grok agent stdio` (`--always-approve` with full access). Models come from `grok models`.
4. **OpenCode (`acp.rs`)**: the Agent Client Protocol over `opencode acp`. Models come from `opencode models`, so any provider OpenCode is configured for works.

Every harness gets the same orchestration tools over MCP, so any thread can delegate to any other.

## Quick start

```bash
git clone https://github.com/sdotvenk/OrchestraTeX.git
cd OrchestraTeX
pnpm install
pnpm tauri:dev
```

1. Sign in to the CLIs you use, or use **Sign in in Terminal** in the agent panel:
   - Claude Code: `claude auth login`
   - OpenAI Codex: `codex login`
   - Grok: `grok login`
   - OpenCode: `opencode auth login`
2. Install a TeX engine from Home if none is detected. Tectonic is the smallest and fetches packages on demand, but any engine works, including for live preview.
3. Open a LaTeX folder. `Cmd/Ctrl+Enter` compiles, `Cmd/Ctrl+P` toggles the PDF, and `Cmd/Ctrl+L` opens the agent panel.

## Build from source

Installers are on the [Releases](https://github.com/sdotvenk/OrchestraTeX/releases) page. To build your own, use Node.js 24+, pnpm and stable Rust, plus:

- **macOS:** Xcode Command Line Tools (`xcode-select --install`)
- **Windows:** Visual Studio Build Tools with "Desktop development with C++", and WebView2 (included in Windows 11)
- **Linux:** `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf` (Debian/Ubuntu names)

```bash
pnpm install
pnpm tauri:build
```

The app and installers for your platform are written to `apps/desktop/src-tauri/target/release/bundle/`: `.app` and `.dmg` on macOS, `-setup.exe` and `.msi` on Windows, `.AppImage`, `.deb` and `.rpm` on Linux. Local builds are unsigned, so macOS asks you to right-click → Open the first time.

See **[docs/dev.md](docs/dev.md)** for architecture, the Rust IPC command reference and verification commands.

## License

MIT. See [LICENSE](LICENSE). OrchestraTeX is derived from [LMMs-Lab Writer](https://github.com/EvolvingLMMs-Lab/lmms-lab-writer) by LMMs-Lab; their original README is preserved in [archive/lmms-lab-writer/](archive/lmms-lab-writer/README_ORIGINAL.md).
