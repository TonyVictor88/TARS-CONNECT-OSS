import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createLocalLlmKeepalive } from './data/local/low-power.ts'

function makeClock(start = 1_000_000) {
  let t = start
  return {
    now: () => t,
    advance: (ms) => {
      t += ms
      return t
    },
  }
}

test('W230-E 1) 挡位/目标不符时完全不动（disabled）', async () => {
  let probes = 0
  let starts = 0
  const k = createLocalLlmKeepalive({
    getMode: () => 'off',
    getTarget: () => 'standalone:8085',
    probe: async () => {
      probes++
      return false
    },
    start: async () => {
      starts++
      return true
    },
  })
  const r = await k.tick()
  assert.equal(r.action, 'disabled')
  assert.equal(probes, 0)
  assert.equal(starts, 0)
})

test('W230-E 2) vrr + 8085 且已探活：只探活不拉起', async () => {
  let starts = 0
  const k = createLocalLlmKeepalive({
    getMode: () => 'vrr',
    getTarget: () => 'standalone:8085',
    probe: async () => true,
    start: async () => {
      starts++
      return true
    },
  })
  const r = await k.tick()
  assert.equal(r.action, 'alive')
  assert.equal(starts, 0)
})

test('W230-E 3) 掉线拉起失败：退避 10s→30s→120s，5 次后熔断', async () => {
  const clock = makeClock(0)
  let starts = 0
  const k = createLocalLlmKeepalive({
    getMode: () => 'vrr',
    getTarget: () => 'standalone:8085',
    probe: async () => false,
    start: async () => {
      starts++
      return false
    },
    now: clock.now,
  })

  const first = await k.tick()
  assert.equal(first.action, 'start_failed')
  assert.equal(first.backoffStep, 1)

  clock.advance(5_000)
  const waitShort = await k.tick()
  assert.equal(waitShort.action, 'backoff_wait')

  clock.advance(6_000)
  const second = await k.tick()
  assert.equal(second.action, 'start_failed')
  assert.equal(second.backoffStep, 2)

  clock.advance(20_000)
  const waitMid = await k.tick()
  assert.equal(waitMid.action, 'backoff_wait')

  clock.advance(11_000)
  const third = await k.tick()
  assert.equal(third.backoffStep, 3)

  clock.advance(60_000)
  const waitLong = await k.tick()
  assert.equal(waitLong.action, 'backoff_wait')

  clock.advance(61_000)
  const fourth = await k.tick()
  assert.equal(fourth.action, 'start_failed')
  assert.equal(fourth.backoffStep, 3)

  clock.advance(121_000)
  const fifth = await k.tick()
  assert.equal(fifth.action, 'start_failed')
  assert.equal(fifth.tripped, true)

  clock.advance(121_000)
  const open = await k.tick()
  assert.equal(open.action, 'circuit_open')
  assert.equal(starts, 5)
})

test('W230-E 4) 拉起成功后退避清零', async () => {
  const clock = makeClock(2_000_000)
  let shouldSucceed = false
  const k = createLocalLlmKeepalive({
    getMode: () => 'vrr',
    getTarget: () => 'standalone:8085',
    probe: async () => false,
    start: async () => shouldSucceed,
    now: clock.now,
  })
  const fail1 = await k.tick()
  assert.equal(fail1.backoffStep, 1)

  shouldSucceed = true
  clock.advance(11_000)
  const ok = await k.tick()
  assert.equal(ok.action, 'started')
  assert.equal(ok.backoffStep, 0)
})
