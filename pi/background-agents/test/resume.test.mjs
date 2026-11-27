import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readMeta, sessionWriter, whyNotResume } from '../resume.ts'

const S = '/s/session.jsonl'
const done = { id: 'ag-1', kind: 'agent', status: 'completed', session: S }
const exists = (f) => f === S

test('resume rules: who may continue a saved session', () => {
  const rows = [
    ['a finished agent', done, [], undefined],
    ['a failed or cancelled agent too', { ...done, status: 'failed' }, [], undefined],
    ['an unknown job', undefined, [], /Unknown background job ag-1/],
    ['a workflow', { ...done, kind: 'workflow' }, [], /only Agent jobs/],
    ['a running agent', { ...done, status: 'running' }, [], /still running/],
    ['an agent in a pane', { ...done, inPane: true }, [], /Rex pane/],
    ['an agent from before sessions were kept', { ...done, session: undefined }, [], /no saved session/],
    ['a session that another running job writes', done, [{ id: 'ag-2', running: true, session: S }], /ag-2 uses its session now/],
    ['a session that a pane of another job writes', done, [{ id: 'ag-2', running: false, inPane: true, session: S }], /ag-2 uses its session now/],
    ['a session file that is gone', { ...done, session: '/s/gone.jsonl' }, [], /session file is gone/],
    ['other jobs on other files do not matter', done, [{ id: 'ag-1', running: false, session: S }, { id: 'ag-3', running: true, session: '/s/x.jsonl' }], undefined],
  ]
  for (const [name, source, jobs, expected] of rows) {
    const why = whyNotResume('ag-1', source, jobs, exists)
    if (expected) assert.match(why ?? '', expected, name)
    else assert.equal(why, undefined, name)
  }
})

test('sessionWriter skips the asking job itself', () => {
  const jobs = [{ id: 'ag-1', running: true, session: S }]
  assert.equal(sessionWriter(S, jobs, 'ag-1'), undefined)
  assert.equal(sessionWriter(S, jobs, 'ag-9'), 'ag-1')
})

test('readMeta reads a job dir and rejects what is not a job', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-meta-'))
  assert.equal(readMeta(dir), undefined) // no meta.json
  fs.writeFileSync(path.join(dir, 'meta.json'), '{ not json')
  assert.equal(readMeta(dir), undefined)
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id: 'ag-1', kind: 'agent' }))
  assert.equal(readMeta(dir), undefined) // no status
  const meta = { id: 'ag-1', kind: 'agent', label: 'x', status: 'popped', session: S, cwd: '/w', agentType: '', model: 'm', usage: {} }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta))
  // A popped job went to a pane, which may still be open.
  assert.deepEqual(readMeta(dir), { id: 'ag-1', kind: 'agent', status: 'popped', inPane: true, session: S, cwd: '/w', agentType: undefined })
})
