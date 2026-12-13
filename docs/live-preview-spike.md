# H0 live preview spike

**Decision (2026-11-28).** Build H1 with a seeded draft and a full idle build. Defer H2 automatic section splicing and skip H3 for this wave. The seeded draft took 461 ms on the synthetic article and 1.455 s on the PhoENICS report. H1 adds no compiler or renderer to the installer. The latency target is only partly met at the compiler level, and edit-to-visible latency still needs measurement in the app. [Roadmap](roadmap.md#build-engine-and-live-preview)

## Measurements

Apple M1 with 8 GiB RAM, macOS 15.5, Homebrew Tectonic 0.17.0. PhoENICS compiled from the local source without changes to its preamble or installed fonts. It uses the TU Delft report class, system fonts, image assets, a TOC and BibLaTeX with BibTeX. The synthetic article has ten six-page input sections, floating figure boxes, equations, a TOC, citations and cross-references. Forced page breaks make this a favorable case for section substitution. [Synthetic paper generator](../scripts/spike/generate-live-preview-paper.py)

| Mode | PhoENICS seconds | Pages | PDF / SyncTeX KiB | Synthetic seconds | Pages | PDF / SyncTeX KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold full | 47.85 | 12 | 649.0 / 27.7 | 30.06 | 64 | 126.3 / 113.2 |
| Warm full | 4.975 (4.801–5.630) | 12 | 649.2 / 27.8 | 0.977 (0.957–1.089) | 64 | 126.3 / 113.2 |
| Warm draft, no seed | 1.432 (1.409–1.603) | 11 | 644.1 / 26.4 | 0.438 (0.436–0.542) | 61 | 108.7 / 95.7 |
| Warm draft, seeded | 1.455 (1.443–1.532) | 12 | 649.2 / 27.8 | 0.461 (0.457–0.554) | 64 | 126.3 / 113.3 |
| Warm section, seeded | 1.232 (1.227–1.246) | 1 | 62.6 / 4.6 | 0.299 (0.294–0.381) | 6 | 26.0 / 10.6 |

- Cold is one build per document with an empty, separate `TECTONIC_CACHE_DIR` and a clean project copy. It includes package downloads and format creation. The two first runs overlapped briefly, so treat cold timings as examples of first-use cost. Warm timings are median (min–max) of seven serial child processes per mode, using each document's populated cache and rotating mode order. They cover process launch through exit with output captured. They exclude source copying, aux staging, debounce, Tauri IPC, file reads by the viewer and PDF rendering.
- Startup was 7.1 ms median (6.7–30.1 ms, 25 warm `tectonic --version` invocations). This estimates process and CLI startup before format loading or any typesetting. The installed Tectonic executable is 18.96 MiB, measured without its dynamic libraries. Cold runs left about 46.7 MiB of bundle and format cache for PhoENICS and 42.7 MiB for the synthetic article, measured separately as disk usage.
- The unchanged full command is `tectonic -X compile --synctex --keep-logs INPUT.tex`. Cold builds used the original documents. Before the timed warm runs, a separate full build with `--keep-intermediates` saved the seed, then the same single-file edit was used across all four modes for each paper. PhoENICS got a sentence with a chapter reference and citation in `mainmatter/chapter-2.tex`. The synthetic edit changed one phrase in `sections/study-6.tex`. Warm full and unseeded draft started without document aux files. Seeded drafts started with the previous full build's available `.aux`, `.bbl`, `.toc`, `.out` and `.run.xml` beside the main file. [Current command builder](../apps/desktop/src-tauri/src/commands/latex.rs)

## H1 draft and full builds

Use `--reruns 0 --keep-intermediates` with the existing SyncTeX and log flags for the draft. It ran XeTeX once in both documents, then still ran BibTeX and converted XDV to PDF. The full builds used four TeX passes for PhoENICS and three for the synthetic paper. Tectonic can also invoke Biber in the default pass. A separate CLI probe using `--pass tex` produced XDV and SyncTeX without a PDF, so that flag alone cannot feed the preview. [Tectonic 0.17.0 pass implementation](https://github.com/tectonic-typesetting/tectonic/blob/tectonic%400.17.0/src/driver.rs)

An unseeded draft lost references, citations and pages in both documents. The seeded draft retained both page counts, the tested reference values and the bibliography. A changed label, citation or TOC can still show its previous value until the full build converges. Seed from the last successful full build and use only artifacts associated with the same main file, engine and build profile. Invalidate the seed on changes to the preamble, bibliography configuration or include structure and use a full build to refresh it.

### Scheduling and preview swap

1. Schedule a draft after a short quiet window (start around 150–200 ms), then a full build after roughly a second idle. Manual Compile goes directly to full. Coalesce edits and use the existing compiler cancellation mechanism for superseded jobs. Skip the draft if the project has no usable seed or if recent draft timing leaves insufficient time to paint inside the latency budget.
2. Publish the PDF and matching SyncTeX together as one immutable artifact with the project, main file, source revision, build generation and build mode. Keep intermediate files per job and retain one last successful full seed. A newer edit invalidates pending swaps and a late draft cannot replace a full result for the same edit. Keep the last good preview visible on build or load failure. Isolate draft and full outputs so a draft cannot replace the exportable PDF.
3. Stage the new PDF in the existing PDF.js viewer, render its visible page, then switch the page and SyncTeX together. Keep the current zoom and the source location or page-relative scroll position. Use the previous page index as a fallback and clamp it to the new page count. Mark a draft while it is displayed. Export and other final-PDF actions use the latest successful full artifact. Release old document handles after their visible pages are replaced. [Preview byte loading](../apps/desktop/src/components/editor/live-pdf-preview.tsx) · [PDF viewer](../apps/desktop/src/components/editor/pdf-viewer.tsx)
4. Measure time from edit to the first visible updated page, including debounce, process time, IPC and rendering. Use p95 below 800 ms as a proposed H1 acceptance check. On this machine the synthetic draft's slowest measured build leaves about 246 ms for that overhead. The report exceeds the budget during typesetting alone. For projects in that class, keep the last full preview available during edits and run the full update on idle.

## H2 section wrapper

Each wrapper copied the original preamble, loaded the previous full `.aux` and `.bbl` under its own job name, restored counters by hand, and used `\input` for the edited source to preserve source-file line numbers. The report used `\mainmatter`, page counter 2 and chapter counter 1. The synthetic wrapper started with page 34, section 5, and figure and equation counters 30. The aux resolved prior labels and citations. Restoring page and float counters required explicit boundary state.

- **PhoENICS.** Wrapper PDF page 1 matched full PDF page 8 in a 100 dpi raster comparison. It showed chapter 2, printed page 2 and resolved the new sentence to Chapter 1, page 1 and citation [1]. The destination table lacked the original chapter and bibliography targets.
- **Synthetic article.** Wrapper pages 1–6 matched full pages 34–39 in the same comparison. The linked text still read Section 1, page 4, Figure 31 and citation [1]. The local figure destination survived, and the earlier section and bibliography destinations were absent. Adding a tall `[p]` float yielded seven wrapper pages and 65 full pages. The float landed at wrapper page 7 / full page 40. The next section moved from full page 40 to 41, so a patch over the old range would hide or duplicate content.
- A normal `\input` may begin mid-page and inherit marks, macros, counters and unshipped floats from preceding input. Recent full-build aux data carries some labels but cannot reconstruct that state. The raster matches above used known hard page boundaries. New labels or changes in earlier material can make reference text stale, even if the overlay still has the expected page count.

A later H2 experiment should restrict overlays to inputs with verified hard boundaries and a captured counter/checkpoint from the last full build. Use the base PDF plus a second PDF.js document. Route the affected page slots to the wrapper via `(base generation, first physical page, page count)` and keep the base pages outside that interval. Activate a patch only after validating page count, page geometry and the base generation. Avoid merging PDF files or substituting the whole preview with a fragment. Disable fragment links with unverified destinations. If the range changes or the boundary cannot be verified, use H1 and let the next full result replace the entire preview. The measured section savings over seeded H1 were 223 ms on PhoENICS, which still missed the latency target, and 162 ms on the synthetic article, where H1 already left room for the viewer.

### SyncTeX and comments

The wrappers' SyncTeX used physical page 1 for PhoENICS and pages 1–6 for the synthetic article, regardless of the printed numbers 2 and 34–39. Both sidecars named the actual edited input. A viewer must translate a patched display page to its fragment-local page and query the fragment's sidecar. Unpatched slots use the base PDF's sidecar. Page offsets and click coordinates must be interpreted against the exact displayed artifact, including zoom and rotation. Reject generated wrapper lines and resolve only validated paths inside the project. Keep the current path validation when introducing managed build directories. [SyncTeX commands](../apps/desktop/src-tauri/src/commands/latex.rs#L1179)

For K and I, initially enable persistent PDF comments on the full artifact when its mapped source line is current or can be re-anchored unambiguously. Match the click to that artifact's SyncTeX and store the project-relative file, source range, text snippet and originating revision. On each full swap, resolve the source anchor before projecting the marker onto the PDF. Draft navigation can use its own revision and sidecar. Withhold comment placement on provisional pages or stale source until the full build or a verified remap is available. [Comment registry and workflows](roadmap.md#chat-mode)

## H3 TeXpresso

| Item | Desk research |
| --- | --- |
| Source and maintenance | Upstream source is MIT. The upstream changelog records v0.2 in March 2026 and main's latest commit was July 22, 2026 when checked. Upstream v0.2 uses its own XeTeX fork derived from Tectonic. The downstream VS Code integration shipped v2.0.3 on November 24, 2026. |
| Size | Upstream has no GitHub Release assets to size. The downstream Apple Silicon v2.0.3 VSIX is 16.07 MiB. Its ZIP directory lists `texpresso` at 8.72 MiB and `texpresso-xetex` at 12.35 MiB unpacked, 11.25 MiB combined compressed. This measures that packaging variant, including the two executable entries and excluding their separate dependencies from the pair. |
| License of distributed binaries | The downstream notice identifies its MuPDF-linked renderer as AGPLv3 and its combined XeTeX/dvipdfmx helper as GPLv3 or later. Shipping the binaries entails handling the terms of those components in addition to the upstream MIT grant. |
| Platforms | Upstream documents testing on Intel Ventura and Apple Silicon Sonoma and builds with macOS CI. Its build uses MuPDF and SDL2. The downstream distribution has macOS packages for both architectures and uses WSL for its Windows path. |

Sources [upstream license](https://github.com/let-def/texpresso/blob/e8df7709077b/LICENSE), [changelog](https://github.com/let-def/texpresso/blob/e8df7709077b/CHANGELOG.md), [commits](https://github.com/let-def/texpresso/commits/main/), [install guide](https://github.com/let-def/texpresso/blob/e8df7709077b/INSTALL.md), [macOS CI](https://github.com/let-def/texpresso/blob/e8df7709077b/.github/workflows/ci.yml), [VS Code release](https://github.com/DominikPeters/texpresso-vscode/releases/tag/v2.0.3), [downstream notices](https://github.com/DominikPeters/texpresso-vscode/blob/v2.0.3/THIRD-PARTY-NOTICES.txt), [downstream platform support](https://github.com/DominikPeters/texpresso-vscode/blob/v2.0.3/README.md).

TeXpresso is viable as an external helper. The upstream driver accepts asynchronous S-expression or JSON-array messages over stdin/stdout, with a virtual file system for unsaved edits and a UTF-16 `change-range` API. It drives its XeTeX helper through a Unix socket and fork-based checkpoints, incrementally consumes XDV and SyncTeX, and renders through its SDL/MuPDF viewer. The upstream editor protocol exposes forward navigation and click-to-source events. The downstream fork also has a versioned headless protocol for PNG/SVG page output and coordinate-based forward/inverse SyncTeX. That would require a second viewer transport and comment-mapping adapter alongside the current PDF and sidecar flow. [Upstream editor protocol](https://github.com/let-def/texpresso/blob/e8df7709077b/EDITOR-PROTOCOL.md) · [Upstream TeX driver](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c) · [Downstream headless protocol](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/PREVIEW-PROTOCOL.md)

It can use an installed TeX Live distribution via `kpsewhich`. In `-tectonic` mode it uses the installed `tectonic` CLI and its bundle cache, so uncached packages still depend on Tectonic's bundle supply. The forked engine keeps its own format and incremental state. TeXpresso was neither built nor run for H0. Given the additional binaries, platform and licensing work, and the lack of measured benefits on these fixtures, skip H3 for this wave. If H1 timings justify revisiting it, evaluate a separately installed headless helper first. Require measured edit-to-visible latency, memory, and comment round trips on both fixtures before any installer decision. [Package providers](https://github.com/let-def/texpresso/blob/e8df7709077b/src/engine/PROVIDERS.md) · [Tectonic provider implementation](https://github.com/let-def/texpresso/blob/e8df7709077b/src/common/tectonic_provider.c)

## Optional system LuaLaTeX

Neither `lualatex` nor `latexmk` was installed on the tested app search paths, including the usual MacTeX, TinyTeX and Homebrew locations. Reuse compiler discovery and executable version probes, and check both commands from the same TeX distribution before offering the system path. Keep the engine stable per project to avoid changing layout and invalidating aux data between builds. Check LuaLaTeX compatibility and retain Tectonic as the fallback. Where both tools exist, test `latexmk -lualatex -pvc -view=none -interaction=nonstopmode -file-line-error -synctex=1 INPUT.tex` in a scratch project, with persisted aux and dependency files. Measure saved input edit to successful PDF and sidecar publication, including the watch delay. `-pvc` watches dependencies and can skip redundant work. Edits that require LuaLaTeX still start a fresh typesetting pass. [Compiler discovery](../apps/desktop/src-tauri/src/commands/latex.rs) · [latexmk manual](https://tug.ctan.org/support/latexmk/latexmk.pdf)

## Tectonic cache and bundle recovery

Tectonic 0.17.0 used the default `default_bundle_v33.tar` via `relay.fullyjustified.net`. The indexed tar has a companion `.index.gz` and supports HTTP Range reads of individual files. Tectonic caches bundle lookup metadata and resources by digest and compiled formats by bundle digest and engine format version. `tectonic -X show user-cache-dir` reports the bundle cache path. The tested macOS default was `~/Library/Caches/TectonicProject.Tectonic/bundles`, with sibling `formats`. `TECTONIC_CACHE_DIR` selected the scratch cache root. `--only-cached` worked for the already warmed synthetic fixture and can fail on a previously unseen dependency. [Cache documentation](https://tectonic-typesetting.github.io/book/latest/getting-started/first-document.html#cache) · [Cache implementation](https://github.com/tectonic-typesetting/tectonic/blob/tectonic%400.17.0/crates/bundles/src/cache.rs) · [Indexed tar implementation](https://github.com/tectonic-typesetting/tectonic/blob/tectonic%400.17.0/crates/bundles/src/itar.rs)

Pass `--bundle https://HOST/PATH/bundle.tar` for an indexed mirror serving the matching `.index.gz` and Range requests, or point `--bundle` at a compatible `.ttb`, local ZIP or unpacked bundle directory. An ordinary local tar is not supported by the 0.17.0 CLI's path detector. A scratch local ZIP assembled from the synthetic paper's cached files successfully rebuilt all 64 pages with a fresh cache. That subset only promises coverage of the tested document. Pin a known compatible bundle and verify its digest when provisioning a real mirror or offline bundle. Keep the default cache across sessions, surface missing files with the selected bundle location, and let the project configure a local or mirror override through compiler arguments. This keeps bundles out of the installer. [Tectonic 0.17.0 bundle detection](https://github.com/tectonic-typesetting/tectonic/blob/tectonic%400.17.0/crates/bundles/src/lib.rs)

## H3 TeXpresso trial

**Decision (2026-11-28). No-go for shipping H3 now.** On the PhoENICS report, TeXpresso redrew the edited page in a median of 56.7 ms after an include-path workaround. With the original include syntax, ordinary edits produced stale output. Revisit as a user-installed helper after the exact candidate build handles extensionless inputs and recovers from worker failure. Keep H1 as the production preview path.

### macOS build and package footprint

Built upstream commit `e8df7709077b` on the same Apple M1 and macOS 15.5 host with Apple Clang using serial `make all` (29.8 s from a clean build directory). The stock build passed the upstream single-page initialization smoke test. The first `make -j4 all` attempt raced while creating the shared `libcommon.a`. The executables measured **40.71 MiB** for `texpresso` and **1.53 MiB** for `texpresso-xetex` (**42.25 MiB** combined), excluding dynamic libraries. This build statically includes MuPDF and dynamically uses Homebrew libraries, including SDL, HarfBuzz and ICU. New Homebrew installs used **113.2 MiB** on disk across `mupdf-tools` 1.28.6 (102.8 MiB), `sdl2-compat` 2.32.74 (3.4 MiB), SDL3 3.4.20 (6.2 MiB) and `pkgconf` 3.0.11 (0.8 MiB). These are development-machine sizes. See the preceding H3 section for a packaged headless build's sizes. [Upstream build instructions](https://github.com/let-def/texpresso/blob/e8df7709077b/INSTALL.md)

Both fixtures ran with `-tectonic` using the existing Tectonic 0.17.0 CLI and its warm bundle cache, about 50 MiB on disk. TeXpresso's separate format cache used about 24 MiB. The trial used no TeX Live installation. Tectonic supplies package files on demand, so there's no multi-GB TeX distribution to ship. TeXpresso initializes its own format for its forked XeTeX. First-time downloads and fully offline coverage were outside the timings. The trial seeded both projects using a full Tectonic build with `--keep-intermediates`, including the bibliography. Upstream's idle convergence handles TeX aux passes. Keep bibliography regeneration and final PDF export with the full build. [Provider implementation](https://github.com/let-def/texpresso/blob/e8df7709077b/src/common/tectonic_provider.c) · [Editor rerun protocol](https://github.com/let-def/texpresso/blob/e8df7709077b/EDITOR-PROTOCOL.md)

### Incremental rendering

| Fixture and edited page | Original extensionless include | Explicit `.tex` include, median (min–max) | Warm launch to target frame |
| --- | --- | ---: | ---: |
| PhoENICS report, page 8 | No changed frame within 10 s | 56.7 ms (53.2–57.5) | 1.60 s |
| H0 synthetic article, page 34 | No changed frame within 10 s | 23.9 ms (21.1–24.9) | 0.79 s |

Each successful row used eight alternating, equal-length word edits sent over JSON stdin to the already open chapter or section buffer. The timed builds changed one include to spell out `.tex` in each scratch root. The harness sent each edit against the canonical absolute input path. It stopped timing after the instrumented native viewer called `SDL_RenderPresent` for the target page with the expected changed raster fingerprint. Successive reversions restored the original fingerprint. This includes software rendering on SDL's dummy driver and the extra fingerprint pass. It excludes the app's debounce, Tauri transport and WebView paint, so it cannot be read as an OrchestraTeX edit-to-visible result. Launch timings are single warm observations that include advancing to the target and back from the next page.

With the original roots, the driver accepted the deltas but reported zero consumed bytes for each edited file. A diagnostic edit starting at byte zero triggered rollback and regenerated the same raster. This is consistent with XeTeX's extension fallback calling `fopen` after the driver lookup misses, bypassing the editor buffer and byte-level tracking. Explicit filenames restored that tracking. Upstream also misresolved relative edit paths in this trial, so use canonical absolute paths for deltas. [XeTeX input lookup](https://github.com/let-def/texpresso/blob/e8df7709077b/src/engine/main/main.c) · [Driver edits and rollback](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c)

### Runtime behavior and distribution

An undefined control sequence in the explicit-path synthetic fixture rendered a changed page. Removing it restored the original frame. Terminating the synthetic run's worker and checkpoint processes left the viewer alive but produced no updated target page within five seconds of the next edit. The synthetic session used about 101 MiB summed RSS across 13 processes at one idle sample, including shared pages counted in each process. Upstream delays the first macOS fork until output starts because loading system fonts after fork can fail. Late fonts, longer sessions and Windows remain unverified. [macOS checkpoint and rollback implementation](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c)

An optional integration would supervise one subprocess tree per document and send asynchronous `open`, UTF-16 `change-range` and rescan commands over stdin. The upstream viewer owns an SDL window. For an embedded preview, evaluate the downstream headless PNG/SVG and SyncTeX protocol. Tag requests and returned frames by document revision, preserve the last good frame on timeout, and restart with the current buffers or fall back to H1. Require a real edit-to-visible test under one second on both original fixtures, plus forward and inverse SyncTeX round trips, before enabling it. [Upstream editor protocol](https://github.com/let-def/texpresso/blob/e8df7709077b/EDITOR-PROTOCOL.md) · [Downstream headless protocol](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/PREVIEW-PROTOCOL.md)

The upstream source grant is MIT. The renderer links AGPLv3 MuPDF, and the engine incorporates GPL-covered dvipdfmx. A separately installed, independently usable process accessed over a documented protocol can coexist with MIT OrchestraTeX. Co-distribution may qualify as aggregation depending on how the components interact. Optionality alone gives no exemption. Any installer or on-demand distribution that conveys the binaries needs a review of the actual build's licenses, notices and corresponding-source delivery, or appropriate alternate licenses. [Upstream MIT grant](https://github.com/let-def/texpresso/blob/e8df7709077b/LICENSE) · [MuPDF licensing](https://mupdf.com/releases) · [dvipdfmx source terms](https://github.com/let-def/texpresso/blob/e8df7709077b/src/engine/dpx/dpx-dvipdfmx.c) · [GNU aggregation FAQ](https://www.gnu.org/licenses/gpl-faq.html#MereAggregation)

The cache checkout retained the stock build and benchmark harness (55 MiB total, including 47 MiB build output). The instrumented build, fixture copies and their logs were removed.

## H3b robustness

**Decision (2026-11-28). Go for an opt-in macOS prototype using the separately installed downstream headless runtime. Keep H1 as the production preview and export path.** The tested downstream release already fixes extensionless inputs, exports pages over its editor protocol, and reports a stopped compiler pass. A small external supervisor recovered from both worker death and a hang. Shipping remains gated on WebView timings, precise source and comment mapping, filesystem changes beyond content edits, and the distribution review.

### Extensionless input resolution

In upstream `e8df7709077b`, `ttstub_input_open` requests the exact spelling from the driver over `txp_open`. The driver records a failed lookup for an extensionless name, then the worker tries `.tex` using local `fopen`. That successful open has file ID `-1`. The worker reads bytes from disk, and the driver sees neither an open nor consumed bytes for the resolved file. A delta sent to its canonical `.tex` path therefore updates a buffer the worker never read. `rescan` only revisits driver-tracked disk reads, so a watcher that knows the resolved path cannot repair this by sending `rescan`. [Worker lookup](https://github.com/let-def/texpresso/blob/e8df7709077b/src/engine/main/main.c) · [Driver reads, rescans and rollback](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c)

The upstream candidate adds nine lines to one C file. After an exact miss for a TeX input, it tries `path.tex` through the same driver open before the existing raw disk and provider fallbacks. The driver assigns a tracked file ID and the worker records the suffixed name for SyncTeX. Exact matches still win. The patch is in `~/Library/Caches/OrchestraTeX/texpresso-trial/extensionless-tex-input.patch`. The downstream v2.0.3 runtime already has the same fix generalized to the suffix list for each format (16 added lines including its comment and surrounding whitespace). Use that runtime for the prototype with zero local C changes. [Downstream suffix lookup](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/src/engine/main/main.c) · [Release assets](https://github.com/DominikPeters/texpresso-vscode/releases/tag/v2.0.3)

A recorder or kpathsea-style resolver can identify dependencies for the app watcher. Tectonic 0.17.0 generated no `.fls` here, but its `--makefile-rules` output identified the synthetic input. In both stock-worker tests the exact resolved file changed on disk and `rescan` still left the target raster stale after two seconds. A virtual alias did work in isolation. Pre-opening the same contents under the extensionless lookup spelling in stream mode let the stock worker track that alias and accept subsequent edits against it. A general alias layer would have to associate each resolved file with every lookup spelling, preserve exact-name precedence, handle new and removed files and search-path order, and remap SyncTeX back to the real path. The suffix fix is smaller and keeps resolution within the engine. Upstream still keys its VFS by spelling and its rescan code ignores a removed input. The prototype plan treats rename, removal and search-path changes as structural invalidations requiring a fresh session. [VFS key normalization](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/fs.c) · [Rescan handling](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c)

| Fixture | Patched upstream unsaved edit, median (min–max) | Patched upstream disk edit and rescan | Stock with pre-opened alias, median (min–max) | Downstream PNG edit, median (min–max) |
| --- | ---: | ---: | ---: | ---: |
| PhoENICS, page 8 | 52.2 ms (39.1–117.4) | 64.0 ms | 43.3 ms (25.1–58.1) | 61.8 ms (40.0–62.8) |
| H0 synthetic, page 34 | 22.9 ms (11.2–24.4) | 13.5 ms | 8.6 ms (8.0–19.7) | 17.4 ms (9.5–20.5) |

The original main files and include syntax stayed intact in both scratch fixtures. Native timings reused the H3 software SDL raster fingerprint after `SDL_RenderPresent`. Headless timings used a SHA-256-verified Apple Silicon v2.0.3 package whose build manifest names engine `89c61f4074790e39cb87fb31d236a6e568b9b83d`. They stop when the complete 900 px PNG arrives over stdout. Both methods checked eight alternating unsaved edits and reversions against their expected output. The disk rescan column is one edit per fixture. The patched upstream build passed its initialization smoke test. The downstream first target PNG took 1.59 s on PhoENICS and 0.36 s on the synthetic article in the recovery runs. Launch times are warm-cache observations and varied between runs. The edit timings exclude app debounce, Tauri IPC and WebView paint.

### Worker failure and fallback

The upstream driver's process status follows the current worker socket. A worker socket can close while the frontend process stays alive, and a suspended worker can leave the socket open without making progress. In both patched upstream fixtures the driver survived termination of all worker and checkpoint PIDs and a subsequent edit timed out. The test supervisor set a 350 ms pending-frame deadline, killed the old process group, restarted with the latest dirty buffer primed before resume, and launched a warm seeded Tectonic draft from an isolated snapshot in parallel. It used the existing H1 compiler flags, including `--reruns 0` and SyncTeX. The draft check required a newly written PDF and matching sidecar, and confirmed that the target page contained the edited marker. The replacement helper had to reproduce the expected edited page fingerprint. [Upstream worker socket and checkpoint handling](https://github.com/let-def/texpresso/blob/e8df7709077b/src/frontend/engine_tex.c) · [Downstream terminal pass notification](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/PREVIEW-PROTOCOL.md)

| Runtime and fixture | Fault | Detected after | Verified H1 artifact ready after | Replacement target frame after |
| --- | --- | ---: | ---: | ---: |
| Patched upstream, PhoENICS | Kill | 352 ms | 2.07 s | 2.15 s |
| Patched upstream, PhoENICS | Suspend | 355 ms | 2.49 s | 2.48 s |
| Patched upstream, synthetic | Kill | 350 ms | 1.24 s | 1.34 s |
| Patched upstream, synthetic | Suspend | 351 ms | 1.22 s | 1.31 s |
| Downstream v2.0.3, PhoENICS | Kill | 9 ms | 1.72 s | 1.54 s |
| Downstream v2.0.3, PhoENICS | Suspend | 355 ms | 1.97 s | 1.84 s |
| Downstream v2.0.3, synthetic | Kill | 4 ms | 0.58 s | 0.43 s |
| Downstream v2.0.3, synthetic | Suspend | 355 ms | 0.94 s | 0.79 s |

Each row is one injection after reaching the target page, measured from the next edit immediately after signaling the worker group. The frontend was still alive at detection in every case. For the downstream kills, detection came from `preview-stopped` for the pending revision and source sequence. In an initial run without restart, the same packaged engine reported a stopped pass on both fixtures and produced no fresh target PNG. For suspension, the deadline caught the missing response. Draft times include detection, staging and concurrent compilation. They stop at compiler exit, with artifact verification done afterward. Replacement times include full process-tree replacement using warm caches and replay of the unsaved buffer. They do not reuse old checkpoints. The 350 ms setting was a test deadline for an already warm edit. These observations do not establish a production deadline or app edit-to-visible latency.

### Embedding and distribution

The upstream TeX preview uses an SDL window and no PDF page export in its editor protocol. The downstream `-headless -json` runtime returned full page PNG and SVG bodies on both fixtures without a video driver override. They can be displayed in the existing pane through an image renderer that uses the bounds from the native response. PDF.js continues to load the H1 draft and full-build PDFs. The headless protocol can attach link geometry and query forward/inverse SyncTeX, which the image renderer must route with the displayed session and revision. The precise round trips returned the correct source file and physical page on both targets. The inverse result landed two lines before the PhoENICS marker and ten lines after the synthetic marker. Line-accurate navigation and comment anchors remain unverified. [Upstream editor protocol](https://github.com/let-def/texpresso/blob/e8df7709077b/EDITOR-PROTOCOL.md) · [Headless protocol and image framing](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/PREVIEW-PROTOCOL.md)

The MIT grant permits modifying and redistributing the TeXpresso source with its copyright and permission notice. The shipped MuPDF-linked renderer is AGPLv3 and the downstream combined XeTeX/dvipdfmx helper is GPLv3-or-later. Those licenses permit distributing modified builds under their terms. A separately installed, independently usable helper communicating over its published process protocol can coexist with the MIT app. If OrchestraTeX conveys the binaries, including through a managed download, provide the license texts, third-party notices and complete corresponding source for the exact builds, including patches and necessary build scripts, in a form permitted by the licenses. The tested release publishes matching per-platform source archives. Have the actual package and interface reviewed before co-distribution. Aggregate treatment depends on independence and how the programs interact, including the semantics of exchanged data. [Original MIT grant](https://github.com/let-def/texpresso/blob/e8df7709077b/LICENSE) · [Downstream notices and source delivery](https://github.com/DominikPeters/texpresso-vscode/blob/v2.0.3/THIRD-PARTY-NOTICES.txt) · [MuPDF licensing](https://mupdf.com/releases) · [GNU aggregation FAQ](https://www.gnu.org/licenses/gpl-faq.html#MereAggregation) · [AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html) · [GPLv3](https://gcc.gnu.org/onlinedocs/libstdc++/manual/appendix_gpl.html)

### Integration plan

1. Discover and capability-probe the pinned, user-installed headless executable. Start one owned helper process group per active document, using the document directory and canonical project paths. Prime current unsaved buffers before resume. Send UTF-16 deltas, rescan on saved external content edits, and restart when include structure or lookup paths change. Use lookup notifications to verify the engine resolves the inputs associated with open buffers.
2. Drain stdout and stderr concurrently. Parse JSON headers and exact, bounded binary lengths before forwarding frames. Correlate session ID, source sequence, engine revision, request ID and target page before publishing. Monitor driver exit, EOF, broken writes and protocol errors along with `preview-stopped` and a deadline for each outstanding current frame. A barrier confirms receipt of source commands, and even a cached image can be served after worker trouble. Treat progress for the demanded revision as the watchdog signal. No output is expected while idle. Use separate budgets for warm edits and startup or distant-page navigation.
3. Mark the previous image **Updating preview** as soon as the editor revision advances. On timeout or worker failure, mark it **Showing previous revision · recovering**, disable source hit testing on the old frame, and run H1 while replacing the process group. Use the latest source snapshot for both paths, including dirty buffers if H1 runs before autosave. Publish the first verified current artifact and discard obsolete responses after newer edits or a session replacement. Keep H1 available if repeated helper failures trigger a cooldown. For TeX errors, show the diagnostic and keep the previous revision labeled if neither path produces a usable artifact.
4. Measure edit-to-paint in the actual pane at p95 under one second on both fixtures. Test saved edits, rename and deletion, overlapping edits and restarts, process-tree cleanup, and resource usage over a long session. Verify source and comment round trips against actual text and page geometry before enabling this path. Keep full idle builds and final PDF export on H1.

### H3c-1 status

The backend prototype is available behind **Experimental: TeXpresso live preview** on macOS. The switch defaults off and runs only with live preview enabled. Discovery searches for an independently installed TeXpresso on the app's TeX PATH and accepts headless protocol 1 with PNG support. The tested v2.0.3 runtime advertises those capabilities without reporting a package version. The helper uses installed TeX Live packages to avoid triggering downloads through TeXpresso's Tectonic provider.

The supervisor owns one helper process group for the current document. It validates source paths against the open project, coalesces requests, applies dirty buffers through the virtual filesystem and rescans on saves and external edits. Removing a source invalidates the session. A fresh worker replays the latest dirty buffers before requesting an image. An exit, stopped pass, or missed frame deadline leaves the previous frame marked stale and triggers a restart. The default deadline is 350 ms for a warm request on the same page, with a separate five-second budget for startup or navigation. Repeated failures back off for five seconds. The existing seeded H1 draft and full-build schedules stay active on saved sources, so H1 remains available during startup and recovery. Unsaved edits reach the helper before autosave. H1 reads the saved sources.

The renderer can submit `latex_texpresso_update` with a monotonic `generation`, `enabled`, and an optional request carrying `directory`, `mainFile`, and the current `buffers` map of path to text. The request also accepts `rescan`, `restart`, a zero-based `page`, `pixelWidth`, `timeoutMs`, and `svg`. A request with no payload marks the current frame stale while enabled. `latex-texpresso-state` emits the generation, status, stale flag, and optional reason. `latex-texpresso-page` emits the generation, protocol image metadata, and an image `dataUrl`. SVG is requested only if advertised. The backend keeps the latest image in the app cache and removes it when the session is disabled or the app exits.

The PDF pane still renders H1 artifacts. Image selection and stale-state presentation, SyncTeX and comment mapping, and real edit-to-paint timing remain for the pane integration. The supervisor tests exercise the recovery sequence, a silent child that exceeds the warm deadline, and rejection of an obsolete binary frame.

The integrated opt-in helper uses `-tectonic`, matching the H3 warm-bundle experiment; missing bundle files may require network access. H1 remains the full-build and export path.

## H3d end-to-end

On an Apple M1 running macOS 15.5, the OrchestraTeX dev app ran the checksum-verified TeXpresso v2.0.3 Darwin arm64 runtime after native opt-in. The throwaway two-page project used an extensionless `\input{results}` on page 2. The actual app process launched the helper with `-headless -json -tectonic -watch-parent`. The same helper's provider trace reported indexing 134,980 files in the Tectonic bundle, and the host had no TeX Live executable distribution. [v2.0.3 release](https://github.com/DominikPeters/texpresso-vscode/releases/tag/v2.0.3)

Eight alternating edits to the included page produced the expected two image fingerprints. The dev-only edit-to-image paint log measured the first changed image after each edit, including debounce, native export, Tauri IPC and the WebView image load followed by two animation frames. The median was **213 ms** and the nearest-rank p95 was **272 ms**. The samples were 250, 212, 192, 213, 272, 224, 203 and 207 ms. This trial covered one small project and a warm bundle.

Forward search from `results.tex:2` moved the pane from physical page 1 to page 2 and marked the returned point. Clicking that point opened `results.tex` at line 2. The app maps the displayed image rectangle to MuPDF page points and checks the request, source sequence, frame revision and page for inverse results. Every published image also has its own ID so a restarted helper cannot accept a click meant for the preceding image. When the renderer supplies the clicked word, the app can correct the native line if that word identifies a single nearby source line. Otherwise navigation uses the native location. Image-mode comments keep the **switch to PDF to comment** hint because the line estimate cannot establish a persistent anchor. [Headless SyncTeX protocol](https://github.com/DominikPeters/texpresso/blob/89c61f4074790e39cb87fb31d236a6e568b9b83d/PREVIEW-PROTOCOL.md)

Killing the helper launcher exposed a descendant that kept stdout open. The supervisor now observes child exit as well as stdout and reaps the process group on failure. A second trial killed the launcher with `SIGKILL` and separately suspended the helper group with `SIGSTOP` before a same-page render request. The latter hit the 350 ms warm watchdog. Both cases entered fallback and recovered on a new process group. The probe briefly suspended each replacement to verify the full H1 PDF painted in the pane before the image returned. An edit after crash recovery changed the image and saved the expected source. Both old process groups were gone before the trial finished.

## H1b precompiled preamble

**Decision (2026-12-13). Ship for pdfLaTeX drafts.** Loading the preamble is 50–70% of a single pass, so seeded pdfLaTeX drafts now load a format dumped from the seed's preamble with mylatexformat. XeLaTeX cannot use this yet: `xetex -ini` refuses to dump native fonts. LuaLaTeX keeps Lua state outside the format.

Linux container, TeX Live 2023, median of five warm runs on the synthetic article and a heavy variant adding TikZ, pgfplots, microtype and cleveref.

| Single pass, seconds | Synthetic | Heavy |
| --- | ---: | ---: |
| pdfLaTeX | 0.417 | 0.828 |
| pdfLaTeX, preamble only | 0.219 | 0.579 |
| pdfLaTeX with precompiled preamble | 0.323 | 0.446 |
| XeLaTeX to XDV | 0.498 | 0.957 |
| XeLaTeX, preamble only | 0.318 | 0.680 |

The heavy fixture's draft PDF text and 50 dpi rasters of pages 1 and 34 matched a normal pass exactly. After a full pdfLaTeX build becomes the seed, the format is dumped in the background into that build directory, so it is discarded with the seed when the preamble, include structure, compiler or profile changes. Drafts hard-link or copy it into their own directory and pass `-fmt`. Shell escape and custom arguments opt out. A dump failure, such as missing mylatexformat, or a draft log that does not show the format loading disables it for that seed. Full builds and export never use the format. [Implementation](../apps/desktop/src-tauri/src/commands/latex/preamble_format.rs)

## H4 in-process checkpointing engine

**Decision (2026-12-13). Go: the engine-time gate is met.** A patched Tectonic XeTeX engine snapshots its state after each shipped page and rolls back in-process, without `fork()`. After a one-word edit on page 36 of the 64-page heavy fixture, the changed page shipped in a median **30 ms** (26–34 ms over 8 edits), against a 100 ms gate. Every rollback produced output byte-identical to a clean run. [Spike patch and harness](../scripts/spike/checkpoint-engine/)

| Fixture and edit | First changed page | Engine ms to that page, median (max) | Re-typeset to the end, median | Clean full pass |
| --- | ---: | ---: | ---: | ---: |
| Heavy, one-word swap | 36 | 30.4 (34.3) | 235 ms | 1.30 s |
| Light, one-word swap | 36 | 25.7 (26.4) | 213 ms | 0.49 s |
| Heavy, 25-sentence insert that adds a page | 36 | 34.7 (38.3) | 293 ms | 1.38 s |

Linux container, Tectonic `d2224d9` built with clang, TeX Live 2023 files served from memory, 8 alternating edits per row. Times run from the edit to the checkpoint after the page ships, including the rollback (6.4 ms median). They exclude rendering, IPC and the editor. For every edit the XDV written so far was a byte prefix of a clean run of the same text, and the final XDV after 8 edits matched a clean run exactly.

How it works:

- A `#pragma clang section` in `xetex-core.h` places every engine global in `txp_data` and `txp_bss`. Together with 60 dynamically allocated arrays (main memory, `eqtb`, the hash, the string pool, font tables, stacks and the DVI buffer) this is about 264 MiB of tracked state.
- At the top of `main_control`'s loop, after each `\shipout`, the engine checkpoints. Interior pages of large arrays are write-protected, and a `SIGSEGV` handler records which pages a page of typesetting dirtied (about 590 pages of 4 KiB). A checkpoint copies only those, in 1.65 ms median. Snapshots share unchanged chunks, and the baseline is copied lazily on first write.
- Rollback restores only chunks that differ from the target, the UFILE records and read positions of open inputs, and truncates outputs. The driver picks the latest snapshot that had not yet read the edited byte. Engine frees are deferred while live because restored state can point at freed node data.
- Peak RSS was 420 MB on the heavy fixture (194 MB for a clean run) with 64 snapshots holding 149 MiB.

Not yet done: memory reclamation for deferred frees, snapshot pruning for long documents, macOS and Windows write barriers, SyncTeX (disabled in the spike), edits before the first page ships, streaming pages to the app with mid-run cancellation, and the in-app XDV renderer. Phase 3 wraps this engine in a helper process using the existing TeXpresso supervisor protocol.

## H5 MIT XDV-to-PDF preview

`engine/xdv` converts the helper's XDV stream to PDF without xdvipdfmx, so the
whole live path (engine, helper, converter) is permissively licensed. The app
renders a PDF when the edited page arrives and again when the document finishes,
and in between at most every 120 ms. Pages after the edit come from the last
complete run until the engine reaches them, so the preview keeps its length.

Fidelity against xdvipdfmx (TeX Live 2023, pdftoppm rasters, pixels differing by
more than 25%):

| Document | Pages | Mean | Worst page | Notes |
| --- | ---: | ---: | ---: | --- |
| 64-page fixture (`/tmp/tt/heavy.tex`) | 64 | 0.10% | 2.7% | Only hyperref link borders differ |
| Math, colors, rotation, fontspec, PNG/JPEG/PDF pictures, TikZ with shadings and opacity, pgfplots surface with colorbar | 1 | 0.18% | 0.18% | Grayscale PNG drawn without xdvipdfmx's calibrated color space |

The same corpus typeset by the live helper converts to the same result.

Speed on the 64-page fixture, edit on page 34 (`examples/live_latency.rs`):

| Step | Median |
| --- | ---: |
| Engine rollback and retypeset to the edited page, with IPC | ~23 ms |
| XDV to PDF, all 64 pages (cached pages reused) | 18.6 ms |
| Edit sent to PDF bytes ready | 41.7 ms |

Converting the whole fixture cold takes 120 ms; the PDF is about 1.5 MB with
uncompressed page content.
