#!/usr/bin/env node
// A fake `pi --mode rpc` child for the runner tests. Behavior is picked by the task text:
//   "dialog"  asks one extension dialog first and needs the "cancelled" answer to go on
//   "reject"  rejects the prompt
//   "hang"    never settles (until an RPC abort, stdin closes or a signal arrives)
// Otherwise: run a "bash" tool for up to 400 ms, take a steering message if one arrives, then answer.
// With --session-dir it keeps a session file there, written after the first message, as pi does.
// With --session <file> it appends to that file and says how many earlier lines it loaded.
import fs from 'node:fs'
import path from 'node:path'

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const dirAt = process.argv.indexOf('--session-dir')
const fileAt = process.argv.indexOf('--session')
const sessionFile = fileAt > 0 ? process.argv[fileAt + 1] : dirAt > 0 ? path.join(process.argv[dirAt + 1], 'fake-session.jsonl') : undefined
const earlier = fileAt > 0 ? fs.readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean).length : 0
const usage = { input: 1, output: 7, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }
const assistant = (content, stopReason = 'stop') => ({ role: 'assistant', content, model: 'fake-model', usage, stopReason })

let buf = ''
let steering = null
let onSteer = null
let onUiAnswer = null
let onAbort = null

async function run(message) {
  send({ type: 'response', command: 'prompt', success: true })
  send({ type: 'agent_start' })
  send({ type: 'message_start', message: { role: 'user' } })
  send({ type: 'message_end', message: { role: 'user', content: message } })
  if (sessionFile) {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true })
    fs.appendFileSync(sessionFile, JSON.stringify({ args: process.argv.slice(2), message }) + '\n')
  }
  if (message.includes('dialog')) {
    send({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Allow?' })
    const answer = await new Promise((r) => (onUiAnswer = r))
    send({ type: 'message_end', message: assistant([{ type: 'text', text: `dialog answered: ${JSON.stringify(answer)}` }]) })
  } else if (message.includes('hang')) {
    const answer = await new Promise((r) => (onAbort = r))
    send({ type: 'message_end', message: assistant([{ type: 'text', text: 'stopped by abort' }], 'aborted') })
    send({ type: 'agent_end', messages: [], willRetry: false })
    // pi also sends agent_settled first; left out so the test covers the abort answer alone.
    return answer()
  } else {
    const call = { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'sleep 1' } }
    send({ type: 'message_start', message: { role: 'assistant' } })
    send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', toolName: 'bash' } })
    send({ type: 'message_end', message: assistant([call], 'toolUse') })
    send({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: call.arguments })
    const text = await Promise.race([new Promise((r) => (onSteer = r)), new Promise((r) => setTimeout(() => r(null), 400))])
    send({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: { content: [{ type: 'text', text: 'done' }] }, isError: false })
    send({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'call-1', content: [{ type: 'text', text: 'done' }], isError: false } })
    if (text) {
      send({ type: 'queue_update', steering: [], followUp: [] })
      send({ type: 'message_end', message: { role: 'user', content: text } })
    }
    const answer = text ? `final, steered with: ${text}` : earlier ? `final, after ${earlier} earlier lines` : 'final'
    send({ type: 'message_end', message: assistant([{ type: 'text', text: answer }]) })
  }
  send({ type: 'agent_end', messages: [], willRetry: false })
  send({ type: 'agent_settled' })
}

function onLine(line) {
  if (!line.trim()) return
  const cmd = JSON.parse(line)
  if (cmd.type === 'prompt') {
    if (cmd.message.includes('reject')) return send({ type: 'response', command: 'prompt', success: false, error: 'no model' })
    void run(cmd.message)
  } else if (cmd.type === 'steer') {
    send({ type: 'response', command: 'steer', success: true })
    send({ type: 'queue_update', steering: [cmd.message], followUp: [] })
    onSteer?.(cmd.message)
  } else if (cmd.type === 'extension_ui_response') {
    onUiAnswer?.(cmd)
  } else if (cmd.type === 'get_state') {
    send({ type: 'response', command: 'get_state', success: true, data: { sessionFile, sessionId: 'fake' } })
  } else if (cmd.type === 'abort') {
    // Like pi: answer only once the run is idle.
    const answer = () => send({ type: 'response', command: 'abort', success: true })
    if (onAbort) onAbort(answer)
    else answer()
  }
}

process.stdin.on('data', (d) => {
  buf += d
  const lines = buf.split('\n')
  buf = lines.pop()
  lines.forEach(onLine)
})
// Like pi in RPC mode: exit when stdin closes and the run is over.
process.stdin.on('end', () => setTimeout(() => process.exit(0), 20))
