import { describe, expect, it } from 'vitest'
import { applySkillShadow, type ScopedSkillsFace, type ShadowSkillsFace } from '../../src/agent/skills.ts'

/** 一个可被模型调用的完整定义，用作「复制且只改 modelInvocable」的基准。 */
const definition = {
  name: 'demo',
  description: 'd',
  content: 'BODY',
  path: '/x/demo/SKILL.md',
  whenToUse: 'w',
  resourceBase: '/x/demo',
  invocation: { modelInvocable: true, userInvocable: true },
}

/** 替身复现两条真实机制：遮蔽=注册同名副本且 `modelInvocable` false（`snapshot()` 仍列名）；层索引按对象身份查。 */
function makeDeps(
  definitions: Record<string, Record<string, unknown>>,
  options: {
    hostScope?: unknown
    missingInvocation?: string[]
    /** 这些名字的 `scoped.register` 抛错；可变，用例可事后 `allow(name)` 让下一轮成功。 */
    registerThrows?: string[]
    /** 这些名字的 `skills.get` 抛错；可变，配合 `allowGet(name)` 钉住「下轮重试」。 */
    getThrows?: string[]
    snapshotThrows?: boolean
  } = {},
) {
  const registered: Array<Record<string, unknown>> = []
  const released: string[] = []
  const warnings: string[] = []
  /** 已被成功遮蔽的名字。 */
  const shadowed = new Set<string>()
  /** 被别的插件抢先注册（同层先到先得），我们的注册被静默丢弃的名字。 */
  const rejected = new Set<string>()
  /** 释放时抛错的名字（模拟 disposer 失败）。 */
  const failing = new Set<string>()
  /** 每个名字被 `get` 的次数，用于验证「只对新名字读定义」。 */
  const looked = new Map<string, number>()
  /** 快照里省略 `invocation` 的名字（复验的「不知道」分支）。 */
  const missingInvocation = options.missingInvocation ?? []
  const hostScope = options.hostScope

  const getThrows = new Set(options.getThrows ?? [])
  const skills: ShadowSkillsFace = {
    async snapshot(call: { cwd?: string; scope?: unknown } = {}) {
      if (options.snapshotThrows === true) throw new Error('snapshot boom')
      const readingAgentLayer = hostScope === undefined ? true : call.scope === hostScope
      return {
        skills: Object.values(definitions).map((row) => {
          const name = String(row['name'])
          return {
            name,
  // 读非 Agent 层时遮蔽看不见 ⇒ 一律可调用；
  // `missingInvocation` 的名字省略 `invocation`（宿主理论上不会这么给），复验不能把「不知道」当成「没泄漏」。
            ...(missingInvocation.includes(name)
              ? {}
              : { invocation: { modelInvocable: !(readingAgentLayer && shadowed.has(name)) } }),
          }
        }),
        complete: true,
      }
    },
    async get(name: string) {
      looked.set(name, (looked.get(name) ?? 0) + 1)
      if (getThrows.has(name)) throw new Error(`get boom: ${name}`)
      return definitions[name]
    },
  }

  const registerThrows = new Set(options.registerThrows ?? [])
  /* 每次 `register` 尝试都记一笔（含失败）；只记成功的会把重试藏掉。 */
  const attempts: string[] = []

  const scoped: ScopedSkillsFace = {
    register(skill) {
      const name = String(skill['name'])
      attempts.push(name)
      if (registerThrows.has(name)) throw new Error(`register boom: ${name}`)
      if (rejected.has(name)) return () => {}
      registered.push(skill)
      shadowed.add(name)
      return () => {
        if (failing.has(name)) throw new Error('dispose boom')
        released.push(name)
        shadowed.delete(name)
      }
    },
  }

  return {
    skills,
    scoped,
    registered,
    released,
    shadowed,
    warnings,
    looked,
    attempts,
    allow: (name: string) => registerThrows.delete(name),
    allowGet: (name: string) => getThrows.delete(name),
    logger: { warn: (m: string) => warnings.push(m) },
    reject: (name: string) => rejected.add(name),
    failRelease: (name: string) => failing.add(name),
    hostScope,
  }
}

