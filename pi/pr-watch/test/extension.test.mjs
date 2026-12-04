import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { pathToFileURL } from 'node:url'

// index.ts imports the pi packages, which plain node cannot resolve. Map them to small stand-ins.
const stub = (name) => pathToFileURL(new URL(`./stubs/${name}.mjs`, import.meta.url).pathname).href
const STUBS = {
  typebox: stub('typebox'),
  '@earendil-works/pi-ai': stub('pi-ai'),
  '@earendil-works/pi-coding-agent': stub('pi-coding-agent'),
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUBS[specifier]) return { url: STUBS[specifier], shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
const { default: prWatch } = await import('../index.ts')

const URL7 = 'https://github.com/acme/app/pull/7'
const T0 = '2026-12-03T10:00:00Z'

function answer({ comments = [], state = 'OPEN', ci = 'pending', sha = 'sha1' } = {}) {
  const nodes =
    ci === 'none'
      ? []
      : [{ __typename: 'CheckRun', name: 'lint', status: ci === 'pending' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: ci === 'pass' ? 'SUCCESS' : ci === 'fail' ? 'FAILURE' : null, detailsUrl: 'l' }]
  return {
    data: {
      viewer: { login: 'me' },
      repository: {
        pullRequest: {
          title: 'feat: Thing',
          url: URL7,
          state,
          headRefOid: sha,
          mergeable: 'MERGEABLE',
          comments: { nodes: comments },
          reviews: { nodes: [] },
          reviewThreads: { nodes: [] },
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
        },
      },
    },
  }
}

const comment = (id, body = 'Please rename this.', author = 'alice') => ({ id, createdAt: new Date(Date.now() + 1000).toISOString(), body, url: `https://x/${id}`, author: { login: author } })

let handlers, tools, commands, sent, entries, execCalls, notes, status, ctx, graphql, urlOfView, ghFails

function setup(mode = 'tui') {
  handlers = {}
  tools = []
  commands = {}
  sent = []
  entries = []
  execCalls = []
  notes = []
  status = undefined
  graphql = answer()
  urlOfView = URL7
  ghFails = false
  ctx = {
    mode,
    cwd: '/repo',
    ui: {
      notify: (message, level) => notes.push({ message, level }),
      setStatus: (_key, value) => {
        status = value
      },
    },
    sessionManager: { getEntries: () => entries },
  }
  const pi = {
    on: (name, handler) => (handlers[name] ??= []).push(handler),
    registerTool: (tool) => tools.push(tool),
    registerCommand: (name, options) => (commands[name] = options),
    sendMessage: (message, options) => sent.push({ message, options }),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    exec: async (cmd, args) => {
      execCalls.push({ cmd, args })
      if (args[0] === 'api' && ghFails) return { code: 1, stdout: '', stderr: ghFails === true ? 'boom\nsecond line' : ghFails }
      if (args[0] === 'api') return { code: 0, stdout: JSON.stringify(graphql), stderr: '' }
      if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: `${urlOfView}\n`, stderr: '' }
      return { code: 1, stdout: '', stderr: 'unexpected call' }
    },
  }
  prWatch(pi)
  return pi
}

const emit = async (name, event) => {
  let result
  for (const handler of handlers[name] ?? []) result = (await handler(event, ctx)) ?? result
  return result
}
const settle = () => new Promise((resolve) => setImmediate(resolve))
const tick = async (ms = 60_000) => {
  mock.timers.tick(ms)
  await settle()
  await settle()
}
const prCreate = (output = `${URL7}\n`) => ({
  toolName: 'bash',
  isError: false,
  input: { command: 'gh pr create --draft --title "feat: Thing"' },
  content: [{ type: 'text', text: output }],
})
const tool = () => tools.find((t) => t.name === 'watch_pr')
const run = (params) => tool().execute('id', params, undefined, undefined, ctx)
const text = (result) => result.content[0].text

beforeEach(() => {
  mock.timers.enable({ apis: ['setInterval'] })
})
afterEach(async () => {
  if (handlers?.session_shutdown) await emit('session_shutdown', { reason: 'quit' })
  mock.timers.reset()
})

