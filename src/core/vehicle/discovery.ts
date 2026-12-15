/**
 * Finding the HSFZ gateway on the local network.
 *
 * UDP vehicle identification (community documented, used by E-Sys / ISTA / EdiabasLib):
 * the tester sends the 6-byte HSFZ header `00 00 00 00 00 11` (LENGTH 0, control 0x0011)
 * to UDP port 6811 as a broadcast. Each gateway answers from its own IP with an HSFZ header
 * (control 0x0011) followed by ASCII such as
 *
 *   DIAGADR10BMWMAC001A37XXXXXXBMWVINWBA8E9C50XXXXXXXX
 *
 * i.e. diagnostic address, gateway MAC and VIN, each behind a fixed tag. Parsing is regex
 * based and tolerant of separators. ASSUMPTION: the DIAGADR value is hexadecimal (the ZGW is
 * 0x10 and replies "DIAGADR10").
 *
 * Windows sends 255.255.255.255 through a single "best" interface only, so the request also
 * goes to the directed broadcast address of every IPv4 interface. With an ENET cable the
 * car's gateway sits on a link-local 169.254.x.x address (APIPA) and answers discovery.
 *
 * WiFi adapters (MHD, bootmod3) may or may not forward discovery. As a fallback the
 * adapter's own IP is guessed (x.y.z.1 of each interface, plus common defaults) and
 * TCP-probed on 6801; see candidateHosts() and scanTcp().
 */
import { runtime, type NetworkInterfaceInfo, type SocketError, type UdpSocket } from '../runtime'
import { HSFZ_DIAG_PORT, HSFZ_HEADER_LENGTH, HSFZ_IDENT_PORT, HsfzControl, abortError, encodeFrame, type TrafficDirection } from './hsfz'

/** Default IPs of common WiFi OBD/ENET bridges (ESP32 soft-AP default, typical bridge default). */
export const DEFAULT_ADAPTER_HOSTS: readonly string[] = ['192.168.4.1', '192.168.0.10']

export interface Ipv4Interface {
  name: string
  address: string
  netmask: string
  internal: boolean
  /** 169.254.0.0/16 (APIPA): what an ENET cable connection usually gets. */
  linkLocal: boolean
  /** Directed broadcast address of the interface's subnet. */
  broadcast: string
}

export interface DiscoveredGateway {
  /** Source IP of the identification reply. */
  host: string
  /** HSFZ diagnostic port (always 6801; discovery does not announce it). */
  port: number
  vin?: string
  mac?: string
  diagAddress?: number
  /** The printable identification text as received. */
  ident: string
}

// ------------------------------------------------------------------ addressing

function ipToInt(ip: string): number {
  const parts = ip.split('.').map(Number)
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.')
}

export function directedBroadcast(address: string, netmask: string): string {
  return intToIp((ipToInt(address) | (~ipToInt(netmask) >>> 0)) >>> 0)
}

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host.startsWith('127.')
}

export function listIpv4Interfaces(
  interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = runtime().networkInterfaces()
): Ipv4Interface[] {
  const out: Ipv4Interface[] = []
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4') continue
      out.push({
        name,
        address: info.address,
        netmask: info.netmask,
        internal: info.internal,
        linkLocal: info.address.startsWith('169.254.'),
        broadcast: directedBroadcast(info.address, info.netmask)
      })
    }
  }
  return out
}

const unique = (items: string[]): string[] => [...new Set(items)]

/**
 * 255.255.255.255 plus the directed broadcast of every external IPv4 interface, and - for
 * the local /24 of each interface that is not a /24 - the broadcast of that /24 as well.
 * Gateways that only answer on their own subnet are missed by the interface broadcasts
 * alone (e.g. a phone on WiFi 192.168.1.x with the gateway on a different network); the
 * extra /24 broadcast reaches adapters on the local network even when they do not forward.
 */
export function broadcastTargets(interfaces: Ipv4Interface[] = listIpv4Interfaces()): string[] {
  const targets: string[] = ['255.255.255.255']
  for (const i of interfaces) {
    if (i.internal || i.broadcast === i.address) continue
    targets.push(i.broadcast)
    const address = ipToInt(i.address)
    const mask = ipToInt(i.netmask)
    if (mask === 0xffffffff || mask === 0xfffffffe || mask === 0xffffff00) continue
    const localBroadcast = intToIp((((address & 0xffffff00) >>> 0) | 0xff) >>> 0)
    if (!targets.includes(localBroadcast)) targets.push(localBroadcast)
  }
  return unique(targets)
}

/**
 * Hosts that might be a WiFi adapter: the first address (x.y.z.1, usually the access point)
 * of each external, non-link-local interface, then common adapter defaults.
 */
export function candidateHosts(interfaces: Ipv4Interface[] = listIpv4Interfaces()): string[] {
  const guesses: string[] = []
  for (const i of interfaces) {
    if (i.internal || i.linkLocal) continue
    const mask = ipToInt(i.netmask)
    if (mask === 0xffffffff || mask === 0xfffffffe) continue
    const first = intToIp(((ipToInt(i.address) & mask) >>> 0) + 1)
    if (first !== i.address) guesses.push(first)
  }
  return unique([...guesses, ...DEFAULT_ADAPTER_HOSTS])
}

