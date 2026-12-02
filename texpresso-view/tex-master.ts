import { existsSync } from "node:fs"
import { dirname, extname, resolve } from "node:path"

/** Generated TeX auxiliary/intermediate files that SyncTeX should never open. */
const TEX_GENERATED_EXT_RE = /\.(?:vrb|toc|lof|lot|nav|snm|aux|out)$/i

/** Texinfo source extensions (typeset with plain XeTeX format by patched TeXpresso). */
const TEXINFO_EXT_RE = /\.(?:texi|texinfo|txi)$/i

/** TeX/LaTeX source extensions. */
const TEX_EXT_RE = /\.(?:tex|ltx|sty|cls|dtx|ins|texi|texinfo|txi)$/i

/** True when `filePath` is a TeX intermediate output (e.g. Beamer `.vrb` or `.toc`). */
export function isTexGeneratedOutput(filePath: string | null | undefined): boolean {
  return Boolean(filePath && TEX_GENERATED_EXT_RE.test(filePath))
}

/** True when `filePath` is a Texinfo manual. */
export function isTexinfoFile(filePath: string | null | undefined): boolean {
  return Boolean(filePath && TEXINFO_EXT_RE.test(filePath))
}

/** True when `filePath` looks like a TeX/LaTeX/Texinfo source file. */
export function isTexPath(filePath: string | null | undefined): boolean {
  return Boolean(filePath && TEX_EXT_RE.test(filePath))
}

/**
 * Parse a file's `TeX-master` or `% !TEX root` directive.
 *
 * Recognizes:
 * - AUCTeX file-local footer: `%%% TeX-master: "main"` or `%%% TeX-master: t`
 * - First-line local vars:    `% -*- TeX-master: "main.tex"; -*-`
 * - TeXShop magic comment:    `% !TEX root = ../main.tex`
 *
 * Returns:
 * - `"self"` when explicitly set to `t`
 * - resolved absolute path string when pointing at another file
 * - `null` when no master declaration is found
 */
export function detectTexMaster(filePath: string, text: string): string | "self" | null {
  const dir = dirname(resolve(filePath))

  // 1. `% !TEX root = path` in first 20 lines
  const head = text.split("\n", 20).join("\n")
  const magic = /^[ \t]*%[ \t]*!TEX[ \t]+root[ \t]*=[ \t]*(.+?)[ \t]*$/im.exec(head)
  if (magic) {
    return resolveTexCandidate(dir, magic[1]!)
  }

  // 2. First-line `-*- TeX-master: "foo" -*-`
  const firstLine = text.slice(0, Math.max(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n")))
  const topVar = /-\*-.*\bTeX-master:\s*(?:"([^"]+)"|(t)(?![A-Za-z0-9_-])).*-\*-/.exec(firstLine)
  if (topVar) {
    return topVar[2] ? "self" : resolveTexCandidate(dir, topVar[1]!)
  }

  // 3. Local Variables block at end of file (last 3 KB)
  const tail = text.length > 3072 ? text.slice(text.length - 3072) : text
  const footer = /^[ \t]*%+[ \t]*TeX-master:[ \t]*(?:"([^"]+)"|(t))[ \t]*$/m.exec(tail)
  if (footer) {
    return footer[2] ? "self" : resolveTexCandidate(dir, footer[1]!)
  }

  return null
}

function resolveTexCandidate(dir: string, raw: string): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "")
  const base = resolve(dir, cleaned)
  if (extname(base)) return base
  if (existsSync(base)) return base
  return `${base}.tex`
}

/**
 * If `lineText` is an `\input{...}` or `\include{...}` line, return the resolved
 * path of the included file (trying both verbatim and `.tex` suffix).
 */
export function resolveInputOnLine(filePath: string, lineText: string): string | null {
  const m = /^[ \t]*\\(?:input|include)\{([^}]+)\}/.exec(lineText)
  if (!m) return null
  const dir = dirname(resolve(filePath))
  const raw = m[1]!.trim()
  const direct = resolve(dir, raw)
  if (existsSync(direct)) return direct
  const withTex = `${direct}.tex`
  if (existsSync(withTex)) return withTex
  return null
}

/**
 * Given a 1-based SyncTeX target line in `text`, if that line is `\end{frame}`
 * (where Beamer ships out the frame), walk backward to the matching `\begin{frame}`.
 * Returns a 1-based line number.
 */
export function resolveBeamerFrameStartLine(text: string, lineOneBased: number): number {
  const lines = text.split("\n")
  const idx = Math.max(0, Math.min(lines.length - 1, lineOneBased - 1))
  if (!/^[ \t]*\\end\{frame\}/.test(lines[idx] ?? "")) {
    return idx + 1
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (/^[ \t]*\\begin\{frame\}/.test(lines[i] ?? "")) {
      return i + 1
    }
  }
  return idx + 1
}

/** True if the TeX source declares `\documentclass[...]{beamer}`. */
export function isBeamerDocument(text: string): boolean {
  return /^[ \t]*\\documentclass(?:\[[^\]]*\])?\{beamer\}/m.test(text)
}

export type FrameHeading = {
  index: number
  line: number
  title: string
}

/**
 * Scan a Beamer source file for `\begin{frame}` titles (used to label entries
 * in the `*texpresso-slides*` thumbnail strip alongside rendered thumbnails).
 */
export function scanBeamerFrames(text: string): FrameHeading[] {
  const lines = text.split("\n")
  const frames: FrameHeading[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = /^[ \t]*\\begin\{frame\}(?:<[^>]*>)?(?:\[[^\]]*\])?(?:\{([^}]*)\})?/.exec(line)
    if (!m) continue
    let title = (m[1] ?? "").trim()
    if (!title) {
      // Look ahead up to 5 lines for `\frametitle{...}`
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const ft = /\\frametitle(?:\[[^\]]*\])?\{([^}]*)\}/.exec(lines[j]!)
        if (ft) {
          title = ft[1]!.trim()
          break
        }
        if (/\\end\{frame\}/.test(lines[j]!)) break
      }
    }
    frames.push({
      index: frames.length,
      line: i + 1,
      title: title || `Slide ${frames.length + 1}`,
    })
  }
  return frames
}

/**
 * Find the first non-blank, non-comment line at or after `startLine` (0-based).
 * Returns a 1-based line number for `synctex-forward`.
 */
export function firstContentLineFrom(text: string, startLineZeroBased: number): number {
  const lines = text.split("\n")
  const start = Math.max(0, Math.min(lines.length - 1, startLineZeroBased))
  for (let i = start; i < lines.length; i++) {
    if (!/^[ \t]*(?:%.*)?$/.test(lines[i]!)) {
      return i + 1
    }
  }
  return start + 1
}
