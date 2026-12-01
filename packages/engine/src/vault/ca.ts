import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import tls from 'node:tls'
import { globalLayout } from '@exe/protocol'

/**
 * The local certificate authority behind the credential proxy.
 *
 * To put a credential on an HTTPS request the proxy has to terminate TLS for
 * that one host, which means presenting a certificate the agent's tools accept.
 * This CA signs those certificates, and its public half is added to the trust
 * bundle agents are launched with. It is only ever used for hosts a credential
 * is bound to; everything else is tunnelled untouched.
 *
 * Node has no certificate-signing API, so the certificates are DER-encoded
 * here. The subset is small on purpose: P-256 keys, ECDSA with SHA-256, and the
 * handful of extensions a TLS client checks.
 */

// ---- DER --------------------------------------------------------------------

function tlv(tag: number, content: Buffer): Buffer {
  const len = content.length
  let header: Buffer
  if (len < 0x80) header = Buffer.from([tag, len])
  else if (len < 0x100) header = Buffer.from([tag, 0x81, len])
  else if (len < 0x10000) header = Buffer.from([tag, 0x82, len >> 8, len & 0xff])
  else throw new Error('DER value too long')
  return Buffer.concat([header, content])
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts))
const octets = (content: Buffer): Buffer => tlv(0x04, content)
const bits = (content: Buffer, unused = 0): Buffer => tlv(0x03, Buffer.concat([Buffer.from([unused]), content]))
const bool = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]))
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, 'utf8'))
const explicit = (n: number, content: Buffer): Buffer => tlv(0xa0 | n, content)

function integer(value: Buffer): Buffer {
  let v = value
  while (v.length > 1 && v[0] === 0 && (v[1] ?? 0) < 0x80) v = v.subarray(1)
  if ((v[0] ?? 0) >= 0x80) v = Buffer.concat([Buffer.from([0]), v])
  return tlv(0x02, v)
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number)
  const bytes: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)]
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f]
    let rest = part >>> 7
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80)
      rest >>>= 7
    }
    bytes.push(...chunk)
  }
  return tlv(0x06, Buffer.from(bytes))
}

function time(date: Date): Buffer {
  const p = (n: number, width = 2): string => String(n).padStart(width, '0')
  const tail = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`
  const year = date.getUTCFullYear()
  // UTCTime through 2049, GeneralizedTime after, as RFC 5280 requires.
  return year < 2050 ? tlv(0x17, Buffer.from(p(year % 100) + tail)) : tlv(0x18, Buffer.from(p(year, 4) + tail))
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  subjectKeyId: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyId: '2.5.29.35',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
}

const name = (commonName: string): Buffer => seq(set(seq(oid(OID.commonName), utf8(commonName))))
const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  seq(oid(id), ...(critical ? [bool(true)] : []), octets(value))

function ipBytes(host: string): Buffer {
  if (isIP(host) === 4) return Buffer.from(host.split('.').map(Number))
  // Expand an IPv6 literal to its 16 bytes.
  const [head = '', tail = ''] = host.split('::')
  const h = head === '' ? [] : head.split(':')
  const t = tail === '' ? [] : tail.split(':')
  const groups = host.includes('::') ? [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t] : h
  const out = Buffer.alloc(16)
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2))
  return out
}

interface CertSpec {
  subject: string
  issuer: string
  subjectKey: KeyObject
  issuerKey: KeyObject
  issuerPublic: KeyObject
  notBefore: Date
  notAfter: Date
  ca: boolean
  /** The host a leaf is valid for. */
  host?: string
}

const keyId = (publicKey: KeyObject): Buffer =>
  createHash('sha1').update(publicKey.export({ type: 'spki', format: 'der' })).digest()

function buildCertificate(spec: CertSpec): string {
  const subjectPublic = spec.subjectKey.type === 'private' ? createPublicKey(spec.subjectKey) : spec.subjectKey
  const algorithm = seq(oid(OID.ecdsaSha256))
  const extensions: Buffer[] = [
    extension(OID.basicConstraints, true, spec.ca ? seq(bool(true)) : seq()),
    // keyCertSign + cRLSign for the CA, digitalSignature for a leaf.
    extension(OID.keyUsage, true, spec.ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7)),
    extension(OID.subjectKeyId, false, octets(keyId(subjectPublic))),
    extension(OID.authorityKeyId, false, seq(tlv(0x80, keyId(spec.issuerPublic)))),
  ]
  if (!spec.ca && spec.host !== undefined) {
    const host = spec.host.replace(/^\[|\]$/g, '')
    const san = isIP(host) !== 0 ? tlv(0x87, ipBytes(host)) : tlv(0x82, Buffer.from(host, 'ascii'))
    extensions.push(extension(OID.subjectAltName, false, seq(san)), extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))))
  }
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    algorithm,
    name(spec.issuer),
    seq(time(spec.notBefore), time(spec.notAfter)),
    name(spec.subject),
    subjectPublic.export({ type: 'spki', format: 'der' }),
    explicit(3, seq(...extensions)),
  )
  const der = seq(tbs, algorithm, bits(sign('sha256', tbs, spec.issuerKey)))
  const body = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`
}

