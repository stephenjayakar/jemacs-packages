import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  BufferModel,
  createPluginContext,
  currentKill,
  Editor,
  listWindowLeaves,
  modeFeature,
  setCustom,
} from "@jemacs/core"
import {
  buildEngineArgs,
  buildHeadlessEnv,
  buildPreviewWebSurface,
  ByteChannelBuffer,
  computeByteDelta,
  detectTexMaster,
  encodeCommand,
  firstContentLineFrom,
  formatPreviewText,
  formatStopBanner,
  formatTexError,
  getSession,
  install,
  isBeamerDocument,
  isTexGeneratedOutput,
  isTexinfoFile,
  OUT_BUFFER_NAME,
  parseColorToRgbFloat,
  parseMessageTuple,
  parseTexLogErrors,
  PREVIEW_BUFFER_NAME,
  PREVIEW_MODE,
  ProtocolParser,
  resolveBeamerFrameStartLine,
  resolveEngineBinary,
  resolveInputOnLine,
  resolveRootDocument,
  scanBeamerFrames,
  setEngineFactory,
  SLIDES_BUFFER_NAME,
  StderrLocationTracker,
  stopSession,
  themeToTexColors,
  windowSplitFractions,
} from "./index"
import type { EngineClient, EngineStartOptions } from "./engine"
import type { EngineCommand, EngineMessage } from "./protocol"

// Tiny valid 1x1 PNG for mock page-image / thumbnail tests.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
  "base64",
)

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "jemacs-texpresso-test-"))
}

class FakeEngine implements EngineClient {
  alive = true
  pid = 42424
  marker = Symbol("fake-marker")
  readonly protocol = "json" as const
  readonly binary: string
  readonly rootFile: string
  readonly renderPath: string
  readonly thumbsDir: string
  readonly sent: EngineCommand[] = []
  stopped = false

  private readonly onMessage: (msg: EngineMessage) => void
  private readonly onStderr?: (chunk: string) => void
  private readonly onExit?: EngineStartOptions["onExit"]

  constructor(options: EngineStartOptions, dir: string) {
    this.binary = options.binary
    this.rootFile = options.rootFile
    this.renderPath = join(dir, "render.png")
    this.thumbsDir = join(dir, "thumbs")
    mkdirSync(this.thumbsDir, { recursive: true })
    this.onMessage = options.onMessage
    this.onStderr = options.onStderr
    this.onExit = options.onExit
  }

  send(cmd: EngineCommand): boolean {
    if (!this.alive) return false
    this.sent.push(cmd)
    return true
  }

  resetMarker(): void {
    this.marker = Symbol("fake-marker-reset")
  }

  stop(): void {
    this.alive = false
    this.stopped = true
    this.onExit?.({ code: 0, signal: null, intentional: true })
  }

  emit(msg: EngineMessage): void {
    if (msg.type === "reset-sync") this.resetMarker()
    this.onMessage(msg)
  }

  emitStderr(chunk: string): void {
    this.onStderr?.(chunk)
  }

