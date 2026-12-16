import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

/**
 * Native networking for the vehicle connection.
 * Android: android/app/src/main/java/.../plugins/BoostlineNetPlugin.java (TCP + UDP).
 * iOS: no native plugin yet; the web fallbacks below reject (UDP broadcast is also
 * blocked by Apple without an entitlement).
 * Socket data crosses the bridge base64-encoded.
 */
export interface BoostlineNetPlugin {
  /** Opens a TCP connection; resolves once connected. */
  tcpConnect(opts: { host: string; port: number; timeoutMs: number }): Promise<{ id: string }>
  tcpWrite(opts: { id: string; data: string }): Promise<void>
  tcpClose(opts: { id: string }): Promise<void>
  /** Binds a UDP socket; resolves with the socket id. */
  udpBind(opts: { port?: number }): Promise<{ id: string }>
  udpSend(opts: { id: string; data: string; host: string; port: number }): Promise<void>
  udpClose(opts: { id: string }): Promise<void>
  /** IPv4 addresses of the device's interfaces (WiFi, USB Ethernet…). */
  interfaces(): Promise<{ interfaces: { name: string; address: string; netmask: string; internal: boolean }[] }>
  /** CI test hook: launch environment (see src/mobile/smoke.ts). Empty in normal use. */
  launchOptions(): Promise<{ autoconnect?: string; captureSeconds?: string; importBmw?: string }>
  addListener(event: 'tcpData', listener: (e: { id: string; data: string }) => void): Promise<PluginListenerHandle>
  addListener(event: 'tcpClose', listener: (e: { id: string; error?: string; code?: string }) => void): Promise<PluginListenerHandle>
  addListener(event: 'udpData', listener: (e: { id: string; data: string; address: string; port: number }) => void): Promise<PluginListenerHandle>
}

/** Downloads bmw-unified-db and runs SQL against it (android/.../plugins/BoostlineDataPlugin.java). */
export interface BoostlineDataPlugin {
  /**
   * Downloads a .sqlite.gz, checks its SHA-256 (when given), unpacks it to a temporary
   * database and keeps it open for query(). Progress arrives as 'progress' events.
   */
  openDownloaded(opts: { url: string; sha256?: string }): Promise<void>
  /** Opens a .sqlite or .sqlite.gz the user picked (document picker). False if cancelled. */
  openPicked(): Promise<{ opened: boolean; name?: string }>
  /** Runs a read-only query on the open database; rows as arrays of column values. */
  query(opts: { sql: string; params?: (string | number)[] }): Promise<{ columns: string[]; rows: (string | number | null)[][] }>
  /** Closes the database and deletes the temporary files. */
  close(): Promise<void>
  addListener(
    event: 'progress',
    listener: (e: { phase: 'download' | 'verify' | 'unpack'; received?: number; total?: number }) => void
  ): Promise<PluginListenerHandle>
}

const unavailable = (): Promise<never> => Promise.reject(new Error('Only available in the Boostline iOS app'))

export const BoostlineNet = registerPlugin<BoostlineNetPlugin>('BoostlineNet', {
  web: () => ({
    tcpConnect: unavailable,
    tcpWrite: unavailable,
    tcpClose: unavailable,
    udpBind: async () => ({ id: '' }),
    udpSend: unavailable,
    udpClose: async () => undefined,
    interfaces: async () => ({ interfaces: [] }),
    launchOptions: async () => ({}),
    addListener: async () => ({ remove: async () => undefined })
  })
})

export const BoostlineData = registerPlugin<BoostlineDataPlugin>('BoostlineData', {
  web: () => ({
    openDownloaded: unavailable,
    openPicked: unavailable,
    query: unavailable,
    close: async () => undefined,
    addListener: async () => ({ remove: async () => undefined })
  })
})