/**
 * Link-local (APIPA) addresses worth probing: an ENET adapter that gets no DHCP address
 * self-assigns 169.254.x.x, and the car's gateway answers on the same /24. We try the .1 and
 * .254 of each /24 this device has an APIPA address on, plus typical ENET bridge defaults.
 */
export function linkLocalCandidates(interfaces: Ipv4Interface[] = listIpv4Interfaces()): string[] {
  const out: string[] = []
  for (const i of interfaces) {
    if (!i.linkLocal) continue
    const base = ipToInt(i.address) & 0xffff_ff00
    out.push(intToIp(base + 1), intToIp(base + 254))
  }
  for (const host of ['169.254.67.1', '169.254.105.1', '169.254.123.1', '169.254.200.1', '169.254.250.1']) out.push(host)
  return unique(out)
}

/**
 * Every host address of the local networks (WiFi / Ethernet; not link-local), for a TCP scan
 * when neither discovery nor the likely addresses find the adapter. Larger networks are
 * scanned only in the /24 around this device's own address.
 */
export function subnetHosts(
  interfaces: Ipv4Interface[] = listIpv4Interfaces(),
  opts: { includeOwn?: boolean } = {}
): string[] {
  const out: string[] = []
  for (const i of interfaces) {
    if (i.internal || i.linkLocal) continue
    const address = ipToInt(i.address)
    let mask = ipToInt(i.netmask)
    if (mask === 0xffffffff || mask === 0xfffffffe) continue
    if (~mask >>> 0 > 0xff) mask = 0xffffff00
    const network = (address & mask) >>> 0
    const size = (~mask >>> 0) + 1
    for (let k = 1; k < size - 1; k++) {
      const host = (network + k) >>> 0
      if (host !== address || opts.includeOwn) out.push(intToIp(host))
    }
  }
  return unique(out)
}

// ------------------------------------------------------------------ UDP identification

export function encodeDiscoveryRequest(): Buffer {
  return encodeFrame(HsfzControl.VehicleIdent)
}

/** Parses an identification reply; undefined when the datagram is not one. */
export function parseDiscoveryResponse(msg: Buffer, host: string): DiscoveredGateway | undefined {
  const framed = msg.length >= HSFZ_HEADER_LENGTH && msg.readUInt16BE(4) === HsfzControl.VehicleIdent
  const text = (framed ? msg.subarray(HSFZ_HEADER_LENGTH) : msg).toString('latin1')
  const vin = /BMWVIN[\s:=]*([A-HJ-NPR-Z0-9]{17})/i.exec(text)?.[1]?.toUpperCase()
  const mac = /BMWMAC[\s:=]*([0-9A-F]{12})/i.exec(text)?.[1]?.toUpperCase()
  const diag = /DIAGADR[\s:=]*([0-9A-F]{1,2})/i.exec(text)?.[1]
  if (!vin && !mac && diag === undefined) return undefined
  return {
    host,
    port: HSFZ_DIAG_PORT,
    vin,
    mac,
    diagAddress: diag === undefined ? undefined : parseInt(diag, 16),
    ident: text.replace(/[^\x20-\x7e]/g, '').trim()
  }
}

export interface DiscoveryOptions {
  /** UDP port gateways listen on (default 6811). */
  port?: number
  /** How long to collect replies (default 1500 ms). */
  timeoutMs?: number
  /** Destination addresses (default: broadcastTargets()). Loopback-only lists bind to 127.0.0.1. */
  targets?: string[]
  /**
   * When the broadcast finds nothing, also send the request to every host of the local
   * networks (subnetHosts()): routers often drop broadcasts, but a direct unicast to the
   * gateway's address on the same segment still gets an answer.
   */
  scanSubnet?: boolean
  /** Interface list for the unicast fallback (defaults to the device's interfaces). */
  interfaces?: Ipv4Interface[]
  signal?: AbortSignal
  /** Every datagram sent / received, with "ip:port" of the peer. */
  onTraffic?: (direction: TrafficDirection, bytes: Buffer, peer: string) => void
  log?: (message: string) => void
}

/** How long each unicast batch of the subnet fallback listens for replies. */
const SUBNET_ROUND_TIMEOUT_MS = 250

/** One broadcast round: sends the request to every target and collects replies. */
function discoveryRound(
  socket: UdpSocket,
  targets: readonly string[],
  port: number,
  timeoutMs: number,
  found: Map<string, DiscoveredGateway>,
  onTraffic?: (direction: TrafficDirection, bytes: Buffer, peer: string) => void,
  log?: (message: string) => void
): Promise<void> {
  return new Promise((resolve) => {
    const request = encodeDiscoveryRequest()
    for (const target of targets) {
      onTraffic?.('tx', request, `${target}:${port}`)
      socket.send(request, port, target, (err) => {
        if (err) log?.(`Discovery request to ${target}:${port} failed: ${err.message}`)
      })
    }
    setTimeout(resolve, timeoutMs)
  })
}

