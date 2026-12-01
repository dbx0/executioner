import { createHash } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import type { BrowserCall } from '@exe/protocol'
import type { OperatorDialog } from './cdp-driver'
import type { EmulationState } from './emulation'
import type { Rule } from './rewrite'
import { CRASH_RELOAD_TIMEOUT_MS, crashReloadUrl } from './recovery'
import { BrowserPage, type Bounds, type BrowserState as PageState } from './page'
import { mainLogger } from '../logging/logger'

/** One tab of a browser, as the pane's tab strip and an agent's tab list show it. */
export interface BrowserTabInfo {
  id: string
  url: string
  title: string
  loading: boolean
  active: boolean
}

/** What a browser pane shows: the page of its active tab, and every tab it has. */
export interface BrowserState extends PageState {
  tabs: BrowserTabInfo[]
}

export type DialogInfo = OperatorDialog

export type OperatorOp =
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'newTab'
  | { navigate: string }
  | { selectTab: string }
  | { closeTab: string }

const key = (root: string, id: string): string => `${root}\0${id}`

/** More tabs than this in one browser is a page opening windows in a loop, not a person or an agent working. */
export const MAX_TABS = 12
/** A click can open its tab a beat after the click returns; wait this long so the caller is told about it. */
const OPEN_SETTLE_MS = 150
/** How long a call waits for a tab it opened to be ready before answering anyway. */
const OPEN_WAIT_MS = 5_000
/** The actions that can make a page open a tab. */
const CAN_OPEN_TAB = new Set(['click', 'press', 'type', 'mouse', 'drag', 'eval', 'select'])
/** Settings that belong to the browser, so every tab takes them, not only the one in front. */
const BROWSER_WIDE = new Set(['credentials', 'emulate', 'rewrite'])

/** An address-bar navigation may only reach the web; the page's own links are the page's business. */
function operatorUrl(raw: string): string {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && raw !== 'about:blank') {
    throw new Error('Only http and https addresses can be opened')
  }
  return url.href
}

/** The tabs of one browser. The first tab's id is the browser's own. */
interface TabGroup {
  ids: string[]
  active: string
  /** Numbers the tabs opened after the first, so an id is never reused. */
  seq: number
  /** Tabs opened by a page, oldest first: how a call learns that its action opened one. */
  opened: string[]
  /** Tabs still being built. */
  pending: Set<Promise<unknown>>
}

/** The slice of a page the manager uses, so tests can stand in for a native view. */
export type ManagedPage = Pick<
  BrowserPage,
  'driver' | 'place' | 'setOccluded' | 'repaint' | 'start' | 'load' | 'back' | 'forward' | 'stop' | 'reload' | 'destroy' | 'state' | 'isDestroyed' | 'crashed' | 'url'
>

/** Everything a page is built with. */
export interface PageInit {
  partition: string
  push: () => void
  askOperator: (d: OperatorDialog) => Promise<{ accept: boolean; promptText?: string }>
  emulation: { initial: EmulationState; changed: (state: EmulationState) => void }
  rules: { initial: Rule[]; changed: (rules: Rule[]) => void }
  credentials: unknown[] | undefined
  openTab: (url: string, background: boolean) => void
}

export type PageFactory = (init: PageInit) => ManagedPage

/**
 * Owns every embedded browser, one per (engagement, browser id), and the tabs
 * inside each. The engine's calls create pages on demand, so an agent can
 * drive a browser no pane shows; the renderer only reports where a pane sits.
 *
 * A browser shows one tab at a time, in the place its pane reports. A call
 * acts on that tab, for the agent and the operator alike: the browser is one
 * shared thing, and what the agent drives is what the operator is looking at.
 */
export class BrowserManager {
  /** Every tab's page, keyed by (root, tab id). */
  private readonly pages = new Map<string, ManagedPage>()
  private readonly groups = new Map<string, TabGroup>()
  /** Pages being created, so two calls racing for one tab share one page. */
  private readonly creating = new Map<string, { promise: Promise<ManagedPage>; flag: { cancelled: boolean } }>()
  /** Last placement per browser, kept even before its page exists. */
  private readonly placements = new Map<string, Bounds | null>()
  /** Emulation per browser, so a page rebuilt after a crash, or a new tab, starts with it. */
  private readonly emulations = new Map<string, EmulationState>()
  /** Rewrite rules per browser, kept for the same reason. */
  private readonly rules = new Map<string, Rule[]>()
  /** Vault credentials per browser as the engine last sent them, in memory only, for a page that gets replaced. */
  private readonly credentials = new Map<string, unknown[]>()
  private occluded = false
  private readonly makePage: PageFactory

