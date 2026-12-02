import { existsSync, readFileSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import {
  BufferModel,
  createPluginContext,
  defcustom,
  defineMinorMode,
  defineMode,
  deleteWindowLeaf,
  findWindowLeaf,
  getCustom,
  getMode,
  Keymap,
  killNew,
  listWindowLeaves,
  setWindowLeafBuffer,
  setWindowLeafDedicated,
  setWindowLeafPoint,
  setWindowLeafStartLine,
  splitWindowLeaf,
  type Editor,
  type PaneAction,
  type PluginContext,
  type WebNodeModel,
  type WebSurfaceModel,
  type WindowId,
  type WindowNode,
} from "@jemacs/core"
import {
  DocumentWatcher,
  resolveEngineBinary,
  TeXpressoEngine,
  type EngineClient,
  type EngineStartOptions,
  type TexProvider,
} from "./engine"
import {
  ByteChannelBuffer,
  formatStopBanner,
  formatTexError,
  parseTexLogErrors,
  StderrLocationTracker,
  type TexLogSummary,
} from "./log-parser"
import {
  computeByteDelta,
  type EngineMessage,
  type ProtocolFormat,
  type RgbFloat,
} from "./protocol"
import {
  detectTexMaster,
  firstContentLineFrom,
  isBeamerDocument,
  isTexGeneratedOutput,
  isTexinfoFile,
  isTexPath,
  resolveBeamerFrameStartLine,
  resolveInputOnLine,
  scanBeamerFrames,
  type FrameHeading,
} from "./tex-master"
import { themeToTexColors } from "./theme-colors"

export const PREVIEW_BUFFER_NAME = "*texpresso-view*"
export const SLIDES_BUFFER_NAME = "*texpresso-slides*"
export const OUT_BUFFER_NAME = "*texpresso-out*"
export const LOG_BUFFER_NAME = "*texpresso-log*"
export const STDERR_BUFFER_NAME = "*texpresso-stderr*"

export const PREVIEW_MODE = "texpresso-view-mode"
export const SLIDES_MODE = "texpresso-view-slides-mode"
export const SYNC_MINOR_MODE = "texpresso-view-sync-mode"
export const FOLLOW_CURSOR_MINOR_MODE = "texpresso-view-follow-cursor-mode"

const STOP_DELAY_MS = 1000
const ERROR_CHECK_DELAY_MS = 250
const FORWARD_SYNC_DEBOUNCE_MS = 60
const CLICK_TIMEOUT_MS = 600
const TURN_SYNC_WINDOW_MS = 2000
const MIN_ZOOM = 0.5
const MAX_ZOOM = 4.0
const ZOOM_STEP = 1.25
const DEFAULT_CELL_WIDTH_PX = 9
const DEFAULT_CELL_HEIGHT_PX = 21

/** Extended WebNodeModel carrying optional image display dimensions for GUI zoom. */
type ZoomableWebNode = WebNodeModel & {
  widthPx?: number
  heightPx?: number
}

// ── Custom options ──────────────────────────────────────────────────────────

defcustom(
  "texpresso-view-binary",
  "string",
  "",
  "Path to the patched `texpresso` (or `holtzman`) executable. Empty auto-detects ~/.local/bin/texpresso, ~/.local/bin/holtzman, or PATH.",
  "texpresso-view",
)
defcustom(
  "texpresso-view-arguments",
  "string",
  "",
  "Extra whitespace-separated arguments passed to the engine (e.g. \"-I build/\").",
  "texpresso-view",
)
defcustom(
  "texpresso-view-provider",
  "string",
  "auto",
  "TeX distribution provider for TeXpresso: \"auto\", \"texlive\", or \"tectonic\".",
  "texpresso-view",
)
defcustom(
  "texpresso-view-protocol",
  "string",
  "auto",
  "Wire protocol: \"auto\" (json for texpresso, sexp for holtzman), \"json\", or \"sexp\".",
  "texpresso-view",
)
defcustom(
  "texpresso-view-display-mode",
  "string",
  "in-editor",
  "Where to display pages: \"in-editor\" (headless PNG inside Jemacs) or \"external\" (TeXpresso's SDL window).",
  "texpresso-view",
)
defcustom(
  "texpresso-view-follow-cursor",
  "boolean",
  true,
  "When non-nil, the preview page follows cursor movement in tracked TeX buffers.",
  "texpresso-view",
)
defcustom(
  "texpresso-view-follow-edition",
  "boolean",
  true,
  "When non-nil, the preview page follows the line currently being edited.",
  "texpresso-view",
)
defcustom(
  "texpresso-view-render-scale",
  "number",
  1.5,
  "Supersampling factor for rendered PNGs (e.g. 1.5 or 2 for crisp HiDPI text).",
  "texpresso-view",
)
defcustom(
  "texpresso-view-restart-interval",
  "number",
  30,
  "Seconds within which a second engine crash will not trigger another auto-restart.",
  "texpresso-view",
)
defcustom(
  "texpresso-view-sync-theme",
  "boolean",
  true,
  "When non-nil, recolor rendered pages to match Jemacs's active theme.",
  "texpresso-view",
)

// ── Session state ───────────────────────────────────────────────────────────

type BufferSyncRecord = {
  path: string
  engine: EngineClient
  marker: symbol
}

type ThumbnailEntry = {
  page: number
  path: string
  dataUrl: string
  width: number
  height: number
  source: string | null
  line: number
}

type AttachedBuffer = {
  buffer: BufferModel
  previous: BufferModel["onTextChange"]
  wrapper: NonNullable<BufferModel["onTextChange"]>
}

export type EngineFactory = (options: EngineStartOptions) => EngineClient

export type TexpressoSession = {
  editor: Editor
  engine: EngineClient | null
  watcher: DocumentWatcher | null
  sourceBufferId: string | null
  sourceWindowId: WindowId | null
  previewBufferId: string | null
  previewWindowId: WindowId | null
  slidesBufferId: string | null
  slidesWindowId: WindowId | null
  rootFile: string | null

  // Page & image state
  page: number | null
  pageCount: number
  imageWidth: number
  imageHeight: number
  imageCssWidth: number
  imageDataUrl: string | null
  imageRevision: number
  pageSource: { file: string; line: number } | null
  lastRenderRequest: { width: number; height: number } | null

  // View controls
  zoom: number
  marginsHidden: boolean
  inverted: boolean
  displayMode: "in-editor" | "external"
  lastThemeKey: string | null

  // Turn & SyncTeX state
  pendingTurn: { targetPage: number; at: number } | null
  pendingClickTimer: ReturnType<typeof setTimeout> | null
  lastForwardSync: { file: string; line: number } | null
  forwardSyncTimer: ReturnType<typeof setTimeout> | null
  suppressCursorFollowOnce: boolean

  // Log, output, and error state
  outChannel: ByteChannelBuffer
  logChannel: ByteChannelBuffer
  stderrTracker: StderrLocationTracker
  stderrText: string
  lastLogSummary: TexLogSummary | null
  stopSince: number | null
  stopBanner: string | null
  errorCount: number
  firstErrorText: string | null
  errorCheckTimer: ReturnType<typeof setTimeout> | null
  outputFlushTimer: ReturnType<typeof setTimeout> | null

  // Thumbnails / slide strip
  thumbnails: Map<number, ThumbnailEntry>
  thumbnailsFinished: boolean
  thumbnailsActive: boolean
  thumbsTimer: ReturnType<typeof setTimeout> | null

  // Buffer sync tracking
  syncedBuffers: WeakMap<BufferModel, BufferSyncRecord>
  attachedBuffers: Map<string, AttachedBuffer>

  // Auto-restart guard
  lastRestartAt: number | null
  restartTimer: ReturnType<typeof setTimeout> | null
  engineFactory: EngineFactory
}

const sessions = new WeakMap<Editor, TexpressoSession>()
const PREVIEW_LOCAL_EDITOR = "texpresso-view-editor"

export function getSession(editor: Editor): TexpressoSession {
  let session = sessions.get(editor)
  if (!session) {
    session = {
      editor,
      engine: null,
      watcher: null,
      sourceBufferId: null,
      sourceWindowId: null,
      previewBufferId: null,
      previewWindowId: null,
      slidesBufferId: null,
      slidesWindowId: null,
      rootFile: null,
      page: null,
      pageCount: 0,
      imageWidth: 0,
      imageHeight: 0,
      imageCssWidth: 0,
      imageDataUrl: null,
      imageRevision: 0,
      pageSource: null,
      lastRenderRequest: null,
      zoom: 1.0,
      marginsHidden: false,
      inverted: false,
      displayMode: "in-editor",
      lastThemeKey: null,
      pendingTurn: null,
      pendingClickTimer: null,
      lastForwardSync: null,
      forwardSyncTimer: null,
      suppressCursorFollowOnce: false,
      outChannel: new ByteChannelBuffer(),
      logChannel: new ByteChannelBuffer(),
      stderrTracker: new StderrLocationTracker(),
      stderrText: "",
      lastLogSummary: null,
      stopSince: null,
      stopBanner: null,
      errorCount: 0,
      firstErrorText: null,
      errorCheckTimer: null,
      outputFlushTimer: null,
      thumbnails: new Map(),
      thumbnailsFinished: false,
      thumbnailsActive: false,
      thumbsTimer: null,
      syncedBuffers: new WeakMap(),
      attachedBuffers: new Map(),
      lastRestartAt: null,
      restartTimer: null,
      engineFactory: options => new TeXpressoEngine(options),
    }
    sessions.set(editor, session)
  }
  return session
}

/** Test seam: replace the engine constructor for unit testing. */
export function setEngineFactory(editor: Editor, factory: EngineFactory): void {
  getSession(editor).engineFactory = factory
}

// ── Window geometry helpers ─────────────────────────────────────────────────

export function windowSplitFractions(
  node: WindowNode,
  targetWindowId: WindowId,
  widthFrac = 1,
  heightFrac = 1,
): { width: number; height: number } | null {
  if (node.kind === "leaf") {
    return node.id === targetWindowId ? { width: widthFrac, height: heightFrac } : null
  }
  const ratio = node.firstRatio ?? 0.5
  if (node.direction === "horizontal") {
    return (
      windowSplitFractions(node.first, targetWindowId, widthFrac * ratio, heightFrac) ??
      windowSplitFractions(node.second, targetWindowId, widthFrac * (1 - ratio), heightFrac)
    )
  }
  return (
    windowSplitFractions(node.first, targetWindowId, widthFrac, heightFrac * ratio) ??
    windowSplitFractions(node.second, targetWindowId, widthFrac, heightFrac * (1 - ratio))
  )
}

export function computeRenderBox(
  editor: Editor,
  windowId: WindowId | null,
  zoom: number,
  renderScale: number,
): { pixelWidth: number; pixelHeight: number; cssWidth: number } {
  const viewport = editor.lastViewport ?? { cols: 120, rows: 38 }
  const totalCols = viewport.cols ?? 120
  const totalRows = Math.max(12, viewport.rows - 4)
  const fracs = windowId ? windowSplitFractions(editor.windowLayout, windowId) : null
  const wFrac = fracs?.width ?? 0.5
  const hFrac = fracs?.height ?? 1.0

  const paneCssW = Math.max(300, Math.round(totalCols * DEFAULT_CELL_WIDTH_PX * wFrac - 24))
  const paneCssH = Math.max(360, Math.round(totalRows * DEFAULT_CELL_HEIGHT_PX * hFrac - 48))

  const scale = Math.max(1.0, Math.min(2.5, Number.isFinite(renderScale) ? renderScale : 1.5))
  const cssWidth = Math.round(paneCssW * zoom)
  const pixelWidth = Math.min(2600, Math.max(240, Math.round(paneCssW * zoom * scale)))
  const pixelHeight = Math.min(3400, Math.max(300, Math.round(paneCssH * zoom * scale)))
  return { pixelWidth, pixelHeight, cssWidth }
}

function findWindowByBufferId(editor: Editor, bufferId: string | null): WindowId | null {
  if (!bufferId) return null
  const leaf = listWindowLeaves(editor.windowLayout).find(l => l.bufferId === bufferId)
  return leaf?.id ?? null
}

function getPreviewBuffer(session: TexpressoSession): BufferModel | null {
  if (!session.previewBufferId) return null
  return session.editor.buffers.get(session.previewBufferId) ?? null
}

function getSourceBuffer(session: TexpressoSession): BufferModel | null {
  if (!session.sourceBufferId) return null
  return session.editor.buffers.get(session.sourceBufferId) ?? null
}

function getSourceWindowId(session: TexpressoSession): WindowId | null {
  const { editor } = session
  if (session.sourceWindowId && findWindowLeaf(editor.windowLayout, session.sourceWindowId)) {
    return session.sourceWindowId
  }
  const byBuf = findWindowByBufferId(editor, session.sourceBufferId)
  if (byBuf) return byBuf
  const previewWin = findWindowByBufferId(editor, session.previewBufferId)
  const slidesWin = findWindowByBufferId(editor, session.slidesBufferId)
  const other = listWindowLeaves(editor.windowLayout).find(
    l => l.id !== previewWin && l.id !== slidesWin && !l.dedicated,
  )
  return other?.id ?? null
}

// ── Buffer tracking & VFS sync ──────────────────────────────────────────────

export function isTrackedTexBuffer(buffer: BufferModel): boolean {
  if (!buffer.path) return false
  if (buffer.minorModes.has(SYNC_MINOR_MODE)) return true
  if (
    buffer.mode === "latex-mode" ||
    buffer.mode === "tex-mode" ||
    buffer.mode === "plain-tex-mode" ||
    buffer.mode === "texinfo-mode"
  ) {
    return true
  }
  return isTexPath(buffer.path)
}

function sendBufferOpen(session: TexpressoSession, buffer: BufferModel, textOverride?: string): void {
  const engine = session.engine
  if (!engine?.alive || !buffer.path) return
  const fullPath = resolve(buffer.path)
  engine.send({ type: "open", path: fullPath, content: textOverride ?? buffer.text })
  session.syncedBuffers.set(buffer, { path: fullPath, engine, marker: engine.marker })
}

function attachBuffer(session: TexpressoSession, buffer: BufferModel): void {
  if (session.attachedBuffers.has(buffer.id) || !isTrackedTexBuffer(buffer)) return
  const previous = buffer.onTextChange
  const wrapper: NonNullable<BufferModel["onTextChange"]> = ev => {
    try {
      handleBufferTextChange(session, buffer, ev)
    } finally {
      previous?.(ev)
    }
  }
  buffer.onTextChange = wrapper
  session.attachedBuffers.set(buffer.id, { buffer, previous, wrapper })
}

function detachAllBuffers(session: TexpressoSession): void {
  for (const entry of session.attachedBuffers.values()) {
    if (entry.buffer.onTextChange === entry.wrapper) {
      entry.buffer.onTextChange = entry.previous
    }
  }
  session.attachedBuffers.clear()
}

function attachOpenTexBuffers(session: TexpressoSession): void {
  for (const buffer of session.editor.buffers.values()) {
    if (isTrackedTexBuffer(buffer)) {
      attachBuffer(session, buffer)
    }
  }
}

function handleBufferTextChange(
  session: TexpressoSession,
  buffer: BufferModel,
  ev: { start: number; end: number; text: string },
): void {
  const engine = session.engine
  if (!engine?.alive || !buffer.path || !isTrackedTexBuffer(buffer)) return

  const fullPath = resolve(buffer.path)
  const record = session.syncedBuffers.get(buffer)
  const sameSync =
    record != null &&
    record.path === fullPath &&
    record.engine === engine &&
    record.marker === engine.marker

  // `onTextChange` fires right BEFORE `buffer._text` mutates, so `buffer.text`
  // is still the pre-edit content.
  const isFullReplace = ev.start === 0 && ev.end === buffer.text.length

  if (sameSync && !isFullReplace) {
    const delta = computeByteDelta(buffer.text, ev.start, ev.end, ev.text)
    engine.send({
      type: "change",
      path: fullPath,
      offset: delta.offset,
      removeLength: delta.removeLength,
      data: delta.data,
    })
  } else {
    if (record && record.engine === engine && record.path !== fullPath) {
      engine.send({ type: "close", path: record.path })
    }
    const nextText = buffer.text.slice(0, ev.start) + ev.text + buffer.text.slice(ev.end)
    sendBufferOpen(session, buffer, nextText)
  }

  if (getCustom<boolean>("texpresso-view-follow-edition")) {
    const line = buffer.lineAt(ev.start) + 1
    engine.send({ type: "synctex-forward", path: fullPath, line })
    session.lastForwardSync = { file: fullPath, line }
  }
}

// ── Theme & render-to synchronization ───────────────────────────────────────

function sendThemeIfChanged(session: TexpressoSession, force = false): void {
  const engine = session.engine
  if (!engine?.alive) return
  if (getCustom<boolean>("texpresso-view-sync-theme") === false) return
  const colors = themeToTexColors(session.editor.theme)
  if (!colors) return
  const key = `${colors.bg.join(",")}|${colors.fg.join(",")}`
  if (!force && key === session.lastThemeKey) return
  session.lastThemeKey = key
  engine.send({ type: "theme", bg: colors.bg as RgbFloat, fg: colors.fg as RgbFloat })
}

function sendRenderSize(session: TexpressoSession, force = false): void {
  const engine = session.engine
  if (!engine?.alive || session.displayMode !== "in-editor") return
  const previewWin = findWindowByBufferId(session.editor, session.previewBufferId)
  if (!previewWin) {
    if (session.lastRenderRequest != null) {
      session.lastRenderRequest = null
      engine.send({ type: "render-to", path: "", width: 0, height: 0 })
    }
    return
  }
  session.previewWindowId = previewWin
  const scale = getCustom<number>("texpresso-view-render-scale") ?? 1.5
  const box = computeRenderBox(session.editor, previewWin, session.zoom, scale)
  session.imageCssWidth = box.cssWidth
  if (
    !force &&
    session.lastRenderRequest &&
    session.lastRenderRequest.width === box.pixelWidth &&
    session.lastRenderRequest.height === box.pixelHeight
  ) {
    return
  }
  session.lastRenderRequest = { width: box.pixelWidth, height: box.pixelHeight }
  engine.send({
    type: "render-to",
    path: engine.renderPath,
    width: box.pixelWidth,
    height: box.pixelHeight,
  })
}

// ── Engine message handling ─────────────────────────────────────────────────

function handleEngineMessage(session: TexpressoSession, msg: EngineMessage): void {
  switch (msg.type) {
    case "page-image":
      handlePageImage(session, msg)
      break
    case "synctex":
      handleSynctexJump(session, msg.path, msg.line)
      break
    case "selected-text":
      handleSelectedText(session, msg.text)
      break
    case "append":
      if (msg.channel === "out") {
        session.outChannel.append(msg.offset, msg.text)
        scheduleOutputFlush(session)
      } else {
        session.logChannel.append(msg.offset, msg.text)
        scheduleErrorCheck(session, ERROR_CHECK_DELAY_MS)
        scheduleThumbnailsRefresh(session)
      }
      break
    case "truncate":
      if (msg.channel === "out") {
        session.outChannel.truncate(msg.offset)
        scheduleOutputFlush(session)
      } else {
        session.logChannel.truncate(msg.offset)
        scheduleErrorCheck(session, ERROR_CHECK_DELAY_MS)
        scheduleThumbnailsRefresh(session)
      }
      break
    case "flush":
      flushOutputBuffers(session)
      break
    case "thumbnail":
      handleThumbnailMessage(session, msg)
      break
    case "thumbnails-done":
      session.thumbnailsFinished = msg.finished
      refreshSlidesBuffer(session)
      break
    case "reset-sync":
      session.syncedBuffers = new WeakMap()
      break
    case "input-file":
    case "lookup-file":
    case "unknown":
      break
  }
}

function readPngDataUrl(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null
    const bytes = readFileSync(filePath)
    if (bytes.length === 0) return null
    return `data:image/png;base64,${bytes.toString("base64")}`
  } catch {
    return null
  }
}

