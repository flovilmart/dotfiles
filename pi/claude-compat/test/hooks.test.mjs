import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { registerHooks } from '../hooks.ts'

let origHome
let tmpRoot
let homeDir
let projectDir

function writeSettings(dir, file, hooks) {
  const claudeDir = path.join(dir, '.claude')
  fs.mkdirSync(claudeDir, { recursive: true })
  fs.writeFileSync(path.join(claudeDir, file), JSON.stringify({ hooks }))
}

function fakePi() {
  const handlers = new Map()
  const subEvents = new Map()
  return {
    handlers,
    subEvents,
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    events: {
      on(name, handler) {
        const list = subEvents.get(name) ?? []
        list.push(handler)
        subEvents.set(name, list)
      },
    },
  }
}

function fakeCtx({ cwd = projectDir, hasUI = true, isProjectTrusted, sessionId = 'sess-1' } = {}) {
  const notices = []
  const ctx = {
    cwd,
    hasUI,
    ui: { notify: (msg, level) => notices.push({ msg, level }) },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => '' },
  }
  if (isProjectTrusted !== undefined) ctx.isProjectTrusted = isProjectTrusted
  return { ctx, notices }
}

const toolCall = (toolName, input = {}) => ({ toolName, input, toolCallId: 'call-1' })

beforeEach(() => {
  origHome = process.env.HOME
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-compat-hooks-'))
  homeDir = path.join(tmpRoot, 'home')
  projectDir = path.join(tmpRoot, 'project')
  fs.mkdirSync(homeDir, { recursive: true })
  fs.mkdirSync(projectDir, { recursive: true })
  process.env.HOME = homeDir
})

afterEach(() => {
  process.env.HOME = origHome
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('user PreToolUse hook blocks on exit 2 and respects matcher', async () => {
  writeSettings(homeDir, 'settings.json', {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo "nope" >&2; exit 2' }] }],
  })
  const pi = fakePi()
  registerHooks(pi)
  const { ctx } = fakeCtx({ isProjectTrusted: () => false })
  const onToolCall = pi.handlers.get('tool_call')[0]

  const blocked = await onToolCall(toolCall('bash', { command: 'rm -rf /' }), ctx)
  assert.deepEqual(blocked, { block: true, reason: 'nope' })

  const allowed = await onToolCall(toolCall('read', { path: 'a.txt' }), ctx)
  assert.equal(allowed, undefined)
})

test('child mode registers only tool_call and still blocks on user PreToolUse hook', async () => {
  writeSettings(homeDir, 'settings.json', {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo "guarded" >&2; exit 2' }] }],
  })
  const pi = fakePi()
  registerHooks(pi, { child: true })

  assert.deepEqual([...pi.handlers.keys()], ['tool_call'])
  assert.equal(pi.subEvents.size, 0)

  const { ctx } = fakeCtx({ isProjectTrusted: () => true })
  const blocked = await pi.handlers.get('tool_call')[0](toolCall('bash', { command: 'echo hi' }), ctx)
  assert.deepEqual(blocked, { block: true, reason: 'guarded' })
})

test('project hooks do not run when untrusted or missing isProjectTrusted, notify once, and run when trusted', async () => {
  const marker = path.join(tmpRoot, 'project-hook-ran')
  writeSettings(projectDir, 'settings.json', {
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `echo ran >> ${JSON.stringify(marker)}` }] }],
  })
  const pi = fakePi()
  registerHooks(pi)
  const onToolCall = pi.handlers.get('tool_call')[0]

  // isProjectTrusted returns false: skipped, notified once across multiple events.
  const untrusted = fakeCtx({ isProjectTrusted: () => false, sessionId: 'sess-untrusted' })
  await onToolCall(toolCall('bash'), untrusted.ctx)
  await onToolCall(toolCall('bash'), untrusted.ctx)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(untrusted.notices.length, 1)
  assert.equal(untrusted.notices[0].msg, `pi: hooks from ${path.join(projectDir, '.claude')} not run: project not trusted`)

  // isProjectTrusted missing: treated as untrusted, notified once.
  const missing = fakeCtx({ sessionId: 'sess-missing' })
  await onToolCall(toolCall('bash'), missing.ctx)
  await onToolCall(toolCall('bash'), missing.ctx)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(missing.notices.length, 1)

  // isProjectTrusted returns true: project hook runs, no notice.
  const trusted = fakeCtx({ isProjectTrusted: () => true, sessionId: 'sess-trusted' })
  await onToolCall(toolCall('bash'), trusted.ctx)
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'ran')
  assert.equal(trusted.notices.length, 0)
})

test('child mode never runs project hooks even when project is trusted', async () => {
  const marker = path.join(tmpRoot, 'child-project-ran')
  writeSettings(projectDir, 'settings.json', {
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `echo ran >> ${JSON.stringify(marker)}` }] }],
  })
  const pi = fakePi()
  registerHooks(pi, { child: true })
  const { ctx, notices } = fakeCtx({ isProjectTrusted: () => true })

  await pi.handlers.get('tool_call')[0](toolCall('bash'), ctx)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(notices.length, 0)
})