  constructor(
    win: BrowserWindow,
    private readonly push: (root: string, id: string, state: BrowserState) => void,
    private readonly askOperator: (root: string, id: string, d: DialogInfo) => Promise<{ accept: boolean; promptText?: string }>,
    /** Builds a page. Defaults to a native view in `win`; tests pass their own. */
    makePage?: PageFactory,
  ) {
    this.makePage =
      makePage ??
      ((init) => new BrowserPage(win, init.partition, init.push, init.askOperator, init.emulation, init.rules, init.credentials, init.openTab))
  }

  // ---- the engine's calls ---------------------------------------------------

  async run(root: string, call: BrowserCall): Promise<unknown> {
    const id = call.browserId
    if (call.action === 'close') {
      this.destroyBrowser(root, id)
      return { closed: true }
    }
    const group = this.group(root, id)

    switch (call.action) {
      case 'tabs':
        await this.ensure(root, id, group.active, call)
        return this.describe(root, id)
      case 'new_tab': {
        const url = typeof call.args.url === 'string' && call.args.url !== '' ? operatorUrl(call.args.url) : 'about:blank'
        await this.ensure(root, id, group.active, call)
        await this.openTab(root, id, url, false)
        return this.describe(root, id)
      }
      case 'select_tab':
        this.select(root, id, this.tabAt(group, call.args.index))
        await this.ensure(root, id, group.active, call)
        return this.describe(root, id)
      case 'close_tab':
        this.closeTab(root, id, this.tabAt(group, call.args.index))
        return this.describe(root, id)
      default:
    }

    if (call.action === 'credentials') {
      const list = Array.isArray(call.args.credentials) ? (call.args.credentials as unknown[]) : []
      this.credentials.set(key(root, id), list)
    }
    if (BROWSER_WIDE.has(call.action)) {
      // The tab in front answers the call; the others are brought in line without holding it up on a failure.
      for (const tabId of group.ids) {
        if (tabId === group.active) continue
        const other = this.pages.get(key(root, tabId))
        if (other !== undefined && !other.crashed) await other.driver.run(call.action, call.args).catch(() => undefined)
      }
    }

    const openedBefore = group.opened.length
    const page = await this.ensure(root, id, group.active, call)
    const result = await page.driver.run(call.action, call.args)
    if (!CAN_OPEN_TAB.has(call.action)) return result

    await delay(OPEN_SETTLE_MS)
    await withTimeout(Promise.all([...group.pending]), OPEN_WAIT_MS)
    const openedId = group.opened[group.opened.length - 1]
    if (group.opened.length === openedBefore || openedId === undefined || !group.ids.includes(openedId)) return result
    // The action opened a tab. Say so, since later calls act on whichever tab is in front.
    const now = this.pages.get(key(root, group.active))?.state()
    return {
      ...(typeof result === 'object' && result !== null ? result : {}),
      ...(now === undefined ? {} : { url: now.url, title: now.title }),
      openedTab: { index: group.ids.indexOf(openedId) + 1, active: openedId === group.active, tabs: group.ids.length },
    }
  }

  // ---- the renderer's side --------------------------------------------------

  place(root: string, id: string, bounds: Bounds | null): void {
    this.placements.set(key(root, id), bounds)
    const group = this.groups.get(key(root, id))
    this.pages.get(key(root, group?.active ?? id))?.place(bounds)
  }

  setOccluded(occluded: boolean): void {
    this.occluded = occluded
    for (const page of this.pages.values()) page.setOccluded(occluded)
  }

  /** Redraw every on-screen view: used when the window refocuses or a native menu closes. */
  repaintAll(): void {
    for (const page of this.pages.values()) page.repaint()
  }

  /**
   * Address bar and tab strip actions. Driven on the view directly rather than through the
   * driver, which treats every call as the agent's and would open its dialog window.
   */
  async operator(root: string, id: string, op: OperatorOp): Promise<void> {
    const group = this.group(root, id)
    if (op === 'newTab') {
      await this.ensure(root, id, group.active, { action: 'snapshot', args: {} })
      await this.openTab(root, id, 'about:blank', false)
      return
    }
    if (typeof op === 'object' && 'selectTab' in op) {
      if (group.ids.includes(op.selectTab)) this.select(root, id, op.selectTab)
      return
    }
    if (typeof op === 'object' && 'closeTab' in op) {
      if (group.ids.includes(op.closeTab)) this.closeTab(root, id, op.closeTab)
      return
    }
    const navigating = typeof op === 'object'
    const page = await this.ensure(root, id, group.active, navigating ? { action: 'navigate', args: {} } : { action: 'snapshot', args: {} })
    if (page.isDestroyed) return
    if (typeof op === 'object') {
      await this.load(page, root, id, operatorUrl(op.navigate))
    } else if (op === 'back') page.back()
    else if (op === 'forward') page.forward()
    else if (op === 'stop') page.stop()
    else page.reload()
  }

