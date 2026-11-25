#!/usr/bin/env node
// A fake `pi --mode rpc` child for the runner tests. Behavior is picked by the task text:
//   "dialog"  asks one extension dialog first and needs the "cancelled" answer to go on
//   "reject"  rejects the prompt
//   "hang"    never settles (until stdin closes or a signal arrives)
// Otherwise: run a "bash" tool for up to 400 ms, take a steering message if one arrives, then answer.
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const usage = { input: 1, output: 7, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }
const assistant = (content, stopReason = 'stop') => ({ role: 'assistant', content, model: 'fake-model', usage, stopReason })

let buf = ''
let steering = null
let onSteer = null
let onUiAnswer = null

async function run(message) {
  send({ type: 'response', command: 'prompt', success: true })
  send({ type: 'agent_start' })
  send({ type: 'message_start', message: { role: 'user' } })
  send({ type: 'message_end', message: { role: 'user', content: message } })
  if (message.includes('dialog')) {
    send({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Allow?' })
    const answer = await new Promise((r) => (onUiAnswer = r))
    send({ type: 'message_end', message: assistant([{ type: 'text', text: `dialog answered: ${JSON.stringify(answer)}` }]) })
  } else if (message.includes('hang')) {
    await new Promise(() => {})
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
    send({ type: 'message_end', message: assistant([{ type: 'text', text: text ? `final, steered with: ${text}` : 'final' }]) })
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