test('gh pr create starts a watch, adds a note to the result, and the baseline poll is silent', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  const result = await emit('tool_result', prCreate())
  await settle()

  assert.equal(result.content.length, 2)
  assert.match(result.content[1].text, /now watching acme\/app#7/)
  assert.match(result.content[1].text, /Do not poll GitHub yourself/)
  assert.equal(status, 'watching 1 PR')

  const call = execCalls.find((c) => c.args[0] === 'api')
  assert.equal(call.cmd, 'gh')
  assert.deepEqual(call.args.slice(0, 2), ['api', 'graphql'])
  assert.ok(call.args.includes('number=7') && call.args.includes('owner=acme') && call.args.includes('name=app'))
  assert.equal(sent.length, 0)
  assert.deepEqual(entries.map((e) => e.data.op), ['watch', 'cursor'])
})

test('the same PR is not watched twice', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  const again = await emit('tool_result', prCreate())
  assert.equal(again, undefined)
  assert.equal(entries.filter((e) => e.data.op === 'watch').length, 1)
})

test('other commands, failed commands and other tools start nothing', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  assert.equal(await emit('tool_result', { ...prCreate(), input: { command: 'gh pr list' } }), undefined)
  assert.equal(await emit('tool_result', { ...prCreate(), isError: true }), undefined)
  assert.equal(await emit('tool_result', { ...prCreate(), toolName: 'read' }), undefined)
  assert.equal(await emit('tool_result', prCreate('no url in this output')), undefined)
  assert.equal(execCalls.length, 0)
})

test('a new comment wakes the session once, with a follow-up turn', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()

  graphql = answer({ comments: [comment('C1')] })
  await tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: 'followUp' })
  assert.equal(sent[0].message.customType, 'pr-watch')
  assert.equal(sent[0].message.display, true)
  assert.match(sent[0].message.content, /GitHub activity on acme\/app#7: feat: Thing/)
  assert.match(sent[0].message.content, /@alice commented/)
  assert.match(sent[0].message.content, /Do not push commits/)

  await tick()
  assert.equal(sent.length, 1)
})

test('comments of the viewer and of Linear give nothing', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()
  graphql = answer({ comments: [comment('C1', 'mine', 'me'), comment('C2', 'linkback', 'linear-code')] })
  await tick()
  assert.equal(sent.length, 0)
})

test('a passed CI is stored without a turn', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()
  graphql = answer({ ci: 'pass' })
  await tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].options, { triggerTurn: false })
  assert.match(sent[0].message.content, /CI passed\./)
  assert.ok(!sent[0].message.content.includes('Do not push commits'))
})

test('a merge is delivered, ends the watch, clears the status and polls no more', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()
  graphql = answer({ state: 'MERGED' })
  await tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0].message.content, /The PR was merged\./)
  assert.equal(status, undefined)
  assert.equal(entries.at(-1).data.op, 'unwatch')

  const calls = execCalls.length
  await tick()
  assert.equal(execCalls.length, calls)
})

test('a failing gh call keeps the watch and warns once after 3 failures', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()

  ghFails = true
  await tick()
  await tick()
  assert.equal(notes.filter((n) => n.level === 'warning').length, 0)
  await tick()
  await tick()
  const warnings = notes.filter((n) => n.level === 'warning')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /cannot read acme\/app#7: boom\. It keeps trying\./)

  ghFails = false
  graphql = answer({ comments: [comment('C1')] })
  await tick()
  assert.equal(sent.length, 1)
})

test('a PR that does not exist ends its watch at once', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await emit('tool_result', prCreate())
  await settle()
  assert.equal(status, 'watching 1 PR')

  ghFails = 'gh: Could not resolve to a PullRequest with the number of 7.\n'
  await tick()
  assert.equal(status, undefined)
  assert.equal(entries.at(-1).data.op, 'unwatch')
  assert.match(notes.at(-1).message, /acme\/app#7 does not exist or is not readable/)

  const calls = execCalls.length
  await tick()
  assert.equal(execCalls.length, calls)
})

test('a restored watch reports what happened while pi was closed, without a turn', async () => {
  setup()
  entries.push({ type: 'custom', customType: 'pr-watch', data: { op: 'watch', ref: { owner: 'acme', repo: 'app', number: 7 }, cwd: '/repo', cursor: { since: T0, sha: 'sha1', failed: [], passed: false, conflict: false } } })
  graphql = answer({ comments: [comment('C1')] })
  await emit('session_start', { reason: 'resume' })
  await settle()
  await settle()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].options, { triggerTurn: false })
  assert.match(sent[0].message.content, /@alice commented/)
  assert.ok(notes.some((n) => /while pi was closed/.test(n.message)))
  assert.equal(status, 'watching 1 PR')
})

