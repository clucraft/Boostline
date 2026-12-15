import { Buffer } from 'buffer'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import type { FileWriter, NetworkInterfaceInfo, Runtime, SocketError, TcpSocket, UdpSocket } from '@core/runtime'
import { BoostlineNet } from './plugins'

// Mobile runtime: TCP through the native BoostlineNet plugin, files in the app's
// Documents folder (visible in the Files app under "On My iPhone › Boostline").

const CONNECT_TIMEOUT_MS = 5000
/** The recorder writes small chunks; batch them into fewer native file appends. */
const WRITE_FLUSH_MS = 1000
const WRITE_FLUSH_BYTES = 64 * 1024

type Listener = (...args: never[]) => void

/** Traffic counters (diagnostics and the CI launch test). */
export const netStats = { connects: 0, writes: 0, bytesOut: 0, dataEvents: 0, bytesIn: 0, closes: 0 }

/** A TCP socket backed by the native plugin, with the events of Node's net.Socket. */
class NativeTcpSocket implements TcpSocket {
  private readonly listeners = new Map<string, { fn: Listener; once: boolean }[]>()
  private id: string | null = null
  private closed = false
  private pendingWrites: Uint8Array[] = []

  constructor(host: string, port: number) {
    console.log('[native-tcp] tcpConnect called to', host + ':' + port, 'timeout:', CONNECT_TIMEOUT_MS, 'ms')
    BoostlineNet.tcpConnect({ host, port, timeoutMs: CONNECT_TIMEOUT_MS }).then(
      ({ id }) => {
        if (this.closed) {
          void BoostlineNet.tcpClose({ id })
          return
        }
        this.id = id
        netStats.connects++
        sockets.set(id, this)
        console.log('[native-tcp] tcpConnect success, id:', id)
        for (const data of this.pendingWrites) this.write(data)
        this.pendingWrites = []
        this.emit('connect')
      },
      (err: Error & { code?: string }) => {
        console.error('[native-tcp] tcpConnect ERROR:', err.message, 'code:', err.code)
        rememberConnectFailure(host, err.code ?? err.message)
        this.fail(err.message, err.code)
      }
    )
    // Safety net: a bridge that never answers (or a connect that hangs past the timeout)
    // must still fail the probe instead of leaving it waiting.
    setTimeout(() => {
      if (this.closed || this.id) return
      console.error(`[native-tcp] tcpConnect to ${host}:${port} never answered; failing`)
      this.fail(`TCP connect to ${host}:${port} did not answer (no reply from the network)`)
    }, CONNECT_TIMEOUT_MS + 2500)
  }

  on(event: string, fn: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: false }])
    return this
  }

  once(event: string, fn: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: true }])
    return this
  }

  off(event: string, fn: Listener): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l.fn !== fn))
    return this
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(event, list.filter((l) => !l.once))
    for (const l of list) (l.fn as (...a: unknown[]) => void)(...args)
  }

  write(data: Uint8Array): boolean {
    if (this.closed) return false
    if (!this.id) {
      this.pendingWrites.push(data)
      return true
    }
    netStats.writes++
    netStats.bytesOut += data.length
    void BoostlineNet.tcpWrite({ id: this.id, data: Buffer.from(data).toString('base64') }).catch((err: Error) => this.fail(err.message))
    return true
  }

  destroy(): void {
    if (this.closed) return
    if (this.id) void BoostlineNet.tcpClose({ id: this.id }).catch(() => undefined)
    this.finish()
  }

  setNoDelay(): void {
    // TCP_NODELAY is always set natively.
  }

  setKeepAlive(): void {
    // Keep-alive is configured natively.
  }

  /** Data from the native side. */
  receive(base64: string): void {
    if (this.closed) return
    const chunk = Buffer.from(base64, 'base64')
    netStats.dataEvents++
    netStats.bytesIn += chunk.length
    this.emit('data', chunk)
  }

  /** The native side closed the connection (error = it failed). */
  fail(message?: string, code?: string): void {
    if (this.closed) return
    if (message) {
      const err: SocketError = new Error(message)
      if (code) err.code = code
      this.emit('error', err)
    }
    this.finish()
  }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    if (this.id) sockets.delete(this.id)
    // Node emits 'close' asynchronously, after any 'error'.
    setTimeout(() => this.emit('close'), 0)
  }
}

