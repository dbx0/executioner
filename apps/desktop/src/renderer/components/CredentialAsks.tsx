import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Hash, KeyRound, UserRound, type LucideIcon } from 'lucide-react'
import { credentialError, credentialsApi, type CredentialAsk } from '../api/credentials.js'
import { eventsUrl, type EngineConnection } from '../lib/connection.js'
import { parseEngineEvent } from '../lib/events.js'
import { refreshLogMasks } from '../lib/log.js'
import { useApp } from '../store.js'
import { CodeBoxes } from './CodeBoxes.js'
import { CredentialFields, SECRET_LABEL, draftComplete, emptyDraft } from './CredentialFields.js'
import { Button } from './ui/button.js'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from './ui/dialog.js'
import { Input } from './ui/input.js'
import { Segmented } from './ui/segmented.js'
import { Spinner } from './ui/spinner.js'

/** An ask, with the engagement it came from. */
interface Pending {
  ask: CredentialAsk
  root: string
}

const keyOf = (root: string, c: EngineConnection): string => `${root}\n${c.port}\n${c.token}`

/**
 * Follow the credential asks of every open engagement. An agent in a background
 * engagement that needs a credential must still reach the operator, so each
 * engine gets its own socket, and the asks already pending when an engagement
 * opens are fetched once.
 */
function useCredentialAsks(): { pending: Pending[]; drop: (askId: string) => void } {
  const open = useApp((s) => s.open)
  const sockets = useRef(new Map<string, WebSocket>())
  const [pending, setPending] = useState<Pending[]>([])
  const key = open.map((e) => keyOf(e.root, e.connection)).join('\0')

  const drop = useCallback((askId: string) => setPending((list) => list.filter((p) => p.ask.id !== askId)), [])

  useEffect(() => {
    const live = sockets.current
    const wanted = new Map(useApp.getState().open.map((e) => [keyOf(e.root, e.connection), e] as const))
    for (const [k, ws] of live) {
      if (wanted.has(k)) continue
      ws.close()
      live.delete(k)
    }
    for (const [k, e] of wanted) {
      if (live.has(k)) continue
      const root = e.root
      const add = (ask: CredentialAsk): void =>
        setPending((list) => (list.some((p) => p.ask.id === ask.id) ? list : [...list, { ask, root }]))
      const ws = new WebSocket(eventsUrl(e.connection))
      ws.onmessage = (m) => {
        const ev = parseEngineEvent(String(m.data))
        if (ev?.type !== 'credential') return
        if (ev.nodeId === 'answered') return drop(ev.executionId)
        if (ev.nodeId !== 'ask') return
        try {
          add(JSON.parse(ev.data) as CredentialAsk)
        } catch {
          /* ignore a malformed payload */
        }
      }
      live.set(k, ws)
      void credentialsApi(e.client)
        .asks()
        .then((asks) => asks.forEach(add))
        .catch(() => undefined)
    }
  }, [key, drop])

  useEffect(() => {
    const live = sockets.current
    return () => {
      for (const ws of live.values()) ws.close()
      live.clear()
    }
  }, [])

  // An engagement that closed takes its asks with it.
  return { pending: pending.filter((p) => open.some((e) => e.root === p.root)), drop }
}

/** A header credential is nearly always an API key; say so when its name does, and name the header otherwise. */
const isApiKey = (headerName: string): boolean => /key|token|secret/i.test(headerName)

/** How the pop-up presents each kind of ask: its title, its icon, and the sentence naming what is needed. */
function presentation(ask: CredentialAsk): { title: string; icon: LucideIcon; needs: string } {
  switch (ask.kind) {
    case 'code':
      return { title: 'Verification code requested', icon: Hash, needs: `the ${String(ask.digits ?? 6)}-digit code` }
    case 'login':
      return { title: 'Login requested', icon: UserRound, needs: 'the login' }
    case 'basic':
      return { title: 'Login requested', icon: UserRound, needs: 'the HTTP basic auth login' }
    case 'bearer':
      return { title: 'Access token requested', icon: KeyRound, needs: 'an access token' }
    case 'header':
      return isApiKey(ask.headerName)
        ? { title: 'API key requested', icon: KeyRound, needs: 'an API key' }
        : { title: 'Header value requested', icon: KeyRound, needs: `a value for the ${ask.headerName} header` }
  }
}

/**
 * The pop-up an agent's request_credential raises, mounted once for the whole
 * app. The agent has already decided what the credential is for (its type, its
 * host, its name), so the operator is asked only for what the agent cannot
 * know: the username and the secret. Closing it leaves the ask pending behind a
 * small button, so a request never disappears unanswered.
 */
export function CredentialAsks(): JSX.Element | null {
  const { pending, drop } = useCredentialAsks()
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const shown = pending.find((p) => !hidden.has(p.ask.id))

  if (pending.length === 0) return null
  if (shown === undefined) {
    return (
      <Button
        variant="glass"
        size="sm"
        className="fixed bottom-4 right-4 z-50 shadow-floating"
        onClick={() => setHidden(new Set())}
      >
        <KeyRound className="size-3.5 text-attention" strokeWidth={1.75} />
        {pending.length === 1 ? '1 credential request' : `${String(pending.length)} credential requests`}
      </Button>
    )
  }
  return (
    <CredentialAskModal
      key={shown.ask.id}
      pending={shown}
      onLater={() => setHidden((set) => new Set([...set, shown.ask.id]))}
      onDone={() => drop(shown.ask.id)}
    />
  )
}