function handlePageImage(
  session: TexpressoSession,
  msg: Extract<EngineMessage, { type: "page-image" }>,
): void {
  const source = msg.source && !isTexGeneratedOutput(msg.source) ? msg.source : null
  const pageChanged = msg.page !== session.page
  if (pageChanged) {
    session.pageSource = null
  }
  if (source) {
    session.pageSource = { file: source, line: msg.line }
  }
  session.page = msg.page
  session.pageCount = Math.max(session.pageCount, msg.count, msg.page + 1)
  if (msg.count > 0) session.pageCount = msg.count

  const dataUrl = readPngDataUrl(msg.path)
  if (dataUrl) {
    session.imageDataUrl = dataUrl
    session.imageWidth = msg.width
    session.imageHeight = msg.height
    session.imageRevision++
  }

  // If this page arrived in response to a page turn in the preview window,
  // follow it in the source window.
  const turn = session.pendingTurn
  if (turn && msg.page === turn.targetPage) {
    session.pendingTurn = null
    if (source && Date.now() - turn.at < TURN_SYNC_WINDOW_MS) {
      void jumpSourceWindow(session, source, msg.line, true)
    }
  }

  refreshPreviewBuffer(session)
  if (session.slidesBufferId) refreshSlidesBuffer(session)
}

