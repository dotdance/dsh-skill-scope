import { describe, expect, it, vi } from 'vitest'
import { AgentStates, reground, serial, type AgentLike } from '../../src/agent/state.ts'
import type { EffectivePolicy } from '../../src/policy/evaluate.ts'
import { EMPTY_POLICY, type LayerPolicy } from '../../src/policy/schema.ts'

/** 一个最小的 Agent 替身：只需要 id 与空 ctx/session。 */
const agent = (id: string): AgentLike => ({ id, ctx: { get: () => undefined }, session: { id } })

const defaultPolicy: LayerPolicy = EMPTY_POLICY
const blacklistA: LayerPolicy = { ...EMPTY_POLICY, skills: ['a'] }

const effectiveOf = (global: LayerPolicy): EffectivePolicy => ({ global, workspace: null })

/** 让出一轮事件循环，用来观察串行链的执行顺序。 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('AgentStates', () => {
  it('isolates MCP inspection by scope and copies tool ownership', () => {
    const states = new AgentStates()
    const first = agent('s1')
    const second = agent('s1')
    const owners = states.ensure(first).mcpDeny
    owners.set('tool', 'a')
    states.ensure(second).mcpDeny.set('tool', 'b')
    const view = states.inspect('s1', first)
    owners.clear()
    expect(view?.mcpDeny.get('tool')).toBe('a')
    expect(states.inspect('s1', second)?.mcpDeny.get('tool')).toBe('b')
  })

  it('keeps group membership retryable when provider invalidation throws', () => {
    const scope = agent('s1')
    const shadows = new AgentStates().ensure(scope).shadowProviders
    const invalidate = vi.fn()
    const dispose = vi.fn()
    const registry: Parameters<typeof shadows.register>[0] = {
      registerProvider(create) {
        create({ invalidate, signal: new AbortController().signal })
        return dispose
      },
      get: vi.fn(),
      snapshot: vi.fn(),
    }
    const register = (name: string) => shadows.register(registry, scope, {
      name, provider: 'demo', description: name, source: 'runtime',
      invocation: { userInvocable: true, modelInvocable: true },
    })
    const removeA = register('a')
    const removeB = register('b')
    const fail = () => { throw new Error('invalidate failed') }
    invalidate.mockImplementationOnce(fail)
    expect(removeA).toThrow('invalidate failed')
    removeA()
    expect(invalidate).toHaveBeenCalledTimes(3)
    invalidate.mockImplementationOnce(fail)
    expect(() => register('c')).toThrow('invalidate failed')
    removeB()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('re-grounds to the newest policy on every call', () => {
    const states = new AgentStates()
    const state = states.ensure(agent('s1'))
    reground(state, effectiveOf(blacklistA))
    reground(state, effectiveOf(defaultPolicy))
    expect(state.policy?.global).toEqual(defaultPolicy)
  })

  it('starts with a null policy before the first assembly', () => {
    const states = new AgentStates()
    expect(states.ensure(agent('s1')).policy).toBeNull()
  })

  /* 状态、串行链、调度标记同属一条记录：它们必须一起建、一起摘。分成三张表时
   * 「释放时删哪几张」要在每个出口各写一遍，漏一张的行为是「下轮为已释放的 Agent 重装封条」。 */
  it('hands out one record per agent, with the chain and schedule attached', () => {
    const states = new AgentStates()
    const instance = agent('s1')
    const first = states.record(instance)
    expect(states.record(instance)).toBe(first)
    expect(states.ensure(instance)).toBe(first.state)
    expect(first.schedule).toEqual({ applying: false, pending: false, disposed: false, inFlight: null })
    expect(first.chain).toBeTypeOf('function')
    expect(states.records()).toEqual([first])
  })

  it('removes the whole record on take, so nothing is left to drain', () => {
    const states = new AgentStates()
    const record = states.record(agent('s1'))
    expect(states.take('s1')).toBe(record)
    expect(states.get('s1')).toBeUndefined()
    expect(states.records()).toEqual([])
    expect(states.ids()).toEqual([])
    // 第二次取必须拿不到：否则「已经释放过」会被重复释放一遍。
    expect(states.take('s1')).toBeUndefined()
  })

  it('takes every record at once on unload', () => {
    const states = new AgentStates()
    const a = states.record(agent('s1'))
    const b = states.record(agent('s2'))
    expect(states.takeAll()).toEqual([a, b])
    expect(states.ids()).toEqual([])
  })
})

describe('serial', () => {
  it('runs operations one at a time in submission order', async () => {
    const run = serial()
    const order: string[] = []
    await Promise.all([
      run(async () => {
        order.push('a1')
        await tick()
        order.push('a2')
      }),
      run(async () => {
        order.push('b1')
      }),
    ])
    expect(order).toEqual(['a1', 'a2', 'b1'])
  })

  it('keeps running after an operation rejects', async () => {
    const run = serial()
    await expect(
      run(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await expect(run(async () => 'ok')).resolves.toBe('ok')
  })
})
describe('AgentStates.inspect', () => {
  /* 投影是测试与观测入口的**唯一**读法：字段改了名，改的是 `inspectAgent` 一处，
   * 而不是 59 处断言。下面钉住「两种空状态」与「不交出可变容器」这两条。 */
  it('separates "nothing to install this round" from "not assembled yet"', () => {
    const states = new AgentStates()
    const record = states.record(agent('s1'))
    // 尚未装配：key 为 `null`。
    expect(states.inspect('s1')?.mcpKey).toBeNull()
    expect(states.inspect('s1')?.promptKey).toBeNull()
    // 装了一个「空集」句柄：key 是空串，但已经不是「尚未装配」。
    record.state.mcpSeal = { key: '', release: null }
    record.state.promptSeal = { key: '', release: null }
    expect(states.inspect('s1')?.mcpKey).toBe('')
    expect(states.inspect('s1')?.promptKey).toBe('')
  })

  it('returns copies, so a snapshot cannot be used to mutate the record', () => {
    const states = new AgentStates()
    const record = states.record(agent('s1'))
    record.state.skillShadows.set('demo', () => {})
    record.state.mcpDeny.set('mcp__gbrain__search', 'gbrain')
    record.state.mcpHidden = ['gbrain']
    const seen = states.inspect('s1')
    seen?.sealedSkills.push('ghost')
    seen?.deniedTools.push('mcp__ghost__x')
    seen?.hiddenMcps.push('ghost')
    expect(states.inspect('s1')?.sealedSkills).toEqual(['demo'])
    expect(states.inspect('s1')?.deniedTools).toEqual(['mcp__gbrain__search'])
    expect(states.inspect('s1')?.hiddenMcps).toEqual(['gbrain'])
  })

  it('answers null for an agent that has no record', () => {
    expect(new AgentStates().inspect('nope')).toBeNull()
  })
})
