// The herdr app side (host = hc): the state machine against a fake herdr-core, and the
// one-host gate (only the host in install.json may tick or open a scheduler).
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'hsched-hc-'))
process.env.HERDR_SCHEDULER_HOME = home
process.env.HERDR_SCHEDULER_NO_RENAME = '1'
const ops = await import('../../lib/ops.mjs')
const { tick } = await import('../../lib/tick.mjs')
const { loadState, saveState, readRuns, appendRun } = await import('../../lib/store.mjs')
const { writeResult } = await import('../../lib/deliver.mjs')
const { ensureScheduler } = await import('../../lib/scheduler.mjs')
const { ensureHcScheduler } = await import('../../lib/hcscheduler.mjs')

let world, io, clock

function makeWorld() {
  let n = 0
  let pid = 1000
  const terms = new Map()
  return {
    terms, opened: [], sent: [], closed: [], notes: [], start: null, turn: null, sessionSeq: 0,
    open({ id, cwd, line, env }) {
      n += 1
      const t = { pane_id: `t${n}`, terminal_id: `t${n}`, created_ms: 1000 + n, pid: ++pid, schedule: id, agent_status: 'unknown', screen: '', alive: true }
      terms.set(t.pane_id, t)
      this.opened.push({ id, cwd, line, env, address: t.pane_id })
      return t
    },
    recover(address) { const t = terms.get(address); t.pid = ++pid; t.agent_status = 'unknown'; t.screen = 'PS D:\\work>' },
  }
}

function makeIo() {
  return {
    host: 'hc',
    hc: {
      get: async id => { const t = world.terms.get(id); return t ? { ...t } : null },
      open: async args => ({ ...world.open(args) }),
      read: async id => world.terms.get(id)?.screen ?? '',
      send: async (id, text) => { world.sent.push({ id, text }); world.terms.get(id).agent_status = 'working' },
      close: async id => { world.closed.push(id); world.terms.delete(id) },
    },
    home,
    sessionStart: () => world.start,
    lastTurn: () => world.turn,
    finish: async (s, run, status, opts) => { appendRun({ run_id: run.id, schedule_id: s.id, status, note: opts.note ?? null, result_path: opts.result_path ?? null }); world.notes.push(status) },
    writeResult,
    notify: async title => { world.notes.push(title) },
    log: () => {},
    newSession: () => `sess-${++world.sessionSeq}`,
  }
}

const at = ms => new Date(ms).toISOString()
const T0 = Date.parse('2026-12-08T10:00:30+08:00')
const run = async () => tick({ host: 'hc', io, now: clock })
const st = id => loadState().schedules[id]
const advance = sec => { clock += sec * 1000 }
const install = host => writeFileSync(join(home, 'install.json'), JSON.stringify({ host }))
const force = () => { const s = loadState(); s.schedules.job.force_at = at(clock); saveState(s) }

beforeEach(async () => {
  install('hc')
  world = makeWorld()
  io = makeIo()
  clock = T0
  for (const s of (await ops.listSchedules()).schedules) await ops.removeSchedule({ id: s.id })
  saveState({ schedules: {} })
})

// Fire, launch, SessionStart, safety wait, send: the run ends up "sent".
async function startAndSend(extra = {}) {
  await ops.addSchedule({ id: 'job', when: '0 9 * * 1', cwd: tmpdir(), task: '第一行\n/do-it 中文', ...extra })
  force()
  await run()
  assert.equal(st('job').run.state, 'starting')
  const o = world.opened.at(-1)
  assert.match(o.line, /^& 'claude' '--session-id' 'sess-\d+'$/)
  assert.equal(o.env.HERDR_SCHEDULER_ID, 'job')
  const sess = st('job').run.launch.session
  world.terms.get(o.address).agent_status = 'idle'
  world.start = { at: at(clock + 5000), session_id: sess, source: 'startup' }
  advance(30)
  await run()
  assert.equal(st('job').run.state, 'ready')
  advance(60)
  await run()
  assert.equal(st('job').run.state, 'sent')
  assert.equal(world.sent.at(-1).text, '第一行\n/do-it 中文')
  return o.address
}