const sockets = new Map<string, NativeTcpSocket>()
let listening = false

/**
 * TCP connect failure reasons from the native side (host -> recent error codes), for the
 * diagnostics report. On Android the Capacitor bridge can leave a probe waiting forever
 * when a connect neither succeeds nor reports an error.
 */
const connectFailures = new Map<string, { code: string; at: number }>()

/** Recent native TCP connect failure for a host, if any (within the last minute). */
export function lastConnectFailure(host: string): { code: string; at: number } | undefined {
  return connectFailures.get(host)
}

function rememberConnectFailure(host: string, code: string): void {
  connectFailures.set(host, { code, at: Date.now() })
  if (connectFailures.size > 512) {
    const oldest = [...connectFailures.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) connectFailures.delete(oldest[0])
  }
}

// --------------------------------------------------------------------- UDP

const udpSockets = new Map<string, NativeUdpSocket>()

/** A UDP socket backed by the native plugin, with the events of Node's dgram.Socket. */
class NativeUdpSocket implements UdpSocket {
  private readonly listeners = new Map<string, { fn: Listener; once: boolean }[]>()
  private id: string | null = null
  private closed = false
  private _handle: PluginListenerHandle | null = null

  on(event: string, fn: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: false }])
    return this
  }

  once(event: string, fn: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: true }])
    return this
  }

  off(event: string, fn: Listener): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l.fn !== fn))
    return this
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(event, list.filter((l) => !l.once))
    for (const l of list) (l.fn as (...a: unknown[]) => void)(...args)
  }

  /** Bind to a port; starts listening for UDP data from the native side. */
  bind(opts: { port: number; address?: string }, callback: () => void): void {
    if (this.closed) { callback(); return }
    if (this.id) { callback(); return } // Already bound

    console.log('[native-udp] udpBind called with port:', opts.port || 0)
    BoostlineNet.udpBind({ port: opts.port || 0 }).then(
      ({ id: socketId }) => {
        this.id = socketId
        udpSockets.set(socketId, this)
        console.log('[native-udp] udpBind success, socketId:', socketId)

        BoostlineNet.addListener('udpData', (e) => {
          if (e.id !== this.id) return
          const msg = Buffer.from(e.data, 'base64')
          const rinfo = { address: e.address, port: e.port }
          this.emit('message', msg, rinfo)
        }).then((handle) => {
          this._handle = handle
          console.log('[native-udp] udpData listener registered')
          callback()
        })
      },
      (err: Error) => {
        console.error('[native-udp] udpBind ERROR:', err)
        callback()
      }
    )
  }

  setBroadcast(flag: boolean): void {
    // Broadcast is always enabled on Android. No-op on iOS (unsupported).
  }

  send(msg: Uint8Array, port: number, address: string, callback: (err: Error | null) => void): void {
    if (this.closed || !this.id) {
      callback(new Error('Socket not bound'))
      return
    }
    const base64 = Buffer.from(msg).toString('base64')
    BoostlineNet.udpSend({ id: this.id, data: base64, host: address, port }).then(
      () => callback(null),
      (err: Error) => callback(err)
    )
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.id) {
      void BoostlineNet.udpClose({ id: this.id }).catch(() => undefined)
      udpSockets.delete(this.id)
    }
    this._handle?.remove()
    this.emit('close')
  }
}

/** Start persistent listener for TCP events on native platforms. */
function listen(): void {
  if (listening || !Capacitor.isNativePlatform()) return
  listening = true
  void BoostlineNet.addListener('tcpData', (e) => sockets.get(e.id)?.receive(e.data))
  void BoostlineNet.addListener('tcpClose', (e) => {
    netStats.closes++
    sockets.get(e.id)?.fail(e.error, e.code)
  })
}

/** Returns true if the platform supports UDP (Android does; iOS does not for broadcast). */
function supportsUdp(): boolean {
  return Capacitor.getPlatform() === 'android'
}

let interfaces: Record<string, NetworkInterfaceInfo[]> = {}

/**
 * Reads the device's network interfaces (call before connecting; the runtime API is synchronous).
 * Android only reports a usable IPv4 address once the interface is up, so the result is cached
 * and kept until the next refresh (see install.ts / api.ts).
 */
