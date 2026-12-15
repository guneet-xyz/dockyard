import { isIP } from "node:net"

export type ParsedIp = {
  family: 4 | 6
  value: bigint
  normalized: string
}

export type ParsedCidr = {
  family: 4 | 6
  network: bigint
  prefix: number
  raw: string
}

function parseIpv4ToBigInt(ip: string): bigint {
  const octets = ip.split(".").map(Number)
  return (
    (BigInt(octets[0]!) << 24n) |
    (BigInt(octets[1]!) << 16n) |
    (BigInt(octets[2]!) << 8n) |
    BigInt(octets[3]!)
  )
}

function formatIpv4(value: bigint): string {
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join(".")
}

function parseIpv6ToBigInt(ip: string): bigint {
  let normalizedInput = ip
  const lastColon = normalizedInput.lastIndexOf(":")
  const tail = normalizedInput.slice(lastColon + 1)
  if (tail.includes(".")) {
    const v4 = parseIpv4ToBigInt(tail)
    const high = Number((v4 >> 16n) & 0xffffn).toString(16)
    const low = Number(v4 & 0xffffn).toString(16)
    normalizedInput = `${normalizedInput.slice(0, lastColon + 1)}${high}:${low}`
  }
  const halves = normalizedInput.split("::")
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0
  const groups = [
    ...left.map((part) => Number.parseInt(part, 16)),
    ...Array.from({ length: missing }, () => 0),
    ...right.map((part) => Number.parseInt(part, 16)),
  ]
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n)
}

function formatIpv6(value: bigint): string {
  const groups: number[] = []
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value >> shift) & 0xffffn))
  }
  let bestStart = -1
  let bestLen = 0
  let currentStart = -1
  let currentLen = 0
  for (let index = 0; index < groups.length; index++) {
    if (groups[index] === 0) {
      if (currentStart === -1) currentStart = index
      currentLen++
      if (currentLen > bestLen) {
        bestStart = currentStart
        bestLen = currentLen
      }
    } else {
      currentStart = -1
      currentLen = 0
    }
  }
  if (bestLen < 2) {
    return groups.map((group) => group.toString(16)).join(":")
  }
  const head = groups
    .slice(0, bestStart)
    .map((group) => group.toString(16))
    .join(":")
  const tail = groups
    .slice(bestStart + bestLen)
    .map((group) => group.toString(16))
    .join(":")
  return `${head}::${tail}`
}

const IP_CHARACTERS = /^[0-9A-Fa-f:.]+$/

export function parseIp(raw: string): ParsedIp | null {
  const trimmed = raw.trim()
  if (!trimmed || !IP_CHARACTERS.test(trimmed)) return null
  const version = isIP(trimmed)
  if (version === 4) {
    const value = parseIpv4ToBigInt(trimmed)
    return { family: 4, value, normalized: formatIpv4(value) }
  }
  if (version === 6) {
    const value = parseIpv6ToBigInt(trimmed)
    if (value >> 32n === 0xffffn) {
      const v4 = value & 0xffffffffn
      return { family: 4, value: v4, normalized: formatIpv4(v4) }
    }
    return { family: 6, value, normalized: formatIpv6(value) }
  }
  return null
}

export function parseCidr(raw: string): ParsedCidr {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("Invalid TRUSTED_PROXIES entry: empty value.")
  const parts = trimmed.split("/")
  if (parts.length > 2)
    throw new Error(`Invalid TRUSTED_PROXIES entry: "${trimmed}".`)
  const [address, prefixText] = parts
  if (!address || !IP_CHARACTERS.test(address))
    throw new Error(`Invalid TRUSTED_PROXIES entry: "${trimmed}".`)
  const version = isIP(address)
  if (version !== 4 && version !== 6)
    throw new Error(`Invalid TRUSTED_PROXIES entry: "${trimmed}".`)

  if (prefixText === undefined) {
    const parsed = parseIp(address!)!
    return {
      family: parsed.family,
      network: parsed.value,
      prefix: parsed.family === 4 ? 32 : 128,
      raw: trimmed,
    }
  }

  if (!/^(?:0|[1-9]\d*)$/.test(prefixText))
    throw new Error(`Invalid TRUSTED_PROXIES entry: "${trimmed}".`)
  const prefix = Number(prefixText)
  const maxPrefix = version === 4 ? 32 : 128
  if (prefix < 0 || prefix > maxPrefix)
    throw new Error(`Invalid TRUSTED_PROXIES entry: "${trimmed}".`)

  if (version === 4) {
    return {
      family: 4,
      network: parseIpv4ToBigInt(address!),
      prefix,
      raw: trimmed,
    }
  }

  const v6 = parseIpv6ToBigInt(address!)
  if (prefix >= 96 && v6 >> 32n === 0xffffn) {
    return {
      family: 4,
      network: v6 & 0xffffffffn,
      prefix: prefix - 96,
      raw: trimmed,
    }
  }
  return {
    family: 6,
    network: v6,
    prefix,
    raw: trimmed,
  }
}

export function parseTrustedProxies(raw: string | undefined): ParsedCidr[] {
  if (!raw) return []
  return raw
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .map(parseCidr)
}

export function isIpInCidr(ip: ParsedIp, cidr: ParsedCidr): boolean {
  if (ip.family !== cidr.family) return false
  const bits = ip.family === 4 ? 32 : 128
  const shift = BigInt(bits - cidr.prefix)
  return ip.value >> shift === cidr.network >> shift
}

export function isIpTrusted(
  ip: ParsedIp,
  trustedProxies: readonly ParsedCidr[],
): boolean {
  return trustedProxies.some((cidr) => isIpInCidr(ip, cidr))
}