function handleThumbnailMessage(
  session: TexpressoSession,
  msg: Extract<EngineMessage, { type: "thumbnail" }>,
): void {
  const dataUrl = readPngDataUrl(msg.path)
  if (!dataUrl) return
  session.thumbnails.set(msg.page, {
    page: msg.page,
    path: msg.path,
    dataUrl,
    width: msg.width,
    height: msg.height,
    source: msg.source && !isTexGeneratedOutput(msg.source) ? msg.source : null,
    line: msg.line,
  })
  refreshSlidesBuffer(session)
}

function handleSelectedText(session: TexpressoSession, rawText: string): void {
  const text = rawText.trim()
  if (!text) {
    session.editor.message("texpresso-view: no text in selection")
    return
  }
  killNew(session.editor, text)
  const preview = text.replace(/\s+/g, " ")
  const clipped = preview.length > 70 ? `${preview.slice(0, 69)}…` : preview
  session.editor.message(`Copied from page: ${clipped}`)
}

function handleSynctexJump(session: TexpressoSession, filePath: string, line: number): void {
  if (session.pendingClickTimer) {
    clearTimeout(session.pendingClickTimer)
    session.pendingClickTimer = null
  }
  if (isTexGeneratedOutput(filePath)) {
    if (session.pageSource) {
      void jumpSourceWindow(session, session.pageSource.file, session.pageSource.line, false)
    } else {
      session.editor.message(
        `texpresso-view: that text comes from ${basename(filePath)}, which TeX generates during compilation`,
      )
    }
    return
  }
  if (!existsSync(filePath)) {
    session.editor.message(`texpresso-view: source file not found: ${filePath}`)
    return
  }
  void jumpSourceWindow(session, filePath, line, false)
}

async function jumpSourceWindow(
  session: TexpressoSession,
  filePath: string,
  lineOneBased: number,
  alignTop: boolean,
): Promise<void> {
  const { editor } = session
  const fullPath = resolve(filePath)
  if (!existsSync(fullPath)) return

  const existing = [...editor.buffers.values()].find(b => b.path && resolve(b.path) === fullPath)
  const buf = existing ?? await editor.openFile(fullPath, { select: false })
  attachBuffer(session, buf)

  const targetLine = resolveBeamerFrameStartLine(buf.text, Math.max(1, lineOneBased))
  const [lineStart] = buf.lineBounds(Math.max(0, targetLine - 1))
  buf.point = lineStart

  const srcWin = getSourceWindowId(session)
  if (srcWin && findWindowLeaf(editor.windowLayout, srcWin)) {
    session.sourceWindowId = srcWin
    const keepSelected = editor.selectedWindowId
    editor.mutateWindowLayout(layout => {
      let next = setWindowLeafBuffer(layout, srcWin, buf.id, lineStart)
      next = setWindowLeafPoint(next, srcWin, lineStart)
      if (alignTop) {
        next = setWindowLeafStartLine(next, srcWin, Math.max(0, targetLine - 1))
      } else {
        next = setWindowLeafStartLine(next, srcWin, Math.max(0, targetLine - 6))
      }
      return next
    })
    if (findWindowLeaf(editor.windowLayout, keepSelected)) {
      editor.selectWindow(keepSelected)
    }
    await editor.changed("texpresso-view-synctex")
  } else {
    editor.switchToBuffer(buf.id)
    editor.setSelectedWindowPoint(lineStart)
    await editor.changed("texpresso-view-synctex")
  }
}

// ── Errors & output buffers ─────────────────────────────────────────────────

function scheduleErrorCheck(session: TexpressoSession, delayMs: number): void {
  if (session.errorCheckTimer) return
  session.errorCheckTimer = setTimeout(() => {
    session.errorCheckTimer = null
    evaluateLogErrors(session)
  }, delayMs)
  session.errorCheckTimer.unref?.()
}

function evaluateLogErrors(session: TexpressoSession): void {
  if (!session.logChannel.known) return
  const summary = parseTexLogErrors(session.logChannel.text)
  session.lastLogSummary = summary
  session.errorCount = summary.errors.length
  session.firstErrorText =
    summary.errors.length > 0
      ? formatTexError(summary.errors[0]!, session.stderrTracker.locations)
      : null

  let changed = false
  if (!summary.stop) {
    session.stopSince = null
    if (session.stopBanner !== null) {
      session.stopBanner = null
      changed = true
    }
  } else if (session.stopSince == null) {
    session.stopSince = Date.now()
    scheduleErrorCheck(session, STOP_DELAY_MS)
  } else {
    const elapsed = Date.now() - session.stopSince
    if (elapsed < STOP_DELAY_MS) {
      scheduleErrorCheck(session, STOP_DELAY_MS - elapsed)
    } else {
      const nextBanner = formatStopBanner(summary, session.stderrTracker.locations)
      if (nextBanner !== session.stopBanner) {
        session.stopBanner = nextBanner
        changed = true
      }
    }
  }

  if (changed || session.previewBufferId) {
    refreshPreviewBuffer(session)
  }
}

function scheduleOutputFlush(session: TexpressoSession): void {
  if (session.outputFlushTimer) return
  session.outputFlushTimer = setTimeout(() => {
    session.outputFlushTimer = null
    flushOutputBuffers(session)
  }, 250)
  session.outputFlushTimer.unref?.()
}

