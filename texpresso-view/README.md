# texpresso-view

Live, incremental as-you-type LaTeX and Texinfo preview inside Jemacs — ported from
[emacs-texpresso-view / Holtzman](https://github.com/stefanoconiglio/emacs-texpresso-view)
and powered by [TeXpresso](https://github.com/let-def/texpresso).

Every keystroke sends an in-memory UTF-8 byte delta to TeXpresso, which rolls back to
its nearest compilation snapshot and re-typesets only from the point of change in a
fraction of a second — no saving, no full recompile, no PDF.

## Features

- **As-you-type incremental compilation** — edits stream directly from Jemacs buffers
  (including `\input` / `\include` subfiles and Texinfo `.texi` manuals).
- **In-editor live preview (`*texpresso-view*`)** — renders crisp PNG pages beside your
  source in `jemacs --gui`, with a live text dashboard fallback in TUI (or optional
  external SDL window).
- **Bidirectional SyncTeX** — the page follows your cursor and edits; turning pages
  (`n`/`p`) jumps the source window (including Beamer `\begin{frame}` starts); clicking
  the rendered page jumps directly to the clicked source line.
- **Zoom & margin crop** — zoom in/out (`+`/`-`/`0` or `C-c +`/`C-c -`/`C-c 0`) and
  toggle white margins (`m` or `C-c m`).
- **Theme sync** — pages automatically adopt your active Jemacs theme colors and update
  immediately when you switch themes.
- **Live errors & stop banner** — tracks TeX's streaming log with backtracking, shows an
  error count badge and a debounced red stop banner when TeX halts, and keeps
  `*texpresso-out*` / `*texpresso-log*` live.
- **Whole-document master support** — `C-u M-x texpresso-view` typesets `TeX-master` or
  `% !TEX root = ...`.
- **Slide / page thumbnail strip** — press `s` (or `M-x texpresso-view-slides`) for a
  clickable strip of every slide/page thumbnail.
- **External disk edits & auto-restart** — watches the document folder (`rescan`) so
  changes from scripts or AI agents update live, and automatically restarts the engine
  if it crashes.

## Engine setup

`texpresso-view` requires the patched `texpresso` binary (`texpresso-view` branch of
`stefanoconiglio/texpresso`, which adds `render-to`, `click-at`, `select`, `thumbnails`,
and theme recoloring).

Build and install both `texpresso` and `texpresso-xetex` into `~/.local/bin`:

```bash
./texpresso-view/scripts/install-engine.sh
```

Or point `texpresso-view-binary` at your own `texpresso` / `holtzman` executable.

## Usage

Open any `.tex` or `.texi` file and run **`M-x texpresso-view`** (or **`C-c C-v`** in
`latex-mode` / `tex-mode`). Run it again in the same buffer to close the preview and
stop the engine.

Use **`C-u M-x texpresso-view`** to typeset the file's `TeX-master` / `% !TEX root`.

### Keys in `*texpresso-view*`

| Key | Command | Action |
| --- | --- | --- |
| `n`, `SPC`, `PageDown`, `↓`, `→` | `texpresso-view-next-page` | Next page |
| `p`, `DEL`, `PageUp`, `↑`, `←` | `texpresso-view-previous-page` | Previous page |
| `+`, `=` / `-` / `0` | `texpresso-view-zoom-{in,out,reset}` | Zoom in / out / 100% |
| `m` | `texpresso-view-toggle-margins` | Hide/show white margins |
| `i` | `texpresso-view-toggle-invert` | Invert page colors |
| `RET` | `texpresso-view-goto-source` | Jump to page start in source |
| `s` | `texpresso-view-slides` | Toggle thumbnail strip |
| `r` | `texpresso-view-rerun` | Force rerun (TOC / refs) |
| `o` | `texpresso-view-display-output` | Open `*texpresso-out*` |
| `g` | `texpresso-view-refresh` | Re-render current page |
| `q` | `texpresso-view-stop` | Close preview & stop engine |

### Keys in `latex-mode` / `tex-mode`

| Key | Command |
| --- | --- |
| `C-c C-v` | `texpresso-view` |
| `C-c +` | `texpresso-view-zoom-in` |
| `C-c -` | `texpresso-view-zoom-out` |
| `C-c 0` | `texpresso-view-zoom-reset` |
| `C-c m` | `texpresso-view-toggle-margins` |

## Custom options (`M-x customize-option`)

- `texpresso-view-binary` — path to `texpresso` / `holtzman` (empty = auto-detect)
- `texpresso-view-arguments` — extra CLI flags (e.g. `"-I build/"`)
- `texpresso-view-provider` — `"auto"` (prefers local TeX Live), `"texlive"`, or `"tectonic"`
- `texpresso-view-protocol` — `"auto"`, `"json"`, or `"sexp"`
- `texpresso-view-display-mode` — `"in-editor"` (default) or `"external"`
- `texpresso-view-follow-cursor` — follow cursor in source (default `true`)
- `texpresso-view-follow-edition` — follow edited line (default `true`)
- `texpresso-view-render-scale` — PNG supersampling scale (default `1.5`)
- `texpresso-view-sync-theme` — match active Jemacs theme colors (default `true`)
- `texpresso-view-restart-interval` — auto-restart cooldown in seconds (default `30`)
