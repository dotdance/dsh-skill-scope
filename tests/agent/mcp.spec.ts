import { describe, expect, it, vi } from 'vitest'
import { applyMcpRestriction, denyFor, type RestrictionState, type ScopedToolsFace } from '../../src/agent/mcp.ts'

/** 替身：`tools.restrict` 记下每次入参，返回一个计入 `releases` 的 disposer。 */
function makeDeps() {
  const restrictCalls: Array<{ deny: string[] }> = []
  const releases: string[] = []
/**
 * 每次 `restrict` 交出的句柄用 spy 包一层：被测方允许转手或再包一层转发，所以断言「调了它就真解开」而非对象身份。
 */
  const handles = [] as ReturnType<typeof vi.fn>[]
  const tools: ScopedToolsFace = {
    restrict(filter) {
      restrictCalls.push(filter)
      const handle = vi.fn(() => {
        releases.push('release')
      })
      handles.push(handle)
      return handle
    },
  }
  return { tools, restrictCalls, releases, handles }
}

describe('denyFor', () => {
  it('uses the longest configured prefix without widening the deny list', () => {
    const short = 'mcp__foo__lookup'
    const long = 'mcp__foo__bar__lookup'
    const names = [short, long]
    const known = new Set(['foo', 'foo__bar'])
    expect(denyFor(names, ['foo__bar'], known)).toEqual([long])
    expect(denyFor(names, ['foo'], known)).toEqual([short])
  })

  it('expands server names into the tool names it is given', () => {
    expect(denyFor(['mcp__gbrain__search', 'mcp__codegraph__x'], ['gbrain', 'codegraph'])).toEqual([
      'mcp__codegraph__x',
      'mcp__gbrain__search',
    ])
  })

  it('keeps a name the host may no longer know, because the caller owns that guarantee', () => {
    // `deny` 里的未知名字是惰性的：`restrict` 只校验 `allow`，匹配只看 `filter.deny`。
    // 调用方传进来的就是可收窄集，二次过滤会在读短一轮时丢掉已生效的 deny。
    expect(denyFor(['mcp__ghost__x'], ['ghost'])).toEqual(['mcp__ghost__x'])
  })
})

describe('applyMcpRestriction', () => {
  it('reuses the previous restriction when the hidden key is unchanged', async () => {
    const { tools, restrictCalls } = makeDeps()
    const release = () => {}
    const out = await applyMcpRestriction({
      tools,
      deny: ['mcp__gbrain__search'],
      key: 'skills=|mcps=gbrain',
      previous: { key: 'skills=|mcps=gbrain', release },
    })
    expect(out?.release).toBe(release)
    expect(restrictCalls).toEqual([])
  })

  it('disposes the old restriction and registers the new one when the key changes', async () => {
    const { tools, restrictCalls } = makeDeps()
    let oldReleaseCalls = 0
    const oldRelease = () => {
      oldReleaseCalls += 1
    }
    const out = await applyMcpRestriction({
      tools,
      deny: ['mcp__gbrain__search'],
      key: 'skills=|mcps=gbrain',
      previous: { key: 'skills=', release: oldRelease },
    })
    expect(oldReleaseCalls).toBe(1)
    expect(restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])
    expect(out?.key).toBe('skills=|mcps=gbrain')
  })

  it('returns to no restriction when the hidden set becomes empty', async () => {
    const { tools, restrictCalls } = makeDeps()
    let oldReleaseCalls = 0
    const oldRelease = () => {
      oldReleaseCalls += 1
    }
    const out = await applyMcpRestriction({
      tools,
      deny: [],
      key: 'skills=|mcps=',
      previous: { key: 'skills=|mcps=gbrain', release: oldRelease },
    })
    expect(out).toBeNull()
    expect(oldReleaseCalls).toBe(1)
    expect(restrictCalls).toEqual([])
  })

  it('never calls restrict with an empty deny array', async () => {
    const { tools, restrictCalls } = makeDeps()
    const previous: RestrictionState = { key: 'other', release: () => {} }
    await applyMcpRestriction({ tools, deny: [], key: 'skills=|mcps=', previous })
    expect(restrictCalls).toEqual([])
  })

  /* `restrict()` 抛错时旧限制必须还在：先撤旧再注册等于被禁工具当场全部重新可见，还会留下已释放的死句柄。 */
  it('keeps the old restriction alive when the new layer cannot be registered', async () => {
    let oldReleaseCalls = 0
    const errors: unknown[] = []
    const tools: ScopedToolsFace = {
      restrict() {
        throw new Error('tools.restrict() names unknown global tool "mcp__gone__x"')
      },
    }
    await expect(
      applyMcpRestriction({
        tools,
        deny: ['mcp__gone__x'],
        key: 'skills=|mcps=gone',
        previous: { key: 'skills=', release: () => { oldReleaseCalls += 1 } },
        onReleaseError: (error) => errors.push(error),
      }),
    ).rejects.toThrow('unknown global tool')
    // 旧句柄一次都没被碰：这是本用例唯一的判据（`restrict` 抛在 `releasePrevious` 之前）。
    expect(oldReleaseCalls).toBe(0)
  })

  /* 空 deny 是第二条释放路径；释放失败仍须返回 `null`，且不得调 `restrict({deny: []})`（宿主抛 `is a no-op`）。 */
  it('returns null when the list empties and the old disposer throws', async () => {
    const { tools, restrictCalls } = makeDeps()
    const errors: unknown[] = []
    const out = await applyMcpRestriction({
      tools,
      deny: [],
      key: 'skills=|mcps=',
      previous: { key: 'skills=|mcps=gbrain', release: () => { throw new Error('listener boom') } },
      onReleaseError: (error) => errors.push(error),
    })
    expect(out).toBeNull()
    expect(restrictCalls).toEqual([])
    expect(errors).toHaveLength(1)
  })

  /* 释放抛错（`release()` 同步 emit `tools/change`，第三方监听器可能炸）时新层已挂上：必须照常返回新句柄，
   * 抛出去会让 state 留着旧 key + 死句柄。 */
  it('still returns the new handle when the old disposer throws', async () => {
    const { tools, handles } = makeDeps()
    const errors: unknown[] = []
    const out = await applyMcpRestriction({
      tools,
      deny: ['mcp__gbrain__search'],
      key: 'skills=|mcps=gbrain',
      previous: { key: 'skills=', release: () => { throw new Error('listener boom') } },
      onReleaseError: (error) => errors.push(error),
    })
    expect(out?.key).toBe('skills=|mcps=gbrain')
    // 行为断言而非对象身份：调一次新句柄看底层是否真被解开。死句柄不留记录，
    // 包一层转发则照常通过（身份断言会误杀后者）。
    expect(out?.release).toBeTypeOf('function')
    out?.release?.()
    expect(handles[0]).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(1)
  })
})
