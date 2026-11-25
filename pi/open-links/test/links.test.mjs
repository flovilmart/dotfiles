import assert from 'node:assert/strict'
import test from 'node:test'
import { isTicketKey, linearUrl, prLabel, prsFor, ticketFrom } from '../links.ts'

const pr = (number, headRefName, extra = {}) => ({ number, title: `title ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName, state: 'OPEN', isDraft: false, ...extra })

test('ticket comes from the argument first', () => {
  assert.equal(ticketFrom({ arg: 'prod-1', sessionName: 'PROD-2 · x', branch: 'prod-3-x' }), 'PROD-1')
})

test('ticket comes from the session name of a coordinator', () => {
  assert.equal(ticketFrom({ sessionName: 'PROD-6244 · Investigate meetings…', branch: 'main' }), 'PROD-6244')
})

test('ticket comes from a Linear branch, with or without a type prefix', () => {
  assert.equal(ticketFrom({ branch: 'prod-6244-investigate-meetings-stuck-processing-when-the' }), 'PROD-6244')
  assert.equal(ticketFrom({ branch: 'feat/tat-123-short-description' }), 'TAT-123')
  assert.equal(ticketFrom({ branch: 'prod-6244-investigate-s2-slug' }), 'PROD-6244')
})

test('ticket comes from the worktree directory name', () => {
  assert.equal(ticketFrom({ branch: 'main', cwd: '/Users/me/src/tato-TAT-123/' }), 'TAT-123')
})

test('names that only look like a ticket give none', () => {
  assert.equal(ticketFrom({ sessionName: 'refactor the auth', branch: 'feat/user-auth-2', cwd: '/src/tato-wt81' }), undefined)
  assert.equal(ticketFrom({ branch: 'main', cwd: '/src/tato' }), undefined)
  assert.equal(ticketFrom({}), undefined)
})

test('a ticket key is letters, a hyphen and digits', () => {
  assert.ok(isTicketKey('PROD-6244'))
  assert.ok(!isTicketKey('linear'))
  assert.ok(!isTicketKey('PROD-'))
  assert.ok(!isTicketKey('PROD-1-x'))
})

test('Linear url names the workspace and the ticket', () => {
  assert.equal(linearUrl('PROD-6244', 'tatoco'), 'https://linear.app/tatoco/issue/PROD-6244')
})

test('PRs match on head branch, title and current branch, open first then newest', () => {
  const prs = [
    pr(1, 'prod-6244-x-s1-a', { state: 'MERGED' }),
    pr(2, 'prod-6244-x-s2-b'),
    pr(3, 'feat/other'),
    pr(4, 'whatever', { title: 'feat: Fix PROD-6244 crash' }),
    pr(5, 'prod-62445-x'),
    pr(6, 'my-branch'),
  ]
  assert.deepEqual(prsFor(prs, 'PROD-6244', 'my-branch').map((p) => p.number), [6, 4, 2, 1])
})

test('without a ticket only the current branch matches', () => {
  const prs = [pr(1, 'a'), pr(2, 'b')]
  assert.deepEqual(prsFor(prs, undefined, 'b').map((p) => p.number), [2])
  assert.deepEqual(prsFor(prs, undefined, '').map((p) => p.number), [])
})

test('PR label shows number, status and title', () => {
  assert.equal(prLabel(pr(7, 'x', { isDraft: true })), '#7 [draft] title 7')
  assert.equal(prLabel(pr(8, 'x', { state: 'MERGED' })), '#8 [merged] title 8')
})
