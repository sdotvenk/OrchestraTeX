# Checkpointing XeTeX engine spike

Throwaway proof that Tectonic's XeTeX engine can snapshot its state after every shipped page and roll back in-process, without `fork()`. Results are in [docs/live-preview-spike.md](../../../docs/live-preview-spike.md#h4-in-process-checkpointing-engine).

## Contents

- `tectonic-checkpoint.patch` applies to [Tectonic](https://github.com/tectonic-typesetting/tectonic) commit `d2224d9`. It adds `crates/engine_xetex/xetex/xetex-live.c` (snapshot and restore), small hooks in the engine, and the `crates/live_spike` harness.
- `xdv_compare.py` finds page offsets and the first differing page between two XDV files.

## Reproduce

```sh
git clone https://github.com/tectonic-typesetting/tectonic && cd tectonic
git checkout d2224d9 && git apply ../tectonic-checkpoint.patch
# clang is required: the section pragma that groups engine globals is clang-only.
CC=clang CXX=clang++ cargo build --release -p live_spike
# clean <project> <main.tex> <bundle dir> <xelatex format> <state 0|1> <out.xdv>
target/release/live_spike clean PROJECT heavy.tex BUNDLE FORMAT 0 clean-0.xdv
target/release/live_spike clean PROJECT heavy.tex BUNDLE FORMAT 1 clean-1.xdv
# live <project> <main.tex> <bundle dir> <format> <edits> <outdir>
target/release/live_spike live PROJECT heavy.tex BUNDLE FORMAT 8 live > live.jsonl
python3 xdv_compare.py clean-0.xdv live/live-final.xdv
```

The project is a seeded build of `scripts/spike/generate-live-preview-paper.py` output (with `.aux`, `.bbl` and `.toc`). The bundle is a flat directory of the TeX Live files the document needs plus a `tectonic-format-latex.tex` copied from `xelatex.ini`. The format is the one Tectonic generated from that bundle. Set `TXP_EDIT_TO` to change the replacement text, for example to insert enough text to reflow later pages.

The harness is Linux-only (`mprotect` and `SIGSEGV`). macOS needs the Mach-O section symbols already stubbed in `xetex-live.c`; Windows needs `VirtualProtect`, a vectored exception handler and MSVC's `data_seg` pragmas.