test('a restored watch that was stopped stays stopped', async () => {
  setup()
  const ref = { owner: 'acme', repo: 'app', number: 7 }
  entries.push({ type: 'custom', customType: 'pr-watch', data: { op: 'watch', ref, cwd: '/repo', cursor: { since: T0, sha: '', failed: [], passed: false, conflict: false } } })
  entries.push({ type: 'custom', customType: 'pr-watch', data: { op: 'unwatch', key: 'acme/app#7' } })
  await emit('session_start', { reason: 'resume' })
  await settle()
  assert.equal(execCalls.length, 0)
  assert.equal(status, undefined)
})

test('nothing runs outside the TUI mode', async () => {
  setup('rpc')
  await emit('session_start', { reason: 'startup' })
  assert.equal(await emit('tool_result', prCreate()), undefined)
  assert.equal(execCalls.length, 0)
  assert.match(text(await run({ action: 'watch', pr: URL7 })), /only in an interactive pi session/)
})

test('the tool watches by URL, by number and by current branch, lists, and stops', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })

  assert.equal(text(await run({ action: 'watch', pr: URL7 })), 'Watching acme/app#7.')
  assert.equal(text(await run({ action: 'watch', pr: 'acme/app#7' })), 'acme/app#7 is already watched.')

  urlOfView = 'https://github.com/acme/app/pull/8'
  assert.equal(text(await run({ action: 'watch', pr: '#8' })), 'Watching acme/app#8.')
  assert.deepEqual(execCalls.find((c) => c.args[0] === 'pr').args, ['pr', 'view', '8', '--json', 'url', '--jq', '.url'])

  urlOfView = 'https://github.com/acme/app/pull/9'
  assert.equal(text(await run({ action: 'watch' })), 'Watching acme/app#9.')
  assert.deepEqual(execCalls.filter((c) => c.args[0] === 'pr').at(-1).args, ['pr', 'view', '--json', 'url', '--jq', '.url'])
  assert.equal(status, 'watching 3 PRs')

  assert.match(text(await run({ action: 'list' })), /acme\/app#7[\s\S]*acme\/app#8[\s\S]*acme\/app#9/)
  assert.equal(text(await run({ action: 'stop', pr: '8' })), 'Stopped: acme/app#8.')
  assert.equal(text(await run({ action: 'stop', pr: 'all' })), 'Stopped: acme/app#7, acme/app#9.')
  assert.match(text(await run({ action: 'stop', pr: '8' })), /No watch matches "8"/)
  assert.equal(status, undefined)
  assert.match(text(await run({ action: 'watch', pr: 'nonsense' })), /is not a PR URL/)
})

test('the command lists, watches and stops', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  const cmd = commands['pr-watch']

  await cmd.handler('list', ctx)
  assert.equal(notes.at(-1).message, 'No PR is watched.')

  await cmd.handler(URL7, ctx)
  assert.equal(notes.at(-1).message, 'Watching acme/app#7.')

  await cmd.handler('', ctx)
  assert.equal(notes.at(-1).message, 'acme/app#7 is already watched.')

  await cmd.handler('stop acme/app#7', ctx)
  assert.equal(notes.at(-1).message, 'Stopped: acme/app#7.')
  assert.equal(status, undefined)
})

test('the completion offers the verbs, and the watched PRs after stop', async () => {
  setup()
  await emit('session_start', { reason: 'startup' })
  await run({ action: 'watch', pr: URL7 })
  const complete = commands['pr-watch'].getArgumentCompletions
  assert.deepEqual(complete('s').map((i) => i.value), ['stop'])
  assert.deepEqual(complete('stop ').map((i) => i.value), ['stop all', 'stop acme/app#7'])
  assert.equal(complete('x'), null)
})

test('the tool declares its parameters and a guideline that names it', async () => {
  setup()
  const def = tool()
  assert.deepEqual(def.parameters.properties.action.enum, ['watch', 'stop', 'list'])
  assert.ok(def.promptGuidelines.every((line) => line.includes('watch_pr') || line.includes('pr-watch')))
})
