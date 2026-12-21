import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchBiliStatusSnapshot } from '../plugins/vivian/index.ts'

describe('W230-B fetchBiliStatusSnapshot', () => {
  it('parses online overview and sessions cleanly', async () => {
    const mockFetch = async (url) => {
      if (String(url).endsWith('/__bili/overview')) {
        return new Response(
          JSON.stringify({ sessions: 3, foldsTotal: 5, tokensSaved: 84000, hitPct: 72 }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          sessions: [
            { sessionId: 'orchestrator-1', contextTokens: 68000, foldCount: 2 },
            { sessionId: 'room-group-a', contextTokens: 24000, foldCount: 1 },
          ],
        }),
        { status: 200 },
      )
    }
    const snap = await fetchBiliStatusSnapshot(mockFetch)
    assert.equal(snap.online, true)
    assert.equal(snap.sessions, 3)
    assert.equal(snap.foldsTotal, 5)
    assert.equal(snap.tokensSaved, 84000)
    assert.equal(snap.hitPct, 72)
    assert.equal(snap.orchestratorTokens, 68000)
    assert.equal(snap.suppressed, false)
  })

  it('degrades gracefully when offline or timed out', async () => {
    const mockFetch = async () => {
      throw new Error('ECONNREFUSED')
    }
    const snap = await fetchBiliStatusSnapshot(mockFetch)
    assert.deepEqual(snap, {
      ok: true,
      online: false,
      sessions: 0,
      foldsTotal: 0,
      tokensSaved: 0,
      hitPct: 0,
      masterTokens: 0,
      orchestratorTokens: 0,
      suppressed: false,
    })
  })

  it('flags suppressed warning when orchestrator >= 112000 with 0 folds', async () => {
    const mockFetch = async (url) => {
      if (String(url).endsWith('/__bili/overview')) {
        return new Response(JSON.stringify({ sessions: 1, foldsTotal: 0, tokensSaved: 0, hitPct: 0 }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          sessions: [{ sessionId: 'orchestrator-main', contextTokens: 124000, foldCount: 0 }],
        }),
        { status: 200 },
      )
    }
    const snap = await fetchBiliStatusSnapshot(mockFetch)
    assert.equal(snap.online, true)
    assert.equal(snap.orchestratorTokens, 124000)
    assert.equal(snap.suppressed, true)
  })

  it('passes static DOM/style hygiene checks on plugins/vivian/ui.js', () => {
    const uiSrc = readFileSync(join(process.cwd(), 'plugins/vivian/ui.js'), 'utf8')
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(uiSrc), false)
    // W214-05 实证口径：只禁「数值 rgba()」，rgba(var(--x-rgb), …) 是本仓既有允许写法（W189 灯效）。
    assert.equal(/rgba\s*\(\s*[\d.]/i.test(uiSrc), false)
    assert.equal(/(?:[:\s,(])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/.test(uiSrc), false)
    assert.equal(/catch\s*\{\s*\}/.test(uiSrc), false)
  })
})
