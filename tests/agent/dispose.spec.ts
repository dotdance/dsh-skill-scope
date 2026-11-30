import { describe, expect, it, vi } from 'vitest'

import { releaseOnce } from '../../src/agent/dispose.ts'

describe('releaseOnce', () => {
  it('calls a disposer once and ignores every later call', () => {
    const dispose = vi.fn()

    releaseOnce(dispose)
    releaseOnce(dispose)
    releaseOnce(dispose)

    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps different disposers independent', () => {
    const first = vi.fn()
    const second = vi.fn()

    releaseOnce(first)
    releaseOnce(second)
    releaseOnce(first)

    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('does not retry a disposer that threw, and rethrows the failure', () => {
    const dispose = vi.fn(() => {
      throw new Error('undo exploded')
    })

    expect(() => releaseOnce(dispose)).toThrowError('undo exploded')
    // 先登记、后调用：调用方已经知道「这次没放掉」，重试由它自己记账。
    expect(() => releaseOnce(dispose)).not.toThrow()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})