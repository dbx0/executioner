import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserCall } from '@exe/protocol'
import { BrowserManager, MAX_TABS, type BrowserState, type ManagedPage, type PageInit } from './manager'

/** A page with no native view: it records where it was placed and what ran on it. */
class FakePage {
  url = 'about:blank'
  title = ''
  placed: unknown = undefined
  isDestroyed = false
  crashed = false
  ran: { action: string; args: Record<string, unknown> }[] = []
  /** What the next driver call does besides answering, such as a click that opens a window. */
  onRun: ((action: string) => void) | undefined
  constructor(readonly init: PageInit) {}
  driver = {
    run: async (action: string, args: Record<string, unknown>): Promise<unknown> => {
      this.ran.push({ action, args })
      this.onRun?.(action)
      return { url: this.url, title: this.title }
    },
  }
  place(bounds: unknown): void {
    this.placed = bounds
  }
  setOccluded(): void {}
  repaint(): void {}
  async start(): Promise<void> {}
  async load(url: string): Promise<void> {
    this.url = url
    this.title = `Title of ${url}`
    this.init.push()
  }
  back(): void {}
  forward(): void {}
  stop(): void {}
  reload(): void {}
  destroy(): void {
    this.isDestroyed = true
  }
  state() {
    return { url: this.url, title: this.title, loading: false, canGoBack: false, canGoForward: false, crashed: false }
  }
}

const ROOT = '/eng'
const BOUNDS = { x: 0, y: 40, width: 800, height: 600 }

function setup() {
  const pages: FakePage[] = []
  const states: BrowserState[] = []
  const manager = new BrowserManager(
    {} as BrowserWindow,
    (_root, _id, state) => states.push(state),
    async () => ({ accept: true }),
    (init) => {
      const page = new FakePage(init)
      pages.push(page)
      return page as unknown as ManagedPage
    },
  )
  const call = (action: BrowserCall['action'], args: Record<string, unknown> = {}): Promise<unknown> =>
    manager.run(ROOT, { id: 'c', browserId: 'b1', action, args, agent: true })
  const tabs = async (): Promise<{ index: number; url: string; active: boolean }[]> => ((await call('tabs')) as { tabs: { index: number; url: string; active: boolean }[] }).tabs
  return { manager, pages, states, call, tabs }
}