function flushOutputBuffers(session: TexpressoSession): void {
  if (session.outputFlushTimer) {
    clearTimeout(session.outputFlushTimer)
    session.outputFlushTimer = null
  }
  const { editor } = session
  const outBuf = [...editor.buffers.values()].find(b => b.name === OUT_BUFFER_NAME)
  if (outBuf) {
    outBuf.setText(session.outChannel.text, false, false)
    outBuf.point = outBuf.text.length
  }
  const logBuf = [...editor.buffers.values()].find(b => b.name === LOG_BUFFER_NAME)
  if (logBuf) {
    logBuf.setText(session.logChannel.text, false, false)
    logBuf.point = logBuf.text.length
  }
  if (outBuf || logBuf) {
    void editor.changed("texpresso-view-output")
  }
}

function appendStderr(session: TexpressoSession, chunk: string): void {
  session.stderrTracker.feed(chunk)
  session.stderrText += chunk
  if (session.stderrText.length > 49152) {
    session.stderrText = session.stderrText.slice(session.stderrText.length - 32768)
  }
  const buf = [...session.editor.buffers.values()].find(b => b.name === STDERR_BUFFER_NAME)
  if (buf) {
    buf.setText(session.stderrText, false, false)
    buf.point = buf.text.length
  }
}

// ── Preview buffer text & webSurface ────────────────────────────────────────

export function formatPreviewText(session: TexpressoSession): string {
  const lines: string[] = []
  const docName = session.rootFile ? basename(session.rootFile) : "(no document)"
  const status = session.engine?.alive ? "live" : "stopped"
  const pageStr =
    session.page != null
      ? `Page ${session.page + 1}/${Math.max(1, session.pageCount)}`
      : "Typesetting..."
  const zoomStr = `${Math.round(session.zoom * 100)}%`
  const marginStr = session.marginsHidden ? "margins:hidden" : "margins:shown"

  lines.push(`TeXpresso View — ${docName} [${status}]`)
  lines.push(`${pageStr} | ${zoomStr} | ${marginStr}`)
  if (session.pageSource) {
    lines.push(`Source: ${basename(session.pageSource.file)}:${session.pageSource.line}`)
  }
  if (session.stopBanner) {
    lines.push("")
    lines.push(`ERROR: ${session.stopBanner}`)
  } else if (session.errorCount > 0) {
    lines.push("")
    lines.push(
      `Errors (${session.errorCount}): ${session.firstErrorText ?? "see *texpresso-out*"}`,
    )
  }
  lines.push("")
  if (session.displayMode === "external") {
    lines.push("Live preview open in TeXpresso's SDL window.")
  } else if (session.imageDataUrl) {
    lines.push(`PNG ready (${session.imageWidth}×${session.imageHeight}px, rev #${session.imageRevision}).`)
    lines.push("Use `jemacs --gui` to view the rendered page.")
  } else {
    lines.push("Waiting for TeXpresso to render page 1...")
  }
  lines.push("")
  lines.push("Keys:")
  lines.push("  n / SPC / Down   Next page")
  lines.push("  p / DEL / Up     Previous page")
  lines.push("  + / - / 0        Zoom in / out / 100%")
  lines.push("  m / i            Toggle margins / invert")
  lines.push("  RET / s          Jump to source / slides")
  lines.push("  r / o / g / q    Rerun / out / refresh / quit")
  return `${lines.join("\n")}\n`
}

export function buildPreviewWebSurface(session: TexpressoSession): WebSurfaceModel {
  const nodes: ZoomableWebNode[] = []
  const docName = session.rootFile ? basename(session.rootFile) : "TeXpresso"
  const pageLabel =
    session.page != null
      ? `${session.page + 1}/${Math.max(1, session.pageCount)}`
      : "…"

  const toolbarChildren: ZoomableWebNode[] = [
    {
      kind: "badge",
      text: pageLabel,
      face: session.engine?.alive ? "success" : "shadow",
      title: `${docName} — Page ${pageLabel}`,
    },
    { kind: "badge", id: "prev", text: "◀", action: "prev-page", title: "Previous page (p)" },
    { kind: "badge", id: "next", text: "▶", action: "next-page", title: "Next page (n)" },
    { kind: "badge", id: "zoom-out", text: "−", action: "zoom-out", title: "Zoom out (-)" },
    {
      kind: "badge",
      id: "zoom-reset",
      text: `${Math.round(session.zoom * 100)}%`,
      action: "zoom-reset",
      title: "Reset zoom (0)",
    },
    { kind: "badge", id: "zoom-in", text: "+", action: "zoom-in", title: "Zoom in (+)" },
    {
      kind: "badge",
      id: "margins",
      text: session.marginsHidden ? "Uncrop" : "Crop",
      selected: session.marginsHidden,
      action: "toggle-margins",
      title: "Hide/show white margins (m)",
    },
    { kind: "badge", id: "sync", text: "Sync", action: "sync-from-source", title: "Sync page to source cursor" },
    { kind: "badge", id: "slides", text: "Slides", action: "open-slides", title: "Toggle slide/page strip (s)" },
    { kind: "badge", id: "rerun", text: "Rerun", action: "rerun", title: "Force rerun for TOC/refs (r)" },
  ]

  if (session.errorCount > 0) {
    toolbarChildren.push({
      kind: "badge",
      id: "errors",
      text: `${session.errorCount} err`,
      face: "warning",
      action: "open-output",
      title: session.firstErrorText ?? "Open TeX output",
    })
  }

  toolbarChildren.push({
    kind: "badge",
    id: "quit",
    text: "×",
    face: "shadow",
    action: "quit",
    title: "Close TeXpresso View (q)",
  })

  nodes.push({ kind: "row", id: "toolbar", children: toolbarChildren })

  if (session.stopBanner) {
    nodes.push({
      kind: "text",
      id: "stop-banner",
      face: "error",
      text: session.stopBanner,
      action: "open-output",
      title: "Click to view *texpresso-out*",
    })
  }

  if (session.displayMode === "external") {
    nodes.push({
      kind: "text",
      face: "shadow",
      text: `Live preview is open in TeXpresso's external window (${docName}).`,
    })
  } else if (session.imageDataUrl) {
    const imgNode: ZoomableWebNode = {
      kind: "image",
      id: `page-${session.page ?? 0}-${session.imageRevision}`,
      src: session.imageDataUrl,
      text: `${docName} — page ${(session.page ?? 0) + 1}`,
      action: "click-page",
      title: "Click on the page to jump to its source line (SyncTeX)",
    }
    if (session.zoom > 1.01 && session.imageCssWidth > 0) {
      imgNode.widthPx = session.imageCssWidth
    }
    nodes.push(imgNode)
  } else {
    nodes.push({
      kind: "text",
      face: "shadow",
      text: session.engine?.alive
        ? `Typesetting ${docName}…`
        : "TeXpresso is not running. Run M-x texpresso-view in a .tex buffer.",
    })
  }

  return { kind: "web", nodes }
}

function refreshPreviewBuffer(session: TexpressoSession): void {
  const buf = getPreviewBuffer(session)
  if (!buf) return
  buf.setText(formatPreviewText(session), false, false)
  buf.readOnly = true
  buf.dirty = false
  void session.editor.changed("texpresso-view-refresh")
}

// ── Slide / thumbnail strip ─────────────────────────────────────────────────

function scheduleThumbnailsRefresh(session: TexpressoSession): void {
  if (!session.thumbnailsActive) return
  if (session.thumbsTimer) clearTimeout(session.thumbsTimer)
  session.thumbsTimer = setTimeout(() => {
    session.thumbsTimer = null
    requestThumbnails(session)
  }, 500)
  session.thumbsTimer.unref?.()
}

function requestThumbnails(session: TexpressoSession): void {
  const engine = session.engine
  if (!engine?.alive || !session.thumbnailsActive) return
  if (engine instanceof TeXpressoEngine) {
    engine.ensureThumbsDir()
  }
  engine.send({
    type: "thumbnails",
    dir: engine.thumbsDir,
    width: 220,
    height: 165,
  })
}

function stopThumbnails(session: TexpressoSession): void {
  session.thumbnailsActive = false
  if (session.thumbsTimer) {
    clearTimeout(session.thumbsTimer)
    session.thumbsTimer = null
  }
  if (session.engine?.alive) {
    session.engine.send({ type: "thumbnails", dir: "", width: 0, height: 0 })
  }
}

function slideHeadings(session: TexpressoSession): FrameHeading[] {
  const src = getSourceBuffer(session)
  if (!src || !isBeamerDocument(src.text)) return []
  return scanBeamerFrames(src.text)
}

function buildSlidesWebSurface(session: TexpressoSession): WebSurfaceModel {
  const headings = slideHeadings(session)
  const nodes: WebNodeModel[] = [
    {
      kind: "row",
      children: [
        { kind: "badge", text: "Slides", face: "title" },
        {
          kind: "badge",
          text: session.thumbnailsFinished
            ? `${session.thumbnails.size} pages`
            : `${session.thumbnails.size}…`,
          face: "shadow",
        },
        { kind: "badge", text: "Refresh", action: "refresh-slides" },
        { kind: "badge", text: "×", face: "shadow", action: "close-slides" },
      ],
    },
  ]

  const pages = [...session.thumbnails.values()].sort((a, b) => a.page - b.page)
  if (pages.length === 0) {
    nodes.push({
      kind: "text",
      face: "shadow",
      text: "Generating page thumbnails…",
    })
  } else {
    for (const entry of pages) {
      const heading = headings[entry.page]
      const label = heading
        ? `${entry.page + 1}. ${heading.title}`
        : `Page ${entry.page + 1}${entry.source ? ` (${basename(entry.source)}:${entry.line})` : ""}`
      nodes.push({
        kind: "column",
        id: `slide-${entry.page}`,
        selected: session.page === entry.page,
        action: "goto-slide",
        title: `Jump to ${label}`,
        children: [
          { kind: "text", face: session.page === entry.page ? "title" : "shadow", text: label },
          { kind: "image", src: entry.dataUrl, text: label },
        ],
      })
    }
  }
  return { kind: "web", nodes }
}

