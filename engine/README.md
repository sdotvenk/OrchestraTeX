# Live preview engine

`orchestratex-tex` keeps a XeLaTeX run alive between edits. It typesets the
document once, takes a snapshot of the engine's memory after every page, and
when a source file changes it rolls back to the last page that did not read the
changed text and typesets forward from there. Pages are streamed as XDV.

Files TeX writes and reads back (`.aux`, `.toc`, `.out`) carry over between
passes the way a second `xelatex` run reads the first one's: when a pass ends
and one of them changed, the helper rolls back to before TeX read it and runs
again, at most twice per edit. That is what resolves cross-references, the
table of contents and TikZ `remember picture` overlays such as cover pages.

On a 64-page test document an edit on page 36 reaches the changed page in about
37 ms (engine plus IPC), and the stream after any number of edits is
byte-identical to a fresh run. See `docs/live-preview-spike.md` for numbers.

## Layout

- `xetex/` is Tectonic's XeTeX engine (MIT) with the checkpointing patch
  (`xetex/xetex-live.c`). The xdvipdfmx-based `pdf_io` dependency, which is
  GPL, is removed: PDF and image dimensions for `\XeTeXpdffile` and
  `\XeTeXpicfile` come from `src/pic.rs` (lopdf, imagesize).
- `helper/` is the `orchestratex-tex` binary.
- `texfiles/` (`orchestratex-texfiles`) supplies TeX support files to the
  helper and the converter. It uses an installed TeX Live or MiKTeX (through
  `kpsewhich` and the `ls-R` index) when one is on `PATH`, and otherwise
  Tectonic's TeX Live bundle: files download the first time a document needs
  them and stay in a local cache, so no TeX install is needed and later builds
  work offline. `ORCHESTRATEX_TEX_SOURCE` (`auto`, `installed`, `bundle`),
  `ORCHESTRATEX_TEX_BUNDLE` (URL or local bundle) and `ORCHESTRATEX_TEX_CACHE`
  override the choice; the app sets them for the helper so both read the same
  files. The app keeps the bundle cache in its cache directory under
  `tex-bundle/`.
- `xdv/` (`orchestratex-xdv`) converts XDV to PDF for the preview, replacing
  xdvipdfmx (GPL) with MIT/Apache crates: lopdf, subsetter, ttf-parser, png and
  flate2. It handles OpenType/TrueType text (subset, CID-keyed), TFM fonts with
  Type 1 programs from `pdftex.map`, rules, `color` and `pdf:bcolor` specials,
  `pdf:btrans`/`x:` transformations, raw `pdf:literal`/`pdf:code` graphics,
  `pdf:obj`/`pdf:put`/`pdf:stream`, form XObjects (`pdf:bxobj`, used by TikZ
  shadings) and PNG, JPEG and PDF pictures. Links, outlines and metadata are
  skipped. `cargo run --release --example xdv2pdf in.xdv out.pdf` converts a
  file; `examples/live_latency.rs` measures edit-to-PDF time with the helper.

The engine must be built with clang: snapshots rely on all engine globals being
placed in named sections with `#pragma clang section`.

## Usage

```
orchestratex-tex --make-format --format xelatex.fmt
orchestratex-tex --root <project> --main main.tex --format xelatex.fmt
```

The second form reads JSON lines on stdin and writes JSON lines on stdout.

Requests:

- `{"type":"edit","path":"sections/a.tex","text":"...","revision":7}` replaces a
  file's contents (unsaved buffers included). `revision` is the client's counter,
  echoed in later events.
- `{"type":"refresh","revision":8,"skip":["main.tex"]}` re-reads project files
  from disk after outside changes, except the listed ones.
- `{"type":"shutdown"}`

Events:

- `ready {version}`
- `page {generation, page, offset, data, ms, revision}`: XDV bytes (base64)
  that follow the stream at `offset`.
- `sync {offset, data}`: SyncTeX lines (base64, uncompressed) for the pages
  that follow, appended at `offset`. Project files are recorded with their
  path on disk, so clicks on the preview map back to the source.
- `rollback {generation, page, length, sync_length, revision}`: truncate the
  stream to `length` and the SyncTeX data to `sync_length`.
- `done {generation, pages, ms, revision}`
- `restart {reason}`: the edit can't be applied in place; start a new process.
- `error {message}`

The desktop app supervises the helper in
`apps/desktop/src-tauri/src/commands/latex/live_engine.rs` and turns its pages
into preview PDFs with `orchestratex-xdv`.

## Building and bundling

`node scripts/build-live-engine.mjs` builds a stripped helper for the host (or
`--target <triple>`), stages it in `apps/desktop/src-tauri/binaries/` and writes
`binaries/live-engine.conf.json`. `tauri build --config
src-tauri/binaries/live-engine.conf.json` then bundles it as a sidecar next to
the app executable. Development builds of the app also find
`engine/target/release/orchestratex-tex`, and `ORCHESTRATEX_TEX` overrides both.

The helper links ICU, FreeType, Fontconfig (Linux), graphite2 and libpng
dynamically; HarfBuzz is compiled in.

- macOS: the script copies the Homebrew copies of those libraries into
  `binaries/frameworks`, relinks the helper and each library through `@rpath`,
  ad-hoc signs them, and the generated config puts them in
  `Contents/Frameworks`, so the app runs on Macs without Homebrew. Tauri signs
  the helper with the hardened runtime, which only loads libraries signed by
  the same team, so the config also applies
  `src-tauri/live-engine.entitlements.plist`
  (`com.apple.security.cs.disable-library-validation`). The script signs the
  staged helper the same way and runs `--version` to catch a broken signature.
- Linux: the script links ICU, FreeType, Fontconfig and libpng statically
  (ICU's soname changes with every distribution release), leaving only glibc,
  libstdc++ and graphite2, and fails if anything else is left.
- Windows: the libraries come from vcpkg's static triplet
  (`x64-windows-static-release`) with a static C runtime, so the helper is one
  `.exe`. Build with clang-cl and `VCPKG_ROOT` set. The engine's globals go in
  one section through `#pragma clang section`; COFF has no start and stop
  symbols, so `xetex-live.c` finds it in the PE section table through two
  marker globals, and the write barrier uses `VirtualProtect` and a vectored
  exception handler instead of `mprotect` and `SIGSEGV`.
  vcpkg's static Fontconfig has no `fonts.conf` on Windows, so the helper
  writes one listing the Windows font folders and sets `FONTCONFIG_FILE`
  before the engine starts. Tested on Windows 11 x64: edits reach the changed
  page in about 10 ms and the stream matches a fresh run byte for byte.

## Licensing

Engine and helper code is MIT. The engine links TECkit (LGPL/CPL), graphite2
(LGPL/MPL) and HarfBuzz/ICU/FreeType through Tectonic's bridge crates, as
Tectonic itself does.
