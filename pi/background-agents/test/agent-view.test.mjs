import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveAgent } from '../live-agent.ts'
import { findPiPackageDir, loadPiTheme, registerPiResolver } from './pi-resolve.mjs'

const piDir = findPiPackageDir()

// Strip ANSI CSI, OSC, and pi-tui APC cursor sequences so assertions check visible text.
const stripAnsi = (s) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07]*\x07|\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')

if (!piDir) {
  test('agent-view render and input tests', { skip: 'pi package not found; set PI_PACKAGE_DIR to run viewer tests' }, () => {})
} else {
  registerPiResolver(piDir)
  const { TuiAltScreen, TuiMainScreen, visibleWidth } = await import('@earendil-works/pi-tui')
  const { AgentViewer, browseJobs, openJobViewer, VIEWER_OVERLAY_OPTIONS } = await import('../agent-view.ts')
  const theme = await loadPiTheme(piDir, 'dark')

  function makeFixture({ rows = 30, status = 'running', tui: customTui } = {}) {
    const sent = []
    const live = new LiveAgent('Fix cache invalidation', 'implementer')
    live.attach((line) => sent.push(JSON.parse(line)))
    live.ingest({ type: 'message_end', message: { role: 'user', content: 'Task: fix the stale cache bug in src/cache.ts' } })
    live.ingest({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        usage: { output: 42, cost: { total: 0.03 } },
        content: [
          { type: 'text', text: 'I will inspect `src/cache.ts` first.' },
          { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'src/cache.ts', offset: 1, limit: 20 } },
        ],
        stopReason: 'toolUse',
      },
    })
    live.ingest({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'read', args: { path: 'src/cache.ts', offset: 1, limit: 20 } })
    live.ingest({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'read',
      args: { path: 'src/cache.ts', offset: 1, limit: 20 },
      result: { content: [{ type: 'text', text: 'export const TTL_MS = 5000;\nexport function clear() {}' }] },
      isError: false,
      durationMs: 12,
    })
    live.ingest({ type: 'message_start', message: { role: 'assistant', content: [] } })
    live.ingest({
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Found the stale entry path — patching now…' }] },
      assistantMessageEvent: { type: 'text_delta', delta: 'Found the stale entry path — patching now…' },
    })

    const tui = customTui ?? { terminal: { rows, columns: 100 }, renders: 0, requestRender() { this.renders++ } }
    const job = { id: 'ag-1', kind: 'agent', label: 'Fix cache invalidation', status, agents: [live], describe: () => 'running' }
    const cancelled = []
    const popped = []
    const closed = []
    const deps = {
      cancel: (j) => cancelled.push(j.id),
      popOut: (j) => { popped.push(j.id); return undefined },
    }
    const viewer = new AgentViewer(tui, theme, job, deps, (reason) => closed.push(reason), '/tmp')
    return { live, sent, tui, job, deps, cancelled, popped, closed, viewer }
  }

  test('fixture transcript renders task, assistant text, tool name, and streaming text in exact rows lines', () => {
    const { viewer } = makeFixture({ rows: 30 })
    try {
      const lines = viewer.render(100)
      assert.equal(lines.length, 30)
      for (const line of lines) assert.ok(visibleWidth(line) <= 100, `line overflowed width 100: ${visibleWidth(line)}`)
      const plain = lines.map(stripAnsi).join('\n')
      assert.match(plain, /Fix cache invalidation/)
      assert.match(plain, /implementer/)
      assert.match(plain, /claude-sonnet-4/)
      assert.match(plain, /fix the stale cache bug/)
      assert.match(plain, /inspect src\/cache\.ts first/)
      assert.match(plain, /read.*src\/cache\.ts/)
      assert.match(plain, /Found the stale entry path/)
    } finally {
      viewer.dispose()
    }
  })

  test('input routing: steer, scroll, left-arrow empty vs non-empty, Esc, and Ctrl+X twice', () => {
    const { viewer, live, sent, cancelled, closed } = makeFixture({ rows: 14 })
    try {
      // Seed enough messages to make scrolling observable.
      for (let i = 0; i < 12; i++) {
        live.ingest({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `step-${i}: working on part ${i}` }] } })
      }
      const atBottom = viewer.render(100).map(stripAnsi).join('\n')
      assert.match(atBottom, /step-11/)

      // Up arrow scrolls up and does not steer.
      for (let i = 0; i < 8; i++) viewer.handleInput('\x1b[A')
      assert.equal(sent.length, 0)
      const scrolled = viewer.render(100).map(stripAnsi).join('\n')
      assert.match(scrolled, /more lines below/)

      // End returns to following the bottom.
      viewer.handleInput('\x1b[F')
      assert.doesNotMatch(viewer.render(100).map(stripAnsi).join('\n'), /more lines below/)

      // Typed text + left arrow moves cursor instead of closing; inserting text + Enter steers.
      viewer.handleInput('a')
      viewer.handleInput('c')
      viewer.handleInput('\x1b[D') // ← with text moves cursor between a and c
      assert.equal(closed.length, 0)
      viewer.handleInput('b')
      viewer.handleInput('\r')
      assert.deepEqual(sent, [{ type: 'steer', message: 'abc' }])
      assert.equal(closed.length, 0)

      // Ctrl+X once arms cancel; twice cancels.
      viewer.handleInput('\x18')
      assert.equal(cancelled.length, 0)
      assert.match(viewer.render(100).map(stripAnsi).join('\n'), /ctrl\+x again/i)
      viewer.handleInput('\x18')
      assert.deepEqual(cancelled, ['ag-1'])

      // Esc closes with "back" (return to job list).
      viewer.handleInput('\x1b')
      assert.deepEqual(closed, ['back'])
    } finally {
      viewer.dispose()
    }

    // ← on an empty input closes with "return" (return to parent).
    const second = makeFixture({ rows: 20 })
    try {
      second.viewer.handleInput('\x1b[D')
      assert.deepEqual(second.closed, ['return'])
    } finally {
      second.viewer.dispose()
    }
  })

  test('openJobViewer opens as a full-screen 100%x100% overlay; browseJobs returns to list on Esc and to parent on ←', async () => {
    const customCalls = []
    let pickCount = 0
    const outcomes = ['back', 'return']
    const ctx = {
      cwd: '/tmp',
      ui: {
        notify() {},
        async custom(factory, options) {
          customCalls.push(options ?? {})
          const isViewer = options?.overlayOptions?.width === '100%'
          if (!isViewer) {
            if (outcomes.length === 0) return null
            pickCount++
            return 'ag-1'
          }
          let resolved
          const tui = { terminal: { rows: 20, columns: 80 }, requestRender() {} }
          const comp = factory(tui, theme, {}, (val) => { resolved = val })
          assert.equal(comp.capturesViewportInput, true)
          const next = outcomes.shift()
          comp.handleInput(next === 'back' ? '\x1b' : '\x1b[D')
          comp.dispose?.()
          return resolved
        },
      },
    }
    const jobs = [
      { id: 'ag-1', kind: 'agent', label: 'one', status: 'running', agents: [new LiveAgent('one')], describe: () => 'running' },
      { id: 'ag-2', kind: 'agent', label: 'two', status: 'running', agents: [new LiveAgent('two')], describe: () => 'running' },
    ]
    const deps = { cancel() {}, popOut: () => undefined }

    await browseJobs(ctx, () => jobs, deps)
    assert.equal(pickCount, 2) // Esc returned to list; ← returned to parent
    assert.equal(customCalls.length, 4)
    assert.deepEqual(customCalls[1], { overlay: true, overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'top-left', margin: 0 } })
    assert.deepEqual(customCalls[3], { overlay: true, overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'top-left', margin: 0 } })

    // Direct openJobViewer passes exact full-screen overlay options.
    customCalls.length = 0
    outcomes.push('return')
    const res = await openJobViewer(ctx, jobs[0], deps)
    assert.equal(res, 'return')
    assert.deepEqual(customCalls[0], { overlay: true, overlayOptions: VIEWER_OVERLAY_OPTIONS })
  })

  test('full-screen overlay composites over parent chat, status, and footer in fullscreen and regular modes', () => {
    const parentScreen = [
      ...Array.from({ length: 28 }, (_, i) => `PARENT_CHAT_LINE_${i}`),
      'PARENT_STATUS_WORKING',
      'PARENT_FOOTER_LINE',
    ]
    for (const TuiClass of [TuiAltScreen, TuiMainScreen]) {
      const fakeTerminal = { columns: 100, rows: 30, start() {}, stop() {}, write() {}, hideCursor() {}, showCursor() {}, setProgress() {} }
      const tui = new TuiClass(fakeTerminal)
      const { viewer } = makeFixture({ rows: 30, tui })
      try {
        assert.equal(viewer.capturesViewportInput, true)
        const handle = tui.showOverlay(viewer, VIEWER_OVERLAY_OPTIONS)
        if ('shouldDeferViewportInput' in tui) assert.equal(tui.shouldDeferViewportInput(), true)

        const screen = tui.compositeOverlays(parentScreen, 100, 30)
        assert.equal(screen.length, 30)
        assert.deepEqual(handle.getBounds(), { row: 0, col: 0, width: 100, height: 30 })
        for (const line of screen) assert.ok(visibleWidth(line) <= 100, `composited line overflowed width 100: ${visibleWidth(line)}`)

        const plain = screen.map(stripAnsi)
        assert.match(plain[0], /Fix cache invalidation/)
        assert.match(plain[28], /> steer the agent…/)
        assert.match(plain[29], /← back/)
        assert.doesNotMatch(plain.join('\n'), /PARENT_CHAT_LINE|PARENT_STATUS_WORKING|PARENT_FOOTER_LINE/)
        handle.hide()
      } finally {
        viewer.dispose()
      }
    }
  })

  test('resize keeps scroll anchor at bottom when following and produces lines of the new size', () => {
    const { viewer, live, tui } = makeFixture({ rows: 20 })
    try {
      for (let i = 0; i < 10; i++) {
        live.ingest({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `line-${i}: ${'word '.repeat(25)}` }] } })
      }
      const first = viewer.render(100)
      assert.equal(first.length, 20)
      assert.match(first.map(stripAnsi).join('\n'), /line-9/)

      // Resize taller and narrower: keeps bottom anchored and fits new dimensions.
      tui.terminal.rows = 32
      const resized = viewer.render(60)
      assert.equal(resized.length, 32)
      for (const line of resized) assert.ok(visibleWidth(line) <= 60, `line overflowed width 60: ${visibleWidth(line)}`)
      const plain = resized.map(stripAnsi).join('\n')
      assert.match(plain, /line-9/)
      assert.doesNotMatch(plain, /more lines below/)

      // Shrink shorter: still exact row count and anchored at bottom.
      tui.terminal.rows = 12
      const shrunk = viewer.render(80)
      assert.equal(shrunk.length, 12)
      assert.match(shrunk.map(stripAnsi).join('\n'), /line-9/)
    } finally {
      viewer.dispose()
    }
  })
}