function CredentialAskModal({
  pending,
  onLater,
  onDone,
}: {
  pending: Pending
  onLater: () => void
  onDone: () => void
}): JSX.Element {
  const { ask, root } = pending
  const engagement = useApp((s) => s.open.find((e) => e.root === root))
  const [draft, setDraft] = useState(() => ({
    ...emptyDraft(),
    name: ask.name,
    kind: ask.kind,
    host: ask.host,
    username: ask.username,
    headerName: ask.headerName,
    includeSubdomains: ask.includeSubdomains,
    allowInvalidCert: ask.allowInvalidCert,
  }))
  const [persist, setPersist] = useState<'save' | 'session'>('save')
  const [options, setOptions] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const needsUser = draft.kind === 'basic' || draft.kind === 'login'
  const isCode = ask.kind === 'code'
  const digits = ask.digits ?? 6
  const { title, icon: Icon, needs } = presentation(ask)

  const answer = async (decision: 'save' | 'deny'): Promise<void> => {
    if (engagement === undefined) return onDone()
    setBusy(true)
    setError(null)
    try {
      await credentialsApi(engagement.client).answer(
        ask.id,
        decision === 'deny' ? { decision } : { decision, persist: persist === 'save', ...draft },
      )
      refreshLogMasks()
      onDone()
    } catch (e) {
      setError(credentialError(e))
      // A refused answer is usually about a field only the options show.
      if (!isCode) setOptions(true)
    } finally {
      setBusy(false)
    }
  }

  // A code is complete when every box is filled; anything else when its type has what it needs.
  const ready = isCode ? draft.secret.length === digits : draftComplete(draft)
  const submit = (): void => {
    if (ready && !busy) void answer('save')
  }
  const onEnter = (e: { key: string; preventDefault: () => void }): void => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    submit()
  }
  return (
    <Dialog onClose={onLater} dismissable={!busy} size="sm">
      <DialogHeader
        icon={<Icon className="size-4 shrink-0 text-attention" strokeWidth={1.75} />}
        title={title}
        {...(engagement === undefined ? {} : { description: engagement.name })}
      />
      <DialogBody className="flex flex-col gap-3">
        <div className="flex flex-col gap-1 text-[13px]">
          <p>
            An agent needs {needs} for <span className="font-mono">{ask.host}</span>
          </p>
          <p className="whitespace-pre-wrap break-words text-[12.5px] text-muted-foreground">{ask.reason}</p>
          {ask.scopeStatus === 'out-of-scope' && (
            <p className="text-[12.5px] text-destructive">This host is out of scope for the engagement.</p>
          )}
          {ask.replacesId !== undefined && (
            <p className="text-[12.5px] text-attention">The saved credential was rejected. Saving replaces it.</p>
          )}
        </div>

        {isCode ? (
          <CodeBoxes length={digits} value={draft.secret} onChange={(secret) => setDraft({ ...draft, secret })} onComplete={submit} disabled={busy} />
        ) : options ? (
          <>
            <CredentialFields draft={draft} onChange={setDraft} onSubmit={submit} />
            <Segmented
              label="Where to keep it"
              size="sm"
              value={persist}
              onChange={setPersist}
              options={[
                { value: 'save', label: 'Save to this engagement' },
                { value: 'session', label: 'This agent session only' },
              ]}
            />
          </>
        ) : (
          <div className="flex flex-col gap-3">
            {needsUser && (
              <label className="flex flex-col gap-1.5 text-[13px]">
                Username
                <Input
                  className="h-8"
                  spellCheck={false}
                  autoComplete="off"
                  autoFocus={draft.username === ''}
                  value={draft.username}
                  onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                  onKeyDown={onEnter}
                />
              </label>
            )}
            <label className="flex flex-col gap-1.5 text-[13px]">
              {draft.kind === 'header' ? <span className="font-mono">{draft.headerName}</span> : SECRET_LABEL[draft.kind]}
              <Input
                type="password"
                className={needsUser ? 'h-8' : 'h-8 font-mono'}
                autoComplete="new-password"
                autoFocus={!needsUser || draft.username !== ''}
                value={draft.secret}
                onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
                onKeyDown={onEnter}
              />
            </label>
          </div>
        )}
        <p className={isCode ? 'text-center text-[12px] text-muted-foreground' : 'text-[12px] text-muted-foreground'}>
          {isCode
            ? 'The agent never sees the code. It is typed into the page once and not saved.'
            : 'The agent never sees this value. It is sent only to that host.'}
        </p>
        {error !== null && <p className="text-[12px] text-status-error">{error}</p>}
      </DialogBody>
      <DialogFooter>
        {!options && !isCode && (
          <Button variant="ghost" size="sm" className="mr-auto" disabled={busy} onClick={() => setOptions(true)}>
            Options
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void answer('deny')}>
          Deny
        </Button>
        <Button size="sm" disabled={busy || !ready} onClick={submit}>
          {busy && <Spinner size="sm" />}
          Save
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
