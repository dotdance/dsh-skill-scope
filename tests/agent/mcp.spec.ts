import { describe, expect, it, vi } from 'vitest'
import { applyMcpRestriction, type RestrictionState, type ScopedToolsFace } from '../../src/agent/mcp.ts'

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
    // 句柄仍要留下 key：置空会让「已知的空状态」退化成「尚未装配」，每轮重装。
    expect(out).toEqual({ key: 'skills=|mcps=', release: null })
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

  /* 空 deny 是第二条释放路径；释放失败仍须交出空句柄，且不得调 `restrict({deny: []})`（宿主抛 `is a no-op`）。 */
  it('returns an empty seal when the list empties and the old disposer throws', async () => {
    const { tools, restrictCalls } = makeDeps()
    const errors: unknown[] = []
    const out = await applyMcpRestriction({
      tools,
      deny: [],
      key: 'skills=|mcps=',
      previous: { key: 'skills=|mcps=gbrain', release: () => { throw new Error('listener boom') } },
      onReleaseError: (error) => errors.push(error),
    })
    expect(out).toEqual({ key: 'skills=|mcps=', release: null })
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
