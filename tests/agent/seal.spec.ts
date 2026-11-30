import { describe, expect, it, vi } from 'vitest'
import { swap, type Seal } from '../../src/agent/seal.ts'

/** 造一个上一轮的句柄，`release` 记进事件表。 */
function previousSeal(key: string, events: string[] = []): Seal {
  return {
    key,
    release: () => {
      events.push(`release:${key}`)
    },
  }
}

describe('swap', () => {
  it('reuses the previous seal when the key is unchanged', () => {
    const events: string[] = []
    const previous = previousSeal('same', events)
    const install = vi.fn(() => () => events.push('release:new'))

    const next = swap({ previous, key: 'same', install })

    expect(next).toBe(previous)
    expect(install).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('installs the new seal before releasing the old one', () => {
    const events: string[] = []
    const previous = previousSeal('old', events)
    const install = vi.fn(() => () => events.push('release:new'))

    const next = swap({ previous, key: 'new', install })

    expect(next.key).toBe('new')
    expect(events).toEqual(['release:old'])
    next.release?.()
    expect(events).toEqual(['release:old', 'release:new'])
  })

  it('releases the previous seal but keeps the key when there is nothing to install', () => {
    const events: string[] = []
    const previous = previousSeal('old', events)

    const next = swap({ previous, key: 'empty', install: () => null })

    // 空状态也要留 key：否则下一轮会把「已知的空」当成「尚未装配」而重装。
    expect(next).toEqual({ key: 'empty', release: null })
    expect(events).toEqual(['release:old'])
  })

  it('keeps the previous seal alive when the install throws', () => {
    const events: string[] = []
    const previous = previousSeal('old', events)
    const boom = new Error('restrict failed')

    expect(() => swap({ previous, key: 'new', install: () => { throw boom } })).toThrow(boom)
    expect(events).toEqual([])
    // 旧句柄仍然有效：调用方下一轮拿到的还是它。
    previous.release?.()
    expect(events).toEqual(['release:old'])
  })

  it('reports a failing release instead of throwing out of the swap', () => {
    const boom = new Error('dispose failed')
    const previous: Seal = { key: 'old', release: () => { throw boom } }
    const onReleaseError = vi.fn()
    const release = vi.fn()

    const next = swap({ previous, key: 'new', install: () => release, onReleaseError })

    expect(onReleaseError).toHaveBeenCalledWith(boom)
    expect(next.release).toBe(release)
  })

  it('swallows a failing release when no reporter is given', () => {
    const previous: Seal = { key: 'old', release: () => { throw new Error('dispose failed') } }

    expect(swap({ previous, key: 'new', install: () => () => {} }).key).toBe('new')
  })

  it('releases a seal only once even when the same disposer is swapped twice', () => {
    const release = vi.fn()
    const first = swap({ previous: null, key: 'a', install: () => release })
    // 同 key 复用不重装；换成另一个 key 时才释放，且 `releaseOnce` 保证只调一次。
    expect(swap({ previous: first, key: 'a', install: () => () => {} })).toBe(first)
    swap({ previous: first, key: 'b', install: () => () => {} })
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('installs without a previous seal', () => {
    const release = vi.fn()

    expect(swap({ previous: null, key: 'a', install: () => release })).toEqual({ key: 'a', release })
  })
})
