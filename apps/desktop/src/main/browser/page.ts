import { Menu, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron'
import { editMenuTemplate } from '../edit-menu'
import { mainLogger } from '../logging/logger'
import { CdpDriver, type Cdp, type Dyn, type OperatorDialog } from './cdp-driver'
import { cleanUserAgent, type EmulationState } from './emulation'
import type { Rule } from './rewrite'
import { popupAction } from './popup'

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserState {
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  crashed: boolean
}

const DEFAULT_SIZE = { width: 1280, height: 800 }
/** Where a view parks when no pane shows it: off screen, but still visible so screenshots and input work. */
const PARKED_X = -20000

/** Partitions whose permission handler is already set; it is per session, so once is enough. */
const guarded = new Set<string>()

/** Pages whose agent set a geolocation override; only they may read a position. */
const geolocating = new WeakSet<WebContents>()

function permitted(contents: WebContents | null, permission: string): boolean {
  if (permission === 'geolocation') return contents !== null && geolocating.has(contents)
  return permission === 'clipboard-sanitized-write'
}

function guardSession(partition: string, ses: Session): void {
  if (guarded.has(partition)) return
  guarded.add(partition)
  // Electron's default names the app and Electron; pages should see plain Chrome.
  ses.setUserAgent(cleanUserAgent(ses.getUserAgent()))
  ses.setPermissionRequestHandler((contents, permission, callback) => {
    callback(permitted(contents, permission))
  })
  ses.setPermissionCheckHandler((contents, permission) => permitted(contents, permission))
}

/**
 * One embedded browser: a native view with its own page, driven over CDP. It
 * holds only Electron plumbing; every decision lives in the driver.
 */
export class BrowserPage {
  readonly driver: CdpDriver
  private readonly view: WebContentsView
  private bounds: Bounds | null = null
  private size: { width: number; height: number } = DEFAULT_SIZE
  private occluded = false
  private crashedFlag = false
  private destroyed = false
  /** Whether the view was on screen at the last applyBounds, so a repaint can fire on each show. */
  private shown = false
  private repaintTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly win: BrowserWindow,
    partition: string,
    private readonly push: (state: BrowserState) => void,
    askOperator: (d: OperatorDialog) => Promise<{ accept: boolean; promptText?: string }>,
    /** Emulation a replaced page had, and where to report changes so the next replacement keeps it. */
    emulation?: { initial: EmulationState; changed: (state: EmulationState) => void },
    /** Rewrite rules a replaced page had, kept the same way. */
    rules?: { initial: Rule[]; changed: (rules: Rule[]) => void },
    /** Vault credentials a replaced page held. The engine sends changes; this only seeds a new driver. */
    credentials?: unknown[],
    /** The page asked for a new window: open that address as another tab of this browser. */
    openTab?: (url: string, background: boolean) => void,
  ) {
    this.view = new WebContentsView({
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    const wc = this.view.webContents
    guardSession(partition, wc.session)
    // The view took the session's user agent when it was made, which may predate the cleanup above.
    const defaultUserAgent = cleanUserAgent(wc.session.getUserAgent())
    wc.setUserAgent(defaultUserAgent)
    try {
      wc.debugger.attach('1.3')
    } catch (err) {
      wc.close()
      throw err
    }
    wc.setBackgroundThrottling(false)
    // Never a second native window: a link that asks for one opens as another tab of this browser.
    wc.setWindowOpenHandler(({ url, disposition }) => {
      const action = popupAction(url, disposition)
      if (action.kind === 'tab') openTab?.(action.url, action.background)
      return { action: 'deny' }
    })
    const cdp: Cdp = {
      send: (method, params, sessionId) => wc.debugger.sendCommand(method, params, sessionId || undefined) as Promise<Dyn>,
      on: (event, cb) => {
        const listener = (_e: unknown, method: string, params: Dyn, sessionId: string): void => {
          // Electron reports root-session events with an empty session id.
          if (method === event) cb(params, sessionId || undefined)
        }
        wc.debugger.on('message', listener)
        return () => {
          wc.debugger.removeListener('message', listener)
        }
      },
    }
    const track = (state: EmulationState): void => {
      if (state.geolocation !== undefined) geolocating.add(wc)
      else geolocating.delete(wc)
    }
    this.driver = new CdpDriver(cdp, {
      askOperator,
      defaultUserAgent,
      emulation: emulation?.initial,
      onEmulation: (state) => {
        track(state)
        emulation?.changed(state)
      },
      rules: rules?.initial,
      onRules: (next) => rules?.changed(next),
      credentials,
    })

    const emit = (): void => this.emit()
    wc.on('did-start-loading', emit)
    wc.on('did-stop-loading', emit)
    wc.on('page-title-updated', emit)
    wc.on('did-navigate', emit)
    wc.on('did-navigate-in-page', emit)
    // A detached debugger loses the driver's CDP domains, same as a crash: rebuild on the next call.
    wc.debugger.on('detach', () => {
      if (this.destroyed) return
      this.crashedFlag = true
      this.emit()
    })
    wc.on('render-process-gone', (_e, details) => {
      mainLogger()?.error('main/browser', 'Embedded page renderer gone', { reason: details.reason, exitCode: details.exitCode })
      this.crashedFlag = true
      this.emit()
    })
    // The page is a native view with its own web contents, so the main window's
    // right-click handler never sees it; wire the same text menu here so Copy,
    // Paste and Select all work inside the page. Popping it over the window
    // leaves the view with a stale frame on Linux, so redraw once it closes.
    wc.on('context-menu', (_e, params) => {
      const template = editMenuTemplate(params)
      if (template === null || this.destroyed) return
      Menu.buildFromTemplate(template).popup({ window: this.win, callback: () => this.repaint() })
    })
    // Last, so nothing above can throw with the view already on screen.
    win.contentView.addChildView(this.view)
    this.applyBounds()
  }

  /** Starts the driver. Separate from the constructor because it is async. */
  async start(): Promise<void> {
    // Commit a blank document first so the CDP enable calls run against a real page.
    const wc = this.view.webContents
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        wc.loadURL('about:blank').catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (this.destroyed) return
    await this.driver.start()
  }

  get isDestroyed(): boolean {
    return this.destroyed
  }

  get crashed(): boolean {
    return this.crashedFlag
  }

  get url(): string {
    return this.destroyed ? '' : this.view.webContents.getURL()
  }

  state(): BrowserState {
    const wc = this.view.webContents
    return {
      url: wc.getURL(),
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      crashed: this.crashedFlag,
    }
  }

  /** Where the pane is, or null when none shows this page. */
  place(bounds: Bounds | null): void {
    // Electron wants whole pixels; the renderer's rects are fractional.
    this.bounds =
      bounds === null
        ? null
        : {
            x: Math.round(bounds.x),
            y: Math.round(bounds.y),
            width: Math.max(0, Math.round(bounds.width)),
            height: Math.max(0, Math.round(bounds.height)),
          }
    if (this.bounds !== null && this.bounds.width > 0 && this.bounds.height > 0) {
      this.size = { width: this.bounds.width, height: this.bounds.height }
    }
    this.applyBounds()
  }

  setOccluded(occluded: boolean): void {
    this.occluded = occluded
    this.applyBounds()
  }

  async load(url: string): Promise<void> {
    await this.view.webContents.loadURL(url)
  }

  back(): void {
    this.view.webContents.navigationHistory.goBack()
  }

  forward(): void {
    this.view.webContents.navigationHistory.goForward()
  }

  stop(): void {
    this.view.webContents.stop()
  }

  reload(): void {
    this.crashedFlag = false
    this.view.webContents.reload()
    this.emit()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    clearTimeout(this.repaintTimer)
    const wc = this.view.webContents
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      // already detached by a crash
    }
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view)
    if (!wc.isDestroyed()) wc.close()
  }

  /** Whether the view should be drawing real content right now (on screen, not hidden). */
  private get onScreen(): boolean {
    return !this.occluded && this.bounds !== null && this.bounds.width > 0 && this.bounds.height > 0
  }

  private applyBounds(): void {
    if (this.destroyed) return
    this.view.setVisible(!this.occluded)
    this.view.setBounds(this.bounds ?? { x: PARKED_X, y: 0, ...this.size })
    // Each time the view goes from hidden to on screen (first placement, a tab
    // switch, an overlay closing) Linux can leave it showing a blank frame until
    // something changes. Force a redraw so the page shows without a manual resize.
    const onScreen = this.onScreen
    if (onScreen && !this.shown) this.repaint()
    this.shown = onScreen
  }

  /**
   * Make the native view draw its current frame. On Linux the embedded view can
   * hold a stale (often blank) frame after the window regains focus, after a
   * native menu closes, or right after it is first placed, until it changes. A
   * quick hide/show — the same motion the occlusion path already relies on — is
   * what reliably makes the compositor repaint. Windows and macOS paint the view
   * correctly on their own, so the nudge (and its one-frame flicker) stays off.
   */
  repaint(): void {
    if (process.platform !== 'linux') return
    if (this.destroyed || !this.onScreen) return
    clearTimeout(this.repaintTimer)
    this.view.setVisible(false)
    this.repaintTimer = setTimeout(() => {
      if (!this.destroyed && !this.occluded) this.view.setVisible(true)
    }, 0)
  }

  private emit(): void {
    if (this.destroyed || this.view.webContents.isDestroyed()) return
    this.push(this.state())
  }
}
