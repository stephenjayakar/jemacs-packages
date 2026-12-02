/**
 * Byte-accurate mirror of TeX's `log` and `out` streams plus error parsing.
 *
 * Mirrors `holtzman.el`'s log tracking: TeXpresso emits byte-offset `truncate`
 * and `append` messages as TeX typesets and backtracks, so the mirrored log
 * always reflects the current state of the document.
 */

export type TexErrorLocation = {
  message: string
  line: number
  file: string
}

export type TexLogError = {
  message: string
  line: number | null
  context: string | null
}

export type TexLogSummary = {
  stop: string | null
  cause: TexLogError | null
  pages: number | null
  errors: TexLogError[]
}

const STOP_RE = /^(?:! (?:Emergency stop|TeX capacity exceeded|This can't happen|I can't go on meeting you like this)|\(That makes 100 errors)/
const ERROR_OR_STOP_RE = /^(?:! |\(That makes 100 errors)/
const STDERR_LOC_RE = /^Error: ([^!:\n][^:\n]*):(\d+): (.*)$/

/**
 * Byte-indexed buffer mirroring a TeXpresso `out` or `log` channel.
 */
export class ByteChannelBuffer {
  private buf: Buffer = Buffer.alloc(0)
  known = false

  reset(): void {
    this.buf = Buffer.alloc(0)
    this.known = false
  }

  get byteLength(): number {
    return this.buf.length
  }

  get text(): string {
    return this.buf.toString("utf8")
  }

  truncate(offset: number): void {
    const pos = Math.max(0, Math.trunc(offset))
    if (pos > this.buf.length) {
      this.known = false
      return
    }
    this.buf = this.buf.subarray(0, pos)
    this.known = true
  }

  append(offset: number, text: string): void {
    const pos = Math.max(0, Math.trunc(offset))
    if (pos > this.buf.length) {
      this.known = false
      return
    }
    const prefix = pos === this.buf.length ? this.buf : this.buf.subarray(0, pos)
    const added = Buffer.from(text, "utf8")
    this.buf = Buffer.concat([prefix, added])
    this.known = true
  }
}

/**
 * Parse stderr chunks for `Error: FILE:LINE: MESSAGE` entries, keeping up to 50
 * newest-first locations (matching `holtzman--stderr`).
 */
export class StderrLocationTracker {
  private rest = ""
  readonly locations: TexErrorLocation[] = []

  reset(): void {
    this.rest = ""
    this.locations.length = 0
  }

  feed(chunk: string): void {
    const lines = (this.rest + chunk).split("\n")
    this.rest = lines.pop() ?? ""
    for (const line of lines) {
      const m = STDERR_LOC_RE.exec(line)
      if (m) {
        this.locations.unshift({
          file: m[1]!,
          line: Number(m[2]!),
          message: m[3]!,
        })
      }
    }
    if (this.locations.length > 50) {
      this.locations.length = 50
    }
  }
}

function parseErrorAt(lines: string[], idx: number): TexLogError {
  const message = lines[idx]!.slice(2)
  let context: string | null = null
  if (idx >= 2 && lines[idx - 2] === "Runaway argument?") {
    context = lines[idx - 1] ?? null
  }
  let line: number | null = null
  const limit = Math.min(lines.length, idx + 16)
  for (let j = idx + 1; j < limit; j++) {
    const candidate = lines[j]!
    if (candidate.startsWith("! ")) break
    const m = /^l\.(\d+) /.exec(candidate)
    if (m) {
      line = Number(m[1]!)
      break
    }
  }
  return { message, line, context }
}

/**
 * Extract errors, fatal stop, cause, and output page count from TeX's log text.
 */
export function parseTexLogErrors(logText: string): TexLogSummary {
  const lines = logText.split("\n")
  const errors: TexLogError[] = []
  let lastErrorIdx = -1
  let stop: string | null = null
  let cause: TexLogError | null = null

  for (let i = 0; i < lines.length && !stop; i++) {
    const line = lines[i]!
    if (!ERROR_OR_STOP_RE.test(line)) continue
    if (!STOP_RE.test(line)) {
      errors.push(parseErrorAt(lines, i))
      lastErrorIdx = i
      continue
    }
    stop = line.startsWith("! ") ? line.slice(2) : line
    if (line.startsWith("! TeX capacity exceeded")) {
      cause = parseErrorAt(lines, i)
    }
    const bare = stop.endsWith(".") ? stop.slice(0, -1) : stop
    if (bare === "Emergency stop") {
      if (lastErrorIdx >= 0 && i - lastErrorIdx < 12 && errors.length > 0) {
        cause = errors[errors.length - 1]!
      }
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!
        const m = /^\*\*\* \((.*)\)/.exec(next)
        if (m) {
          stop = m[1]!
          break
        }
        if (next !== "" && !next.startsWith("<") && !next.startsWith(" ")) break
      }
    }
  }

  let pages: number | null = null
  const pagesMatch = /^Output written on [^ ]+ \((\d+) page/m.exec(logText)
  if (pagesMatch) pages = Number(pagesMatch[1]!)

  return { stop, cause, pages, errors }
}

export function formatErrorPlace(
  error: TexLogError,
  locations: readonly TexErrorLocation[],
): string | null {
  const bareMessage = error.message.endsWith(".") ? error.message.slice(0, -1) : error.message
  const found = locations.find(loc => loc.line === error.line && loc.message === bareMessage)
  if (found) return `${found.file}:${found.line}`
  if (error.line != null) return `line ${error.line}`
  return null
}

export function formatTexError(
  error: TexLogError,
  locations: readonly TexErrorLocation[] = [],
): string {
  const clean = error.message.replace(/^! /, "").replace(/\.$/, "")
  const place = formatErrorPlace(error, locations)
  let text = clean
  if (place) text += ` (${place})`
  if (error.context) {
    const trimmed = error.context.trim()
    const snippet = trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed
    text += `, near ${snippet}`
  }
  return text
}

export function formatStopBanner(
  summary: TexLogSummary,
  locations: readonly TexErrorLocation[] = [],
): string | null {
  if (!summary.stop) return null
  const pagesPart = summary.pages != null ? ` after page ${summary.pages}` : ""
  const detail = summary.cause
    ? formatTexError(summary.cause, locations)
    : summary.stop.replace(/\.$/, "")
  return `TeX stopped${pagesPart}: ${detail}`
}
