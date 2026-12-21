import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LiveAgent } from '../live-agent.ts'
import { runAgentProcess } from '../run-agent.ts'
import { appendTiming } from '../timing-log.ts'
import { liveSummary, plainStyle } from '../transcript.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.PI_BG_PI_BIN = path.join(here, 'fake-pi.mjs')

const run = (task, extra = {}) => {
  const live = new LiveAgent('label', 'implementer')
  const done = runAgentProcess({ cwd: here, task, live, ...extra })
  return { live, done }
}
const until = async (fn, ms = 3000) => {
  const t0 = Date.now()
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ------------------------------------------------------------------ the model

test('events build a transcript: task, tool call and result, answer', () => {
  const live = new LiveAgent('x')
  live.ingest({ type: 'message_end', message: { role: 'user', content: 'Task: do it' } })
  live.ingest({ type: 'message_end', message: { role: 'assistant', model: 'm', usage: { output: 5, cost: { total: 0.5 } }, content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] } })
  live.ingest({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } })
  assert.equal(live.transcript.find((i) => i.kind === 'tool').tool.started, true)
  assert.equal(live.transcript.find((i) => i.kind === 'tool').tool.isPartial, true)
  live.ingest({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a\nb' }] }, isError: false })
  live.ingest({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] } })

  assert.deepEqual(live.transcript.map((i) => i.kind), ['user', 'assistant', 'tool', 'assistant'])
  assert.equal(live.transcript[2].tool.isPartial, false)
  assert.equal(live.transcript[2].tool.result.isError, false)
  assert.equal(live.transcript[2].tool.result.content[0].text, 'a\nb')
  assert.deepEqual(live.usage, { turns: 2, output: 5, cost: 0.5 })
  assert.equal(live.model, 'm')
})

test('streaming text shows before the message ends and clears after', () => {
  const live = new LiveAgent('x')
  live.ingest({ type: 'message_start', message: { role: 'assistant' } })
  live.ingest({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } })
  live.ingest({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo' } })
  assert.equal(live.transcript.length, 1)
  assert.equal(live.transcript[0].streaming, true)
  assert.equal(live.transcript[0].message.content[0].text, 'Hello')
  live.ingest({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } })
  assert.equal(live.transcript.length, 1)
  assert.equal(live.transcript[0].streaming, false)
  assert.equal(live.transcript[0].message.content[0].text, 'Hello')
})

test('a failed tool shows its error output', () => {
  const live = new LiveAgent('x')
  live.ingest({ type: 'tool_execution_start', toolCallId: 'c', toolName: 'read', args: { path: '/nope' } })
  live.ingest({ type: 'tool_execution_end', toolCallId: 'c', toolName: 'read', result: { content: [{ type: 'text', text: 'ENOENT' }] }, isError: true })
  assert.equal(live.transcript[0].kind, 'tool')
  assert.equal(live.transcript[0].tool.result.isError, true)
  assert.equal(live.transcript[0].tool.result.content[0].text, 'ENOENT')
})

test('steer needs a running agent, writes one JSON line, and keeps a record', () => {
  const live = new LiveAgent('x')
  assert.equal(live.steer('hi').ok, false) // not started
  const sent = []
  live.attach((l) => sent.push(l))
  assert.equal(live.steer('  ').ok, false)
  assert.equal(live.steer('use the cache').ok, true)
  assert.deepEqual(sent.map((l) => JSON.parse(l)), [{ type: 'steer', message: 'use the cache' }])
  assert.deepEqual(live.interventions, ['use the cache'])
  assert.deepEqual(live.queue, ['use the cache'])
  live.ingest({ type: 'queue_update', steering: [], followUp: [] }) // the child delivered it
  assert.deepEqual(live.queue, [])
  live.ingest({ type: 'agent_settled' })
  assert.equal(live.steer('too late').ok, false)
  assert.equal(sent.length, 1)
})

