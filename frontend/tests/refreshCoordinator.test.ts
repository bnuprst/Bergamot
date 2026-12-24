import test from 'node:test'
import assert from 'node:assert/strict'
import { RefreshCoordinator } from '../src/refreshCoordinator.ts'

test('RefreshCoordinator serializes overlapping refreshes into at most one pending rerun', async () => {
  let runs = 0
  let active = 0
  let maxConcurrent = 0
  const resolvers: Array<() => void> = []

  const coordinator = new RefreshCoordinator(async () => {
    runs += 1
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    await new Promise<void>((resolve) => {
      resolvers.push(resolve)
    })
    active -= 1
  })

  const p1 = coordinator.request()
  const p2 = coordinator.request()
  const p3 = coordinator.request()

  assert.equal(runs, 1)
  assert.equal(maxConcurrent, 1)
  assert.equal(resolvers.length, 1)

  // Complete first run -> should trigger exactly one coalesced rerun
  resolvers.shift()!()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(runs, 2)
  assert.equal(maxConcurrent, 1)
  assert.equal(resolvers.length, 1)

  // Complete second run -> cycle completes
  resolvers.shift()!()
  await Promise.all([p1, p2, p3])
  assert.equal(runs, 2)
})

test('RefreshCoordinator recovers cleanly if a run throws', async () => {
  let attempt = 0
  const coordinator = new RefreshCoordinator(async () => {
    attempt += 1
    if (attempt === 1) {
      throw new Error('transient error')
    }
  })

  await assert.rejects(() => coordinator.request(), /transient error/)
  await coordinator.request()
  assert.equal(attempt, 2)
})