  closeRoot(root: string): void {
    const prefix = `${root}\0`
    for (const k of [...this.pages.keys(), ...this.creating.keys()]) {
      if (k.startsWith(prefix)) this.destroyPage(k)
    }
    for (const map of this.remembered()) {
      for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k)
    }
  }

  /** Destroys every browser and cancels the ones still being created; used when the window goes. */
  closeAll(): void {
    for (const k of [...this.pages.keys(), ...this.creating.keys()]) this.destroyPage(k)
    for (const map of this.remembered()) map.clear()
  }

  /** Everything kept per browser, which goes when the browser does. */
  private remembered(): Map<string, unknown>[] {
    return [this.groups, this.placements, this.emulations, this.rules, this.credentials]
  }

  // ---- tabs -----------------------------------------------------------------

  private group(root: string, id: string): TabGroup {
    const k = key(root, id)
    let group = this.groups.get(k)
    if (group === undefined) {
      group = { ids: [id], active: id, seq: 0, opened: [], pending: new Set() }
      this.groups.set(k, group)
    }
    return group
  }

  /** The tab an agent named by its 1-based position in the tab list. */
  private tabAt(group: TabGroup, index: unknown): string {
    const tabId = typeof index === 'number' && Number.isInteger(index) ? group.ids[index - 1] : undefined
    if (tabId === undefined) throw new Error(`No tab ${String(index)}. This browser has ${String(group.ids.length)}; list them first.`)
    return tabId
  }

  /** The tabs as an agent sees them, with the page now in front so the engine's record follows it. */
  private describe(root: string, id: string): unknown {
    const state = this.stateOf(root, id)
    return {
      url: state?.url ?? '',
      title: state?.title ?? '',
      tabs: (state?.tabs ?? []).map((t, i) => ({ index: i + 1, url: t.url, title: t.title, active: t.active })),
    }
  }

  private stateOf(root: string, id: string): BrowserState | undefined {
    const group = this.groups.get(key(root, id))
    if (group === undefined) return undefined
    const front = this.pages.get(key(root, group.active))
    if (front === undefined) return undefined
    const tabs = group.ids.map((tabId) => {
      const s = this.pages.get(key(root, tabId))?.state()
      return { id: tabId, url: s?.url ?? '', title: s?.title ?? '', loading: s?.loading ?? true, active: tabId === group.active }
    })
    return { ...front.state(), tabs }
  }

  /** Tell the pane what its browser shows now. Any tab changing redraws the strip, not only the one in front. */
  private pushState(root: string, id: string): void {
    const state = this.stateOf(root, id)
    if (state !== undefined) this.push(root, id, state)
  }

  /** Bring a tab to the front: it takes the pane's place and the others park off screen. */
  private select(root: string, id: string, tabId: string): void {
    const group = this.group(root, id)
    if (!group.ids.includes(tabId)) return
    group.active = tabId
    const bounds = this.placements.get(key(root, id)) ?? null
    for (const other of group.ids) this.pages.get(key(root, other))?.place(other === tabId ? bounds : null)
    this.pushState(root, id)
  }

  /**
   * Open another tab in a browser and load `url` in it. In front unless
   * `background`. Resolves once the tab exists; the page may still be loading.
   */
  private openTab(root: string, id: string, url: string, background: boolean): Promise<void> {
    const group = this.group(root, id)
    if (group.ids.length >= MAX_TABS) {
      mainLogger()?.debug('main/browser', 'Tab not opened: the browser is at its tab limit', { tabs: group.ids.length })
      return Promise.resolve()
    }
    group.seq += 1
    const tabId = `${id}.${String(group.seq)}`
    // Beside the tab that is in front, the way a browser places a tab its page opened.
    group.ids.splice(group.ids.indexOf(group.active) + 1, 0, tabId)
    const opening: Promise<void> = this.create(root, id, tabId)
      .then((page) => {
        group.opened.push(tabId)
        if (!background) this.select(root, id, tabId)
        else this.pushState(root, id)
        if (url !== 'about:blank') void this.load(page, root, id, url)
      })
      .catch((err: unknown) => {
        group.ids = group.ids.filter((t) => t !== tabId)
        mainLogger()?.debug('main/browser', 'Tab could not be opened', { error: err instanceof Error ? err.message : String(err) })
        this.pushState(root, id)
      })
      .finally(() => group.pending.delete(opening))
    group.pending.add(opening)
    return opening
  }

  private closeTab(root: string, id: string, tabId: string): void {
    const group = this.group(root, id)
    const at = group.ids.indexOf(tabId)
    if (at === -1) return
    if (group.ids.length === 1) throw new Error('This is the only tab. Close the browser instead.')
    group.ids.splice(at, 1)
    this.destroyPage(key(root, tabId))
    // Closing the tab in front shows its neighbour: the one that took its position, or the last.
    if (group.active === tabId) this.select(root, id, group.ids[Math.min(at, group.ids.length - 1)] ?? id)
    else this.pushState(root, id)
  }

  // ---- pages ----------------------------------------------------------------

  private async load(page: ManagedPage, root: string, id: string, url: string): Promise<void> {
    try {
      await page.load(url)
    } catch (err) {
      // A failed or superseded load shows as the page's own error state; nothing to report to the address bar.
      mainLogger()?.debug('main/browser', 'Page load failed', { error: err instanceof Error ? err.message : String(err) })
    }
    this.pushState(root, id)
  }

  /** `call` is what runs next, which decides whether a crashed page reloads its old address first. */
  private async ensure(root: string, id: string, tabId: string, call: Pick<BrowserCall, 'action' | 'args'>): Promise<ManagedPage> {
    const k = key(root, tabId)
    const existing = this.pages.get(k)
    if (existing !== undefined && !existing.crashed) return existing
    if (existing !== undefined) {
      // A crashed renderer loses the driver's CDP domains: start over on the same address,
      // unless the call navigates anyway. The reload is bounded so the call cannot outlast the agent's wait.
      const url = crashReloadUrl(existing.url, call)
      this.destroyPage(k)
      const page = await this.create(root, id, tabId)
      if (url !== undefined) await withTimeout(page.load(url).catch(() => undefined), CRASH_RELOAD_TIMEOUT_MS)
      return page
    }
    return this.create(root, id, tabId)
  }

  private create(root: string, id: string, tabId: string): Promise<ManagedPage> {
    const k = key(root, tabId)
    const pending = this.creating.get(k)
    if (pending !== undefined && !pending.flag.cancelled) return pending.promise
    const flag = { cancelled: false }
    const promise = this.build(root, id, tabId, () => flag.cancelled).finally(() => {
      if (this.creating.get(k)?.promise === promise) this.creating.delete(k)
    })
    this.creating.set(k, { promise, flag })
    return promise
  }

  private async build(root: string, id: string, tabId: string, cancelled: () => boolean): Promise<ManagedPage> {
    const browserKey = key(root, id)
    const page: ManagedPage = this.makePage({
      partition: `persist:eng-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`,
      push: () => this.pushState(root, id),
      askOperator: (d) => this.askOperator(root, id, d),
      emulation: {
        initial: this.emulations.get(browserKey) ?? {},
        changed: (state) => {
          // A page closed (or cancelled mid-build) while an emulate was in flight must not bring its entry back.
          if (!page.isDestroyed && !cancelled()) this.emulations.set(browserKey, state)
        },
      },
      rules: {
        initial: this.rules.get(browserKey) ?? [],
        changed: (rules) => {
          if (page.isDestroyed || cancelled()) return
          if (rules.length === 0) this.rules.delete(browserKey)
          else this.rules.set(browserKey, rules)
        },
      },
      credentials: this.credentials.get(browserKey),
      openTab: (url, background) => void this.openTab(root, id, url, background),
    })
    try {
      // Only the tab in front takes the pane's place; any other starts parked.
      const front = this.groups.get(browserKey)?.active ?? id
      page.place(tabId === front ? (this.placements.get(browserKey) ?? null) : null)
      page.setOccluded(this.occluded)
      await page.start()
      if (cancelled()) throw new Error('The browser was closed.')
    } catch (err) {
      page.destroy()
      throw err
    }
    this.pages.set(key(root, tabId), page)
    return page
  }

  /** Close a browser: every tab, and everything remembered for it. */
  private destroyBrowser(root: string, id: string): void {
    const browserKey = key(root, id)
    for (const tabId of this.groups.get(browserKey)?.ids ?? [id]) this.destroyPage(key(root, tabId))
    for (const map of this.remembered()) map.delete(browserKey)
  }

  /** Destroy one tab's page, or cancel it if it is still being built. What the browser remembers is kept. */
  private destroyPage(k: string): void {
    const pending = this.creating.get(k)
    if (pending !== undefined) {
      pending.flag.cancelled = true
      this.creating.delete(k)
    }
    const page = this.pages.get(k)
    this.pages.delete(k)
    page?.destroy()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Waits for `promise`, but no longer than `ms`. */
function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise.then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}
