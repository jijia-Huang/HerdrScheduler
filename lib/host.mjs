// Which program runs the scheduler: "herdr" (the herdr TUI's plugin pane) or "hc" (the herdr
// app's mod). Exactly one, recorded in install.json; a tick from the other one does nothing.
// Missing means "herdr", so an install from before the app keeps working unchanged.
import { join } from 'node:path'
import { files } from './paths.mjs'
import { readJson, writeJson } from './store.mjs'

export const HOSTS = ['herdr', 'hc']
export const HOST_NAMES = { herdr: 'herdr（終端機版）', hc: 'herdr app' }

const installPath = () => join(files().home, 'install.json')

export function installInfo() {
  try {
    return readJson(installPath(), null)
  } catch {
    return null
  }
}

export function configuredHost() {
  const host = installInfo()?.host
  return HOSTS.includes(host) ? host : 'herdr'
}

export function writeHost(host) {
  const info = installInfo() ?? {}
  info.host = host
  info.host_changed_at = new Date().toISOString()
  writeJson(installPath(), info)
}
