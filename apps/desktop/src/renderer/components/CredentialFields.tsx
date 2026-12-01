import type { JSX } from 'react'
import type { CredentialDraft, CredentialKind } from '../api/credentials.js'
import { Checkbox } from './ui/checkbox.js'
import { Input } from './ui/input.js'
import { Select } from './ui/select.js'

export const KIND_LABELS: Record<CredentialKind, string> = {
  basic: 'HTTP basic auth',
  bearer: 'Bearer token',
  header: 'Custom header',
  login: 'Login form',
  code: 'One-time code',
}

/** The types that can be saved. A one-time code is spent on use, so it is only ever asked for. */
const KIND_OPTIONS = (Object.keys(KIND_LABELS) as CredentialKind[])
  .filter((value) => value !== 'code')
  .map((value) => ({ value, label: KIND_LABELS[value] }))

export const SECRET_LABEL: Record<CredentialKind, string> = {
  basic: 'Password',
  bearer: 'Token',
  header: 'Header value',
  login: 'Password',
  code: 'Code',
}

export const emptyDraft = (): CredentialDraft => ({
  name: '',
  kind: 'basic',
  host: '',
  includeSubdomains: false,
  username: '',
  headerName: '',
  secret: '',
  allowInvalidCert: false,
})

/** Whether the draft has everything its type needs. `secretOptional` is an edit that keeps the stored secret. */
export function draftComplete(draft: CredentialDraft, secretOptional = false): boolean {
  if (draft.name.trim() === '' || draft.host.trim() === '') return false
  if ((draft.kind === 'basic' || draft.kind === 'login') && draft.username.trim() === '') return false
  if (draft.kind === 'header' && draft.headerName.trim() === '') return false
  return secretOptional || draft.secret !== ''
}

function Field({ label, hint, children }: { label: string; hint?: string; children: JSX.Element }): JSX.Element {
  return (
    <label className="flex flex-col gap-1.5 text-[13px]">
      <span className="flex items-baseline gap-2">
        {label}
        {hint !== undefined && <span className="text-[11px] text-muted-foreground">{hint}</span>}
      </span>
      {children}
    </label>
  )
}

/**
 * The fields of one vault credential, shared by the pop-up an agent raises and
 * the add and edit dialogs on the Credentials page. The secret is a password
 * input and is never prefilled: a stored value cannot be read back, only replaced.
 */
export function CredentialFields({
  draft,
  onChange,
  secretPlaceholder,
  autoFocusSecret = false,
  onSubmit,
}: {
  draft: CredentialDraft
  onChange: (draft: CredentialDraft) => void
  secretPlaceholder?: string
  autoFocusSecret?: boolean
  onSubmit?: () => void
}): JSX.Element {
  const set = <K extends keyof CredentialDraft>(key: K, value: CredentialDraft[K]): void => onChange({ ...draft, [key]: value })
  const needsUser = draft.kind === 'basic' || draft.kind === 'login'
  const header = draft.kind !== 'login'
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name" hint="how agents refer to it">
          <Input className="h-8 font-mono" spellCheck={false} placeholder="staging-basic" value={draft.name} onChange={(e) => set('name', e.target.value)} />
        </Field>
        <Field label="Type">
          <Select ariaLabel="Credential type" value={draft.kind} onValueChange={(v) => set('kind', v as CredentialKind)} options={KIND_OPTIONS} />
        </Field>
      </div>
      <Field label="Host" hint="the only place it is ever sent">
        <Input className="h-8 font-mono" spellCheck={false} placeholder="staging.example.com" value={draft.host} onChange={(e) => set('host', e.target.value)} />
      </Field>
      {draft.kind === 'header' && (
        <Field label="Header name">
          <Input className="h-8 font-mono" spellCheck={false} placeholder="X-Api-Key" value={draft.headerName} onChange={(e) => set('headerName', e.target.value)} />
        </Field>
      )}
      {needsUser && (
        <Field label="Username">
          <Input className="h-8" spellCheck={false} autoComplete="off" value={draft.username} onChange={(e) => set('username', e.target.value)} />
        </Field>
      )}
      <Field label={SECRET_LABEL[draft.kind]}>
        <Input
          type="password"
          className="h-8"
          autoComplete="new-password"
          autoFocus={autoFocusSecret}
          placeholder={secretPlaceholder ?? ''}
          value={draft.secret}
          onChange={(e) => set('secret', e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && onSubmit !== undefined) {
              e.preventDefault()
              onSubmit()
            }
          }}
        />
      </Field>
      <div className="flex flex-col gap-2 pt-1 text-[13px]">
        <label className="flex items-center gap-2">
          <Checkbox checked={draft.includeSubdomains} onCheckedChange={(v) => set('includeSubdomains', v)} />
          Include subdomains
        </label>
        {header && (
          <label className="flex items-center gap-2">
            <Checkbox checked={draft.allowInvalidCert} onCheckedChange={(v) => set('allowInvalidCert', v)} />
            Accept an invalid certificate from this host
          </label>
        )}
      </div>
    </div>
  )
}
