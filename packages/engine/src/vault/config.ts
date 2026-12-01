import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { globalLayout } from '@exe/protocol'

export interface VaultConfig {
  /** Route agent terminals through the injecting proxy. On unless the operator turns it off. */
  proxy: boolean
}

const DEFAULTS: VaultConfig = { proxy: true }

/** The user-level vault settings. A missing or unreadable file means the defaults. */
export function readVaultConfig(path: string = globalLayout.vaultConfig()): VaultConfig {
  try {
    if (!existsSync(path)) return { ...DEFAULTS }
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<VaultConfig>
    return { proxy: typeof raw.proxy === 'boolean' ? raw.proxy : DEFAULTS.proxy }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeVaultConfig(config: VaultConfig, path: string = globalLayout.vaultConfig()): VaultConfig {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  return config
}

/** Read at every agent launch, so the switch applies to the next terminal without a restart. */
export function isVaultProxyEnabled(): boolean {
  return readVaultConfig().proxy
}
