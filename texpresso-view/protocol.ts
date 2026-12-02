/**
 * TeXpresso / Holtzman editor wire protocol (JSON and S-expression).
 *
 * TeXpresso (`-json` mode, used by default) reads newline-delimited JSON arrays
 * on stdin and emits newline-delimited JSON arrays on stdout. S-expression mode
 * is also supported for compatibility with engines that only speak sexps.
 */

export type ProtocolFormat = "json" | "sexp"

export type RgbFloat = readonly [number, number, number]

export type OutputChannel = "out" | "log"

export type EngineCommand =
  | { type: "open"; path: string; content: string }
  | { type: "close"; path: string }
  | { type: "change"; path: string; offset: number; removeLength: number; data: string }
  | {
      type: "change-range"
      path: string
      startLine: number
      startChar: number
      endLine: number
      endChar: number
      data: string
    }
  | { type: "theme"; bg: RgbFloat; fg: RgbFloat }
  | { type: "next-page" }
  | { type: "previous-page" }
  | { type: "synctex-forward"; path: string; line: number }
  | { type: "crop" }
  | { type: "invert" }
  | { type: "rescan" }
  | { type: "rerun"; enabled: boolean }
  | { type: "rerun-once" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "render-to"; path: string; width: number; height: number }
  | { type: "click-at"; x: number; y: number }
  | { type: "select"; x0: number; y0: number; x1: number; y1: number }
  | { type: "thumbnails"; dir: string; width: number; height: number }

export type EngineMessage =
  | {
      type: "page-image"
      path: string
      page: number
      count: number
      width: number
      height: number
      source: string | null
      line: number
    }
  | {
      type: "thumbnail"
      path: string
      page: number
      width: number
      height: number
      source: string | null
      line: number
    }
  | { type: "thumbnails-done"; count: number; finished: boolean }
  | { type: "selected-text"; text: string }
  | { type: "synctex"; path: string; line: number; column: number }
  | { type: "append"; channel: OutputChannel; offset: number; text: string }
  | { type: "truncate"; channel: OutputChannel; offset: number }
  | { type: "flush" }
  | { type: "reset-sync" }
  | { type: "input-file"; index: number; path: string }
  | { type: "lookup-file"; kind: string; status: string; path: string }
  | { type: "unknown"; raw: unknown[] }

function commandTuple(cmd: EngineCommand): unknown[] {
  switch (cmd.type) {
    case "open":
      return ["open", cmd.path, cmd.content]
    case "close":
      return ["close", cmd.path]
    case "change":
      return ["change", cmd.path, cmd.offset, cmd.removeLength, cmd.data]
    case "change-range":
      return [
        "change-range",
        cmd.path,
        cmd.startLine,
        cmd.startChar,
        cmd.endLine,
        cmd.endChar,
        cmd.data,
      ]
    case "theme":
      return ["theme", [...cmd.bg], [...cmd.fg]]
    case "next-page":
      return ["next-page"]
    case "previous-page":
      return ["previous-page"]
    case "synctex-forward":
      return ["synctex-forward", cmd.path, cmd.line]
    case "crop":
      return ["crop"]
    case "invert":
      return ["invert"]
    case "rescan":
      return ["rescan"]
    case "rerun":
      return ["rerun", cmd.enabled]
    case "rerun-once":
      return ["rerun-once"]
    case "pause":
      return ["pause"]
    case "resume":
      return ["resume"]
    case "render-to":
      return ["render-to", cmd.path, Math.max(0, Math.round(cmd.width)), Math.max(0, Math.round(cmd.height))]
    case "click-at":
      return ["click-at", cmd.x, cmd.y]
    case "select":
      return ["select", cmd.x0, cmd.y0, cmd.x1, cmd.y1]
    case "thumbnails":
      return ["thumbnails", cmd.dir, Math.max(0, Math.round(cmd.width)), Math.max(0, Math.round(cmd.height))]
  }
}

function escapeSexpString(str: string): string {
  let out = "\""
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!
    if (ch === "\\") out += "\\\\"
    else if (ch === "\"") out += "\\\""
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else out += ch
  }
  return out + "\""
}

function encodeSexpValue(value: unknown, isVerb = false): string {
  if (typeof value === "string") return isVerb ? value : escapeSexpString(value)
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0"
  if (typeof value === "boolean") return value ? "t" : "nil"
  if (value == null) return "nil"
  if (Array.isArray(value)) {
    return `(${value.map((item, idx) => encodeSexpValue(item, idx === 0 && isVerb)).join(" ")})`
  }
  return "nil"
}

export function encodeCommand(cmd: EngineCommand, format: ProtocolFormat = "json"): string {
  const tuple = commandTuple(cmd)
  if (format === "sexp") {
    return `(${tuple.map((item, idx) => encodeSexpValue(item, idx === 0)).join(" ")})\n`
  }
  return `${JSON.stringify(tuple)}\n`
}

/**
 * Convert a character splice `[startChar, endChar) -> replacement` against the
 * pre-edit UTF-16 string into UTF-8 byte offsets for TeXpresso's `change` command.
 */
export function computeByteDelta(
  oldText: string,
  startChar: number,
  endChar: number,
  replacement: string,
): { offset: number; removeLength: number; data: string } {
  const a = Math.max(0, Math.min(startChar, oldText.length))
  const b = Math.max(a, Math.min(endChar, oldText.length))
  const offset = Buffer.byteLength(oldText.slice(0, a), "utf8")
  const removeLength = Buffer.byteLength(oldText.slice(a, b), "utf8")
  return { offset, removeLength, data: replacement }
}

