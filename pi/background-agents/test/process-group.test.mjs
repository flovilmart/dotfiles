import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { killRunningChildren, runAgentProcess } from '../run-agent.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.PI_BG_PI_BIN = path.join(here, 'fake-pi-grandchild.mjs')

const waitForPid = async (file, ms = 2000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fs.existsSync(file)) {
      const m = fs.readFileSync(file, 'utf8').match(/^(\d+)\n$/)
      if (m) return Number(m[1])
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('timed out waiting for grandchild pid')
}

const isDead = (pid) => {
  try { process.kill(pid, 0); return false } catch (err) { return err?.code === 'ESRCH' }
}

const waitUntilDead = async (pid, ms = 2000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms && !isDead(pid)) await new Promise((r) => setTimeout(r, 20))
  return isDead(pid)
}

const withGrandchild = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-pgid-'))
  const pidFile = path.join(dir, 'pid')
  process.env.PI_BG_GRANDCHILD_PID_FILE = pidFile
  let pid
  try {
    await fn(pidFile, (p) => { pid = p })
  } finally {
    if (pid) try { process.kill(pid, 'SIGKILL') } catch {}
    delete process.env.PI_BG_GRANDCHILD_PID_FILE
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('timeout kill terminates the child process group including grandchildren', () =>
  withGrandchild(async (pidFile, track) => {
    const done = runAgentProcess({ cwd: here, task: 'hang', timeoutMs: 400 })
    const pid = await waitForPid(pidFile)
    track(pid)
    const r = await done
    assert.equal(r.ok, false)
    assert.equal(r.timedOut, true)
    assert.equal(await waitUntilDead(pid), true, `grandchild ${pid} is still alive after timeout`)
  }))

test('abort kill terminates the child process group including grandchildren', () =>
  withGrandchild(async (pidFile, track) => {
    const ctl = new AbortController()
    const done = runAgentProcess({ cwd: here, task: 'hang', signal: ctl.signal })
    const pid = await waitForPid(pidFile)
    track(pid)
    ctl.abort()
    const r = await done
    assert.equal(r.ok, false)
    assert.equal(r.aborted, true)
    assert.equal(await waitUntilDead(pid), true, `grandchild ${pid} is still alive after abort`)
  }))

test('exit cleanup skips popped-out and exited children and kills still-running ones', () => {
  const killed = []
  const fake = (pid, exitCode = null, signalCode = null) => ({ pid, exitCode, signalCode, kill() {} })
  killRunningChildren(
    [
      { proc: fake(101), poppedOut: () => false },
      { proc: fake(102), poppedOut: () => true },
      { proc: fake(103, 0), poppedOut: () => false },
      { proc: fake(104, null, 'SIGTERM'), poppedOut: () => false },
    ],
    (proc, signal) => killed.push([proc.pid, signal]),
  )
  assert.deepEqual(killed, [[101, 'SIGKILL']])
})