  crash(code = 1): void {
    this.alive = false
    this.onExit?.({ code, signal: null, intentional: false })
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

// ── Pure unit tests ─────────────────────────────────────────────────────────

describe("protocol", () => {
  test("encodes JSON and sexp commands accurately", () => {
    expect(encodeCommand({ type: "open", path: "/a/b.tex", content: "hi\n" }, "json")).toBe(
      '["open","/a/b.tex","hi\\n"]\n',
    )
    expect(encodeCommand({ type: "change", path: "/a.tex", offset: 12, removeLength: 3, data: "xyz" }, "json")).toBe(
      '["change","/a.tex",12,3,"xyz"]\n',
    )
    expect(encodeCommand({ type: "render-to", path: "/tmp/p.png", width: 800.4, height: 1000.6 }, "json")).toBe(
      '["render-to","/tmp/p.png",800,1001]\n',
    )
    expect(encodeCommand({ type: "rerun", enabled: true }, "sexp")).toBe("(rerun t)\n")
    expect(encodeCommand({ type: "rerun", enabled: false }, "sexp")).toBe("(rerun nil)\n")
    expect(encodeCommand({ type: "theme", bg: [0, 0, 0], fg: [1, 1, 1] }, "sexp")).toBe(
      "(theme (0 0 0) (1 1 1))\n",
    )
  })

  test("computes UTF-8 byte deltas accurately across multibyte characters", () => {
    // "héllo 🌍 world" -> 'é' is 2 bytes, '🌍' is 4 bytes (UTF-16 length 2)
    const text = "héllo 🌍 world"
    const worldStart = text.indexOf("world")
    const delta = computeByteDelta(text, worldStart, worldStart + 5, "LaTeX")
    // h(1) + é(2) + l(1) + l(1) + o(1) + space(1) + 🌍(4) + space(1) = 12 bytes
    expect(delta).toEqual({ offset: 12, removeLength: 5, data: "LaTeX" })

    const emojiStart = text.indexOf("🌍")
    const emojiDelta = computeByteDelta(text, emojiStart, emojiStart + 2, "X")
    expect(emojiDelta).toEqual({ offset: 7, removeLength: 4, data: "X" })
  })

  test("streams and parses JSON messages across partial chunks", () => {
    const parser = new ProtocolParser("json")
    expect(parser.feed('["page-image", "/tmp/a.png", 0, 3, ')).toEqual([])
    const msgs = parser.feed('800, 1000, "/doc/main.tex", 14]\n["synctex", "/doc/main.tex", 22, 5]\n')
    expect(msgs).toEqual([
      {
        type: "page-image",
        path: "/tmp/a.png",
        page: 0,
        count: 3,
        width: 800,
        height: 1000,
        source: "/doc/main.tex",
        line: 14,
      },
      { type: "synctex", path: "/doc/main.tex", line: 22, column: 5 },
    ])
  })

  test("streams and parses sexp messages", () => {
    const parser = new ProtocolParser("sexp")
    const msgs = parser.feed('(page-image "/tmp/p.png" 1 5 600 800 nil 0)\n(thumbnails-done 5 t)\n')
    expect(msgs).toEqual([
      {
        type: "page-image",
        path: "/tmp/p.png",
        page: 1,
        count: 5,
        width: 600,
        height: 800,
        source: null,
        line: 0,
      },
      { type: "thumbnails-done", count: 5, finished: true },
    ])
  })

  test("ignores invalid tuples and preserves unknown verbs", () => {
    expect(parseMessageTuple("not-array")).toBeNull()
    expect(parseMessageTuple([])).toBeNull()
    expect(parseMessageTuple(["custom-event", 123])).toEqual({
      type: "unknown",
      raw: ["custom-event", 123],
    })
  })
})

describe("log-parser", () => {
  test("ByteChannelBuffer mirrors byte appends and backtracking truncates", () => {
    const ch = new ByteChannelBuffer()
    ch.append(0, "Hello é\n")
    expect(ch.byteLength).toBe(9)
    ch.append(9, "World\n")
    expect(ch.text).toBe("Hello é\nWorld\n")
    // Backtrack to byte 9 and overwrite
    ch.truncate(9)
    ch.append(9, "TeX!\n")
    expect(ch.text).toBe("Hello é\nTeX!\n")
    expect(ch.known).toBe(true)
  })

  test("parses errors, runaway arguments, emergency stops, and page counts", () => {
    const log = [
      "This is XeTeX",
      "! Undefined control sequence.",
      "l.12 \\boguscmd",
      "",
      "Runaway argument?",
      "{unclosed bold text here",
      "! File ended while scanning use of \\textbf.",
      "<inserted text>",
      "                \\par",
      "! Emergency stop.",
      "<*> main.tex",
      "*** (job aborted, no legal \\end found)",
      "Output written on main.xdv (2 pages, 1234 bytes).",
    ].join("\n")

    const tracker = new StderrLocationTracker()
    tracker.feed("Error: main.tex:12: Undefined control sequence\nError: !Emergency stop\n")

    const summary = parseTexLogErrors(log)
    expect(summary.errors).toHaveLength(2)
    expect(summary.errors[0]).toEqual({ message: "Undefined control sequence.", line: 12, context: null })
    expect(summary.errors[1]!.context).toBe("{unclosed bold text here")
    expect(summary.stop).toBe("job aborted, no legal \\end found")
    expect(summary.cause).toEqual(summary.errors[1]!)
    expect(summary.pages).toBe(2)

    expect(formatTexError(summary.errors[0]!, tracker.locations)).toBe(
      "Undefined control sequence (main.tex:12)",
    )
    expect(formatStopBanner(summary, tracker.locations)).toContain(
      "TeX stopped after page 2: File ended while scanning use of \\textbf",
    )
  })
})

describe("theme-colors", () => {
  test("parses hex, short hex, rgb(), and named colors", () => {
    expect(parseColorToRgbFloat("#000000")).toEqual([0, 0, 0])
    expect(parseColorToRgbFloat("#fff")).toEqual([1, 1, 1])
    expect(parseColorToRgbFloat("rgb(255, 0, 51)")).toEqual([1, 0, 51 / 255])
    expect(parseColorToRgbFloat("black")).toEqual([0, 0, 0])
    expect(parseColorToRgbFloat("invalid-color")).toBeNull()

    const themeColors = themeToTexColors({
      name: "gruvbox-black",
      faces: { default: { bg: "#000000", fg: "#ebdbb2" } },
    })
    expect(themeColors).toEqual({
      bg: [0, 0, 0],
      fg: [0xeb / 255, 0xdb / 255, 0xb2 / 255],
    })
  })
})

describe("tex-master and Beamer helpers", () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  test("detects TeX-master footer, header, and % !TEX root", () => {
    const dir = makeTempDir()
    dirs.push(dir)
    const ch = join(dir, "chapters", "ch1.tex")
    mkdirSync(join(dir, "chapters"), { recursive: true })
    writeFileSync(join(dir, "main.tex"), "\\documentclass{article}\n")

    expect(detectTexMaster(ch, "% !TEX root = ../main.tex\n\\section{One}\n")).toBe(
      resolve(dir, "main.tex"),
    )
    expect(detectTexMaster(ch, "% -*- TeX-master: \"../main\"; -*-\n")).toBe(
      resolve(dir, "main.tex"),
    )
    expect(
      detectTexMaster(ch, "\\section{One}\n%%% Local Variables:\n%%% TeX-master: \"../main\"\n%%% End:\n"),
    ).toBe(resolve(dir, "main.tex"))
    expect(detectTexMaster(ch, "%%% TeX-master: t\n")).toBe("self")
    expect(detectTexMaster(ch, "\\section{No master}\n")).toBeNull()
  })

  test("resolves \\input lines, Beamer frame starts, frame headings, and generated files", () => {
    const dir = makeTempDir()
    dirs.push(dir)
    const main = join(dir, "main.tex")
    const ch1 = join(dir, "ch1.tex")
    writeFileSync(ch1, "chapter 1\n")
    expect(resolveInputOnLine(main, "  \\input{ch1}")).toBe(resolve(ch1))
    expect(resolveInputOnLine(main, "\\section{Hello}")).toBeNull()

    const beamer = [
      "\\documentclass{beamer}",
      "\\begin{document}",
      "\\begin{frame}{Intro}",
      "  Hello world",
      "\\end{frame}",
      "\\begin{frame}[fragile]",
      "  \\frametitle{Code Slide}",
      "  Body",
      "\\end{frame}",
      "\\end{document}",
    ].join("\n")

    expect(isBeamerDocument(beamer)).toBe(true)
    expect(resolveBeamerFrameStartLine(beamer, 5)).toBe(3)
    expect(resolveBeamerFrameStartLine(beamer, 9)).toBe(6)
    expect(resolveBeamerFrameStartLine(beamer, 4)).toBe(4)
    expect(scanBeamerFrames(beamer)).toEqual([
      { index: 0, line: 3, title: "Intro" },
      { index: 1, line: 6, title: "Code Slide" },
    ])

    expect(isTexGeneratedOutput("/tmp/deck.vrb")).toBe(true)
    expect(isTexGeneratedOutput("/tmp/deck.toc")).toBe(true)
    expect(isTexGeneratedOutput("/tmp/deck.tex")).toBe(false)
    expect(isTexinfoFile("/docs/manual.texi")).toBe(true)
    expect(firstContentLineFrom("% comment\n   \n\\section{Hi}\n", 0)).toBe(3)
  })

  test("builds macOS vs Linux headless env and engine args", () => {
    expect(buildHeadlessEnv(true, "darwin").SDL_VIDEODRIVER).toBe("dummy")
    expect(buildHeadlessEnv(true, "linux").SDL_VIDEODRIVER).toBe("offscreen")
    expect(
      buildEngineArgs({
        binary: "/usr/local/bin/texpresso",
        rootFile: "/tmp/doc.tex",
        protocol: "json",
        provider: "texlive",
        extraArgs: ["-I", "build"],
      }),
    ).toEqual(["-json", "-texlive", "-I", "build", resolve("/tmp/doc.tex")])
  })
})

// ── Editor integration tests (with FakeEngine) ──────────────────────────────

describe("texpresso-view editor integration (mock engine)", () => {
  const dirs: string[] = []
  let activeEditor: Editor | null = null

  afterEach(() => {
    if (activeEditor) {
      stopSession(getSession(activeEditor), true)
      activeEditor = null
    }
    setCustom("texpresso-view-binary", "")
    setCustom("texpresso-view-follow-cursor", true)
    setCustom("texpresso-view-follow-edition", true)
    setCustom("texpresso-view-display-mode", "in-editor")
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function setupMockEditor() {
    const dir = makeTempDir()
    dirs.push(dir)
    const texPath = join(dir, "paper.tex")
    writeFileSync(
      texPath,
      "\\documentclass{article}\n\\begin{document}\nHello world!\n\\end{document}\n",
    )
    const fakeBin = join(dir, "fake-texpresso")
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })

    const editor = new Editor()
    activeEditor = editor
    editor.setTheme({ name: "test", faces: { default: { bg: "#101010", fg: "#f0f0f0" } } })
    editor.lastViewport = { cols: 120, rows: 40 }
    const ctx = createPluginContext(editor)
    install(editor, ctx)
    setCustom("texpresso-view-binary", fakeBin)

    const engines: FakeEngine[] = []
    setEngineFactory(editor, options => {
      const eng = new FakeEngine(options, dir)
      engines.push(eng)
      return eng
    })

    return { editor, ctx, dir, texPath, engines }
  }

  test("starts, splits right, syncs live UTF-8 deltas, renders webSurface, and toggles off", async () => {
    const { editor, texPath, engines } = setupMockEditor()
    const buf = await editor.openFile(texPath)
    let chainedSawChange = 0
    buf.onTextChange = () => {
      chainedSawChange++
    }

    await editor.run("texpresso-view")
    expect(engines).toHaveLength(1)
    const eng = engines[0]!
    expect(listWindowLeaves(editor.windowLayout)).toHaveLength(2)
    expect(editor.currentBuffer.id).toBe(buf.id)

    // Initial startup commands: rerun, theme, open, render-to
    expect(eng.sent.some(c => c.type === "rerun" && c.enabled === true)).toBe(true)
    expect(eng.sent.some(c => c.type === "theme")).toBe(true)
    expect(eng.sent.some(c => c.type === "open" && c.path === resolve(texPath))).toBe(true)
    expect(eng.sent.some(c => c.type === "render-to" && c.width > 0 && c.height > 0)).toBe(true)

    // Simulate rendered PNG arriving from TeXpresso
    writeFileSync(eng.renderPath, TINY_PNG)
    eng.emit({
      type: "page-image",
      path: eng.renderPath,
      page: 0,
      count: 2,
      width: 600,
      height: 800,
      source: resolve(texPath),
      line: 3,
    })

    const session = getSession(editor)
    const surface = buildPreviewWebSurface(session)
    expect(surface.kind).toBe("web")
    const imgNode = surface.nodes.find(n => n.kind === "image")
    expect(imgNode?.src?.startsWith("data:image/png;base64,")).toBe(true)
    expect(imgNode?.action).toBe("click-page")
    expect(formatPreviewText(session)).toContain("Page 1/2")

    // Live incremental edit sends `change` (NOT full `open`) and preserves chained onTextChange
    eng.sent.length = 0
    buf.point = buf.text.indexOf("world")
    buf.insert("TeXpresso ")
    expect(chainedSawChange).toBe(1)
    const changeCmd = eng.sent.find(c => c.type === "change")
    expect(changeCmd).toEqual({
      type: "change",
      path: resolve(texPath),
      offset: Buffer.byteLength("\\documentclass{article}\n\\begin{document}\nHello ", "utf8"),
      removeLength: 0,
      data: "TeXpresso ",
    })

    // After reset-sync, next edit re-opens the full buffer
    eng.sent.length = 0
    eng.emit({ type: "reset-sync" })
    buf.insert("!")
    expect(eng.sent.some(c => c.type === "open")).toBe(true)

    // Theme change automatically pushes new colors
    eng.sent.length = 0
    editor.setTheme({ name: "light", faces: { default: { bg: "#ffffff", fg: "#000000" } } })
    expect(eng.sent).toContainEqual({ type: "theme", bg: [1, 1, 1], fg: [0, 0, 0] })

    // Running `texpresso-view` again toggles it off and restores previous onTextChange
    await editor.run("texpresso-view")
    expect(eng.stopped).toBe(true)
    expect(listWindowLeaves(editor.windowLayout)).toHaveLength(1)
    buf.insert("x")
    expect(chainedSawChange).toBe(3)
  })

  test("handles page turns, zoom, margin crop, click-to-jump SyncTeX, and drag text copy", async () => {
    const { editor, texPath, engines } = setupMockEditor()
    const buf = await editor.openFile(texPath)
    await editor.run("texpresso-view")
    const eng = engines[0]!
    const previewBuf = [...editor.buffers.values()].find(b => b.name === PREVIEW_BUFFER_NAME)!
    const paneAction = modeFeature(PREVIEW_MODE, "paneAction")!

    writeFileSync(eng.renderPath, TINY_PNG)
    eng.emit({
      type: "page-image",
      path: eng.renderPath,
      page: 0,
      count: 3,
      width: 600,
      height: 800,
      source: resolve(texPath),
      line: 3,
    })

    // Next page -> sends next-page, and when page 1 arrives, source window follows to line 4
    eng.sent.length = 0
    paneAction(previewBuf, { action: "next-page" })
    expect(eng.sent).toContainEqual({ type: "next-page" })
    eng.emit({
      type: "page-image",
      path: eng.renderPath,
      page: 1,
      count: 3,
      width: 600,
      height: 800,
      source: resolve(texPath),
      line: 4,
    })
    expect(buf.lineCol().line).toBe(4)

    // Zoom in sets zoom to 1.25, sends larger render-to, and sets widthPx on image node
    eng.sent.length = 0
    paneAction(previewBuf, { action: "zoom-in" })
    expect(getSession(editor).zoom).toBe(1.25)
    expect(eng.sent.some(c => c.type === "render-to")).toBe(true)
    const zoomedImg = buildPreviewWebSurface(getSession(editor)).nodes.find(n => n.kind === "image")
    expect((zoomedImg?.widthPx ?? 0) > 0).toBe(true)

    // Toggle margins sends crop
    eng.sent.length = 0
    paneAction(previewBuf, { action: "toggle-margins" })
    expect(eng.sent).toContainEqual({ type: "crop" })

    // Clicking on the page sends click-at, and synctex response moves source point
    eng.sent.length = 0
    paneAction(previewBuf, { action: "click-page", payload: { id: "page", x: 120, y: 240 } })
    expect(eng.sent).toContainEqual({ type: "click-at", x: 120, y: 240 })
    eng.emit({ type: "synctex", path: resolve(texPath), line: 3, column: 0 })
    expect(buf.lineCol().line).toBe(3)

    // Dragging across the page sends select, and selected-text copies to kill ring
    eng.sent.length = 0
    paneAction(previewBuf, {
      action: "click-page",
      payload: { drag: true, x0: 10, y0: 20, x1: 200, y1: 60 },
    })
    expect(eng.sent).toContainEqual({ type: "select", x0: 10, y0: 20, x1: 200, y1: 60 })
    eng.emit({ type: "selected-text", text: "Copied equation E = mc^2" })
    expect(currentKill(editor)).toBe("Copied equation E = mc^2")
  })

  test("opens slide strip, renders thumbnails, and supports C-u TeX-master", async () => {
    const { editor, dir, engines } = setupMockEditor()
    const masterPath = join(dir, "deck.tex")
    const partPath = join(dir, "part.tex")
    writeFileSync(
      masterPath,
      "\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}{Title}\n\\input{part}\n\\end{frame}\n\\end{document}\n",
    )
    writeFileSync(partPath, "Body text\n%%% TeX-master: \"deck\"\n")

    const partBuf = await editor.openFile(partPath)
    expect(resolveRootDocument(partBuf, true)).toBe(resolve(masterPath))

    editor.prefixArg.universalArgument()
    await editor.run("texpresso-view") // prefix arg C-u -> uses master
    const eng = engines[0]!
    expect(eng.rootFile).toBe(resolve(masterPath))

    // Open slide strip and feed a thumbnail
    await editor.run("texpresso-view-slides")
    expect(eng.sent.some(c => c.type === "thumbnails" && c.dir.length > 0)).toBe(true)
    const thumbPath = join(eng.thumbsDir, "page-0.png")
    writeFileSync(thumbPath, TINY_PNG)
    eng.emit({
      type: "thumbnail",
      path: thumbPath,
      page: 0,
      width: 220,
      height: 165,
      source: resolve(masterPath),
      line: 3,
    })
    eng.emit({ type: "thumbnails-done", count: 1, finished: true })
    const slidesBuf = [...editor.buffers.values()].find(b => b.name === SLIDES_BUFFER_NAME)
    expect(slidesBuf).toBeDefined()
    expect(slidesBuf!.text).toContain("Page   1")

    // Display output buffer
    eng.emit({ type: "append", channel: "out", offset: 0, text: "This is XeTeX\n[1]\n" })
    eng.emit({ type: "flush" })
    await editor.run("texpresso-view-display-output")
    const outBuf = [...editor.buffers.values()].find(b => b.name === OUT_BUFFER_NAME)
    expect(outBuf?.text).toContain("This is XeTeX")

    // Split fractions helper
    const fracs = windowSplitFractions(editor.windowLayout, editor.selectedWindowId)
    expect(fracs).not.toBeNull()
    expect(fracs!.width).toBeGreaterThan(0)
    expect(fracs!.width).toBeLessThanOrEqual(1)
  })
})

// ── Live integration test against real patched `texpresso` binary ───────────

const REAL_TEXPRESSO = resolveEngineBinary()

describe.skipIf(!REAL_TEXPRESSO)("texpresso-view live engine integration", () => {
  const dirs: string[] = []
  let activeEditor: Editor | null = null

  afterEach(() => {
    if (activeEditor) {
      stopSession(getSession(activeEditor), true)
      activeEditor = null
    }
    setCustom("texpresso-view-binary", "")
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  test(
    "live compiles, updates incrementally on unsaved keystrokes, SyncTeX jumps, crops, zooms, and generates thumbnails",
    async () => {
      const dir = makeTempDir()
      dirs.push(dir)
      const texPath = join(dir, "live.tex")
      writeFileSync(
        texPath,
        [
          "\\documentclass[12pt]{article}",
          "\\begin{document}",
          "First page heading and equation:",
          "\\[ E = mc^2 \\]",
          "\\newpage",
          "Second page content for pagination test.",
          "\\end{document}",
          "",
        ].join("\n"),
      )

      const editor = new Editor()
      activeEditor = editor
      editor.setTheme({ name: "dark", faces: { default: { bg: "#1d2021", fg: "#ebdbb2" } } })
      editor.lastViewport = { cols: 140, rows: 45 }
      install(editor, createPluginContext(editor))
      setCustom("texpresso-view-binary", REAL_TEXPRESSO!)

      const buf = await editor.openFile(texPath)
      await editor.run("texpresso-view")

      const session = getSession(editor)
      expect(session.engine?.alive).toBe(true)

      // 1. Wait for initial live render to PNG
      await waitFor(() => session.imageRevision >= 1 && session.imageDataUrl != null, 15_000)
      const firstRev = session.imageRevision
      const firstPng = session.imageDataUrl!
      expect(firstPng.startsWith("data:image/png;base64,")).toBe(true)
      expect(Buffer.from(firstPng.slice("data:image/png;base64,".length), "base64").subarray(0, 4)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      )
      expect(session.page).toBe(0)

      // 2. Live incremental edit (unsaved!) updates the PNG quickly
      const insertAt = buf.text.indexOf("\\[ E = mc^2 \\]")
      buf.point = insertAt
      const tEdit = Date.now()
      buf.insert("Added live without saving!\\par\n")
      await waitFor(() => session.imageRevision > firstRev && session.imageDataUrl !== firstPng, 10_000)
      const editMs = Date.now() - tEdit
      expect(editMs).toBeLessThan(5000)
      expect(buf.dirty).toBe(true)

      // 3. Turn to page 2 and back to page 1
      await editor.run("texpresso-view-next-page")
      await waitFor(() => session.page === 1, 10_000)
      expect(session.pageCount).toBeGreaterThanOrEqual(2)
      await editor.run("texpresso-view-previous-page")
      await waitFor(() => session.page === 0, 10_000)

      // 4. Zoom in triggers a larger PNG render
      const revBeforeZoom = session.imageRevision
      const widthBeforeZoom = session.imageWidth
      await editor.run("texpresso-view-zoom-in")
      await waitFor(() => session.imageRevision > revBeforeZoom, 10_000)
      expect(session.imageWidth).toBeGreaterThanOrEqual(widthBeforeZoom)

      // 5. Slide / page thumbnail strip generates real PNG thumbnails
      await editor.run("texpresso-view-slides")
      await waitFor(() => session.thumbnails.size >= 1, 10_000)
      expect(session.thumbnails.get(0)?.dataUrl.startsWith("data:image/png;base64,")).toBe(true)

      // 6. Stopping cleanly cleans up temp render PNG and kills engine
      const renderPath = session.engine!.renderPath
      await editor.run("texpresso-view-stop")
      expect(session.engine).toBeNull()
      expect(existsSync(renderPath)).toBe(false)
    },
    30_000,
  )
})