test('hc: Claude starts directly in a new terminal, the task is sent, the Stop completes it', async () => {
  const address = await startAndSend()
  assert.equal(world.opened.length, 1)
  assert.equal(st('job').binding.host, 'hc')
  world.turn = { at: at(clock + 10000), session_id: 'sess-1', last_assistant_message: 'HC 完成', background_tasks: [] }
  world.terms.get(address).agent_status = 'idle'
  advance(60)
  await run()
  assert.equal(st('job').run, null)
  assert.equal(readRuns().at(-1).status, 'completed')
})

test('hc: the terminal ending while sent is lost', async () => {
  const address = await startAndSend()
  world.terms.delete(address)
  advance(60)
  await run()
  assert.equal(readRuns().at(-1).status, 'lost')
})

test('hc: a resume whose Claude exits at once starts a new conversation', async () => {
  const address = await startAndSend()
  world.turn = { at: at(clock + 1000), session_id: 'sess-1', last_assistant_message: 'ok', background_tasks: [] }
  world.terms.get(address).agent_status = 'idle'
  advance(60)
  await run()
  world.terms.delete(address) // Claude was closed between runs
  force()
  advance(60)
  await run()
  assert.equal(st('job').run.path, 'resume_new_pane')
  assert.match(world.opened.at(-1).line, /'--resume' 'sess-1'/)
  world.terms.delete(world.opened.at(-1).address) // "No conversation found": Claude exits
  advance(10)
  await run()
  assert.equal(st('job').run.path, 'new_after_resume_failed')
  assert.match(world.opened.at(-1).line, /'--session-id' 'sess-2'/)
  assert.equal(st('job').run.state, 'starting')
})

test('hc: a terminal the core recovered as a shell is closed and the session resumed elsewhere', async () => {
  const address = await startAndSend()
  world.turn = { at: at(clock + 1000), session_id: 'sess-1', last_assistant_message: 'ok', background_tasks: [] }
  world.terms.get(address).agent_status = 'idle'
  advance(60)
  await run()
  world.recover(address)
  force()
  advance(60)
  await run()
  assert.deepEqual(world.closed, [address])
  assert.match(world.opened.at(-1).line, /'--resume' 'sess-1'/)
})

test('hc: a binding made in herdr is not looked up, but its session is resumed', async () => {
  await ops.addSchedule({ id: 'job', when: '0 9 * * 1', cwd: tmpdir(), task: 'x' })
  const s = loadState()
  s.schedules.job.binding = { pane_id: 'w22:pA', terminal_id: 'term_1', session_id: 'old-sess', of: { cwd: tmpdir(), command: ['claude'] } }
  s.schedules.job.force_at = at(clock)
  saveState(s)
  await run()
  assert.match(world.opened.at(-1).line, /'--resume' 'old-sess'/)
  assert.deepEqual(world.closed, [])
})

test('one host: a tick or a scheduler from the other host does nothing', async () => {
  install('herdr')
  assert.match((await tick({ host: 'hc', io, now: clock })).reason, /herdr（終端機版）/)
  assert.equal((await ensureHcScheduler()).opened, false)
  install('hc')
  assert.match((await tick({ host: 'herdr', now: clock })).reason, /herdr app/)
  const r = await ensureScheduler({ pluginId: 'herdr-scheduler', reason: 'test' })
  assert.equal(r.opened, false)
  assert.match(r.skipped, /herdr app/)
  rmSync(join(home, 'install.json'))
  assert.equal((await ops.getHost()).host, 'herdr') // no install.json: the old default
})

test('switching host waits until no run is in progress', async () => {
  await startAndSend()
  await assert.rejects(ops.setHost({ host: 'herdr' }), /runs in progress: job \(sent\)/)
  assert.equal((await ops.getHost()).host, 'hc')
  const s = loadState(); s.schedules.job.run = null; saveState(s)
  assert.deepEqual(await ops.setHost({ host: 'herdr' }), { host: 'herdr', before: 'hc', changed: true })
})

test('reinstalling keeps the host', async () => {
  const { install: reinstall } = await import('../../lib/install.mjs')
  const { readFileSync } = await import('node:fs')
  install('hc')
  await reinstall({ 'plugin-out': mkdtempSync(join(tmpdir(), 'hsched-plugin-')) })
  const info = JSON.parse(readFileSync(join(home, 'install.json'), 'utf8'))
  assert.equal(info.host, 'hc')
  assert.ok(info.tool_root)
})