/** 每轮都新建空状态时的公共输入（不含 denied/present/applied 这些逐轮变化的字段）。 */
function baseInput(deps: ReturnType<typeof makeDeps>) {
  const agent = { id: 's1' }
  return {
    skills: deps.skills,
    scoped: deps.scoped,
    lookup: { scope: agent, cwd: '/x' },
    agent,
    serial: <T,>(op: () => Promise<T>) => op(),
    logger: deps.logger,
  }
}

const EMPTY = new Map<string, () => void>()

describe('applySkillShadow', () => {
  it('registers a full copy of the definition, changing only modelInvocable', async () => {
    const deps = makeDeps({ demo: definition })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
    })
    expect(result.registered).toEqual(['demo'])
    expect([...result.applied.keys()]).toEqual(['demo'])
    // 原样复制定义，只改 `invocation`，其它字段一个字都不许动。
    expect(deps.registered[0]).toEqual({ ...definition, invocation: { modelInvocable: false, userInvocable: true } })
    expect(deps.registered[0]?.['content']).toBe('BODY')
  })

  it('treats a non-object invocation as unknown instead of spreading its indices', async () => {
    /* 非对象 `invocation` 被当 `Record` 展开会多出索引脏键，而 `userInvocable` 仍为 true，别的断言看不出来。 */
    for (const invocation of [[], 'nope', 7]) {
      const odd = {
        name: 'odd',
        description: 'd',
        content: 'BODY',
        path: '/x/odd/SKILL.md',
        whenToUse: 'w',
        resourceBase: '/x/odd',
        invocation,
      }
      const deps = makeDeps({ odd })
      const result = await applySkillShadow({
        ...baseInput(deps),
        denied: ['odd'],
        present: ['odd'],
        applied: EMPTY,
      })
      expect(result.registered).toEqual(['odd'])
      expect(deps.registered[0]?.['invocation']).toEqual({ modelInvocable: false, userInvocable: true })
    }
  })

  it('normalises a missing invocation to userInvocable: true, not to false', async () => {
    /* `!== false` 兼管显式 false 与缺字段归一 true；写成 `=== true` 会让没写 `invocation` 的 skill 丢掉 `/name` 入口。 */
    const bare = {
      name: 'bare',
      description: 'd',
      content: 'BODY',
      path: '/x/bare/SKILL.md',
      whenToUse: 'w',
      resourceBase: '/x/bare',
    }
    const deps = makeDeps({ bare })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['bare'],
      present: ['bare'],
      applied: EMPTY,
    })
    expect(result.registered).toEqual(['bare'])
    expect(deps.registered[0]?.['invocation']).toEqual({ modelInvocable: false, userInvocable: true })
  })

  it('skips the one name the host refuses to register, and keeps the rest of the round', async () => {
    /* `register` 抛错只跳过该名字：上抛会让本轮 `applied` 整张丢掉，下轮同层重名只能拿到空 disposer。 */
    const deps = makeDeps(
      { a: { ...definition, name: 'a' }, b: { ...definition, name: 'b' }, c: { ...definition, name: 'c' } },
      { registerThrows: ['b'] },
    )
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b', 'c'],
      present: ['a', 'b', 'c'],
      applied: EMPTY,
    })
    expect(result.registered).toEqual(['a', 'c'])
    expect([...result.applied.keys()]).toEqual(['a', 'c'])
    expect(deps.shadowed).toEqual(new Set(['a', 'c']))
    // 只断言日志前缀：`已保留其余 N 项` 的 N 是失败瞬间的中间值，锁死数字会把文案改进判成回归。
    expect(deps.warnings.some((line) => line.includes('注册 skill「b」的遮蔽失败'))).toBe(true)
  })

  it('retries a name the host refused to register, instead of giving up on it forever', async () => {
    /* 「跳过」若写成「永久放弃」，其余断言仍全绿，只有这条能看出差别。 */
    const deps = makeDeps(
      { a: { ...definition, name: 'a' }, b: { ...definition, name: 'b' } },
      { registerThrows: ['b'] },
    )
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b'],
      present: ['a', 'b'],
      applied: EMPTY,
    })
    expect(first.registered).toEqual(['a'])

    deps.allow('b')
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b'],
      present: ['a', 'b'],
      applied: first.applied,
    })
    expect(second.registered).toEqual(['b'])
    expect([...second.applied.keys()].sort()).toEqual(['a', 'b'])
    // `a` 已在册不重复注册；`b` 共两次尝试（失败一次、成功一次）。
    expect(deps.attempts.filter((name) => name === 'a')).toHaveLength(1)
    expect(deps.attempts.filter((name) => name === 'b')).toHaveLength(2)
  })

  it('keeps the seals when the verification snapshot itself throws', async () => {
    /* 复验读快照抛错只记警告：上抛会让整轮变成落地失败、状态不更新，而封条其实已贴上。 */
    const deps = makeDeps({ demo: definition }, { snapshotThrows: true })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
      // 复验只在生产调用点（`applySkillPhase` 传 true）才跑。
      verifyStillVisible: true,
    })
    expect(result.registered).toEqual(['demo'])
    expect([...result.applied.keys()]).toEqual(['demo'])
    expect(deps.warnings.some((line) => line.includes('skill shadow 复验失败'))).toBe(true)
  })

  it('keeps a userInvocable: false from the upstream definition instead of re-opening it', async () => {
    /* `userInvocable` 必须是原值（缺失时归一 true）：写死 true 会把上游关掉的 `/name` 入口静默重开。 */
    const closed = {
      name: 'closed',
      description: 'd',
      content: 'BODY',
      path: '/x/closed/SKILL.md',
      whenToUse: 'w',
      resourceBase: '/x/closed',
      invocation: { modelInvocable: true, userInvocable: false },
    }
    const deps = makeDeps({ closed })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['closed'],
      present: ['closed'],
      applied: EMPTY,
    })
    expect(result.registered).toEqual(['closed'])
    expect(deps.registered[0]?.['invocation']).toEqual({ modelInvocable: false, userInvocable: false })
  })

  it('does not seal a name the inventory does not list', async () => {
    /* 策略说关、清单里没有：不释放也不注册；两个方向加「补偿」都会把清单抖动变成释放或每轮刷 warn。 */
    const deps = makeDeps({ demo: definition, ghost: { ...definition, name: 'ghost' } })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo', 'ghost'],
      present: ['demo'],
      applied: EMPTY,
    })
    // `ghost` 不在清单里 ⇒ 不注册、不进 `applied`，也不读它的定义。
    expect(result.registered).toEqual(['demo'])
    expect([...result.applied.keys()]).toEqual(['demo'])
    expect(deps.looked.has('ghost')).toBe(false)
    expect(deps.warnings).toEqual([])

    // 它随后出现在清单里：下一轮才贴上。
    const next = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo', 'ghost'],
      present: ['demo', 'ghost'],
      applied: result.applied,
    })
    expect(next.registered).toEqual(['ghost'])
    expect([...next.applied.keys()].sort()).toEqual(['demo', 'ghost'])
  })

  it('keeps existing seals when the inventory shrinks', async () => {
    // 回归：把「策略 ∩ 清单」当目标集会在清单缩短时整组释放再重贴；逐名维护下一个都不许释放。
    const deps = makeDeps({ a: { ...definition, name: 'a' }, b: { ...definition, name: 'b' }, c: { ...definition, name: 'c' } })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b', 'c'],
      present: ['a', 'b', 'c'],
      applied: EMPTY,
    })
    expect(first.registered).toEqual(['a', 'b', 'c'])
    expect(deps.released).toEqual([])

    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b', 'c'],
      present: ['a'],
      applied: first.applied,
    })
    // 清单一度读短（重扫）：封条原样留着。
    expect(second.released).toEqual([])
    expect(deps.released).toEqual([])
    expect([...second.applied.keys()].sort()).toEqual(['a', 'b', 'c'])
  })

  it('releases only the names whose policy was lifted', async () => {
    const deps = makeDeps({ a: { ...definition, name: 'a' }, b: { ...definition, name: 'b' } })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b'],
      present: ['a', 'b'],
      applied: EMPTY,
    })
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: ['b'],
      present: ['a', 'b'],
      applied: first.applied,
    })
    expect(second.released).toEqual(['a'])
    expect(deps.released).toEqual(['a'])
    expect([...second.applied.keys()]).toEqual(['b'])
  })

  it('seals a name again after it was released, without touching the neighbours', async () => {
    // 同一名字要先撕旧封条才能重贴（同层同名是 first-wins + 空 disposer）；序列「禁用→解除→再禁用」验证第三轮拿回新封条。
    const deps = makeDeps({ demo: definition, a: { ...definition, name: 'a' } })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo', 'a'],
      present: ['demo', 'a'],
      applied: EMPTY,
    })
    const lifted = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a'],
      present: ['demo', 'a'],
      applied: first.applied,
    })
    expect(lifted.released).toEqual(['demo'])

    const again = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo', 'a'],
      present: ['demo', 'a'],
      applied: lifted.applied,
    })
    expect(again.registered).toEqual(['demo'])
    expect([...again.applied.keys()].sort()).toEqual(['a', 'demo'])
    expect(deps.shadowed).toEqual(new Set(['a', 'demo']))
    // 三次注册：demo、a 各一次，解除后再贴 demo 一次。
    expect(deps.registered.map((skill) => skill['name'])).toEqual(['demo', 'a', 'demo'])
  })

  it('reads a definition only for names it has not sealed yet', async () => {
    const deps = makeDeps({ a: { ...definition, name: 'a' }, b: { ...definition, name: 'b' } })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b'],
      present: ['a', 'b'],
      applied: EMPTY,
    })
    deps.looked.clear()
    await applySkillShadow({
      ...baseInput(deps),
      denied: ['a', 'b'],
      present: ['a', 'b'],
      applied: first.applied,
    })
    // 清单不变 ⇒ 一轮零次 `get`。
    expect([...deps.looked.entries()]).toEqual([])
    expect(deps.registered).toHaveLength(2)
  })

  it('warns but keeps the other seals when one skill cannot be hidden', async () => {
    // 「少关一个」（被别的插件抢注）是常态，不能回滚全部遮蔽：抛错会冒到 `agent/created` 的 catch 而 fail-open，
    // 结果是一个 skill 都关不上。
    const deps = makeDeps({ demo: definition, other: { ...definition, name: 'other' } })
    deps.reject('demo')
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo', 'other'],
      present: ['demo', 'other'],
      applied: EMPTY,
      verifyStillVisible: true,
    })
    expect([...result.applied.keys()]).toEqual(['demo', 'other'])
    expect(deps.warnings.join('\n')).toContain('遮蔽未生效')
  })

  it('retries a name whose definition could not be read, instead of giving up on it', async () => {
    /* 第二条跳过路径：`skills.get` 抛错只跳过本轮；名字与下一条刻意不重叠，否则归因不出是哪条路径。 */
    const deps = makeDeps(
      { 'r-a': { ...definition, name: 'r-a' }, 'r-b': { ...definition, name: 'r-b' } },
      { getThrows: ['r-b'] },
    )
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['r-a', 'r-b'],
      present: ['r-a', 'r-b'],
      applied: EMPTY,
    })
    expect(first.registered).toEqual(['r-a'])

    deps.allowGet('r-b')
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: ['r-a', 'r-b'],
      present: ['r-a', 'r-b'],
      applied: first.applied,
    })
    expect(second.registered).toEqual(['r-b'])
    expect(deps.looked.get('r-b')).toBe(2)
  })

  it('retries a name the registry only later learns how to describe', async () => {
    /* 第三条跳过路径：注册表给不出定义（`get` 返回 `undefined`），同样只跳过本轮。 */
    const definitions: Record<string, Record<string, unknown>> = { 'm-a': { ...definition, name: 'm-a' } }
    const deps = makeDeps(definitions)
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['m-a', 'm-b'],
      present: ['m-a', 'm-b'],
      applied: EMPTY,
    })
    expect(first.registered).toEqual(['m-a'])

    definitions['m-b'] = { ...definition, name: 'm-b' }
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: ['m-a', 'm-b'],
      present: ['m-a', 'm-b'],
      applied: first.applied,
    })
    expect(second.registered).toEqual(['m-b'])
    expect(deps.shadowed).toEqual(new Set(['m-a', 'm-b']))
  })

  it('does not seal a name the registry cannot describe', async () => {
    // 清单说它在、注册表给不出定义：留待下一轮，不动其他封条。
    const deps = makeDeps({ other: { ...definition, name: 'other' } })
    const result = await applySkillShadow({
      ...baseInput(deps),
      denied: ['ghost', 'other'],
      present: ['ghost', 'other'],
      applied: EMPTY,
    })
    expect(result.registered).toEqual(['other'])
    expect([...result.applied.keys()]).toEqual(['other'])
    expect(deps.warnings.join('\n')).toContain('找不到它的定义')
  })

  it('keeps the seal in place when its disposer throws, and retries next round', async () => {
    // 释放失败=封条还在：不能从 `applied` 删（去重注册会被宿主静默吞掉），也不能记成已释放；
    // 留在原位、下一轮重试。
    const deps = makeDeps({ demo: definition })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
    })
    deps.failRelease('demo')
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: [],
      present: ['demo'],
      applied: first.applied,
    })
    expect(second.released).toEqual([])
    expect([...second.applied.keys()]).toEqual(['demo'])
    expect(deps.warnings.join('\n')).toContain('释放 skill「demo」的遮蔽失败')
  })

  it('keeps failing loudly on every later round, instead of pretending the seal is gone', async () => {
    // 单次失败区分不出两套记账：若释放先登记后调用，第三轮会因去重直接返回、把「没放掉」记成放掉了；
    // 逐名释放必须裸调，并在这里钉住。
    const deps = makeDeps({ demo: definition })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
    })
    deps.failRelease('demo')
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: [],
      present: ['demo'],
      applied: first.applied,
    })
    const third = await applySkillShadow({
      ...baseInput(deps),
      denied: [],
      present: ['demo'],
      applied: second.applied,
    })
    expect(second.released).toEqual([])
    expect(third.released).toEqual([])
    expect([...third.applied.keys()]).toEqual(['demo'])
    expect(deps.warnings.filter((line) => line.includes('遮蔽失败')).length).toBe(2)
  })

  it('does not re-register a name whose seal is still in place after a failed release', async () => {
    // 释放失败时名字留在 `applied` ⇒ 下一轮不重复注册：同层同名再注册会被宿主先到先得静默丢弃，
    // 表现为「registered 多了一条、遮蔽却没变」。
    const deps = makeDeps({ demo: definition })
    const first = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
    })
    deps.failRelease('demo')
    const second = await applySkillShadow({
      ...baseInput(deps),
      denied: [],
      present: ['demo'],
      applied: first.applied,
    })
    expect([...second.applied.keys()]).toEqual(['demo'])
    // 策略又要关它，但封条还在原位 ⇒ 本轮不注册、不重复读定义。
    deps.looked.clear()
    const third = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: second.applied,
    })
    expect(third.registered).toEqual([])
    expect([...deps.looked.keys()]).toEqual([])
    expect([...third.applied.keys()]).toEqual(['demo'])
  })

  it('treats a row without an invocation field as possibly visible when verifying', async () => {
    // 复验问的是「现在还能不能被模型调用」：缺字段 ⇒ 不知道，当成「没泄漏」会漏报，故用 `!== false`。
    const deps = makeDeps({ demo: definition }, { missingInvocation: ['demo'] })
    const outcome = await applySkillShadow({
      ...baseInput(deps),
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
      verifyStillVisible: true,
    })
    // 封条照旧保留（复验只报警、不回滚）。
    expect([...outcome.applied.keys()]).toEqual(['demo'])
    expect(deps.warnings.join('\n')).toContain('遮蔽未生效')
  })

  it('re-verifies against the raw host scope and warns when the reading misses', async () => {
    // `dsh-scope` 按对象身份查层：复验传替身会误报「未生效」，故 hostScope 用只有它自己能命中的对象。
    const hostScope = { id: 'host' }
    const deps = makeDeps({ demo: definition }, { hostScope })
    const ok = await applySkillShadow({
      ...baseInput(deps),
      lookup: { ...baseInput(deps).lookup, scope: hostScope },
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
      verifyStillVisible: true,
    })
    expect(deps.warnings).toEqual([])
    expect([...ok.applied.keys()]).toEqual(['demo'])

    const wrong = await applySkillShadow({
      ...baseInput(deps),
      lookup: { ...baseInput(deps).lookup, scope: { id: 'not-host' } },
      denied: ['demo'],
      present: ['demo'],
      applied: EMPTY,
      verifyStillVisible: true,
    })
    expect([...wrong.applied.keys()]).toEqual(['demo'])
    expect(deps.warnings.join('\n')).toContain('遮蔽未生效')
  })
})