export async function refreshInterfaces(): Promise<void> {
  try {
    const raw = await BoostlineNet.interfaces()
    // The Android bridge can deliver the `interfaces` array as a JSON-encoded
    // string instead of a real array; normalise before filtering.
    let list = raw?.interfaces
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list)
      } catch {
        list = []
      }
    }
    if (!Array.isArray(list)) list = []
    const next: Record<string, NetworkInterfaceInfo[]> = {}
    // WiFi and wired only: not cellular (rmnet*, pdp_ip*, ccmni*), VPN (utun*, tun*) or peer-to-peer links.
    // Android WiFi is wlan0/swlan0; Android predictable names (enx..., eth0, usb0, ...) need \w*, not a single digit.
    for (const i of list.filter((x) => /^(wlan|swlan|en|eth|usb|lo)\w*/.test(x.name))) {
      next[i.name] = [...(next[i.name] ?? []), { address: i.address, netmask: i.netmask, family: 'IPv4', internal: i.internal }]
      console.log('[mobile-runtime] refreshInterfaces:', i.name, i.address, i.netmask)
    }
    console.log('[mobile-runtime] refreshInterfaces: filtered to', Object.keys(next).length, 'interfaces')
    // Keep the previous snapshot when the fresh one is empty: interfaces come up late (the
    // ENET-over-USB adapter needs seconds after plug-in), and discovery must not lose the
    // addresses of an earlier, successful read.
    if (Object.keys(next).length || Object.keys(interfaces).length === 0) {
      interfaces = next
    } else {
      console.warn('[mobile-runtime] refreshInterfaces: native returned no usable interface; keeping previous snapshot')
    }
  } catch (err) {
    console.error('[mobile-runtime] refreshInterfaces ERROR:', err)
    throw err
  }
}

/** Paths are relative to the app's Documents folder. */
const DOCS = Directory.Documents

function notFound(err: unknown): Error {
  const e = err instanceof Error ? err : new Error(String(err))
  if (/does not exist|no such file|not found/i.test(e.message)) (e as SocketError).code = 'ENOENT'
  return e
}

class DocumentWriter implements FileWriter {
  private chunks: string[] = []
  private size = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<void>

  constructor(private readonly path: string) {
    this.chain = Filesystem.writeFile({ path, data: '', directory: DOCS, encoding: Encoding.UTF8, recursive: true }).then(() => undefined)
  }

  write(text: string): void {
    this.chunks.push(text)
    this.size += text.length
    if (this.size >= WRITE_FLUSH_BYTES) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), WRITE_FLUSH_MS)
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.chunks.length) return
    const data = this.chunks.join('')
    this.chunks = []
    this.size = 0
    this.chain = this.chain.then(() =>
      Filesystem.appendFile({ path: this.path, data, directory: DOCS, encoding: Encoding.UTF8 }).then(() => undefined)
    )
  }

  async end(): Promise<void> {
    this.flush()
    await this.chain
  }
}

export const mobileRuntime: Runtime = {
  describePlatform: () => `${Capacitor.getPlatform()} (Boostline mobile)`,
  createTcpConnection: (host, port) => {
    listen()
    return new NativeTcpSocket(host, port)
  },
  createUdpSocket: (): UdpSocket => {
    if (supportsUdp()) {
      // Android: full UDP support including broadcast for BMW gateway discovery (port 6811).
      return new NativeUdpSocket()
    }
    // iOS only allows UDP broadcast with an Apple-granted entitlement; the adapter is
    // found by probing likely addresses over TCP instead.
    throw new Error('UDP broadcast is not available on this device')
  },
  networkInterfaces: () => interfaces,
  joinPath: (...parts) => parts.filter(Boolean).join('/').replace(/\/+/g, '/'),
  readDir: async (dir) => {
    try {
      return (await Filesystem.readdir({ path: dir, directory: DOCS })).files.map((f) => f.name)
    } catch (err) {
      throw notFound(err)
    }
  },
  readTextFile: async (path) => {
    try {
      return (await Filesystem.readFile({ path, directory: DOCS, encoding: Encoding.UTF8 })).data as string
    } catch (err) {
      throw notFound(err)
    }
  },
  writeTextFile: async (path, text) => {
    await Filesystem.writeFile({ path, data: text, directory: DOCS, encoding: Encoding.UTF8, recursive: true })
  },
  createFileWriter: (path) => new DocumentWriter(path)
}
