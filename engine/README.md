# Live preview engine

`orchestratex-tex` keeps a XeLaTeX run alive between edits. It typesets the
document once, takes a snapshot of the engine's memory after every page, and
when a source file changes it rolls back to the last page that did not read the
changed text and typesets forward from there. Pages are streamed as XDV.

On a 64-page test document an edit on page 36 reaches the changed page in about
37 ms (engine plus IPC), and the stream after any number of edits is
byte-identical to a fresh run. See `docs/live-preview-spike.md` for numbers.

## Layout

- `xetex/` is Tectonic's XeTeX engine (MIT) with the checkpointing patch
  (`xetex/xetex-live.c`). The xdvipdfmx-based `pdf_io` dependency, which is
  GPL, is removed: PDF and image dimensions for `\XeTeXpdffile` and
  `\XeTeXpicfile` come from `src/pic.rs` (lopdf, imagesize).
- `helper/` is the `orchestratex-tex` binary. It reads TeX files from the
  installed TeX Live or MiKTeX through `kpsewhich` and the `ls-R` index.

The engine must be built with clang: snapshots rely on all engine globals being
placed in named sections with `#pragma clang section`.

## Usage

```
orchestratex-tex --make-format --format xelatex.fmt
orchestratex-tex --root <project> --main main.tex --format xelatex.fmt
```

The second form reads JSON lines on stdin and writes JSON lines on stdout.

Requests:

- `{"type":"edit","path":"sections/a.tex","text":"..."}` replaces a file's
  contents (unsaved buffers included).
- `{"type":"shutdown"}`

Events:

- `ready {version}`
- `page {generation, page, offset, data, ms}`: XDV bytes (base64) that follow
  the stream at `offset`.
- `rollback {generation, page, length}`: truncate the stream to `length`.
- `done {generation, pages, ms}`
- `restart {reason}`: the edit can't be applied in place; start a new process.
- `error {message}`

The desktop app supervises the helper in
`apps/desktop/src-tauri/src/commands/latex/live_engine.rs`.

## Licensing

Engine and helper code is MIT. The engine links TECkit (LGPL/CPL), graphite2
(LGPL/MPL) and HarfBuzz/ICU/FreeType through Tectonic's bridge crates, as
Tectonic itself does.
