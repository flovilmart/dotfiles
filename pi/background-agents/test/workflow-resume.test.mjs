import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stageKey } from '../workflow-runtime.ts'
import { findPiPackageDir, registerPiResolver } from './pi-resolve.mjs'

const piDir = findPiPackageDir()

if (!piDir) {
  test('Workflow resumeFromRunId validation', { skip: 'pi package not found; set PI_PACKAGE_DIR to run extension tests' }, () => {})
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bg-wf-'))
  const agentDir = path.join(root, 'nested', 'agent')
  const baseDir = path.join(agentDir, 'background-agents')
  const prevChild = process.env.PI_BG_AGENTS_CHILD
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  delete process.env.PI_BG_AGENTS_CHILD
  process.env.PI_CODING_AGENT_DIR = agentDir

  registerPiResolver(piDir)
  const { default: registerExtension } = await import('../index.ts')

  const makeHarness = () => {
    const tools = new Map()
    const waiters = []
    const messages = []
    const pi = {
      on() {},
      registerTool(tool) { tools.set(tool.name, tool) },
      registerCommand() {},
      sendMessage(msg) {
        messages.push(msg)
        waiters.shift()?.(msg)
      },
      events: { on: () => () => {}, emit() {} },
    }
    registerExtension(pi)
    const ctx = { cwd: root }
    return {
      workflow: (params) => tools.get('Workflow').execute('call', params, undefined, undefined, ctx),
      jobs: (params) => tools.get('AgentJobs').execute('call', params, undefined, undefined, ctx),
      nextMessage: () => (messages.length ? Promise.resolve(messages.shift()) : new Promise((r) => waiters.push(r))),
    }
  }

  const writeScript = (name, body) => {
    const file = path.join(root, name)
    fs.writeFileSync(file, body)
    return file
  }

  test.after(() => {
    if (prevChild !== undefined) process.env.PI_BG_AGENTS_CHILD = prevChild
    if (prevAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = prevAgentDir
    else delete process.env.PI_CODING_AGENT_DIR
    fs.rmSync(root, { recursive: true, force: true })
  })

  test('refuses invalid resumeFromRunId and creates no directory outside agentDir', async () => {
    const h = makeHarness()
    const script = writeScript('noop.js', 'return { status: "OK" }')

    for (const badId of ['../../escape', 'nested/id']) {
      const res = await h.workflow({ scriptPath: script, resumeFromRunId: badId })
      assert.equal(res.isError, true, badId)
      assert.equal(res.content[0].text, 'resumeFromRunId must contain only letters, digits, "_" and "-"')
    }

    assert.equal(fs.existsSync(path.join(root, 'nested', 'escape')), false)
    assert.equal(fs.existsSync(path.join(baseDir, 'nested')), false)
  })

  test('refuses to resume a workflow run that is still running and keeps the live job', async () => {
    const h = makeHarness()
    const first = writeScript('first.js', 'phase("first-run"); await args.gate; return { status: "DONE" }')
    const second = writeScript('second.js', 'return { status: "REPLACED" }')

    let release
    const gate = new Promise((r) => { release = r })
    try {
      const started = await h.workflow({ scriptPath: first, args: { gate } })
      assert.notEqual(started.isError, true)
      const { runId } = started.details

      const again = await h.workflow({ scriptPath: second, resumeFromRunId: runId })
      assert.equal(again.isError, true)
      assert.equal(again.content[0].text, `Run ${runId} is still running. Wait for it, or cancel it, before you resume it.`)

      const status = await h.jobs({ action: 'status', id: runId })
      assert.match(status.content[0].text, /first · running/)
      assert.match(status.content[0].text, /phase: first-run/)
    } finally {
      release()
    }
    assert.match((await h.nextMessage()).content, /Workflow first run .* returned status DONE/)
  })

  test('accepts a valid finished run id not in memory and replays stages.json', async () => {
    const runId = 'wf-prev_1'
    const runDir = path.join(baseDir, runId)
    fs.mkdirSync(runDir, { recursive: true })
    const key = stageKey(0, 'hello', { label: 'step1' })
    fs.writeFileSync(path.join(runDir, 'stages.json'), JSON.stringify({ [key]: { cached: true } }))

    const h = makeHarness()
    const script = writeScript('resume.js', 'const out = await agent("hello", { label: "step1" }); return { status: "OK", out }')
    const started = await h.workflow({ scriptPath: script, resumeFromRunId: runId })
    assert.notEqual(started.isError, true)
    assert.equal(started.details.runId, runId)

    assert.match((await h.nextMessage()).content, /"cached": true/)
  })
}
