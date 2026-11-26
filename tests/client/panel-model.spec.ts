import { describe, expect, it } from 'vitest'
import { toSkillRows } from '../../src/client/panel-model.ts'
import type { SkillRowValue } from '../../src/client/types.ts'

/**
 * `toSkillRows` 的「上游禁用模型调用」分支（纯函数单测，不起 DOM）。
 *
 * 为什么单独测这一层：`WorkspaceModal.spec` / `GlobalPanel.spec` 走的是完整挂载，
 * 一条断言失败要翻三层（路由 → 行派生 → 卡片）。这里直接喂线上形状，把
 * `upstreamModelInvocable` 与 `modelInvocable` 的**四种组合**逐一定死，
 * 尤其是「本插件遮蔽（`modelInvocable: false` 但上游允许）」这一格 —— 那是最容易
 * 写反的一格：写反的后果是用户自己关掉的行被永久锁死，面板再也打不开它。
 */

/** 只映射本文件用到的两条词条，其余回落到 key，便于断言文案而非硬编码。 */
const TRANSLATIONS: Record<string, string> = {
  'state.locked': 'skill 内已禁用',
  'state.lockedHint':
    '这个 skill 自己的 SKILL.md 里写了 disable-model-invocation: true，模型无法调用它；本面板只能关闭它，无法把它打开。',
  'state.overridden': '与全局不同',
}

const t = (key: string) => TRANSLATIONS[key] ?? key

/** 一行线上形状的 skill；默认「上游允许、当前开启」。 */
function row(overrides: Partial<SkillRowValue> = {}): SkillRowValue {
  return {
    name: 'demo',
    description: '演示',
    source: 'custom',
    modelInvocable: true,
    ...overrides,
  }
}

describe('toSkillRows — upstreamModelInvocable', () => {
  it('renders an upstream-disabled skill as off, read-only and labelled', () => {
    const rows = toSkillRows([row({ modelInvocable: false, upstreamModelInvocable: false })], () => true, t)

    expect(rows).toHaveLength(1)
    expect(rows[0]!.enabled).toBe(false)
    expect(rows[0]!.readonly).toBe(true)
    expect(rows[0]!.locked).toBe(true)
    expect(rows[0]!.lockedLabel).toBe('skill 内已禁用')
    expect(rows[0]!.lockedHint).toBe(TRANSLATIONS['state.lockedHint'])
  })

  it('never marks an upstream-disabled row as an override, even when the workspace differs', () => {
    // 本工程对这张行没有任何主张（开关都不可用），挂「与全局不同」会把责任指错人。
    const rows = toSkillRows(
      [row({ modelInvocable: false, upstreamModelInvocable: false })],
      () => true,
      t,
      () => true,
    )
    expect(rows[0]!.overridden).toBeUndefined()
  })

  it('keeps our own masking switchable: modelInvocable false but upstream true', () => {
    // 承重：这一格判错（用 modelInvocable 当上游真值）就会把用户自己关掉的行锁死。
    const rows = toSkillRows(
      [row({ modelInvocable: false, upstreamModelInvocable: true })],
      () => false,
      t,
      () => true,
    )
    expect(rows[0]!.enabled).toBe(false)
    expect(rows[0]!.readonly).toBeUndefined()
    expect(rows[0]!.locked).toBeUndefined()
    expect(rows[0]!.lockedLabel).toBeUndefined()
    // 这一行**是**本工程的差异，红标照常挂。
    expect(rows[0]!.overridden).toBe(true)
  })

  it('treats a missing upstreamModelInvocable as unknown, not as disabled', () => {
    // 旧服务端不返回该字段：把 undefined 当 false 会让整张表在升级窗口期变成只读。
    const rows = toSkillRows([row({ modelInvocable: false })], () => false, t, () => true)
    expect(rows[0]!.readonly).toBeUndefined()
    expect(rows[0]!.locked).toBeUndefined()
    expect(rows[0]!.overridden).toBe(true)
  })

  it('lets an enabled upstream skill follow the policy as usual', () => {
    const rows = toSkillRows(
      [row({ name: 'a', upstreamModelInvocable: true }), row({ name: 'b', upstreamModelInvocable: true })],
      (name) => name === 'a',
      t,
    )
    expect(rows.map((r) => r.enabled)).toEqual([true, false])
    expect(rows.every((r) => r.readonly === undefined && r.locked === undefined)).toBe(true)
  })

  it('passes grouping and origin through on a locked row', () => {
    // 分组/出处是外壳的承重字段（`CapabilityList` 靠 group 决定是否分组），锁定不影响透传。
    const rows = toSkillRows(
      [
        row({
          modelInvocable: false,
          upstreamModelInvocable: false,
          group: '/opt/skills',
          groupLabel: 'gbrain',
          sourceLabel: '/opt/skills',
        }),
      ],
      () => true,
      t,
    )
    expect(rows[0]!.group).toBe('/opt/skills')
    expect(rows[0]!.groupLabel).toBe('gbrain')
    expect(rows[0]!.origin).toBe('/opt/skills')
  })
})
