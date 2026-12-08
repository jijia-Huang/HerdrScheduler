// herdr app (herdr-core, `hc`): its JSON-RPC API on the core's named pipe, one request per
// connection. Used instead of the herdr CLI when install.json says host = "hc". Only the
// terminal methods below are ever called.
import net from 'node:net'
import { userInfo } from 'node:os'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const METHODS = new Set(['terminal.list', 'terminal.get', 'terminal.read', 'terminal.send', 'terminal.run', 'terminal.kill', 'terminal.rm'])

/** The app's space for work tabs, and the tab id of one schedule (labels: the app adopts these ids). */
export const SPACE = 'hsched'
export const tabId = id => `hsched-${id}`
/** The scheduler's own tab: "_" never appears in a schedule id, so no schedule tab can take it. */
export const SCHEDULER_TAB = 'hsched_scheduler'
export const SCHEDULE_LABEL = 'herdr-scheduler.id'

export class HcError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function socketPath() {
  if (process.env.HERDR_SCHEDULER_HC_SOCKET) return process.env.HERDR_SCHEDULER_HC_SOCKET
  if (process.env.HC_TERMINAL_SOCKET) return process.env.HC_TERMINAL_SOCKET
  let user = process.env.USERNAME || ''
  try {
    user ||= userInfo().username
  } catch {}
  return `\\\\.\\pipe\\herdr-core-${user}-default.sock`
}

let nextId = 1

export function call(method, params = {}, { timeoutMs = 20000 } = {}) {
  if (!METHODS.has(method)) return Promise.reject(new HcError('forbidden', `hc ${method} is not used by HerdrScheduler`))
  const id = nextId++
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath())
    let buffer = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new HcError('hc_timeout', `hc ${method}: no answer in ${timeoutMs} ms`)), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id !== id) continue
        if (message.error) return finish(reject, new HcError(/not.?found|no such|unknown terminal/i.test(message.error.message ?? '') ? 'not_found' : 'hc_error', `hc ${method}: ${message.error.message ?? JSON.stringify(message.error)}`))
        return finish(resolve, message.result)
      }
    })
    socket.on('error', error => {
      const missing = ['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error.code)
      finish(reject, new HcError(missing ? 'hc_missing' : 'hc_error', missing ? 'herdr-core is not running (open the herdr app)' : `hc ${method}: ${error.message}`))
    })
    socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

const alive = t => t?.state === 'live'

// herdr's words for the agent's status, from what the program reported to the core (OSC 7501).
function statusOf(t) {
  const s = t?.status?.state ?? t?.status
  if (typeof s !== 'string') return 'unknown'
  if (s === 'error') return 'idle'
  return ['idle', 'working', 'blocked', 'done'].includes(s) ? (s === 'done' ? 'idle' : s) : 'unknown'
}

const orNull = async promise => {
  try {
    return await promise
  } catch (error) {
    if (error instanceof HcError && error.code === 'not_found') return null
    throw error
  }
}

/** A terminal in the shape the state machine reads (pane_id = terminal_id = the hc address). */
export function asPane(t) {
  return {
    pane_id: t.address,
    terminal_id: t.address,
    created_ms: t.created_ms ?? null,
    // The terminal's own process. A terminal the core recovered after a reboot or crash keeps its
    // address and start time but runs a new shell: a different pid.
    pid: t.pid ?? null,
    schedule: t.labels?.[SCHEDULE_LABEL] ?? null,
    agent: t.status?.app === 'claude-code' ? 'claude' : undefined,
    agent_status: statusOf(t),
    alive: alive(t),
  }
}

async function start({ argv, cwd, env, labels }) {
  const r = await call('terminal.run', { argv, cwd, env, labels, no_notify: true })
  if (!r?.address) throw new HcError('hc_error', `terminal.run returned no address: ${JSON.stringify(r).slice(0, 200)}`)
  return asPane(r)
}

const APP = () => {
  const local = process.env.LOCALAPPDATA ?? ''
  const exe = join(local, 'Programs', 'herdr-app', 'herdr-app.exe')
  return existsSync(exe) ? exe : 'herdr-app'
}

// The app names a labelled terminal's space and tab after its folder and position. Give them
// names (排程, the schedule id) through the app's CLI, in the background and best effort: it
// takes a few seconds, and does nothing while the app window is closed.
export function nameLater(commands) {
  if (process.env.HERDR_SCHEDULER_NO_RENAME) return
  const all = [['space.rename', { id: SPACE, name: '排程' }], ...commands]
  // A detached node (not PowerShell 5.1, which strips the quotes inside JSON arguments).
  const script = "const { execFileSync } = require('node:child_process'); const [app, cmds] = process.argv.slice(1);"
    + " setTimeout(() => { for (const [c, a] of JSON.parse(cmds)) { try { execFileSync(app, ['do', c, JSON.stringify(a)], { stdio: 'ignore', windowsHide: true, timeout: 90000 }) } catch {} } }, 3000)"
  try {
    const child = spawn(process.execPath, ['-e', script, APP(), JSON.stringify(all)], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

export const hc = {
  call,
  /** A live terminal, or null when it is gone or has ended. */
  get: async address => {
    const t = await orNull(call('terminal.get', { terminal: address }))
    if (alive(t)) return asPane(t)
    // Ended (Claude exited): remove it so finished work terminals don't pile up in the core.
    if (t) await orNull(call('terminal.rm', { terminal: address })).catch(() => null)
    return null
  },
  /** Start the launch line in a new terminal in the app's 排程 space, tab = the schedule. */
  open: async ({ id, cwd, line, env }) => {
    const pane = await start({
      argv: ['powershell.exe', '-NoLogo', '-NoProfile', '-Command', line],
      cwd,
      env,
      labels: { 'herdr.space': SPACE, 'herdr.tab': tabId(id), [SCHEDULE_LABEL]: id },
    })
    nameLater([['tab.rename', { id: tabId(id), name: id }]])
    return pane
  },
  start,
  /** The screen only: reading history from a full-screen program scrolls it. */
  read: async address => {
    const r = await orNull(call('terminal.read', { terminal: address }))
    return typeof r === 'string' ? r : r?.text ?? ''
  },
  /** Paste the text and press Enter (verbatim; hc waits for a person's unsent draft). */
  send: (address, text) => call('terminal.send', { terminal: address, text }, { timeoutMs: 90000 }),
  close: async address => {
    await orNull(call('terminal.kill', { terminal: address }))
    for (let i = 0; i < 10; i += 1) {
      try {
        await call('terminal.rm', { terminal: address })
        return
      } catch (error) {
        if (error instanceof HcError && error.code === 'not_found') return
        await new Promise(r => setTimeout(r, 300))
      }
    }
  },
  list: () => call('terminal.list', {}).then(r => (r?.terminals ?? []).filter(alive).map(asPane)),
}
