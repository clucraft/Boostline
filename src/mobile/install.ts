import { setRuntime } from '@core/runtime'
import { mobileRuntime, refreshInterfaces } from './runtime'
import { createMobileApi } from './api'
import { runLaunchTest } from './smoke'

// On the desktop the preload script exposes window.boostline; here the same API runs in-app.
setRuntime(mobileRuntime)
const api = createMobileApi()
;(window as unknown as { boostline: unknown }).boostline = api
// Snapshot the network interfaces at startup, so discovery has targets before the first
// connect. Android brings the ENET-over-USB interface up a few seconds after plug-in, so
// retry while the snapshot is still empty (refreshInterfaces keeps any earlier result).
const interfacesReady = async (attemptsLeft = 6): Promise<void> => {
  try {
    await refreshInterfaces()
    if (Object.keys(mobileRuntime.networkInterfaces()).length === 0 && attemptsLeft > 0) {
      console.warn('[mobile-install] no interfaces yet, retrying in 2s (attempts left:', attemptsLeft - 1, ')')
      setTimeout(() => void interfacesReady(attemptsLeft - 1), 2000)
    }
  } catch (err) {
    console.error('[mobile-install] refreshInterfaces failed:', err)
    if (attemptsLeft > 0) setTimeout(() => void interfacesReady(attemptsLeft - 1), 2000)
  }
}
void interfacesReady()
void runLaunchTest(api)
