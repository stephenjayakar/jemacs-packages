import { spawn, type ChildProcess } from "node:child_process"
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlinkSync,
  watch,
  type FSWatcher,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import {
  encodeCommand,
  ProtocolParser,
  type EngineCommand,
  type EngineMessage,
  type ProtocolFormat,
} from "./protocol"

export type TexProvider = "auto" | "texlive" | "tectonic"

export type EngineStartOptions = {
  binary: string
  rootFile: string
  extraArgs?: string[]
  provider?: TexProvider
  protocol?: ProtocolFormat | "auto"
  headless?: boolean
  onMessage: (msg: EngineMessage) => void
  onStderr?: (chunk: string) => void
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; intentional: boolean }) => void
  onError?: (err: Error) => void
}

export interface EngineClient {
  readonly alive: boolean
  readonly pid: number | undefined
  readonly marker: symbol
  readonly protocol: ProtocolFormat
  readonly binary: string
  readonly rootFile: string
  readonly renderPath: string
  readonly thumbsDir: string
  send(cmd: EngineCommand): boolean
  resetMarker(): void
  stop(): void
}

function expandTilde(filePath: string): string {
  if (filePath === "~") return homedir()
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2))
  return filePath
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Find an executable by name on PATH (or verify an explicit path). */
export function findExecutable(nameOrPath: string): string | null {
  const expanded = expandTilde(nameOrPath.trim())
  if (!expanded) return null
  if (expanded.includes("/")) {
    return isExecutable(expanded) ? expanded : null
  }
  const pathEnv = process.env.PATH ?? ""
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, expanded)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Resolve the TeXpresso / Holtzman binary to execute.
 * Checks an explicit override first, then `~/.local/bin/{texpresso,holtzman}`,
 * then `PATH`.
 */
export function resolveEngineBinary(configured?: string): string | null {
  if (configured && configured.trim()) {
    return findExecutable(configured)
  }
  const candidates = [
    join(homedir(), ".local", "bin", "texpresso"),
    join(homedir(), ".local", "bin", "holtzman"),
    "texpresso",
    "holtzman",
  ]
  for (const candidate of candidates) {
    const found = findExecutable(candidate)
    if (found) return found
  }
  return null
}

export function inferProtocol(binary: string, configured: ProtocolFormat | "auto" = "auto"): ProtocolFormat {
  if (configured === "json" || configured === "sexp") return configured
  const base = basename(binary).toLowerCase()
  return base === "holtzman" ? "sexp" : "json"
}

export function buildEngineArgs(options: {
  binary: string
  rootFile: string
  protocol: ProtocolFormat
  provider: TexProvider
  extraArgs: string[]
}): string[] {
  const args: string[] = []
  const isHoltzman = basename(options.binary).toLowerCase() === "holtzman"
  const extra = options.extraArgs

  if (options.protocol === "json" && !isHoltzman && !extra.includes("-json")) {
    args.push("-json")
  }

  const hasExplicitProvider = extra.includes("-texlive") || extra.includes("-tectonic")
  if (!isHoltzman && !hasExplicitProvider) {
    if (options.provider === "texlive") {
      args.push("-texlive")
    } else if (options.provider === "tectonic") {
      args.push("-tectonic")
    } else if (options.provider === "auto" && findExecutable("kpsewhich")) {
      // Prefer local TeX Live when kpsewhich is present so startup never blocks
      // downloading Tectonic bundles on the first run.
      args.push("-texlive")
    }
  }

  args.push(...extra)
  args.push(resolve(options.rootFile))
  return args
}

export function buildHeadlessEnv(headless: boolean, platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!headless) return env
  // On macOS, SDL2's "offscreen" driver aborts because OpenGL cannot initialize
  // without a window server; "dummy" runs cleanly with zero window creation.
  // On Linux, "offscreen" is the standard headless SDL2 driver.
  const driver = platform === "darwin" ? "dummy" : "offscreen"
  env.SDL_VIDEODRIVER = driver
  env.SDL_VIDEO_DRIVER = driver
  return env
}

let sessionCounter = 0

export class TeXpressoEngine implements EngineClient {
  private child: ChildProcess | null = null
  private parser: ProtocolParser
  private intentionalStop = false
  private _marker: symbol = Symbol("texpresso-sync")
  private exitCleanup: (() => void) | null = null

  readonly protocol: ProtocolFormat
  readonly binary: string
  readonly rootFile: string
  readonly renderPath: string
  readonly thumbsDir: string

