import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import type { AxiosInstance } from 'axios'
import { KeyRound, Plus, Trash2 } from 'lucide-react'
import { credentialError, credentialsApi, type Credential, type CredentialDraft } from '../../api/credentials.js'
import { CredentialFields, KIND_LABELS, draftComplete, emptyDraft } from '../../components/CredentialFields.js'
import { Button } from '../../components/ui/button.js'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../../components/ui/dialog.js'
import { Skeleton } from '../../components/ui/skeleton.js'
import { Spinner } from '../../components/ui/spinner.js'
import { Switch } from '../../components/ui/switch.js'
import { parseEngineEvent } from '../../lib/events.js'
import { eventsUrl } from '../../lib/connection.js'
import { refreshLogMasks } from '../../lib/log.js'
import { useApp } from '../../store.js'
import { GroupLabel, IconTile, PageHeading, Row, SettingsNote, Tag } from './parts.js'

/** "3 days ago" for a last-used stamp, or a plain word when it never was. */
function lastUsed(iso: string | null): string {
  if (iso === null) return 'Never used'
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
  if (minutes < 1) return 'Used just now'
  if (minutes < 60) return `Used ${String(minutes)} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `Used ${String(hours)} h ago`
  return `Used ${String(Math.round(hours / 24))} d ago`
}

/** Credentials: what agents in this engagement can use without reading. */
export function CredentialsSection(): JSX.Element {
  const client = useApp((s) => s.client)
  return (
    <div>
      <PageHeading
        title="Credentials"
        description="Logins, tokens and keys for this engagement's targets. Agents use them without ever seeing the values."
      />
      {client === null ? <SettingsNote>Open an engagement to manage its credentials.</SettingsNote> : <CredentialsBody client={client} />}
    </div>
  )
}

function CredentialsBody({ client }: { client: AxiosInstance }): JSX.Element {
  const connection = useApp((s) => s.connection)
  // Null until the first list settles, so an empty vault is not announced before it is known.
  const [items, setItems] = useState<Credential[] | null>(null)
  const [editing, setEditing] = useState<Credential | 'new' | null>(null)
  const [proxy, setProxy] = useState<boolean | null>(null)

  const refresh = useCallback(() => {
    void credentialsApi(client)
      .list()
      .then(setItems)
      .catch(() => setItems([]))
  }, [client])

  useEffect(refresh, [refresh])
  useEffect(() => {
    void credentialsApi(client)
      .config()
      .then((c) => setProxy(c.proxy))
      .catch(() => setProxy(null))
  }, [client])

  // A credential saved from an agent's request, or one whose session ended, shows up without a reload.
  useEffect(() => {
    if (connection === null) return
    const ws = new WebSocket(eventsUrl(connection))
    ws.onmessage = (m) => {
      const ev = parseEngineEvent(String(m.data))
      if (ev?.type === 'credential' && ev.nodeId === 'changed') refresh()
    }
    return () => ws.close()
  }, [connection, refresh])

  const remove = (c: Credential): void => {
    void credentialsApi(client)
      .remove(c.id)
      .then(() => {
        refreshLogMasks()
        refresh()
      })
  }

  return (
    <>
      <div className="mb-2 flex justify-end">
        <Button variant="glass" size="sm" onClick={() => setEditing('new')}>
          <Plus className="size-3.5" strokeWidth={2} />
          Add credential
        </Button>
      </div>

      {items === null ? (
        <Skeleton role="status" aria-label="Loading credentials" className="h-14 w-full rounded-[14px]" />
      ) : items.length === 0 ? (
        <SettingsNote>
          Nothing here yet. Add one, or let an agent ask: when it meets a login it cannot pass, a request opens for you to fill in.
        </SettingsNote>
      ) : (
        <div className="flex flex-col">
          {items.map((c) => (
            <div key={c.id} className="flex items-center gap-3 border-b border-glass-border py-3">
              <IconTile size="sm">
                <KeyRound className="size-4 text-muted-foreground" strokeWidth={1.75} />
              </IconTile>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium">
                  <span className="truncate font-mono">{c.name}</span>
                  <Tag>{KIND_LABELS[c.kind]}</Tag>
                  {c.sessionOnly && <Tag>Session only</Tag>}
                  {c.source === 'agent-request' && <Tag>Agent request</Tag>}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  <span className="font-mono">{c.host}</span>
                  {c.includeSubdomains && ' and subdomains'}
                  {c.username !== '' && `, as ${c.username}`}
                  {c.kind === 'header' && `, in ${c.headerName}`}
                  {`. ${lastUsed(c.lastUsedAt)}`}
                </div>
              </div>
              {!c.sessionOnly && (
                <Button variant="glass" size="sm" className="shrink-0" onClick={() => setEditing(c)}>
                  Edit
                </Button>
              )}
              <Button variant="ghost" size="sm" className="shrink-0" aria-label={`Delete ${c.name}`} onClick={() => remove(c)}>
                <Trash2 className="size-3.5" strokeWidth={1.75} />
              </Button>
            </div>
          ))}
        </div>
      )}

      <GroupLabel>How agents use them</GroupLabel>
      <Row
        label="Route agent terminals through the credential proxy"
        description="Adds the credential to requests for its host, from any tool the agent runs. Applies to terminals opened from now on. Off, credentials work in the built-in browser only."
      >
        <Switch
          aria-label="Route agent terminals through the credential proxy"
          checked={proxy ?? true}
          disabled={proxy === null}
          onCheckedChange={(next) => {
            setProxy(next)
            void credentialsApi(client)
              .setConfig({ proxy: next })
              .catch(() => setProxy(!next))
          }}
        />
      </Row>
      <SettingsNote className="pt-3">
        Values are encrypted on this machine and are never shown again after saving. Agents run as your user, so this keeps
        credentials out of what the model reads, not out of reach of a process that goes looking on disk.
      </SettingsNote>

      {editing !== null && (
        <CredentialDialog
          client={client}
          existing={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            refreshLogMasks()
            refresh()
          }}
        />
      )}
    </>
  )
}

function CredentialDialog({
  client,
  existing,
  onClose,
  onSaved,
}: {
  client: AxiosInstance
  existing: Credential | null
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const [draft, setDraft] = useState<CredentialDraft>(() =>
    existing === null
      ? emptyDraft()
      : {
          name: existing.name,
          kind: existing.kind,
          host: existing.host,
          includeSubdomains: existing.includeSubdomains,
          username: existing.username,
          headerName: existing.headerName,
          allowInvalidCert: existing.allowInvalidCert,
          secret: '',
        },
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = draftComplete(draft, existing !== null)

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const api = credentialsApi(client)
      if (existing === null) await api.create(draft)
      else await api.update(existing.id, draft)
      onSaved()
    } catch (e) {
      setError(credentialError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog onClose={onClose} dismissable={!busy}>
      <DialogHeader
        icon={<KeyRound className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
        title={existing === null ? 'Add credential' : `Edit ${existing.name}`}
      />
      <DialogBody className="flex flex-col gap-3">
        <CredentialFields
          draft={draft}
          onChange={setDraft}
          {...(existing === null ? {} : { secretPlaceholder: 'Leave empty to keep the saved value' })}
          onSubmit={() => ready && !busy && void save()}
        />
        {error !== null && <p className="text-[12px] text-status-error">{error}</p>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy || !ready} onClick={() => void save()}>
          {busy && <Spinner size="sm" />}
          Save
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