test('a delivered steering message shows as a user message after the task', () => {
  const live = new LiveAgent('x')
  live.ingest({ type: 'message_end', message: { role: 'user', content: 'Task: a' } })
  live.ingest({ type: 'message_end', message: { role: 'user', content: 'go left' } })
  assert.deepEqual(live.transcript, [{ kind: 'user', text: 'Task: a' }, { kind: 'user', text: 'go left' }])
})

test('close ends running tools and drops the queue; listeners fire and can leave', () => {
  const live = new LiveAgent('x')
  let n = 0
  const off = live.subscribe(() => n++)
  live.attach(() => {})
  live.ingest({ type: 'tool_execution_start', toolCallId: 'c', toolName: 'bash', args: {} })
  live.close('cancelled')
  assert.equal(live.transcript[0].tool.isPartial, false)
  assert.equal(live.transcript[0].tool.result.isError, true)
  assert.equal(live.finished, true)
  const seen = n
  off()
  live.ingest({ type: 'queue_update', steering: ['x'] })
  assert.equal(n, seen)
})

test('the transcript is capped', () => {
  const live = new LiveAgent('x')
  for (let i = 0; i < 700; i++) live.ingest({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `m${i}` }] } })
  assert.equal(live.transcript.length, 600)
  assert.equal(live.transcript.at(-1).message.content[0].text, 'm699')
})

test('the summary line names the state', () => {
  const live = new LiveAgent('x')
  assert.match(liveSummary(live, plainStyle), /queued/)
  live.attach(() => {})
  assert.match(liveSummary(live, plainStyle), /running/)
  live.close('failed')
  assert.match(liveSummary(live, plainStyle), /failed/)
})

// ------------------------------------------------------------- the transport

test('RPC runner: runs the task, finishes on settle, and the child exits', async () => {
  const { live, done } = run('plain task')
  const r = await done
  assert.equal(r.ok, true)
  assert.equal(r.output, 'final')
  assert.equal(r.model, 'fake-model')
  assert.deepEqual({ turns: r.usage.turns, output: r.usage.output }, { turns: 2, output: 14 })
  assert.equal(live.status, 'done')
  assert.deepEqual(live.transcript.map((i) => i.kind), ['user', 'assistant', 'tool', 'assistant'])
  assert.equal(live.transcript[0].text, 'Task: plain task')
})

test('RPC runner: a steering message reaches the child while it runs', async () => {
  const { live, done } = run('steer me')
  await until(() => live.active && live.transcript.some((i) => i.kind === 'tool'))
  assert.equal(live.steer('also say hello').ok, true)
  const r = await done
  assert.equal(r.ok, true)
  assert.equal(r.output, 'final, steered with: also say hello')
  assert.deepEqual(live.transcript.map((i) => i.kind), ['user', 'assistant', 'tool', 'user', 'assistant'])
  assert.deepEqual(live.interventions, ['also say hello'])
  assert.equal(live.steer('late').ok, false)
})

test('RPC runner: dialogs from the child are answered "cancelled", as in json mode', async () => {
  const { done } = run('dialog please')
  const r = await done
  assert.equal(r.ok, true)
  assert.match(r.output, /dialog answered: .*"cancelled":true/)
})

test('RPC runner: onTool gets the command and the duration of each bash call', async () => {
  const timings = []
  const { done } = run('do it', { onTool: (t) => timings.push(t) })
  await done
  assert.equal(timings.length, 1)
  assert.equal(timings[0].tool, 'bash')
  assert.equal(timings[0].command, 'sleep 1')
  assert.equal(timings[0].error, false)
  assert.ok(timings[0].ms >= 300 && timings[0].ms < 3000, `ms was ${timings[0].ms}`)
})