// ---- the authority ----------------------------------------------------------

const CA_NAME = 'Executioner Credential Proxy CA'
const DAY_MS = 86_400_000
const CA_DAYS = 3650
const LEAF_DAYS = 365

export interface CertificateAuthority {
  /** The CA certificate, PEM. */
  certPem: string
  /** Path of the CA certificate alone, for tools that add to their own roots (NODE_EXTRA_CA_CERTS). */
  certPath: string
  /** Path of the system roots plus the CA, for tools that take one bundle (SSL_CERT_FILE, CURL_CA_BUNDLE). */
  bundlePath: string
  /** A TLS context presenting a certificate for `host`, signed by the CA. Cached per host. */
  contextFor(host: string): tls.SecureContext
}

/** The roots this machine already trusts, so the bundle adds to them instead of replacing them. */
function trustedRoots(): string[] {
  const roots = new Set<string>()
  const read = (type: 'default' | 'system'): void => {
    try {
      const get = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates
      for (const pem of get?.(type) ?? []) roots.add(pem.trim())
    } catch {
      /* this Node, or this platform's store, cannot be read */
    }
  }
  read('default')
  read('system')
  if (roots.size === 0) for (const pem of tls.rootCertificates) roots.add(pem.trim())
  return [...roots]
}

/**
 * Load the local CA, creating it on first use, and (re)write the trust bundle.
 * The private key is the owner's alone. An agent runs as that same user, so
 * this keeps the key out of its way in normal work, not out of its reach.
 */
export function loadCertificateAuthority(dir: string = globalLayout.vaultCa()): CertificateAuthority {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const certPath = join(dir, 'ca.pem')
  const keyPath = join(dir, 'ca.key')
  const bundlePath = join(dir, 'bundle.pem')

  let caKey: KeyObject | undefined
  let certPem: string | undefined
  if (existsSync(certPath) && existsSync(keyPath)) {
    try {
      const key = createPrivateKey(readFileSync(keyPath, 'utf8'))
      const pem = readFileSync(certPath, 'utf8')
      // Reuse it only while it has a month left, so agents are never handed a CA about to lapse.
      if (new X509Certificate(pem).validToDate.getTime() - Date.now() > 30 * DAY_MS) {
        caKey = key
        certPem = pem
      }
    } catch {
      /* unreadable or corrupt: make a new one */
    }
  }
  if (caKey === undefined || certPem === undefined) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    caKey = pair.privateKey
    certPem = buildCertificate({
      subject: CA_NAME,
      issuer: CA_NAME,
      subjectKey: pair.publicKey,
      issuerKey: pair.privateKey,
      issuerPublic: pair.publicKey,
      notBefore: new Date(Date.now() - DAY_MS),
      notAfter: new Date(Date.now() + CA_DAYS * DAY_MS),
      ca: true,
    })
    writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    writeFileSync(certPath, certPem, { mode: 0o644 })
    try {
      chmodSync(keyPath, 0o600)
    } catch {
      /* no POSIX permissions here */
    }
  }
  writeFileSync(bundlePath, `${[...trustedRoots(), certPem.trim()].join('\n')}\n`, { mode: 0o644 })

  const issuerKey = caKey
  const issuerPublic = createPublicKey(caKey)
  // One key pair for every leaf: only the certificate differs per host.
  const leaf = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const leafKeyPem = leaf.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const contexts = new Map<string, tls.SecureContext>()
  const caPem = certPem

  return {
    certPem: caPem,
    certPath,
    bundlePath,
    contextFor(host: string): tls.SecureContext {
      const key = host.toLowerCase()
      let context = contexts.get(key)
      if (context === undefined) {
        const cert = buildCertificate({
          subject: key.slice(0, 64),
          issuer: CA_NAME,
          subjectKey: leaf.publicKey,
          issuerKey,
          issuerPublic,
          notBefore: new Date(Date.now() - DAY_MS),
          notAfter: new Date(Date.now() + LEAF_DAYS * DAY_MS),
          ca: false,
          host: key,
        })
        context = tls.createSecureContext({ key: leafKeyPem, cert: cert + caPem })
        contexts.set(key, context)
      }
      return context
    },
  }
}
