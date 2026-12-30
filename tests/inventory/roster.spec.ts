import { describe, expect, it } from 'vitest'
import { rosterOf } from '../../src/inventory/roster.ts'

/** 建名册的最小入参：其余来源留空，只给本次要断言的那几路。 */
function roster(input: Partial<Parameters<typeof rosterOf>[0]>) {
  return rosterOf({ configuredServers: [], lastHidden: [], policyNames: [], toolNames: [], ...input })
}

describe('名册的名字来源（三路并集，只增不减）', () => {
  it('配置名进名册', () => {
    expect(roster({ configuredServers: ['gbrain'] }).has('gbrain')).toBe(true)
  })

  it('上轮已隐藏的名字进名册：名册读短时靠它兜底', () => {
    expect(roster({ lastHidden: ['ghost'] }).has('ghost')).toBe(true)
  })

  it('策略名前缀匹配进名册，绕开会把 foo__bar 猜成 foo 的启发式', () => {
    const list = roster({ policyNames: ['foo__bar'], toolNames: ['mcp__foo__bar__lookup'] })
    expect(list.has('foo__bar')).toBe(true)
    expect(list.has('foo')).toBe(false)
  })

  it('策略里的名字没有对应工具时不进名册', () => {
    expect(roster({ policyNames: ['absent'], toolNames: ['mcp__other__x'] }).has('absent')).toBe(
      false,
    )
  })
})

describe('hiddenOf', () => {
  it('只留名册里确实存在的名字', () => {
    const list = roster({ configuredServers: ['gbrain'] })
    expect(list.hiddenOf(['gbrain', 'absent'])).toEqual(['gbrain'])
  })
})

describe('expand', () => {
  it('用最长配置前缀展开，不误伤同前缀的另一个 server', () => {
    const short = 'mcp__foo__lookup'
    const long = 'mcp__foo__bar__lookup'
    const names = [short, long]
    const known = { configuredServers: ['foo', 'foo__bar'], toolNames: names }
    expect(roster(known).expand(['foo__bar'])).toEqual([long])
    expect(roster(known).expand(['foo'])).toEqual([short])
  })

  it('把 server 名展开成升序去重的工具名', () => {
    const list = roster({ toolNames: ['mcp__gbrain__search', 'mcp__codegraph__x', 'read_file'] })
    expect(list.expand(['gbrain', 'codegraph'])).toEqual(['mcp__codegraph__x', 'mcp__gbrain__search'])
  })

  it('保留宿主此刻可能不认识的名字：deny 里的未知名字是惰性的', () => {
    // `restrict` 只校验 `allow` 的未知名（保留名 `run_code` 除外）；二次过滤会在读短一轮时丢掉已生效的 deny。
    const list = roster({ toolNames: ['mcp__ghost__x'] })
    expect(list.expand(['ghost'])).toEqual(['mcp__ghost__x'])
  })

  it('隐藏集为空时展开为空（调用方据此释放旧层，而不下发空 deny）', () => {
    expect(roster({ toolNames: ['mcp__gbrain__search'] }).expand([])).toEqual([])
  })
})

describe('keptOf', () => {
  it('上一轮 deny 里仍属隐藏 server 的名字继续挡住', () => {
    const list = roster({ configuredServers: ['gbrain', 'codegraph'] })
    const denied = ['mcp__gbrain__search', 'mcp__codegraph__x']
    expect(list.keptOf(denied, new Set(['gbrain']))).toEqual(['mcp__gbrain__search'])
  })

  it('解析不出 server 的名字当成「不属于」，不留在 deny 里', () => {
    const list = roster({ configuredServers: ['gbrain'] })
    expect(list.keptOf(['not-a-tool-name'], new Set(['gbrain']))).toEqual([])
  })
})

describe('serverOf', () => {
  it('解析与分组共用同一份实现：已知名优先，未知名走启发式', () => {
    const list = roster({ configuredServers: ['codegraph'] })
    expect(list.serverOf('mcp__codegraph__codegraph_explore')).toBe('codegraph')
    expect(list.serverOf('mcp__gbrain__search')).toBe('gbrain')
    expect(list.serverOf('read_file')).toBeNull()
  })
})