  constructor(options: EngineStartOptions) {
    this.binary = options.binary
    this.rootFile = resolve(options.rootFile)
    this.protocol = inferProtocol(options.binary, options.protocol ?? "auto")
    this.parser = new ProtocolParser(this.protocol)

    const id = `${process.pid}-${++sessionCounter}`
    this.renderPath = join(tmpdir(), `jemacs-texpresso-${id}.png`)
    this.thumbsDir = join(tmpdir(), `jemacs-texpresso-thumbs-${id}`)

    const args = buildEngineArgs({
      binary: this.binary,
      rootFile: this.rootFile,
      protocol: this.protocol,
      provider: options.provider ?? "auto",
      extraArgs: options.extraArgs ?? [],
    })

    const env = buildHeadlessEnv(options.headless ?? true)

    const child = spawn(this.binary, args, {
      cwd: dirname(this.rootFile),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child

    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      for (const msg of this.parser.feed(chunk)) {
        if (msg.type === "reset-sync") {
          this.resetMarker()
        }
        options.onMessage(msg)
      }
    })

    // Always drain stderr continuously: TeXpresso writes >64 KB of TeX Live
    // diagnostics on startup and will deadlock if the pipe fills up.
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      options.onStderr?.(chunk)
    })

    child.on("error", err => {
      options.onError?.(err)
    })

    child.on("exit", (code, signal) => {
      this.child = null
      this.cleanupTempFiles()
      this.detachProcessExitHook()
      options.onExit?.({ code, signal, intentional: this.intentionalStop })
    })

    const onProcessExit = () => {
      this.stop()
    }
    this.exitCleanup = onProcessExit
    process.once("exit", onProcessExit)
  }

  get alive(): boolean {
    return this.child != null && this.child.exitCode === null && !this.child.killed
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get marker(): symbol {
    return this._marker
  }

  resetMarker(): void {
    this._marker = Symbol("texpresso-sync")
  }

  ensureThumbsDir(): string {
    mkdirSync(this.thumbsDir, { recursive: true })
    return this.thumbsDir
  }

  send(cmd: EngineCommand): boolean {
    if (!this.alive || !this.child?.stdin || this.child.stdin.destroyed) {
      return false
    }
    try {
      const payload = encodeCommand(cmd, this.protocol)
      this.child.stdin.write(payload)
      return true
    } catch {
      return false
    }
  }

  stop(): void {
    this.intentionalStop = true
    const proc = this.child
    this.child = null
    this.detachProcessExitHook()
    if (proc && proc.exitCode === null) {
      try {
        proc.stdin?.end()
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM")
      } catch {
        // ignore
      }
      const timer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill("SIGKILL")
        } catch {
          // ignore
        }
      }, 500)
      timer.unref?.()
    }
    this.cleanupTempFiles()
  }

  private detachProcessExitHook(): void {
    if (this.exitCleanup) {
      process.off("exit", this.exitCleanup)
      this.exitCleanup = null
    }
  }

  cleanupTempFiles(): void {
    for (const file of [this.renderPath, `${this.renderPath}.tmp`]) {
      try {
        if (existsSync(file)) unlinkSync(file)
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(this.thumbsDir)) {
        rmSync(this.thumbsDir, { recursive: true, force: true })
      }
    } catch {
      // ignore
    }
  }
}

const WATCH_LIMIT = 100
const IGNORED_FILENAME_RE = /^(?:\.?#|.*~|.*\.(?:aux|log|out|toc|nav|snm|vrb|xdv|dvi|pdf|synctex(?:\.gz)?|fls|fdb_latexmk))$/i
const IGNORED_DIRS = new Set(["node_modules", ".git", "build", "dist", "_build"])

/**
 * Watch a document's root directory and non-hidden subdirectories (up to 100)
 * for external edits on disk (e.g. scripts or AI agents) and trigger `rescan`
 * after a 300ms debounce.
 */
export class DocumentWatcher {
  private watchers: FSWatcher[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    rootFile: string,
    private readonly onRescan: () => void,
    private readonly debounceMs = 300,
  ) {
    const rootDir = dirname(resolve(rootFile))
    for (const dir of collectWatchDirs(rootDir, WATCH_LIMIT)) {
      try {
        const w = watch(dir, { persistent: false }, (_eventType, filename) => {
          const name = typeof filename === "string" ? filename : ""
          if (name && IGNORED_FILENAME_RE.test(name)) return
          this.schedule()
        })
        w.on("error", () => {
          // Directory removed or permission lost; ignore silently.
        })
        this.watchers.push(w)
      } catch {
        // Ignore unwatcheable directories.
      }
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.onRescan()
    }, this.debounceMs)
    this.timer.unref?.()
  }

  close(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore
      }
    }
    this.watchers.length = 0
  }
}

export function collectWatchDirs(rootDir: string, limit = WATCH_LIMIT): string[] {
  const result: string[] = []
  const queue: string[] = [rootDir]
  while (queue.length > 0 && result.length < limit) {
    const dir = queue.shift()!
    result.push(dir)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue
      queue.push(join(dir, entry.name))
    }
  }
  return result
}
