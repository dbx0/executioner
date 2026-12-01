import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** The slice of Electron's safeStorage this needs, so tests can stand in for the OS keychain. */
export interface KeyWrapper {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
  /** Linux only: `basic_text` means there is no keyring and the "encryption" is a fixed password. */
  getSelectedStorageBackend?(): string
}

const RAW_PREFIX = 'raw1:'
const WRAPPED_PREFIX = 'safe1:'
const KEY_BYTES = 32

/** True when wrapping a key with safeStorage actually protects it. */
function canWrap(wrapper: KeyWrapper): boolean {
  try {
    if (!wrapper.isEncryptionAvailable()) return false
    return wrapper.getSelectedStorageBackend?.() !== 'basic_text'
  } catch {
    return false
  }
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${text}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* no POSIX permissions here */
  }
}

/**
 * The credential vault's key, base64, to hand each engine in its environment.
 *
 * The key lives in one file under the user directory. With an OS keychain it is
 * stored wrapped by safeStorage, so the file alone opens nothing; without one it
 * is stored raw and owner-only, which is as much as this machine can offer. A
 * raw key written before a keychain was available is wrapped on the next start.
 *
 * Returns undefined when a wrapped key cannot be unwrapped (the keychain entry
 * is gone). The saved credentials are then unreadable; nothing is overwritten,
 * so restoring the keychain restores them.
 */
export function resolveVaultKey(wrapper: KeyWrapper, path: string): string | undefined {
  const wrap = canWrap(wrapper)
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8').trim()
    if (text.startsWith(WRAPPED_PREFIX)) {
      try {
        const key = wrapper.decryptString(Buffer.from(text.slice(WRAPPED_PREFIX.length), 'base64'))
        return Buffer.from(key, 'base64').length === KEY_BYTES ? key : undefined
      } catch {
        return undefined
      }
    }
    if (text.startsWith(RAW_PREFIX)) {
      const key = text.slice(RAW_PREFIX.length)
      if (Buffer.from(key, 'base64').length !== KEY_BYTES) return undefined
      if (wrap) write(path, WRAPPED_PREFIX + wrapper.encryptString(key).toString('base64'))
      return key
    }
    return undefined
  }
  const key = randomBytes(KEY_BYTES).toString('base64')
  write(path, wrap ? WRAPPED_PREFIX + wrapper.encryptString(key).toString('base64') : RAW_PREFIX + key)
  return key
}
