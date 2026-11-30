import { describe, expect, it } from 'vitest'
import {
  globalBlacklist,
  upstreamDisabledInScope,
  upstreamDisabledOf,
  upstreamModelInvocableOf,
  withoutNewUpstreamDisabled,
  workspaceToggles,
} from '../../src/policy/upstream.ts'
import type { LayerPolicy } from '../../src/policy/schema.ts'
import type { WorkspacePolicy } from '../../src/policy/workspace-schema.ts'

const row = (name: string, modelInvocable: boolean) => ({ name, modelInvocable })

describe('upstreamModelInvocableOf', () => {
  it('全局行：自己的 modelInvocable 就是上游真相', () => {
    expect(upstreamModelInvocableOf(row('a', true), new Set(['a']), new Set())).toBe(true)
    expect(upstreamModelInvocableOf(row('a', false), new Set(['a']), new Set(['a']))).toBe(false)
  })

  it('仅 Agent 层的行：被遮蔽时按上游未禁用处理', () => {
    // 遮蔽集里有它 ⇒ `modelInvocable: false` 是本插件的痕迹，不是上游事实。
    expect(upstreamModelInvocableOf(row('b', false), new Set(), new Set(['b']))).toBe(true)
    // 不在遮蔽集里却读回 false ⇒ 上游自己禁用的。
    expect(upstreamModelInvocableOf(row('b', false), new Set(), new Set())).toBe(false)
  })
})

describe('upstreamDisabledOf', () => {
  it('只收上游禁用的名字，不看遮蔽集', () => {
    const disabled = upstreamDisabledOf([row('a', true), row('b', false), row('c', false)])
    expect([...disabled]).toEqual(['b', 'c'])
  })
})

describe('upstreamDisabledInScope', () => {
  it('先扣掉遮蔽集，剩下的才是上游禁用', () => {
    const rows = [row('a', false), row('b', false), row('c', true)]
    // a 在全局层（上游真禁用）；b 在遮蔽集里（本插件的痕迹），不算。
    const disabled = upstreamDisabledInScope(rows, new Set(['a', 'c']), new Set(['b']))
    expect([...disabled]).toEqual(['a'])
  })
})

const workspace = (skills: Record<string, boolean>): WorkspacePolicy => ({ skills, mcps: {} })

describe('withoutNewUpstreamDisabled / 工作区形状', () => {
  it('上游禁用的新键被剔除，历史键保留原值', () => {
    const next = workspace({ fresh: true, old: false, fine: true })
    const previous = workspace({ old: false })
    const stripped = withoutNewUpstreamDisabled(
      next,
      new Set(['fresh', 'old']),
      previous,
      workspaceToggles,
    )
    expect(stripped.skills).toEqual({ old: false, fine: true })
  })

  it('没剔掉任何键时返回原对象（不白改 revision）', () => {
    const next = workspace({ old: true })
    expect(
      withoutNewUpstreamDisabled(next, new Set(['old']), workspace({ old: true }), workspaceToggles),
    ).toBe(next)
    expect(withoutNewUpstreamDisabled(next, new Set(), workspace({}), workspaceToggles)).toBe(next)
  })
})

const globalPolicy = (skills: string[]): LayerPolicy => ({
  mode: 'blacklist',
  skills,
  mcps: [],
  showOfficialSkills: false,
})

describe('withoutNewUpstreamDisabled / 全局形状', () => {
  it('同一规则作用于黑名单数组：新名字不写，历史名字保留', () => {
    const next = globalPolicy(['fresh', 'old', 'fine'])
    const stripped = withoutNewUpstreamDisabled(
      next,
      new Set(['fresh', 'old']),
      globalPolicy(['old']),
      globalBlacklist,
    )
    expect(stripped.skills).toEqual(['old', 'fine'])
  })

  it('没有命中时返回原对象', () => {
    const next = globalPolicy(['fine'])
    expect(
      withoutNewUpstreamDisabled(next, new Set(['other']), globalPolicy([]), globalBlacklist),
    ).toBe(next)
  })
})
