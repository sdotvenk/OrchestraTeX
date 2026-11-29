# OrchestraTeX roadmap

_Planning record. Started 2026-11-25. Nothing here is built yet unless marked._

## Positioning

OrchestraTeX is a **small, local, agent-first LaTeX workspace**. The heavy lifting is done by the
user's own agent CLIs (Claude Code and Codex), not by bundled libraries.

- **Small:** ~14 MB installer. We do not bundle TeX distributions, ML models or heavy editors.
- **Robust:** one dependable build engine (Tectonic), git-backed checkpoints, plain files on disk.
- **Offline:** no OrchestraTeX endpoints, no telemetry, no accounts. The only network traffic is
  what the user's chosen agent sends to its own provider, the Tectonic package fetch, and the
  update check against GitHub releases.

### Compared with Texpile

[Texpile](https://github.com/texpile/texpile) (AGPL-3.0, Electron-based going by its repo layout) is
far ahead as an editor: visual editing, spellcheck, ~5,700-package autocomplete, comments, encrypted
live collaboration, TikZ canvas, git, a persistent-LuaLaTeX preview (claims <40 ms), and an Agent
tab using the user's own CLIs.

Conclusions:

- **Do not race on IDE features.** IDE mode stays "good enough": the basics in wave 1.
- **"Bring your own agent CLI" is no longer unique.** Our difference is the *agent-first workflow*:
  multiple task threads with subagent lineage, per-turn checkpoints, comments agents can resolve,
  opt-in project memory, attachments driving the spec, proposal previews, and a small app.
- **Licence:** we are MIT, they are AGPL. Learn from ideas only; copy no code or data (including
  their CTAN autocomplete data).
- **Out of scope:** real-time multi-user collaboration. Git is the collaboration story.

## Product shape

### Two modes, one project

- A **top-level IDE / Chat toggle**. New users **choose on first launch**; switching is one click.
- Both modes share the same project files, threads, subthreads, history, checkpoints, comments and
  memory. Switching modes changes the layout and keeps the selected thread open.

### IDE mode

The current editor, plus the wave 1 basics: regex search, spellcheck, simple command autocomplete,
quick insert, dictation, collapsible sidebar, smooth PDF resize, comments.

### Chat mode

A project- and thread-based workspace in the style of T3 / the Claude desktop app:

- **Several top-level task threads per project** (not one main thread, to avoid compaction), each
  with subthreads/subagents beneath it and visible lineage.
- **New threads start fresh:** project files, the current PDF, and project memory if enabled.
  "Start a new thread from here" carries a summary and chosen attachments, never the transcript.
- **Attachments:** style screenshots, templates, documents with draft text, figures.
- **Live PDF beside the chat**, optional, updating as agents work.
- **Comments on the live PDF** (SyncTeX maps a PDF click to source). Each comment can be sent with
  **Address now**, or **Queue**d; **Run batch** sends all queued comments as one pass (like the
  plan-mode review loop in the Claude Code VS Code extension).
  **Automatic resolution (required for this version):** agents resolve the comments they address.
  Each dispatched comment carries its id; the agent marks it resolved (with a short note of what
  changed) through a structured, provider-agnostic channel, and the app also resolves comments
  whose dispatching turn completes successfully. The user can reopen any resolved comment.
- **Artifacts and proposal previews:**
  - *Proposals:* the agent compiles its suggested change in a scratch copy and shows a candidate
    PDF without touching the real document. Accept, revise or drop.
  - *Free-form artifacts:* HTML mockups, comparisons, diagrams, rendered in a sandboxed in-app
    frame with no network access. Stored under `.orchestratex/artifacts/`.
- **Diff and subagent tabs**, a checkpoint per turn.

### Project data: `.orchestratex/`

A hidden folder at the project root, committed to git by default. Compilers and other editors
ignore it (LaTeX only reads files that are `\input`/`\include`d). Contains a short README.

| File | Purpose |
|---|---|
| `comments.json` | Comment registry: file, line range, text snippet for re-anchoring, author, status, thread link |
| `memory.md` | Opt-in project memory. Plain Markdown, user-editable. Off by default. When on, prepended to new threads with a size cap. Agents *propose* additions; the user accepts or dismisses |
| `artifacts/` | HTML artifacts and proposal PDFs, per thread |
| `README.md` | What this folder is |

No build output goes in this folder.

## Build engine and live preview

Tectonic is the default build engine. Documents with explicit LuaLaTeX requirements can use an
installed `lualatex` and `latexmk` from the same TeX distribution. The installer adds no binaries.

| Engine | Size | Full LaTeX? | Verdict |
|---|---|---|---|
| Tectonic (XeTeX) | ~30–40 MB + on-demand cache | Yes | Keep as the engine |
| TeXpresso | Small; built on Tectonic's engine | Yes | Candidate live/incremental layer |
| SwiftLaTeX (WASM) | A few MB | Mostly | Stale; needs self-hosted package server |
| BusyTeX (WASM) | Large data packages | Yes | Research-grade |
| TinyTeX / BasicTeX | ~300–500 MB | Yes | Package upkeep; only used if already present |
| MacTeX | ~8–9 GB | Yes | Only used if already present |
| Typst | ~30 MB | No (not LaTeX) | Possible future second format |
| KaTeX / MathJax / LaTeX.js | Tiny | Maths/subset | Rough artifact previews only |

Sizes are approximate, from memory; H0 verifies.

Tectonic stays an **external process**, not linked into the app, to keep the installer small.
Speed comes from doing less work:

1. **Draft and full passes.** Live mode defaults on in Chat and is opt-in in IDE. After 375 ms of
   quiet, run a single draft pass seeded by the last compatible full build. After 2.5 s of quiet,
   run the full pass for references and bibliography. Compile starts the full build immediately.
   The viewer renders the replacement offscreen and swaps it together with its SyncTeX data
   while preserving zoom and page-relative scroll. Export and PDF comment creation use full builds.
2. **Section rebuilds:** a generated wrapper with the preamble, the last full build's aux data and
   only the edited section. Pages are patched into the preview at once; the full build replaces
   them shortly after. Especially strong in Chat mode, where we know which section an agent edited.
3. **Engine snapshot after the preamble** (TeXpresso-style). Only if it can run as an external
   helper and passes H0. We are experimental; worth trying.

Tectonic risks to cover: XeTeX only (rare incompatibilities; agents can usually rewrite), and the
package bundle server (keep the cache warm; allow a mirror or local bundle).

## Waves and delegation

Delegates run **one at a time in the main checkout** (no worktrees; follow the disk-space policy),
each owning distinct files. After each wave, a fresh delegate reviews the diff; small findings are
fixed directly; the user gets a build to try before the next wave.

Models: `codex/gpt-6.2-sol` for system-level or design-heavy work, `codex/gpt-6.1-terra` for
contained UI work. Small items may be done inline without a delegate.

### Wave 0: groundwork (inline)

- Mode-switch location and state shape.
- `comments.json`, `memory.md` and artifact formats written down.
- **Privacy and security fixes (T).** The Neon and Astra audits (2026-11-25) found no backdoor,
  analytics, crash reporting, live Supabase client or upstream cloud code. Remaining fixes, all still
  open as of 2026-11-25 unless marked:
  - [x] Antigravity usage probe sending the agy token to Google's internal `cloudcode-pa` APIs:
        removed (t3code#43026 compliance).
  - [x] Git auto-fetch every 2 minutes is on by default (`gitAutoFetchEnabled: true`): make it opt-in.
  - [x] Agent CLIs are probed at app launch: probe only when agents are first used.
  - [x] `.gitignore` template downloaded from raw.githubusercontent.com (`git.rs`): use the
        built-in copy only.
  - [x] PR lookup via `gh` on switching to Agents: only when the user opens PR features.
  - [x] CSP allows `*.supabase.co` (img and connect) and `*.githubusercontent.com` images: remove.
        Agent-reply images from remote hosts should be click-to-load.
  - [x] Diff viewer falls back to cdn.jsdelivr.net: bundle the Monaco loader or drop the fallback.
  - [x] Leftovers: unused `tauri-plugin-updater`, unused `deep-link` (`orchestratex://`) handler,
        `lmms-lab-writer.vercel.app` `apiUrl` in `packages/shared`.
  - [x] **Security:** the shell capability allows `sh -c` with any argument (`exec-sh` in
        `capabilities/default.json`), and nothing uses it. Remove it.
  - [x] **Security:** `create_file`, `delete_path` and `get_file_tree` in `fs.rs` don't call
        `validate_path_within_project`. Add the check.
  - [x] Document the allowed network list in `docs/dev.md`: agent CLIs to their own providers,
        Tectonic package fetch, GitHub update check, and user-initiated git/GitHub actions.
  - [x] Wave 0 review follow-up for project operations and WebView actions. Use canonical paths for
        rename reference updates and recent project deduplication, preserve the watcher when
        reopening the active folder, and confine file copies to the project even if a symlink is
        swapped in after validation. Reject local file URLs in the clone dialog, require approval
        for all image redirects, and restore the FTP and loopback port navigation tests.

  - [x] Removed unverified installer scripts. Tectonic uses Homebrew or WinGet where available,
        and the installer offers official manual instructions for the remaining paths.

  Neither audit could see what agent CLIs or LaTeX installers do once running, only our own code.

- [x] **Rust build disk hygiene (C0).** The dev profile is already slim (`debug = "line-tables-only"`,
  no debug info for dependencies), so the problem is growth: `cargo check`, `cargo test`, `tauri dev`
  and LTO release builds each leave separate multi-GB output in the shared `~/Library/Caches/OrchestraTeX/target` on macOS, and the laptop
  has under 10 GB free.
  - `scripts/rust-disk.sh` with `pnpm` scripts:
    - `disk:report`: sizes of `target/{debug,release}`, the cargo registry and free space.
    - `clean:rust`: `cargo clean`.
    - `clean:rust:stale`: drop build output older than 7 days via `cargo-sweep` if installed,
      otherwise fall back to `clean:rust`.
    - `clean:release`: after `tauri:build`, keep the `.app`/`.dmg` and delete the rest of
      `target/release`, which is the largest single chunk.
  - **Automatic, not agent-dependent.** Cleanup must not rely on anyone remembering:
    1. **Disposable build output via `sccache`:** compiled crates go into a cache capped at
       `SCCACHE_CACHE_SIZE` (e.g. 5 GB, evicts oldest itself), so deleting `target/` costs a few
       minutes of linking, not a full rebuild. That makes aggressive cleaning cheap.
    2. **A background watchdog (launchd user agent, hourly):** if `target/` exceeds 6 GiB or free
       space drops below 8 GiB, it runs `clean:rust:stale`, then `clean:rust` if still over, and posts
       a macOS notification saying what it freed. Works no matter who built: you, Claude, Codex.
       Installed and removed with `pnpm disk:watch:install` / `disk:watch:uninstall`.
    3. **Inline guard:** `tauri:dev`, `tauri:build` and the verify commands check the budget before
       starting and clean first if over; `tauri:build` runs `clean:release` after bundling.
    4. **Belt and braces:** a Claude Code `SessionEnd` hook runs the guard too. Codex delegates are
       covered by 2 and 3.
  - One shared `target/` (no per-worktree copies), per the existing no-worktree policy.
  - Document in `docs/dev.md`.
  - [x] Wave 0 review follow-up. Skip release trimming for alternate build options, fall back to a
        full target clean when the stale sweep finds a symlink, and enforce the disk budget on Windows.

### W0.5: security track (runs alongside wave 1, not a blocker)

Threat model (agreed 2026-11-27): realistic, not "the WebView can do nothing". The danger is malicious
content an agent reads (`.tex`, `.bib`, web pages) that steers the agent or gets script running in the
WebView via rendered output. Findings from the Neon re-check of `0deac93`.

1. [x] **First (bugs under any model).** ACP `terminal/create` requires native, one-time approval
   and rechecks that the canonical working directory is in the thread's project or its registered
   worktree before spawning. ACP writes, project copies, imports, exports and duplication use
   directory-relative, no-follow file opens. Native approval dialogs bound and sanitize message
   text and escape percent signs for GTK.
2. [x] **Keep script out of the packaged WebView.** Tauri hashes Next.js inline scripts at build time, the main CSP blocks inline and eval script, artifact windows have their own origin and no IPC, and the frontend imports Tauri APIs with the global API disabled. The debug HTTP server remains a local development surface.
3. [x] **Enforce settings and project authority in Rust.** Compiler and provider overrides load from native-approved settings, and threads persist native full-access approval.
   - Interaction responses require a matching pending prompt on the active thread and a live provider request.
   - Git and checkpoints resolve the active checkout or a registered worktree, terminal sessions and LaTeX operations use the active project, and filesystem paths reject Git metadata.
   - Git and GitHub use option terminators for positional names and validated values for named options.
   - Attachment path reads use bounded, no-follow project access. The file chooser supplies bytes directly and grants no arbitrary path access.
   - Thread, schedule, and usage queries use the open project.
4. **Accepted:** opening links in the system browser; native image-approval prompts.
5. [x] **Installer integrity.** Tectonic uses Homebrew or WinGet where available. TinyTeX and Linux Tectonic use official manual instructions because the app has no verified automatic installer for those paths.

### Wave 1: IDE basics (several also serve Chat mode)

| # | Task | Chat mode reuse | Model |
|---|---|---|---|
| A | Regex search; scrollable command autocomplete with a hand-curated, approximate frequency ranking | – | terra |
| B | Spellcheck via macOS `NSSpellChecker` in Rust, skipping commands/maths/comments, shown as editor warnings | Composer | sol |
| C | Collapsible file sidebar; smooth PDF resize (CSS-only during drag, re-render on release) | Side PDF panel | terra |
| D | Quick insert: table grid, citations from `.bib`, figure and equation snippets | – | terra |
| E | Mac dictation into composer and editor: system dictation implemented; microphone verification pending. Apple Speech framework fallback deferred until manual testing shows it is needed; no post-processing | Composer | sol |

### Wave 2: Chat-mode groundwork

| # | Task | Model |
|---|---|---|
| M | Top-level IDE/Chat toggle, first-launch choice, per-project state, a shared thread list | sol |
| H0 | **Complete.** Seeded drafts met the compile-time budget on the synthetic article and exceeded it on PhoENICS. Proceed with H1 without new installer dependencies, defer H2 and skip H3 for this wave. Edit-to-visible timing remains an H1 acceptance check. [Spike results](live-preview-spike.md) | sol |
| H1 | **Implemented.** Seeded drafts and full idle builds, cancellable draft processes, offscreen PDF rendering, and artifact-scoped SyncTeX. On PhoENICS, three warm drafts took 2.52–2.73 s from watcher notification to paint (2.64–2.79 s from file write). Full previews took 8.11–8.54 s from notification, including idle time. PhoENICS remains above the <1 s draft target. | sol |
| H2 | Section rebuilds | sol |
| H3 | Engine snapshot, only if H0 supports it | sol |
| K | Comment registry, gutter marks, review panel, PDF-click anchoring via SyncTeX | sol |

### Wave 3: Chat mode

| # | Task | Model |
|---|---|---|
| G1 | Project thread list with subthread lineage; attachments tray; side PDF panel | sol |
| G2 | Diff and subagent tabs; per-turn checkpoints; "start a new thread from here" | sol |
| G3 | Opt-in project memory with propose/accept flow | terra |
| I | Live-PDF comments with Address now / Queue / Run batch | sol |
| O | **Implemented.** A parent agent can delegate, queue messages, steer, check status, read results, wait, and cancel through the local orchestration MCP server. Subagents and the IDE project inspector let the user stop and steer children. | sol |
| I4 | Automatic comment resolution: agents resolve addressed comments by id (with a note); turn completion tied to the dispatched comments; user can reopen | sol |
| J | Proposal previews (scratch compile) and sandboxed HTML artifacts | sol |
| F | Agent-made graphics (TikZ, pgfplots, or SVG/PDF from sandbox tools) into `figures/` with `\includegraphics`; can preview via J | terra |

**O agent orchestration.** The **Let agents delegate** setting is off by default on new,
legacy, forked, delegated and scheduled threads. Claude Code and Codex receive the loopback
MCP server only after the user opts in on that thread. The Rust provider gate disables ACP
launch, discovery, delegation and usage. Existing ACP threads remain in local storage and
are hidden while the adapters are disabled.

Children share the parent's checkout and inherit its permission ceiling. An autonomous change
of provider, model or reasoning effort requires native approval for the exact destination.
Transferring full-access consent to another provider also requires native approval. OrchestraTeX
rejects delegated configurations where the destination cannot enforce the inherited restrictions.
Custom launcher approval is tied to the canonical executable, its content and the resolved
checkout inputs. Child results are untrusted evidence.

The loopback service authenticates before allocating dispatch capacity. Each turn uses a fresh
capability. The service limits a project to four starting or active children, with eight
direct children per parent, 16 descendants per root and three levels of delegation. A child
can queue four follow-ups. Each root has a lifetime budget of 64 agent-initiated work operations
and 16 cancellation records. One wait per session can run for up to 25 seconds. Status and
result reads keep the durable history untouched.

Mutating tool calls carry a UUID so retries can recover the recorded outcome without repeating
the action. Host-owned audit cards appear in the conversation and Score. Interrupted operations
show an unknown outcome on reload. Stop, archive and delete settle the target and its descendants,
clear queues and revoke capabilities. Changing projects and exiting settle the open project's
agent work before releasing it.

**J1 static HTML previews.** Chat opens a dedicated incognito window on macOS, Windows and Linux.
Rust accepts only project-relative HTML files from the active project, walks the selected directory
without following symlinks, and reads at most 5 MB of artifact content. A project switch revokes
the old snapshots and closes their windows. The custom scheme serves one immutable snapshot to
its matching webview and rejects other methods and paths. Rust restricts navigation to the exact
preview address, denies popups and downloads, and reserves the app's project-asset protocol and
application commands for the main webview. Preview windows have an empty Tauri capability.

The scheme returns a sandboxed document with a deny-by-default CSP. The artifact enters the
document as escaped text. A bundled, nonce-authorized renderer parses it in a detached HTML
template and reconstructs only text and allowlisted HTML elements, without copying attributes or
adopting nodes. Artifact scripts, styles, resource URLs, frames and interactive content are excluded.

**J2 interactive HTML previews.** The artifact card starts in static mode. **Run scripts** is an
opt-in for the selected artifact and lasts for the desktop session. On macOS with the required WebKit
controls, script mode opens a dedicated native WKWebView with a fresh nonpersistent data store, a
content controller without user scripts or message handlers, and only the artifact scheme. The view
sits outside Tauri/Wry's webview registry, so it receives no Tauri initialization scripts, app
protocols or capabilities. The Tauri static preview capability still grants zero permissions.
Windows stays static because the pinned Wry/WebView2 initialization path can inject app scripts in
subframes. Linux stays static because its Tauri/Wry path installs the app IPC handler and lacks a
verified interactive request filter.

Rust snapshots the selected HTML and eligible same-directory JavaScript, CSS and image files from the
thread's project or worktree. The no-follow reader rejects symlinks and caps reads at 5 MB per file.
Scripted snapshots are limited to 128 assets and 12 MiB each. The shared limits of four windows and
32 MiB still apply. Each native handler accepts GET requests only for its own random scheme host and
snapshot. The view allows top-level navigation only within that entry document. A WebKit resource
rule list rejects other loads except the in-memory data and blob image sources allowed by the CSP.
WebKit's empty network-host allowlist denies network loads and preconnects. The view disables peer
connections, DNS prefetching and WebTransport. The scheme response sets a sandbox CSP with scripts
enabled and an opaque origin. It permits scripts, styles and images from the snapshot, inline scripts
and styles, and data and blob images. It denies connections, frames, workers and forms. The native
delegates reject popups, downloads and file selection. Closing the window releases its data store
and snapshot. Switching projects revokes the old snapshots before closing their windows.

**J2 verification.** In the OrchestraTeX macOS 15.5 (24F74, arm64) dev app, the static window
displayed the fixture without executing its script. With scripts enabled, the fixture ran inline and
same-directory JavaScript and CSS, loaded the sibling, data and blob images, and handled a click.
Fetch, XHR, WebSocket, the image beacon, preconnect, form submission, external navigation and
`window.open` produced zero connections at the loopback TCP listener. A control request reached the
listener. The native navigation delegate denied the attempted location change. `top.postMessage`
reached only the artifact itself, and the artifact had no opener. The IPC globals, message handler,
IPC protocol, project-asset reads, file URLs, nested assets and symlink reads were unavailable.
The fixture observed an opaque origin and denied local and session storage access. Closing the
interactive window left the static window open. The Windows and Linux findings come from the pinned
Tauri/Wry source.

To repeat, copy the [fixture and companion assets](../apps/desktop/src-tauri/tests/fixtures/artifact-preview/)
into a folder in the throwaway screenshot demo project. Copy `preview.svg` to `subdir/denied.svg`
and create `link.svg` as a symlink to it. Run `python3 canary.py` and confirm a control request to
`http://127.0.0.1:49387/control` reaches it. Open `hostile.html` from an artifact card, first in
static mode and then with **Run scripts** enabled. In the scripted window, click **Exercise the
mockup**, check that the fixture reports success, and confirm that the listener shows only the
control request.

Proposal scratch compilation remains open.

Dependencies: M before G*; H1 and K before I and J.

### Wave 4: research only

**R. Remote and mobile.** A written investigation, no code:

- Agents running on an always-on host (home server or cheap VPS) while the laptop is closed.
- A thin web/phone client that reads and comments on the live PDF and messages threads.
- What must sync and how fast: git, `.orchestratex/`, the PDF. Self-hosted only; no
  OrchestraTeX cloud.
- The hard part: wrapping local CLI/TUI agents remotely.

Output: a recommendation, not a build.

## Open questions

- None blocking wave 1.