/** Broadcasts an HSFZ identification request and collects replies, one per gateway host. */
export function discoverGateways(opts: DiscoveryOptions = {}): Promise<DiscoveredGateway[]> {
  const port = opts.port ?? HSFZ_IDENT_PORT
  const timeoutMs = opts.timeoutMs ?? 1500
  const targets = opts.targets ?? broadcastTargets()
  const loopbackOnly = targets.length > 0 && targets.every(isLoopback)
  const log = opts.log ?? (() => undefined)
  const { signal } = opts

  console.log('[discovery] discoverGateways called, timeout:', timeoutMs, 'ms, targets:', targets.length)
  if (targets.length > 0) {
    console.log('[discovery] targets:', targets.slice(0, 5))
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    let socket: UdpSocket
    try {
      console.log('[discovery] creating UDP socket')
      socket = runtime().createUdpSocket()
      console.log('[discovery] UDP socket created successfully')
    } catch (err) {
      // Platforms without UDP broadcast skip discovery; callers fall back to probing hosts.
      console.log('[discovery] Discovery unavailable:', (err as Error).message)
      log(`Discovery unavailable: ${(err as Error).message}`)
      resolve([])
      return
    }
    const found = new Map<string, DiscoveredGateway>()
    let settled = false
    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      socket.close()
      if (err) reject(err)
      else resolve([...found.values()])
    }
    const onAbort = (): void => finish(abortError(signal as AbortSignal))
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.on('error', (err) => finish(err))
    socket.on('message', (msg, rinfo) => {
      opts.onTraffic?.('rx', msg, `${rinfo.address}:${rinfo.port}`)
      const gw = parseDiscoveryResponse(msg, rinfo.address)
      if (!gw) return
      const known = found.get(gw.host)
      if (!known || (!known.vin && gw.vin)) found.set(gw.host, gw)
      log(`Gateway at ${gw.host}: ${gw.ident}`)
    })
    socket.bind({ port: 0, address: loopbackOnly ? '127.0.0.1' : undefined }, async () => {
      if (!loopbackOnly) socket.setBroadcast(true)
      await discoveryRound(socket, targets, port, timeoutMs, found, opts.onTraffic, log)
      if (settled || signal?.aborted) return
      // Routers and access points often drop broadcasts, so the car's gateway may never see
      // the request. Fall back to unicast: the request sent directly to every address of the
      // local networks (including the device's own, on which a gateway may listen) reaches a
      // gateway on the same segment even without broadcast support.
      if (opts.scanSubnet && found.size === 0) {
        const hosts = subnetHosts(opts.interfaces, { includeOwn: true }).filter((h) => !targets.includes(h))
        if (hosts.length) {
          log(`No discovery reply; sending to ${hosts.length} addresses of the local network`)
          const chunk = 64
          for (let i = 0; i < hosts.length; i += chunk) {
            if (settled || signal?.aborted) return
            await discoveryRound(socket, hosts.slice(i, i + chunk), port, SUBNET_ROUND_TIMEOUT_MS, found, opts.onTraffic, log)
          }
        }
      }
      finish()
    })
  })
}

// ------------------------------------------------------------------ TCP probing

export interface TcpProbeResult {
  host: string
  port: number
  open: boolean
  /** Time until connect / failure. */
  ms: number
  /** Failure reason: errno code (ECONNREFUSED, EHOSTUNREACH, ...), "timeout" or "aborted". */
  error?: string
}

/** Tries a TCP connect without sending anything; the socket is closed immediately. */
export function probeTcpPort(host: string, port: number, timeoutMs = 800, signal?: AbortSignal): Promise<TcpProbeResult> {
  return new Promise((resolve) => {
    const start = performance.now()
    const socket = runtime().createTcpConnection(host, port)
    let settled = false
    const finish = (open: boolean, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve({ host, port, open, ms: Math.round(performance.now() - start), error })
    }
    const onAbort = (): void => finish(false, 'aborted')
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs)
    socket.on('connect', () => finish(true))
    socket.on('error', (err: SocketError) => finish(false, err.code ?? err.message))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ScanOptions {
  timeoutMs?: number
  /** Parallel connection attempts (default 16). */
  concurrency?: number
  signal?: AbortSignal
}

/** probeTcpPort over many host/port pairs with bounded parallelism; results keep input order. */
export async function scanTcp(targets: ReadonlyArray<{ host: string; port: number }>, opts: ScanOptions = {}): Promise<TcpProbeResult[]> {
  const results: TcpProbeResult[] = new Array<TcpProbeResult>(targets.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const index = next++
      const { host, port } = targets[index]
      results[index] = await probeTcpPort(host, port, opts.timeoutMs, opts.signal)
    }
  }
  const workers = Math.max(1, Math.min(opts.concurrency ?? 16, targets.length))
  await Promise.all(Array.from({ length: workers }, worker))
  return results
}