describe('BrowserManager tabs', () => {
  it('a browser starts with one tab, which takes the pane', async () => {
    const { manager, pages, tabs } = setup()
    manager.place(ROOT, 'b1', BOUNDS)
    expect(await tabs()).toEqual([{ index: 1, url: 'about:blank', title: '', active: true }])
    expect(pages).toHaveLength(1)
    expect(pages[0]?.placed).toEqual(BOUNDS)
  })

  it('a link that asks for a new window opens a tab in front, and the first page is left as it was', async () => {
    const { manager, pages, states, call, tabs } = setup()
    manager.place(ROOT, 'b1', BOUNDS)
    await call('navigate', { url: 'https://app.test/' })
    pages[0]!.url = 'https://app.test/'
    pages[0]!.init.openTab('https://app.test/docs', false)
    await vi.waitFor(() => expect(pages).toHaveLength(2))
    await vi.waitFor(async () => expect(await tabs()).toHaveLength(2))

    expect(await tabs()).toEqual([
      { index: 1, url: 'https://app.test/', title: '', active: false },
      { index: 2, url: 'https://app.test/docs', title: 'Title of https://app.test/docs', active: true },
    ])
    // The new tab has the pane; the page behind it is parked, not navigated away or destroyed.
    expect(pages[1]?.placed).toEqual(BOUNDS)
    expect(pages[0]?.placed).toBeNull()
    expect(pages[0]?.isDestroyed).toBe(false)
    expect(states.at(-1)?.tabs.map((t) => t.active)).toEqual([false, true])
    expect(states.at(-1)?.url).toBe('https://app.test/docs')
  })

  it('a background tab opens without taking the pane', async () => {
    const { manager, pages, call, tabs } = setup()
    manager.place(ROOT, 'b1', BOUNDS)
    await call('snapshot')
    pages[0]!.init.openTab('https://app.test/docs', true)
    await vi.waitFor(async () => expect(await tabs()).toHaveLength(2))
    expect((await tabs()).map((t) => t.active)).toEqual([true, false])
    expect(pages[0]?.placed).toEqual(BOUNDS)
    expect(pages[1]?.placed).toBeNull()
  })

  it("tells the agent when its own action opened a tab, and acts on that tab from then on", async () => {
    const { pages, call } = setup()
    await call('snapshot')
    pages[0]!.onRun = (action) => {
      if (action === 'click') pages[0]!.init.openTab('https://app.test/docs', false)
    }
    const result = (await call('click', { ref: 'g1e2' })) as { url: string; openedTab?: { index: number; active: boolean; tabs: number } }
    expect(result.openedTab).toEqual({ index: 2, active: true, tabs: 2 })
    expect(result.url).toBe('https://app.test/docs')
    // An ordinary click reports no tab.
    expect(await call('click', { ref: 'g1e2' })).not.toHaveProperty('openedTab')

    await call('snapshot')
    expect(pages[1]?.ran.map((r) => r.action)).toEqual(['click', 'snapshot'])
    expect(pages[0]?.ran.filter((r) => r.action === 'snapshot')).toHaveLength(1)
  })

  it('the agent can switch between tabs, open one and close one', async () => {
    const { pages, call, tabs } = setup()
    await call('new_tab', { url: 'https://app.test/two' })
    expect((await tabs()).map((t) => t.active)).toEqual([false, true])

    await call('select_tab', { index: 1 })
    await call('snapshot')
    expect(pages[0]?.ran.map((r) => r.action)).toEqual(['snapshot'])

    await call('close_tab', { index: 2 })
    expect(await tabs()).toHaveLength(1)
    expect(pages[1]?.isDestroyed).toBe(true)

    await expect(call('close_tab', { index: 1 })).rejects.toThrow(/only tab/)
    await expect(call('select_tab', { index: 5 })).rejects.toThrow(/No tab 5/)
    await expect(call('new_tab', { url: 'file:///etc/passwd' })).rejects.toThrow(/http and https/)
  })

  it('closing the tab in front shows its neighbour in the pane', async () => {
    const { manager, pages, call, tabs } = setup()
    manager.place(ROOT, 'b1', BOUNDS)
    await call('new_tab', { url: 'https://app.test/two' })
    await manager.operator(ROOT, 'b1', { closeTab: 'b1.1' })
    expect((await tabs()).map((t) => t.active)).toEqual([true])
    expect(pages[0]?.placed).toEqual(BOUNDS)
  })

  it('the operator drives the tab strip: new, select and close', async () => {
    const { manager, pages, states, call } = setup()
    manager.place(ROOT, 'b1', BOUNDS)
    await call('snapshot')
    await manager.operator(ROOT, 'b1', 'newTab')
    expect(states.at(-1)?.tabs.map((t) => t.id)).toEqual(['b1', 'b1.1'])
    await manager.operator(ROOT, 'b1', { selectTab: 'b1' })
    expect(states.at(-1)?.tabs.map((t) => t.active)).toEqual([true, false])
    expect(pages[0]?.placed).toEqual(BOUNDS)
    // The address bar navigates the tab in front.
    await manager.operator(ROOT, 'b1', { navigate: 'https://app.test/x' })
    expect(pages[0]?.url).toBe('https://app.test/x')
    expect(pages[1]?.url).toBe('about:blank')
  })

  it('gives every tab the browser-wide settings: credentials reach the tabs behind, and a new tab starts with them', async () => {
    const { pages, call } = setup()
    await call('new_tab')
    const credentials = [{ name: 'staging' }]
    await call('credentials', { credentials })
    expect(pages.map((p) => p.ran.some((r) => r.action === 'credentials'))).toEqual([true, true])
    await call('new_tab')
    expect(pages[2]?.init.credentials).toEqual(credentials)
  })

  it('stops a page from opening tabs without end', async () => {
    const { pages, call, tabs } = setup()
    await call('snapshot')
    for (let i = 0; i < MAX_TABS + 5; i++) pages[0]!.init.openTab(`https://app.test/${String(i)}`, true)
    await vi.waitFor(async () => expect(await tabs()).toHaveLength(MAX_TABS))
  })

  it('closing the browser destroys every tab', async () => {
    const { pages, call } = setup()
    await call('new_tab')
    await call('close')
    expect(pages.map((p) => p.isDestroyed)).toEqual([true, true])
  })
})
