// The scheduler in the herdr app: plugin/scheduler-pane.mjs running in a core terminal, the
// 排程器 tab of the app's 排程 space. It keeps running while the app window is closed. The core
// does not restart it after a reboot (it comes back as a shell), so `ensure` starts it again:
// called from the Claude plugin's SessionStart hook, `hsched ensure`, and run-now.
import { join } from 'node:path'
import { TOOL_ROOT, files } from './paths.mjs'
import { withLock, loadState, saveState, readJson } from './store.mjs'
import { hc, SPACE, SCHEDULER_TAB, nameLater } from './hc.mjs'
import { configuredHost, HOST_NAMES } from './host.mjs'
import { tickLog } from './deliver.mjs'

export const HEARTBEAT_STALE_MS = 2 * 60 * 1000

export function hcHeartbeat() {
  try {
    return readJson(files().heartbeatHc, null)
  } catch {
    return null
  }
}

const fresh = (hb, now = Date.now()) => !!hb?.at && now - Date.parse(hb.at) < HEARTBEAT_STALE_MS

// Healthy: a recent heartbeat from the recorded terminal, and that terminal still runs its first process.
export async function hcSchedulerHealth(state = loadState()) {
  const rec = state.hc_scheduler
  const hb = hcHeartbeat()
  if (!rec?.address) return { ok: false, why: 'no scheduler terminal recorded', rec, hb }
  const pane = await hc.get(rec.address).catch(() => null)
  if (!pane) return { ok: false, why: `scheduler terminal ${rec.address} is gone`, rec, hb }
  if (rec.pid && pane.pid !== rec.pid) return { ok: false, why: `scheduler terminal ${rec.address} came back as a shell`, rec, hb, pane }
  if (!fresh(hb) || hb.terminal !== rec.address) return { ok: false, why: `no heartbeat from ${rec.address} for 2 minutes`, rec, hb, pane }
  return { ok: true, rec, hb, pane }
}

export async function ensureHcScheduler({ reason = 'check', force = false } = {}) {
  if (configuredHost() !== 'hc') return { opened: false, skipped: `the scheduler runs in ${HOST_NAMES[configuredHost()]} (install.json host)` }
  const { value } = await withLock(async () => {
    const state = loadState()
    const health = await hcSchedulerHealth(state)
    // Just opened, not beating yet: give it a minute before calling it dead.
    const young = state.hc_scheduler?.opened_at && Date.now() - Date.parse(state.hc_scheduler.opened_at) < 60 * 1000 && health.pane
    if (!force && (health.ok || young)) return { opened: false, address: state.hc_scheduler.address }
    if (state.hc_scheduler?.address) await hc.close(state.hc_scheduler.address).catch(() => null)
    const argv = [process.execPath, join(TOOL_ROOT, 'plugin', 'scheduler-pane.mjs'), '--host', 'hc', ...(process.env.HERDR_SCHEDULER_HOME ? ['--home', files().home] : [])]
    const pane = await hc.start({ argv, cwd: TOOL_ROOT, env: {}, labels: { 'herdr.space': SPACE, 'herdr.tab': SCHEDULER_TAB } })
    state.hc_scheduler = { address: pane.pane_id, pid: pane.pid, created_ms: pane.created_ms, opened_at: new Date().toISOString(), reason }
    saveState(state)
    tickLog(`hc scheduler terminal opened (${reason}${health.why ? `: ${health.why}` : ''}) ${pane.pane_id}`)
    nameLater([['tab.rename', { id: SCHEDULER_TAB, name: '排程器' }]])
    return { opened: true, address: pane.pane_id, why: health.why ?? null }
  }, { waitMs: 20000 })
  return value
}