test('timing log: one JSON line per call, the command cut at 300 characters, never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timing-'))
  process.env.PI_BG_TIMING_LOG = path.join(dir, 'sub', 'timing.jsonl')
  const trace = { agent_id: 'a1', agent_type: 'verifier', label: 'verify r1', phase: 'Verify', cwd: '/w/tato-wt1' }
  appendTiming(trace, { tool: 'bash', command: 'x'.repeat(500), ms: 1234, error: false })
  appendTiming(trace, { tool: 'bash', command: 'pnpm turbo run lint', ms: 5, error: true })
  const lines = fs.readFileSync(process.env.PI_BG_TIMING_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].command.length, 300)
  assert.deepEqual({ ...lines[1], ts: undefined }, { ts: undefined, ...trace, tool: 'bash', command: 'pnpm turbo run lint', ms: 5, error: true })
  process.env.PI_BG_TIMING_LOG = '/dev/null/not-a-dir/timing.jsonl'
  appendTiming(trace, { tool: 'bash', command: 'ls', ms: 1, error: false })
  delete process.env.PI_BG_TIMING_LOG
})

test('RPC runner: a rejected prompt is a failure, not a hang', async () => {
  const { live, done } = run('reject this')
  const r = await done
  assert.equal(r.ok, false)
  assert.match(r.error, /prompt rejected: no model/)
  assert.equal(live.status, 'failed')
})

test('RPC runner: abort kills the child and marks the agent cancelled', async () => {
  const ctl = new AbortController()
  const { live, done } = run('hang forever', { signal: ctl.signal })
  await until(() => live.active)
  ctl.abort()
  const r = await done
  assert.equal(r.ok, false)
  assert.equal(r.aborted, true)
  assert.equal(live.status, 'cancelled')
})

test('RPC runner: with sessionDir the child keeps a session and the agent knows its file', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-session-'))
  const { live, done } = run('plain task', { sessionDir })
  const r = await done
  assert.equal(r.ok, true)
  assert.equal(live.sessionFile, path.join(sessionDir, 'fake-session.jsonl'))
  const { args } = JSON.parse(fs.readFileSync(live.sessionFile, 'utf8'))
  assert.deepEqual(args.slice(0, 4), ['--mode', 'rpc', '--session-dir', sessionDir])
  assert.equal(args.includes('--no-session'), false)
  const plain = run('plain task')
  await plain.done
  assert.equal(plain.live.sessionFile, undefined)
})

test('RPC runner: resumeSession continues the saved session and sends the prompt as given', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-session-'))
  const first = run('plain task', { sessionDir })
  await first.done
  const file = first.live.sessionFile
  const { live, done } = run('fix the finding', { resumeSession: file })
  const r = await done
  assert.equal(r.ok, true)
  assert.equal(r.output, 'final, after 1 earlier lines') // the child loaded the first run's history
  assert.equal(live.sessionFile, file)
  assert.equal(live.transcript[0].text, 'fix the finding')
  const second = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])
  assert.deepEqual(second.args.slice(0, 4), ['--mode', 'rpc', '--session', file])
  assert.equal(second.args.includes('--no-session'), false)
  assert.equal(second.message, 'fix the finding')
})

test('RPC runner: a pop-out aborts the child, waits for it to exit, and is not a failure', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-session-'))
  assert.equal(new LiveAgent('x').requestPopOut(), false) // not started: nothing to stop
  const { live, done } = run('hang forever', { sessionDir })
  await until(() => live.active && live.sessionFile)
  assert.equal(live.requestPopOut(), true)
  const r = await done
  assert.equal(r.poppedOut, true)
  assert.equal(r.ok, true)
  assert.equal(r.aborted, false)
  assert.equal(r.exitCode, 0) // closed by the abort answer, not killed
  assert.equal(r.output, 'stopped by abort')
  assert.equal(live.status, 'popped')
  assert.equal(live.finished, true)
  assert.equal(live.requestPopOut(), false) // finished: the session file is already free
})

test('RPC runner: the timeout fails the run', async () => {
  const { live, done } = run('hang forever', { timeoutMs: 300 })
  const r = await done
  assert.equal(r.ok, false)
  assert.equal(r.timedOut, true)
  assert.equal(live.status, 'failed')
})
