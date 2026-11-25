import assert from 'node:assert/strict'
import test from 'node:test'
import {
  blockedKindFor,
  buildStatus,
  canReport,
  DONE_AFTER_MS,
  formatDuration,
  lastRunError,
  sanitizeText,
  settledReport,
  truncateText,
} from '../status.ts'

const ESC = '\x1b'
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')

// The grammar of the spec: key=value pairs separated by ":", framed by OSC 7501 and ST.
function parse(sequence) {
  const match = /^\x1b\]7501;(.*)\x1b\\$/.exec(sequence)
  assert.ok(match, `not an OSC 7501 sequence: ${JSON.stringify(sequence)}`)
  const record = {}
  for (const pair of match[1].split(':')) {
    const [key, value] = pair.split('=')
    assert.match(key, /^[a-z]+$/)
    assert.match(value, /^[A-Za-z0-9_.,+/=-]*$/)
    record[key] = value
  }
  return record
}

test('working report has the frame, the state, the app and an encoded msg', () => {
  const sequence = buildStatus('working', { msg: 'Working' })
  assert.equal(sequence, `${ESC}]7501;state=working:app=pi:msg=${b64('Working')}${ESC}\\`)
})

test('msg is base64 of UTF-8', () => {
  const record = parse(buildStatus('done', { msg: 'Terminé: 3 fichiers ✓' }))
  assert.equal(Buffer.from(record.msg, 'base64').toString('utf8'), 'Terminé: 3 fichiers ✓')
})

test('blocked carries the kind, and defaults to question', () => {
  const permission = parse(buildStatus('blocked', { kind: 'permission', msg: 'Allow rm -rf?' }))
  assert.equal(permission.state, 'blocked')
  assert.equal(permission.kind, 'permission')
  assert.equal(permission.app, 'pi')
  assert.equal(Buffer.from(permission.msg, 'base64').toString('utf8'), 'Allow rm -rf?')

  assert.equal(parse(buildStatus('blocked', { msg: 'x' })).kind, 'question')
})

test('kind is dropped for the states that ignore it', () => {
  assert.equal(parse(buildStatus('working', { kind: 'permission' })).kind, undefined)
})

test('clear report removes the record and carries no msg', () => {
  assert.equal(buildStatus('clear'), `${ESC}]7501;state=clear:app=pi${ESC}\\`)
  assert.equal(parse(buildStatus('clear', { msg: 'ignored' })).msg, undefined)
})

test('a report without msg has no msg key', () => {
  assert.equal(parse(buildStatus('idle')).msg, undefined)
  assert.equal(parse(buildStatus('idle', { msg: '   ' })).msg, undefined)
})

test('control characters and newlines never reach the msg', () => {
  const dirty = 'line one\nline two\t\x1b[31mred\x1b[0m\x07 \u202eevil\u2028end\x85'
  const decoded = Buffer.from(parse(buildStatus('error', { msg: dirty })).msg, 'base64').toString('utf8')
  assert.doesNotMatch(decoded, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/)
  assert.equal(decoded, 'line one line two [31mred [0m evil end')
})

test('the whole sequence stays under 4096 bytes and the msg under the spec limits', () => {
  for (const msg of ['a'.repeat(100_000), '😀'.repeat(50_000), 'é'.repeat(9_999)]) {
    const sequence = buildStatus('blocked', { kind: 'question', msg })
    assert.ok(Buffer.byteLength(sequence, 'utf8') < 4096)

    const { msg: encoded } = parse(sequence)
    assert.ok(Buffer.byteLength(encoded, 'utf8') <= 2732)
    const decoded = Buffer.from(encoded, 'base64')
    assert.ok(decoded.length <= 2048)
    assert.ok(Array.from(decoded.toString('utf8')).length <= 160)
    assert.ok(decoded.toString('utf8').endsWith('…'))
  }
})

test('truncation never cuts inside a code point', () => {
  const out = truncateText('😀😀😀😀😀', 100, 10)
  assert.equal(Buffer.from(out, 'utf8').toString('utf8'), out)
  assert.ok(Buffer.byteLength(out, 'utf8') <= 10)
  assert.equal(truncateText('short', 160, 480), 'short')
})

test('sanitizeText collapses whitespace', () => {
  assert.equal(sanitizeText('  a \n\n b\t c  '), 'a b c')
})

test('canReport needs a TTY, the tui mode and REX_SESSION', () => {
  const base = { isTTY: true, mode: 'tui', env: { REX_SESSION: 'session:1' } }
  assert.equal(canReport(base), true)
  assert.equal(canReport({ ...base, isTTY: false }), false)
  assert.equal(canReport({ ...base, env: {} }), false)
  for (const mode of ['print', 'json', 'rpc', undefined]) assert.equal(canReport({ ...base, mode }), false)
})

test('canReport stays silent in a background agent child', () => {
  const env = { REX_SESSION: 'session:1', PI_BG_AGENTS_CHILD: '1' }
  assert.equal(canReport({ isTTY: true, mode: 'tui', env }), false)
})

test('a confirm is a permission, every other prompt is a question', () => {
  assert.equal(blockedKindFor('confirm'), 'permission')
  for (const kind of ['select', 'input', 'editor', 'custom']) assert.equal(blockedKindFor(kind), 'question')
})

test('formatDuration', () => {
  assert.equal(formatDuration(45_000), '45s')
  assert.equal(formatDuration(125_000), '2m 05s')
  assert.equal(formatDuration(3_720_000), '1h 02m')
})

test('lastRunError reads the last assistant message only', () => {
  const failed = [{ role: 'user' }, { role: 'assistant', stopReason: 'error', errorMessage: 'rate limit' }]
  assert.equal(lastRunError(failed), 'rate limit')
  assert.equal(lastRunError([{ role: 'assistant', stopReason: 'error' }]), 'The run failed')
  assert.equal(lastRunError([{ role: 'assistant', stopReason: 'aborted' }]), undefined)
  assert.equal(lastRunError([{ role: 'assistant', stopReason: 'error' }, { role: 'toolResult' }, { role: 'assistant', stopReason: 'stop' }]), undefined)
  assert.equal(lastRunError([]), undefined)
})

test('settledReport: error, then done for a long run, else idle', () => {
  assert.equal(settledReport(5_000, 'boom').state, 'error')
  assert.equal(settledReport(DONE_AFTER_MS * 5, 'boom').state, 'error')
  assert.equal(settledReport(DONE_AFTER_MS, undefined).state, 'done')
  assert.equal(settledReport(DONE_AFTER_MS - 1, undefined).state, 'idle')
  assert.equal(settledReport(undefined, undefined).state, 'idle')
  assert.equal(settledReport(125_000, undefined).opts.msg, 'Finished in 2m 05s')
})