function asChannel(value: unknown): OutputChannel | null {
  return value === "out" || value === "log" ? value : null
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function parseMessageTuple(tuple: unknown): EngineMessage | null {
  if (!Array.isArray(tuple) || tuple.length === 0) return null
  const verb = tuple[0]
  if (typeof verb !== "string") return null

  switch (verb) {
    case "page-image": {
      if (typeof tuple[1] !== "string") return null
      return {
        type: "page-image",
        path: tuple[1],
        page: asNumber(tuple[2]),
        count: asNumber(tuple[3]),
        width: asNumber(tuple[4]),
        height: asNumber(tuple[5]),
        source: asOptionalString(tuple[6]),
        line: asNumber(tuple[7]),
      }
    }
    case "thumbnail": {
      if (typeof tuple[1] !== "string") return null
      return {
        type: "thumbnail",
        path: tuple[1],
        page: asNumber(tuple[2]),
        width: asNumber(tuple[3]),
        height: asNumber(tuple[4]),
        source: asOptionalString(tuple[5]),
        line: asNumber(tuple[6]),
      }
    }
    case "thumbnails-done":
      return {
        type: "thumbnails-done",
        count: asNumber(tuple[1]),
        finished: Boolean(tuple[2]),
      }
    case "selected-text":
      return {
        type: "selected-text",
        text: typeof tuple[1] === "string" ? tuple[1] : "",
      }
    case "synctex": {
      if (typeof tuple[1] !== "string") return null
      return {
        type: "synctex",
        path: tuple[1],
        line: asNumber(tuple[2], 1),
        column: asNumber(tuple[3], -1),
      }
    }
    case "append": {
      const channel = asChannel(tuple[1])
      if (!channel) return null
      // TeXpresso sends ["append", channel, byteOffset, text].
      if (typeof tuple[2] === "number" && typeof tuple[3] === "string") {
        return { type: "append", channel, offset: tuple[2], text: tuple[3] }
      }
      if (typeof tuple[2] === "string") {
        return { type: "append", channel, offset: 0, text: tuple[2] }
      }
      return null
    }
    case "truncate": {
      const channel = asChannel(tuple[1])
      if (!channel) return null
      return { type: "truncate", channel, offset: asNumber(tuple[2]) }
    }
    case "flush":
      return { type: "flush" }
    case "reset-sync":
      return { type: "reset-sync" }
    case "input-file":
      if (typeof tuple[2] !== "string") return null
      return { type: "input-file", index: asNumber(tuple[1]), path: tuple[2] }
    case "lookup-file":
      if (typeof tuple[3] !== "string") return null
      return {
        type: "lookup-file",
        kind: String(tuple[1] ?? ""),
        status: String(tuple[2] ?? ""),
        path: tuple[3],
      }
    default:
      return { type: "unknown", raw: tuple }
  }
}

/** Parse one s-expression from `src` starting at `start`; returns null if incomplete. */
export function readSexp(src: string, start = 0): { value: unknown; next: number } | null {
  let i = start
  const n = src.length
  const skipWs = () => {
    while (i < n) {
      const c = src.charCodeAt(i)
      if (c === 32 || c === 9 || c === 10 || c === 13) i++
      else break
    }
  }

  const parseValue = (): { ok: true; value: unknown } | { ok: false } => {
    skipWs()
    if (i >= n) return { ok: false }
    const ch = src[i]!
    if (ch === "(") {
      i++
      const list: unknown[] = []
      for (;;) {
        skipWs()
        if (i >= n) return { ok: false }
        if (src[i] === ")") {
          i++
          return { ok: true, value: list }
        }
        const item = parseValue()
        if (!item.ok) return item
        list.push(item.value)
      }
    }
    if (ch === "\"") {
      i++
      let out = ""
      while (i < n) {
        const c = src[i++]!
        if (c === "\"") return { ok: true, value: out }
        if (c === "\\") {
          if (i >= n) return { ok: false }
          const esc = src[i++]!
          if (esc === "n") out += "\n"
          else if (esc === "r") out += "\r"
          else if (esc === "t") out += "\t"
          else out += esc
        } else {
          out += c
        }
      }
      return { ok: false }
    }
    const symStart = i
    while (i < n) {
      const c = src[i]!
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "(" || c === ")" || c === "\"") break
      i++
    }
    // Wait for a delimiter if an atom hits EOF without trailing whitespace.
    if (i === n) return { ok: false }
    const token = src.slice(symStart, i)
    if (token === "nil") return { ok: true, value: null }
    if (token === "t") return { ok: true, value: true }
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(token)) return { ok: true, value: Number(token) }
    return { ok: true, value: token }
  }

  skipWs()
  if (i >= n) return null
  const parsed = parseValue()
  if (!parsed.ok) return null
  return { value: parsed.value, next: i }
}

/**
 * Incremental stdout stream parser for TeXpresso / Holtzman messages.
 */
export class ProtocolParser {
  private buffer = ""

  constructor(readonly format: ProtocolFormat = "json") {}

  feed(chunk: string): EngineMessage[] {
    if (!chunk) return []
    this.buffer += chunk
    return this.format === "json" ? this.drainJson() : this.drainSexp()
  }

  reset(): void {
    this.buffer = ""
  }

  private drainJson(): EngineMessage[] {
    const messages: EngineMessage[] = []
    let nl: number
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as unknown
        const msg = parseMessageTuple(parsed)
        if (msg) messages.push(msg)
      } catch {
        // Ignore stray non-JSON diagnostic lines on stdout.
      }
    }
    return messages
  }

  private drainSexp(): EngineMessage[] {
    const messages: EngineMessage[] = []
    let pos = 0
    for (;;) {
      const res = readSexp(this.buffer, pos)
      if (!res) break
      pos = res.next
      const msg = parseMessageTuple(res.value)
      if (msg) messages.push(msg)
    }
    if (pos > 0) this.buffer = this.buffer.slice(pos)
    return messages
  }
}
