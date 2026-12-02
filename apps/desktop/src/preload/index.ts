import { contextBridge, ipcRenderer } from 'electron'

// The only surface the renderer sees. Everything else is plain HTTP to the engine.
contextBridge.exposeInMainWorld('executioner', {
  pickFolder: (): Promise<string | undefined> => ipcRenderer.invoke('pick-folder'),
  openProject: (req: {
    dir: string
    create: boolean
    name?: string
    icon?: string
    description?: string
    scope?: string
  }) =>
    // The main process answers a failed open with `{ error }` instead of
    // rejecting (see its handler); rethrow it here so callers still just catch.
    (
      ipcRenderer.invoke('open-project', req) as Promise<
        { port: number; token: string; projectRoot: string } | { error: string }
      >
    ).then((result) => {
      if ('error' in result) throw new Error(result.error)
      return result
    }),
  // Closing an engagement tab stops that project's engine; the others keep
  // running, so a background scan is not collateral damage.
  closeProject: (req: { dir: string }): void => ipcRenderer.send('close-project', req),
  checkAgents: () => ipcRenderer.invoke('check-agents') as Promise<{ id: string; installed: boolean }[]>,
  // Verify a backend without an engagement: the engine runs one-shot in the main
  // process, so onboarding can prove a connection before a workspace exists.
  testBackend: (req: { profile: unknown; createWorkdir?: boolean }) => ipcRenderer.invoke('test-backend', req),
  enrollSsh: (req: { host: string; user: string; password: string; port?: number }) =>
    ipcRenderer.invoke('enroll-ssh', req),
  // ~/.ssh hosts and keys, this machine's username, local docker images — so the
  // connection form can prefill and offer instead of asking the user to type.
  connectionHints: () => ipcRenderer.invoke('connection-hints'),
  // Engagement photo badge: picked, stored inside the engagement folder, and
  // read back from there every time it is opened.
  pickEngagementPhoto: (): Promise<string | null> => ipcRenderer.invoke('pick-engagement-photo'),
  readEngagementPhoto: (req: { root: string }): Promise<string | null> =>
    ipcRenderer.invoke('read-engagement-photo', req),
  writeEngagementPhoto: (req: { root: string; dataUrl: string }): Promise<string | null> =>
    ipcRenderer.invoke('write-engagement-photo', req),
  clearEngagementPhoto: (req: { root: string }): void => ipcRenderer.send('clear-engagement-photo', req),
  // Embedded browser: main owns the native views; the renderer reports where a
  // pane sits, drives the address bar and hears the page's state.
  browser: {
    place: (req: {
      root: string
      id: string
      bounds: { x: number; y: number; width: number; height: number } | null
    }): void => ipcRenderer.send('browser-place', req),
    setOccluded: (occluded: boolean): void => ipcRenderer.send('browser-occluded', { occluded }),
    operator: (req: {
      root: string
      id: string
      op: 'back' | 'forward' | 'reload' | 'stop' | 'newTab' | { navigate: string } | { selectTab: string } | { closeTab: string }
    }): Promise<void> => ipcRenderer.invoke('browser-operator', req) as Promise<void>,
    onState: (
      listener: (e: {
        root: string
        id: string
        state: {
          url: string
          title: string
          loading: boolean
          canGoBack: boolean
          canGoForward: boolean
          crashed: boolean
          tabs: { id: string; url: string; title: string; loading: boolean; active: boolean }[]
        }
      }) => void,
    ): (() => void) => {
      const handler = (_event: unknown, e: Parameters<typeof listener>[0]): void => listener(e)
      ipcRenderer.on('browser-state', handler)
      return () => ipcRenderer.removeListener('browser-state', handler)
    },
  },
  // Startup update notice: the newer release, if any, its download with
  // progress, and the restart that installs it.
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  downloadUpdate: (): Promise<void> => ipcRenderer.invoke('download-update') as Promise<void>,
  onUpdateProgress: (listener: (p: { received: number; total: number | null }) => void): (() => void) => {
    const handler = (_event: unknown, p: Parameters<typeof listener>[0]): void => listener(p)
    ipcRenderer.on('update-progress', handler)
    return () => ipcRenderer.removeListener('update-progress', handler)
  },
  installUpdate: (): Promise<void> => ipcRenderer.invoke('install-update') as Promise<void>,
  // Startup splash: how far the session restore has got, and when the app is
  // ready to show.
  startup: {
    progress: (fraction: number): void => ipcRenderer.send('startup-progress', fraction),
    ready: (): void => ipcRenderer.send('startup-ready'),
  },
  setAppearance: (mode: 'light' | 'dark'): void => ipcRenderer.send('set-appearance', mode),
  // App log: the renderer's own lines go to main, which owns the session file;
  // the Logs page reads sessions back, flips verbose mode and exports.
  log: {
    write: (line: { lvl: string; src?: string; msg: string; data?: Record<string, unknown> }): void =>
      ipcRenderer.send('log-write', line),
    sessions: () => ipcRenderer.invoke('log-sessions'),
    currentSession: () => ipcRenderer.invoke('log-current-session'),
    read: (req: { id: string; limit?: number }) => ipcRenderer.invoke('log-read', req),
    getVerbose: (): Promise<boolean> => ipcRenderer.invoke('log-get-verbose') as Promise<boolean>,
    setVerbose: (verbose: boolean): Promise<void> => ipcRenderer.invoke('log-set-verbose', verbose) as Promise<void>,
    refreshMasks: (): void => ipcRenderer.send('log-refresh-masks'),
    openFolder: (): Promise<string> => ipcRenderer.invoke('log-open-folder') as Promise<string>,
    previousCrash: () => ipcRenderer.invoke('log-previous-crash'),
    exportLogs: (req: { includeAllSessions: boolean; includeTargets: boolean; sessionId?: string }) =>
      ipcRenderer.invoke('log-export', req),
    onLevel: (listener: (level: string) => void): (() => void) => {
      const handler = (_event: unknown, level: string): void => listener(level)
      ipcRenderer.on('log-level', handler)
      return () => ipcRenderer.removeListener('log-level', handler)
    },
  },
  // Clipboard for the terminal. xterm maps Ctrl+V to the ^V control code and
  // preventDefaults it, so the browser paste event never fires and there is no
  // native path to fall back on in a frameless window with no application menu.
  // Electron's own clipboard works regardless of secure-context rules, which
  // navigator.clipboard does not under file:// in a packaged build. Since
  // Electron 44 the module exists only in the main process, so both calls go
  // over IPC and resolve asynchronously.
  clipboardRead: (): Promise<string> => ipcRenderer.invoke('clipboard-read-text') as Promise<string>,
  clipboardWrite: (text: string): Promise<void> => ipcRenderer.invoke('clipboard-write-text', text) as Promise<void>,
  // Explorer: the two file actions that need the desktop, not the engine. Both
  // take an engagement root and a path relative to it.
  trashFile: (req: { root: string; path: string }): Promise<void> => ipcRenderer.invoke('file-trash', req) as Promise<void>,
  revealFile: (req: { root: string; path: string }): Promise<void> => ipcRenderer.invoke('file-reveal', req) as Promise<void>,
  // Window controls for the frameless window on Windows and Linux, where no
  // native buttons are drawn over the renderer's titlebar.
  platform: process.platform,
  windowControl: (action: 'minimize' | 'maximize' | 'close'): void => ipcRenderer.send('window-control', action),
  // Close confirmation: main holds every close and quit and asks here first.
  onConfirmClose: (listener: () => void): (() => void) => {
    const handler = (): void => listener()
    ipcRenderer.on('confirm-close', handler)
    return () => ipcRenderer.removeListener('confirm-close', handler)
  },
  closeConfirmShown: (): void => ipcRenderer.send('close-confirm-shown'),
  answerClose: (ok: boolean): void => ipcRenderer.send('close-confirm-answer', ok),
  onMaximizedChange: (listener: (maximized: boolean) => void): (() => void) => {
    const handler = (_event: unknown, maximized: boolean): void => listener(maximized)
    ipcRenderer.on('window-maximized', handler)
    return () => ipcRenderer.removeListener('window-maximized', handler)
  },
})