function formatSlidesText(session: TexpressoSession): string {
  const headings = slideHeadings(session)
  const pages = [...session.thumbnails.values()].sort((a, b) => a.page - b.page)
  const lines = ["TeXpresso Slides (RET to jump, g to refresh, q to close)", ""]
  if (pages.length === 0) {
    lines.push("Generating thumbnails...")
  } else {
    for (const entry of pages) {
      const marker = session.page === entry.page ? ">" : " "
      const heading = headings[entry.page]
      const label = heading
        ? heading.title
        : entry.source
          ? `${basename(entry.source)}:${entry.line}`
          : ""
      lines.push(`${marker} Page ${String(entry.page + 1).padStart(3, " ")}  ${label}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function refreshSlidesBuffer(session: TexpressoSession): void {
  if (!session.slidesBufferId) return
  const buf = session.editor.buffers.get(session.slidesBufferId)
  if (!buf) return
  buf.setText(formatSlidesText(session), false, false)
  buf.readOnly = true
  buf.dirty = false
  void session.editor.changed("texpresso-view-slides")
}

// ── Navigation & interactive actions ────────────────────────────────────────

export function turnPage(session: TexpressoSession, step: 1 | -1): void {
  const engine = session.engine
  if (!engine?.alive) {
    session.editor.message("texpresso-view: not running")
    return
  }
  const now = Date.now()
  const basePage =
    session.pendingTurn && now - session.pendingTurn.at < TURN_SYNC_WINDOW_MS
      ? session.pendingTurn.targetPage
      : session.page
  if (basePage != null) {
    const nextTarget = Math.max(
      0,
      session.pageCount > 0 ? Math.min(session.pageCount - 1, basePage + step) : basePage + step,
    )
    session.pendingTurn = { targetPage: nextTarget, at: now }
  }
  session.suppressCursorFollowOnce = true
  engine.send({ type: step > 0 ? "next-page" : "previous-page" })
}

export function setZoom(session: TexpressoSession, nextZoom: number): void {
  if (!session.engine?.alive) {
    session.editor.message("texpresso-view: not running")
    return
  }
  session.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextZoom * 100) / 100))
  sendRenderSize(session, true)
  refreshPreviewBuffer(session)
  session.editor.message(`TeXpresso page at ${Math.round(session.zoom * 100)}%`)
}

export function toggleMargins(session: TexpressoSession): void {
  if (!session.engine?.alive) {
    session.editor.message("texpresso-view: not running")
    return
  }
  session.marginsHidden = !session.marginsHidden
  session.engine.send({ type: "crop" })
  refreshPreviewBuffer(session)
  session.editor.message(`TeXpresso margins ${session.marginsHidden ? "hidden" : "shown"}`)
}

export function toggleInvert(session: TexpressoSession): void {
  if (!session.engine?.alive) {
    session.editor.message("texpresso-view: not running")
    return
  }
  session.inverted = !session.inverted
  session.engine.send({ type: "invert" })
  session.editor.message(`TeXpresso colors ${session.inverted ? "inverted" : "normal"}`)
}

export function forwardSyncFromBuffer(session: TexpressoSession, buffer: BufferModel, explicit = false): void {
  const engine = session.engine
  if (!engine?.alive || !buffer.path || !isTrackedTexBuffer(buffer)) return

  const fullPath = resolve(buffer.path)
  const lineIdx = buffer.lineAt(buffer.point)
  const [lineStart, lineEnd] = buffer.lineBounds(lineIdx)
  const lineText = buffer.text.slice(lineStart, lineEnd)
  const included = resolveInputOnLine(fullPath, lineText)

  const targetFile = included ?? fullPath
  const targetLine = included ? 1 : firstContentLineFrom(buffer.text, lineIdx)

  if (
    !explicit &&
    session.lastForwardSync &&
    session.lastForwardSync.file === targetFile &&
    session.lastForwardSync.line === targetLine
  ) {
    return
  }
  session.lastForwardSync = { file: targetFile, line: targetLine }
  engine.send({ type: "synctex-forward", path: targetFile, line: targetLine })
}

function handlePageClick(session: TexpressoSession, payload?: PaneAction["payload"]): void {
  const engine = session.engine
  if (!engine?.alive) return
  if (
    payload?.drag === true &&
    typeof payload.x0 === "number" &&
    typeof payload.y0 === "number" &&
    typeof payload.x1 === "number" &&
    typeof payload.y1 === "number"
  ) {
    session.suppressCursorFollowOnce = true
    engine.send({
      type: "select",
      x0: payload.x0,
      y0: payload.y0,
      x1: payload.x1,
      y1: payload.y1,
    })
    return
  }
  const x = payload?.x
  const y = payload?.y
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    if (session.pendingClickTimer) clearTimeout(session.pendingClickTimer)
    session.pendingClickTimer = setTimeout(() => {
      session.pendingClickTimer = null
      session.editor.message("texpresso-view: no source line at clicked position")
    }, CLICK_TIMEOUT_MS)
    session.pendingClickTimer.unref?.()
    session.suppressCursorFollowOnce = true
    engine.send({ type: "click-at", x, y })
    return
  }
  // Fallback when host doesn't report pixel coordinates: jump to page start.
  if (session.pageSource) {
    void jumpSourceWindow(session, session.pageSource.file, session.pageSource.line, false)
  } else {
    session.editor.message("texpresso-view: page source line not yet known")
  }
}

function gotoSlidePage(session: TexpressoSession, pageIndex: number): void {
  const entry = session.thumbnails.get(pageIndex)
  if (entry?.source && session.engine?.alive) {
    session.suppressCursorFollowOnce = true
    session.engine.send({ type: "synctex-forward", path: entry.source, line: entry.line })
    void jumpSourceWindow(session, entry.source, entry.line, true)
    return
  }
  if (session.page != null && session.engine?.alive) {
    const diff = pageIndex - session.page
    const step: 1 | -1 = diff > 0 ? 1 : -1
    for (let i = 0; i < Math.abs(diff); i++) {
      session.engine.send({ type: step > 0 ? "next-page" : "previous-page" })
    }
  }
}

// ── Start / stop / auto-restart lifecycle ───────────────────────────────────

export function resolveRootDocument(buffer: BufferModel, useMaster: boolean): string {
  if (!buffer.path) {
    throw new Error("texpresso-view: current buffer is not visiting a file")
  }
  const fullPath = resolve(buffer.path)
  if (!useMaster) return fullPath

  const master = detectTexMaster(fullPath, buffer.text)
  if (master === "self") return fullPath
  if (!master) {
    throw new Error(
      "texpresso-view: no TeX-master or `% !TEX root` directive found in this buffer",
    )
  }
  if (!existsSync(master)) {
    throw new Error(`texpresso-view: master file does not exist: ${master}`)
  }
  return master
}

function parseExtraArgs(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  return raw.trim().split(/\s+/)
}

function clearTimers(session: TexpressoSession): void {
  for (const key of [
    "pendingClickTimer",
    "forwardSyncTimer",
    "errorCheckTimer",
    "outputFlushTimer",
    "thumbsTimer",
    "restartTimer",
  ] as const) {
    const t = session[key]
    if (t) {
      clearTimeout(t)
      session[key] = null
    }
  }
}

export function stopSession(session: TexpressoSession, quiet = false): void {
  const { editor } = session
  clearTimers(session)
  stopThumbnails(session)

  session.watcher?.close()
  session.watcher = null

  if (session.engine) {
    session.engine.stop()
    session.engine = null
  }

  detachAllBuffers(session)
  session.syncedBuffers = new WeakMap()

  // Close preview and slides windows if other windows remain.
  for (const bufId of [session.slidesBufferId, session.previewBufferId]) {
    const winId = findWindowByBufferId(editor, bufId)
    if (winId && listWindowLeaves(editor.windowLayout).length > 1) {
      editor.mutateWindowLayout(layout => deleteWindowLeaf(layout, winId) ?? layout)
    }
  }

  if (session.slidesBufferId && editor.buffers.has(session.slidesBufferId)) {
    editor.killBuffer(session.slidesBufferId)
  }
  if (session.previewBufferId && editor.buffers.has(session.previewBufferId)) {
    editor.killBuffer(session.previewBufferId)
  }

  session.sourceBufferId = null
  session.sourceWindowId = null
  session.previewBufferId = null
  session.previewWindowId = null
  session.slidesBufferId = null
  session.slidesWindowId = null
  session.rootFile = null
  session.page = null
  session.pageCount = 0
  session.imageDataUrl = null
  session.imageWidth = 0
  session.imageHeight = 0
  session.pageSource = null
  session.lastRenderRequest = null
  session.lastThemeKey = null
  session.pendingTurn = null
  session.lastForwardSync = null
  session.outChannel.reset()
  session.logChannel.reset()
  session.stderrTracker.reset()
  session.stderrText = ""
  session.lastLogSummary = null
  session.stopSince = null
  session.stopBanner = null
  session.errorCount = 0
  session.firstErrorText = null
  session.thumbnails.clear()
  session.thumbnailsFinished = false
  session.zoom = 1.0
  session.marginsHidden = false
  session.inverted = false

  void editor.changed("texpresso-view-stop")
  if (!quiet) editor.message("TeXpresso View closed")
}

export async function startSession(
  session: TexpressoSession,
  sourceBuffer: BufferModel,
  rootFile: string,
): Promise<void> {
  const { editor } = session
  const configuredBinary = getCustom<string>("texpresso-view-binary") ?? ""
  const binary = resolveEngineBinary(configuredBinary)
  if (!binary) {
    throw new Error(
      "texpresso-view: `texpresso` executable not found. Run jemacs-packages/texpresso-view/scripts/install-engine.sh or set `texpresso-view-binary`.",
    )
  }

  // Stop any previous engine cleanly while keeping the preview window if open.
  const existingPreviewWin = findWindowByBufferId(editor, session.previewBufferId)
  clearTimers(session)
  session.watcher?.close()
  session.watcher = null
  if (session.engine) {
    session.engine.stop()
    session.engine = null
  }
  detachAllBuffers(session)
  session.syncedBuffers = new WeakMap()

  const displaySetting = getCustom<string>("texpresso-view-display-mode")
  session.displayMode = displaySetting === "external" ? "external" : "in-editor"

  session.sourceBufferId = sourceBuffer.id
  session.sourceWindowId = editor.selectedWindowId
  session.rootFile = resolve(rootFile)
  session.page = null
  session.pageCount = 0
  session.imageDataUrl = null
  session.imageWidth = 0
  session.imageHeight = 0
  session.pageSource = null
  session.lastRenderRequest = null
  session.lastThemeKey = null
  session.pendingTurn = null
  session.lastForwardSync = null
  session.outChannel.reset()
  session.logChannel.reset()
  session.stderrTracker.reset()
  session.stderrText = ""
  session.lastLogSummary = null
  session.stopSince = null
  session.stopBanner = null
  session.errorCount = 0
  session.firstErrorText = null
  session.thumbnails.clear()
  session.thumbnailsFinished = false
  session.zoom = 1.0
  session.marginsHidden = false
  session.inverted = false

  // Create or reuse the *texpresso-view* buffer.
  let previewBuf = [...editor.buffers.values()].find(b => b.name === PREVIEW_BUFFER_NAME)
  if (!previewBuf) {
    previewBuf = new BufferModel({
      name: PREVIEW_BUFFER_NAME,
      text: formatPreviewText(session),
      kind: "scratch",
      mode: PREVIEW_MODE,
    })
    editor.addBuffer(previewBuf)
  }
  previewBuf.readOnly = true
  previewBuf.locals.set(PREVIEW_LOCAL_EDITOR, editor)
  previewBuf.locals.set("default-directory", dirname(session.rootFile))
  editor.enterMode(previewBuf, PREVIEW_MODE)
  session.previewBufferId = previewBuf.id

  // Open the preview pane to the right of the source window (keeping source selected).
  const srcWin = session.sourceWindowId
  if (existingPreviewWin && findWindowLeaf(editor.windowLayout, existingPreviewWin)) {
    session.previewWindowId = existingPreviewWin
    editor.mutateWindowLayout(layout => {
      let next = setWindowLeafBuffer(layout, existingPreviewWin, previewBuf!.id, 0)
      next = setWindowLeafDedicated(next, existingPreviewWin, true)
      return next
    })
  } else {
    let createdId: WindowId | null = null
    editor.mutateWindowLayout(layout => {
      const split = splitWindowLeaf(layout, srcWin, "horizontal", previewBuf!.id, 0)
      createdId = split.newWindowId
      return setWindowLeafDedicated(split.layout, split.newWindowId, true)
    })
    session.previewWindowId = createdId
  }
  if (findWindowLeaf(editor.windowLayout, srcWin)) {
    editor.selectWindow(srcWin)
  }

  // Launch the engine.
  const providerRaw = getCustom<string>("texpresso-view-provider")
  const provider: TexProvider =
    providerRaw === "texlive" || providerRaw === "tectonic" ? providerRaw : "auto"
  const protocolRaw = getCustom<string>("texpresso-view-protocol")
  const protocol: ProtocolFormat | "auto" =
    protocolRaw === "json" || protocolRaw === "sexp" ? protocolRaw : "auto"

  const engine = session.engineFactory({
    binary,
    rootFile: session.rootFile,
    extraArgs: parseExtraArgs(getCustom<string>("texpresso-view-arguments")),
    provider,
    protocol,
    headless: session.displayMode === "in-editor",
    onMessage: msg => handleEngineMessage(session, msg),
    onStderr: chunk => appendStderr(session, chunk),
    onError: err => {
      editor.message(`texpresso-view engine error: ${err.message}`)
    },
    onExit: ({ code, signal, intentional }) => {
      handleEngineExit(session, engine, code, signal, intentional)
    },
  })
  session.engine = engine

  // Enable automatic `.aux` convergence reruns.
  engine.send({ type: "rerun", enabled: true })

  // Sync theme colors immediately.
  sendThemeIfChanged(session, true)

  // Attach change listeners to all open TeX/Texinfo buffers and prime VFS with
  // unsaved contents so the very first render reflects live buffer edits.
  attachOpenTexBuffers(session)
  for (const buf of editor.buffers.values()) {
    if (isTrackedTexBuffer(buf) && (buf.dirty || buf.id === sourceBuffer.id)) {
      sendBufferOpen(session, buf)
    }
  }

  // Watch document directory for external disk edits (scripts, AI agents).
  session.watcher = new DocumentWatcher(session.rootFile, () => {
    if (session.engine?.alive) {
      session.engine.send({ type: "rescan" })
    }
  })

  // Ask TeXpresso to start rendering to PNG at the preview pane's size.
  sendRenderSize(session, true)

  // Sync to the current cursor line if editing inside the document.
  if (getCustom<boolean>("texpresso-view-follow-cursor") && sourceBuffer.point > 0) {
    forwardSyncFromBuffer(session, sourceBuffer, true)
  }

  refreshPreviewBuffer(session)
  editor.message(`TeXpresso View started for ${basename(session.rootFile)}`)
}

function handleEngineExit(
  session: TexpressoSession,
  exitedEngine: EngineClient,
  code: number | null,
  signal: NodeJS.Signals | null,
  intentional: boolean,
): void {
  if (intentional || session.engine !== exitedEngine) return
  session.engine = null
  const previewWin = findWindowByBufferId(session.editor, session.previewBufferId)
  const srcBuf = getSourceBuffer(session)
  if (!previewWin || !srcBuf || !session.rootFile) {
    refreshPreviewBuffer(session)
    return
  }

  const why = signal ? `signal ${signal}` : `exit ${code ?? "?"}`
  const minIntervalMs = Math.max(1, getCustom<number>("texpresso-view-restart-interval") ?? 30) * 1000
  const now = Date.now()
  if (session.lastRestartAt != null && now - session.lastRestartAt < minIntervalMs) {
    session.editor.message(
      `TeXpresso died again (${why}): run M-x texpresso-view to restart`,
    )
    refreshPreviewBuffer(session)
    return
  }

  session.lastRestartAt = now
  session.restartTimer = setTimeout(() => {
    session.restartTimer = null
    const liveSrc = getSourceBuffer(session)
    if (!liveSrc || !session.rootFile || session.engine?.alive) return
    void startSession(session, liveSrc, session.rootFile)
      .then(() => {
        forwardSyncFromBuffer(session, liveSrc, true)
        session.editor.message(`TeXpresso stopped (${why}) and was restarted`)
      })
      .catch(err => {
        session.editor.message(
          `TeXpresso stopped (${why}); restart failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
  }, 300)
  session.restartTimer.unref?.()
}

// ── Output / slides window helpers ──────────────────────────────────────────

function openOutputBuffer(session: TexpressoSession, name: string, content: string): void {
  const { editor } = session
  let buf = [...editor.buffers.values()].find(b => b.name === name)
  if (!buf) {
    buf = new BufferModel({ name, text: content, kind: "scratch", mode: "text" })
    editor.addBuffer(buf)
  } else {
    buf.setText(content, false, false)
  }
  buf.readOnly = true
  buf.point = buf.text.length
  editor.displayBufferInOtherWindow(buf.id)
}

function toggleSlidesStrip(session: TexpressoSession): void {
  const { editor } = session
  if (!session.engine?.alive) {
    editor.message("texpresso-view: not running")
    return
  }
  const existingWin = findWindowByBufferId(editor, session.slidesBufferId)
  if (existingWin) {
    stopThumbnails(session)
    if (listWindowLeaves(editor.windowLayout).length > 1) {
      editor.mutateWindowLayout(layout => deleteWindowLeaf(layout, existingWin) ?? layout)
    }
    if (session.slidesBufferId && editor.buffers.has(session.slidesBufferId)) {
      editor.killBuffer(session.slidesBufferId)
    }
    session.slidesBufferId = null
    session.slidesWindowId = null
    void editor.changed("texpresso-view-slides-close")
    editor.message("TeXpresso slide strip closed")
    return
  }

  let slidesBuf = [...editor.buffers.values()].find(b => b.name === SLIDES_BUFFER_NAME)
  if (!slidesBuf) {
    slidesBuf = new BufferModel({
      name: SLIDES_BUFFER_NAME,
      text: formatSlidesText(session),
      kind: "scratch",
      mode: SLIDES_MODE,
    })
    editor.addBuffer(slidesBuf)
  }
  slidesBuf.readOnly = true
  slidesBuf.locals.set(PREVIEW_LOCAL_EDITOR, editor)
  editor.enterMode(slidesBuf, SLIDES_MODE)
  session.slidesBufferId = slidesBuf.id

  const targetWin =
    findWindowByBufferId(editor, session.previewBufferId) ?? editor.selectedWindowId
  const prevSelected = editor.selectedWindowId
  let createdId: WindowId | null = null
  editor.mutateWindowLayout(layout => {
    const split = splitWindowLeaf(layout, targetWin, "horizontal", slidesBuf!.id, 0)
    createdId = split.newWindowId
    return setWindowLeafDedicated(split.layout, split.newWindowId, true)
  })
  session.slidesWindowId = createdId
  if (findWindowLeaf(editor.windowLayout, prevSelected)) {
    editor.selectWindow(prevSelected)
  }

  session.thumbnails.clear()
  session.thumbnailsFinished = false
  session.thumbnailsActive = true
  requestThumbnails(session)
  refreshSlidesBuffer(session)
  editor.message("TeXpresso slide strip opened")
}

// ── Pane action dispatch ────────────────────────────────────────────────────

function handlePreviewPaneAction(editor: Editor, action: PaneAction): boolean {
  const session = getSession(editor)
  switch (action.action) {
    case "prev-page":
      turnPage(session, -1)
      return true
    case "next-page":
      turnPage(session, 1)
      return true
    case "zoom-in":
      setZoom(session, session.zoom * ZOOM_STEP)
      return true
    case "zoom-out":
      setZoom(session, session.zoom / ZOOM_STEP)
      return true
    case "zoom-reset":
      setZoom(session, 1.0)
      return true
    case "toggle-margins":
      toggleMargins(session)
      return true
    case "sync-from-source": {
      const src = getSourceBuffer(session)
      if (src) forwardSyncFromBuffer(session, src, true)
      return true
    }
    case "open-slides":
      toggleSlidesStrip(session)
      return true
    case "open-output":
      openOutputBuffer(session, OUT_BUFFER_NAME, session.outChannel.text || "(no TeX output yet)\n")
      return true
    case "rerun":
      if (session.engine?.alive) {
        session.engine.send({ type: "rerun-once" })
        editor.message("TeXpresso: triggered rerun")
      }
      return true
    case "quit":
      stopSession(session)
      return true
    case "click-page":
      handlePageClick(session, action.payload)
      return true
    default:
      return false
  }
}

function handleSlidesPaneAction(editor: Editor, action: PaneAction): boolean {
  const session = getSession(editor)
  if (action.action === "refresh-slides") {
    requestThumbnails(session)
    return true
  }
  if (action.action === "close-slides") {
    toggleSlidesStrip(session)
    return true
  }
  if (action.action === "goto-slide") {
    const id = typeof action.payload?.id === "string" ? action.payload.id : ""
    const m = /^slide-(\d+)$/.exec(id)
    if (m) {
      gotoSlidePage(session, Number(m[1]!))
      return true
    }
  }
  return false
}

// ── Plugin installation ─────────────────────────────────────────────────────

export function install(editor: Editor, ctx: PluginContext = createPluginContext(editor)): void {
  const previewKeymap = new Keymap("texpresso-view-mode-map")
  previewKeymap.bind("n", "texpresso-view-next-page")
  previewKeymap.bind("SPC", "texpresso-view-next-page")
  previewKeymap.bind("pagedown", "texpresso-view-next-page")
  previewKeymap.bind("down", "texpresso-view-next-page")
  previewKeymap.bind("right", "texpresso-view-next-page")
  previewKeymap.bind("p", "texpresso-view-previous-page")
  previewKeymap.bind("backspace", "texpresso-view-previous-page")
  previewKeymap.bind("pageup", "texpresso-view-previous-page")
  previewKeymap.bind("up", "texpresso-view-previous-page")
  previewKeymap.bind("left", "texpresso-view-previous-page")
  previewKeymap.bind("+", "texpresso-view-zoom-in")
  previewKeymap.bind("=", "texpresso-view-zoom-in")
  previewKeymap.bind("-", "texpresso-view-zoom-out")
  previewKeymap.bind("0", "texpresso-view-zoom-reset")
  previewKeymap.bind("m", "texpresso-view-toggle-margins")
  previewKeymap.bind("i", "texpresso-view-toggle-invert")
  previewKeymap.bind("r", "texpresso-view-rerun")
  previewKeymap.bind("g", "texpresso-view-refresh")
  previewKeymap.bind("o", "texpresso-view-display-output")
  previewKeymap.bind("s", "texpresso-view-slides")
  previewKeymap.bind("RET", "texpresso-view-goto-source")
  previewKeymap.bind("q", "texpresso-view-stop")

  defineMode({
    name: PREVIEW_MODE,
    parent: "text",
    keymap: previewKeymap,
    webSurface: buffer => {
      const owner = (buffer.locals.get(PREVIEW_LOCAL_EDITOR) as Editor | undefined) ?? editor
      return buildPreviewWebSurface(getSession(owner))
    },
    paneAction: (buffer, action) => {
      const owner = (buffer.locals.get(PREVIEW_LOCAL_EDITOR) as Editor | undefined) ?? editor
      return handlePreviewPaneAction(owner, action)
    },
  })

  const slidesKeymap = new Keymap("texpresso-view-slides-mode-map")
  slidesKeymap.bind("n", "next-line")
  slidesKeymap.bind("p", "previous-line")
  slidesKeymap.bind("RET", "texpresso-view-slides-jump")
  slidesKeymap.bind("g", "texpresso-view-slides-refresh")
  slidesKeymap.bind("q", "texpresso-view-slides")

  defineMode({
    name: SLIDES_MODE,
    parent: "text",
    keymap: slidesKeymap,
    webSurface: buffer => {
      const owner = (buffer.locals.get(PREVIEW_LOCAL_EDITOR) as Editor | undefined) ?? editor
      return buildSlidesWebSurface(getSession(owner))
    },
    paneAction: (buffer, action) => {
      const owner = (buffer.locals.get(PREVIEW_LOCAL_EDITOR) as Editor | undefined) ?? editor
      return handleSlidesPaneAction(owner, action)
    },
  })

  defineMinorMode({
    name: SYNC_MINOR_MODE,
    lighter: " TeXSync",
    global: false,
    onEnable: (ed: Editor, buf: BufferModel | null) => {
      if (!buf) return
      const session = getSession(ed)
      session.syncedBuffers.delete(buf)
      if (session.engine?.alive) {
        attachBuffer(session, buf)
        sendBufferOpen(session, buf)
      }
    },
  })

  defineMinorMode({
    name: FOLLOW_CURSOR_MINOR_MODE,
    lighter: " TeXFollow",
    global: true,
    onEnable: () => {
      // Handled via post-command-hook checking both custom and minor mode.
    },
  })

  // ── Commands ──────────────────────────────────────────────────────────────

  ctx.command(
    "texpresso-view",
    async ({ editor, buffer, prefixArgument }) => {
      const session = getSession(editor)
      const useMaster = prefixArgument != null
      const rootFile = resolveRootDocument(buffer, useMaster)
      const previewWin = findWindowByBufferId(editor, session.previewBufferId)
      if (
        session.engine?.alive &&
        previewWin &&
        session.sourceBufferId === buffer.id &&
        session.rootFile === rootFile
      ) {
        stopSession(session)
        return
      }
      await startSession(session, buffer, rootFile)
    },
    "Toggle live incremental LaTeX/Texinfo preview via TeXpresso. With prefix arg (C-u), typeset TeX-master.",
  )

  ctx.command(
    "texpresso-view-stop",
    ({ editor }) => {
      stopSession(getSession(editor))
    },
    "Stop the TeXpresso engine and close its preview window.",
  )

  ctx.command(
    "texpresso-view-next-page",
    ({ editor }) => turnPage(getSession(editor), 1),
    "Turn to the next page in TeXpresso View.",
  )

  ctx.command(
    "texpresso-view-previous-page",
    ({ editor }) => turnPage(getSession(editor), -1),
    "Turn to the previous page in TeXpresso View.",
  )

  ctx.command(
    "texpresso-view-zoom-in",
    ({ editor }) => {
      const s = getSession(editor)
      setZoom(s, s.zoom * ZOOM_STEP)
    },
    "Zoom the TeXpresso page in by 25%.",
  )

  ctx.command(
    "texpresso-view-zoom-out",
    ({ editor }) => {
      const s = getSession(editor)
      setZoom(s, s.zoom / ZOOM_STEP)
    },
    "Zoom the TeXpresso page out by 20%.",
  )

  ctx.command(
    "texpresso-view-zoom-reset",
    ({ editor }) => setZoom(getSession(editor), 1.0),
    "Reset TeXpresso page zoom to 100%.",
  )

  ctx.command(
    "texpresso-view-toggle-margins",
    ({ editor }) => toggleMargins(getSession(editor)),
    "Hide or show white page margins in TeXpresso View.",
  )

  ctx.command(
    "texpresso-view-toggle-invert",
    ({ editor }) => toggleInvert(getSession(editor)),
    "Invert page foreground/background colors in TeXpresso View.",
  )

  ctx.command(
    "texpresso-view-move-to-cursor",
    ({ editor, buffer }) => {
      const s = getSession(editor)
      if (!s.engine?.alive) {
        editor.message("texpresso-view: not running")
        return
      }
      forwardSyncFromBuffer(s, buffer, true)
    },
    "Jump TeXpresso View to the page corresponding to point (SyncTeX forward).",
  )

  ctx.command(
    "texpresso-view-goto-source",
    async ({ editor }) => {
      const s = getSession(editor)
      if (!s.pageSource) {
        editor.message("texpresso-view: current page source location unknown")
        return
      }
      await jumpSourceWindow(s, s.pageSource.file, s.pageSource.line, true)
    },
    "Jump the source window to where the currently displayed TeXpresso page starts.",
  )

  ctx.command(
    "texpresso-view-rerun",
    ({ editor }) => {
      const s = getSession(editor)
      if (!s.engine?.alive) {
        editor.message("texpresso-view: not running")
        return
      }
      s.engine.send({ type: "rerun-once" })
      editor.message("TeXpresso: triggered rerun pass")
    },
    "Trigger a TeXpresso rerun pass to update TOC, labels, and page counts.",
  )

  ctx.command(
    "texpresso-view-rescan",
    ({ editor }) => {
      const s = getSession(editor)
      if (!s.engine?.alive) {
        editor.message("texpresso-view: not running")
        return
      }
      s.engine.send({ type: "rescan" })
      editor.message("TeXpresso: rescanning files on disk")
    },
    "Ask TeXpresso to rescan files on disk for external changes.",
  )

  ctx.command(
    "texpresso-view-refresh",
    ({ editor }) => {
      const s = getSession(editor)
      sendThemeIfChanged(s, true)
      sendRenderSize(s, true)
      refreshPreviewBuffer(s)
    },
    "Re-render the current page at the preview window's current size and theme.",
  )

  ctx.command(
    "texpresso-view-display-output",
    ({ editor }) => {
      const s = getSession(editor)
      openOutputBuffer(s, OUT_BUFFER_NAME, s.outChannel.text || "(no TeX output yet)\n")
    },
    "Show TeX's live terminal output in *texpresso-out*.",
  )

  ctx.command(
    "texpresso-view-display-log",
    ({ editor }) => {
      const s = getSession(editor)
      openOutputBuffer(s, LOG_BUFFER_NAME, s.logChannel.text || "(no TeX log yet)\n")
    },
    "Show TeX's live log stream in *texpresso-log*.",
  )

  ctx.command(
    "texpresso-view-slides",
    ({ editor }) => toggleSlidesStrip(getSession(editor)),
    "Toggle the TeXpresso slide/page thumbnail strip (*texpresso-slides*).",
  )

  ctx.command(
    "texpresso-view-slides-refresh",
    ({ editor }) => {
      const s = getSession(editor)
      requestThumbnails(s)
      editor.message("TeXpresso: refreshing thumbnails")
    },
    "Refresh page thumbnails in *texpresso-slides*.",
  )

  ctx.command(
    "texpresso-view-slides-jump",
    ({ editor, buffer }) => {
      const s = getSession(editor)
      const [start, end] = buffer.lineBounds(buffer.lineAt(buffer.point))
      const line = buffer.text.slice(start, end)
      const m = /Page\s+(\d+)/.exec(line)
      if (!m) {
        editor.message("texpresso-view: move point onto a slide entry")
        return
      }
      gotoSlidePage(s, Number(m[1]!) - 1)
    },
    "Jump to the slide on the current line in *texpresso-slides*.",
  )

  ctx.command(
    "texpresso-view-status",
    ({ editor }) => {
      const s = getSession(editor)
      if (!s.engine?.alive) {
        const bin = resolveEngineBinary(getCustom<string>("texpresso-view-binary") ?? "")
        editor.message(
          bin
            ? `TeXpresso View: idle (engine: ${bin})`
            : "TeXpresso View: idle (engine not installed; see jemacs-packages/texpresso-view/README.md)",
        )
        return
      }
      const pageStr = s.page != null ? `page ${s.page + 1}/${Math.max(1, s.pageCount)}` : "typesetting"
      const errStr = s.errorCount > 0 ? `, ${s.errorCount} error(s)` : ""
      editor.message(
        `TeXpresso View: ${basename(s.rootFile ?? "")} (${pageStr}, ${Math.round(s.zoom * 100)}%${errStr}, pid ${s.engine.pid ?? "?"})`,
      )
    },
    "Show the status of the TeXpresso View session.",
  )

  // ── Mode-local keybindings ────────────────────────────────────────────────

  for (const mapName of ["latex-mode", "tex-mode"]) {
    if (!getMode(mapName)?.keymap) continue
    ctx.key(mapName, "C-c C-v", "texpresso-view")
    ctx.key(mapName, "C-c +", "texpresso-view-zoom-in")
    ctx.key(mapName, "C-c -", "texpresso-view-zoom-out")
    ctx.key(mapName, "C-c 0", "texpresso-view-zoom-reset")
    ctx.key(mapName, "C-c m", "texpresso-view-toggle-margins")
  }

  // ── Lifecycle hooks ───────────────────────────────────────────────────────

  ctx.hook("find-file-hook", ({ editor, buffer }) => {
    const s = getSession(editor)
    if (!s.engine?.alive) return
    if (isTrackedTexBuffer(buffer) || isTexinfoFile(buffer.path)) {
      attachBuffer(s, buffer)
    }
  })

  ctx.hook("post-command-hook", ({ editor, buffer }) => {
    const s = getSession(editor)
    if (!s.engine?.alive) return
    if (s.suppressCursorFollowOnce) {
      s.suppressCursorFollowOnce = false
      return
    }
    const follow =
      getCustom<boolean>("texpresso-view-follow-cursor") ||
      editor.isMinorModeEnabled(FOLLOW_CURSOR_MINOR_MODE, buffer)
    if (!follow) return
    if (!isTrackedTexBuffer(buffer)) return
    if (s.forwardSyncTimer) clearTimeout(s.forwardSyncTimer)
    s.forwardSyncTimer = setTimeout(() => {
      s.forwardSyncTimer = null
      forwardSyncFromBuffer(s, buffer, false)
    }, FORWARD_SYNC_DEBOUNCE_MS)
    s.forwardSyncTimer.unref?.()
  })

  ctx.hook("kill-buffer-hook", ({ editor, buffer }) => {
    const s = getSession(editor)
    if (buffer.id === s.previewBufferId && s.engine?.alive) {
      stopSession(s, true)
      return
    }
    if (buffer.id === s.slidesBufferId) {
      stopThumbnails(s)
      s.slidesBufferId = null
      s.slidesWindowId = null
      return
    }
    const attached = s.attachedBuffers.get(buffer.id)
    if (attached) {
      if (attached.buffer.onTextChange === attached.wrapper) {
        attached.buffer.onTextChange = attached.previous
      }
      s.attachedBuffers.delete(buffer.id)
      if (s.engine?.alive && buffer.path) {
        s.engine.send({ type: "close", path: resolve(buffer.path) })
      }
    }
  })

  ctx.hook("kill-emacs-hook", ({ editor }) => {
    stopSession(getSession(editor), true)
  })

  // Listen to theme switches and layout changes to keep colors & PNG size synced.
  const unsubscribe = editor.events.on("changed", ({ reason }) => {
    const s = getSession(editor)
    if (!s.engine?.alive) return
    if (reason === "theme") {
      sendThemeIfChanged(s)
    } else if (
      reason !== "texpresso-view-refresh" &&
      reason !== "texpresso-view-output" &&
      reason !== "texpresso-view-slides"
    ) {
      sendRenderSize(s)
    }
  })

  ctx.onDispose(() => {
    unsubscribe()
    stopSession(getSession(editor), true)
  })
}
