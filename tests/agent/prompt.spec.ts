import { describe, expect, it, vi } from 'vitest'
import {
  applyPromptSuppression,
  sectionNamesOf,
  type PromptSectionDefinition,
  type ScopedPromptFace,
  type SuppressionState,
} from '../../src/agent/prompt.ts'

/**
 * 替身：`section` 记下每次注册并返回计入 `releases` 的 disposer；`sectionOrder` 默认 3100，可注入 `null`。
 */
function makeDeps(options: { order?: number | null; throwOn?: number } = {}) {
  const registered: PromptSectionDefinition[] = []
  const releases: string[] = []
  /** 注册 / 释放的**时序**（`makeDeps` 里 `section()` 与各 disposer 依次 push）。 */
  const order: string[] = []
  const prompt: ScopedPromptFace = {
    section: (definition) => {
      // `throwOn` 模拟「第 n 次注册时宿主抛错」，用来钉住半注册回滚。
      if (options.throwOn !== undefined && registered.length === options.throwOn) {
        throw new Error('section boom')
      }
      registered.push(definition)
      // 与 `releases` 分开记：顺序错了时两边各自都对得上，只有时序断言能发现。
      order.push('registered')
      return () => {
        releases.push(definition.name)
      }
    },
    sectionOrder: () => (options.order === undefined ? 3100 : options.order),
  }
  return { prompt, registered, releases, order }
}

describe('sectionNamesOf', () => {
  it('targets both the instruction section and the on-demand catalog section', () => {
  // 段落名必须与 `dsh-mcp-client` 注册的逐字一致（正文段 `mcp:<server>`、目录段 `mcp:<server>:tools`），差一字符就是「多出一段」。
    expect(sectionNamesOf('stitch')).toEqual({
      instructions: 'mcp:stitch',
      catalog: 'mcp:stitch:tools',
    })
  })
})

describe('覆盖内容', () => {
  it('leaves no trace: both sections are empty and both notices are silenced', async () => {
    const { prompt, registered } = makeDeps()
    await applyPromptSuppression({ prompt, servers: ['stitch'], key: 'stitch', previous: null })
    // 正文与目录段都是空串 ⇒ 渲染时整段消失，prompt 里不会出现 server 名。
    expect(registered.map((section) => section.text())).toEqual(['', ''])
    // `replacement: ''` 必须传：否则宿主会补一句「earlier instructions … no longer apply」，
    // 连内部段落名一起写进 prompt。
    expect(registered.map((section) => section.replacement)).toEqual(['', ''])
    // `retirement` 是另一条通知路径：同名段落一个都不剩时宿主取最后被销毁定义的
    // `retirement`；给通用文案，既不留 server 名，也不踩「空串抛 TypeError」。
    const retirement = registered.map((section) => section.retirement)
    expect(retirement).toEqual(['This MCP server is no longer available.', 'This MCP server is no longer available.'])
    // 段落名不在这句文案里（内部名 `mcp:<server>` 会原样进 prompt）。
    expect(retirement.some((text) => text?.includes('mcp:'))).toBe(false)
  })
})

describe('applyPromptSuppression', () => {
  it('registers a notice for the instructions and an empty catalog section', async () => {
    const { prompt, registered } = makeDeps()
    const out = await applyPromptSuppression({
      prompt,
      servers: ['stitch'],
      key: 'stitch',
      previous: null,
    })
    expect(registered.map((section) => section.name)).toEqual(['mcp:stitch', 'mcp:stitch:tools'])
    expect(registered[0]?.text()).toBe('')
    expect(registered[1]?.text()).toBe('')
    // 排序值来自宿主，不是硬编码常数。
    expect(registered[0]?.order).toBe(3100)
    expect(out?.key).toBe('stitch')
  })

  it('falls back to order 0 when the host cannot report a section order', async () => {
    const { prompt, registered } = makeDeps({ order: null })
    await applyPromptSuppression({ prompt, servers: ['stitch'], key: 'stitch', previous: null })
    // 读不到排序值只影响位置（段落正文被顶掉才是功能本体），不阻断注册。
    expect(registered.map((section) => section.order)).toEqual([0, 0])
  })

  it('reuses the previous suppression when the hidden key is unchanged', async () => {
    const { prompt, registered } = makeDeps()
    const release = vi.fn()
    const out = await applyPromptSuppression({
      prompt,
      servers: ['stitch'],
      key: 'stitch',
      previous: { key: 'stitch', release },
    })
    expect(out?.release).toBe(release)
    expect(registered).toEqual([])
    expect(release).not.toHaveBeenCalled()
  })

  it('registers the new sections before releasing the old ones', async () => {
    const { prompt, registered, releases, order } = makeDeps()
    const out = await applyPromptSuppression({
      prompt,
      servers: ['stitch'],
      key: 'stitch',
      previous: {
        key: 'gbrain',
        release: () => {
          order.push('released')
        },
      },
    })
    // 先注册新的再撤旧的：反过来注册抛错时旧覆盖已撤、完整说明立刻回到 prompt，
    // 而调用方还留着旧 key。断言时序而非「各自发生过」，否则先释放后注册仍全绿。
    expect(registered).toHaveLength(2)
    expect(order).toEqual(['registered', 'registered', 'released'])
    out.release?.()
    expect(releases).toEqual(['mcp:stitch', 'mcp:stitch:tools'])
  })

  it('releases the previous suppression and registers nothing when the hidden set is empty', async () => {
    const { prompt, registered } = makeDeps()
    const release = vi.fn()
    const out = await applyPromptSuppression({
      prompt,
      servers: [],
      key: '',
      previous: { key: 'stitch', release },
    })
    expect(out).toEqual({ key: '', release: null })
    expect(release).toHaveBeenCalledTimes(1)
    expect(registered).toEqual([])
  })

  it('rolls back a half-registered round and rethrows', async () => {
    const { prompt, releases } = makeDeps({ throwOn: 1 })
    await expect(
      applyPromptSuppression({ prompt, servers: ['stitch'], key: 'stitch', previous: null }),
    ).rejects.toThrow('section boom')
    // 第一段已注册、第二段抛错：调用方拿不到句柄，剩下的层必须在这里撤干净。
    expect(releases).toEqual(['mcp:stitch'])
  })

  it('keeps releasing the rest when one disposer throws', async () => {
    const registered: string[] = []
    const prompt: ScopedPromptFace = {
      section: (definition) => {
        registered.push(definition.name)
        return () => {
          if (definition.name === 'mcp:stitch') throw new Error('release boom')
        }
      },
      sectionOrder: () => 3100,
    }
    const onReleaseError = vi.fn()
    const out = await applyPromptSuppression({
      prompt,
      servers: ['stitch'],
      key: 'stitch',
      previous: null,
      onReleaseError,
    })
    out.release?.()
    // 一层炸掉不能让另一层永久留在可见链上（那是「目录段消失但声明句常驻」的镜像缺陷）。
    expect(onReleaseError).toHaveBeenCalledWith(new Error('release boom'))
    expect(registered).toEqual(['mcp:stitch', 'mcp:stitch:tools'])
  })

  it('reports a failing previous release without throwing', async () => {
    const { prompt } = makeDeps()
    const onReleaseError = vi.fn()
    await expect(
      applyPromptSuppression({
        prompt,
        servers: ['stitch'],
        key: 'stitch',
        previous: {
          key: 'gbrain',
          release: () => {
            throw new Error('old boom')
          },
        } satisfies SuppressionState,
        onReleaseError,
      }),
    ).resolves.toBeTruthy()
    expect(onReleaseError).toHaveBeenCalledWith(new Error('old boom'))
  })
})
