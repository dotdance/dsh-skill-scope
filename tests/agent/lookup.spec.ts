import { Context, Service, getTraceable } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  agentService,
  currentPlace,
  cwdOf,
  lookupOf,
  placeOfEvent,
  placeOfLookup,
  readAgentRef,
  samePlace,
  scopeOf,
  shadowSkillsOf,
  skillsOf,
  toolsOf,
  type ServiceGetter,
} from '../../src/agent/lookup.ts'
import type { AgentLike } from '../../src/agent/state.ts'
import type { McpToolFace } from '../../src/inventory/mcp.ts'
import type { SkillsServiceLike } from '../../src/inventory/skills.ts'

function makeAgent(id: string, cwd: string, ownServices: Record<string, unknown> = {}, raw?: unknown): AgentLike {
  const agent: AgentLike = {
    id,
    ctx: { get: (name) => ownServices[name] },
    session: { id, header: { cwd } },
  }
  return raw === undefined ? agent : { ...agent, raw }
}

function getter(services: Record<string, unknown>): ServiceGetter {
  return { get: (name) => services[name] }
}

/** 最小 skill 面：`snapshot` 必在；`get` 可选，用来区分 `skillsOf` 与 `shadowSkillsOf`。 */
function skillsFace(withGet: boolean): SkillsServiceLike {
  return {
    snapshot: async () => ({ skills: [], complete: true }),
    ...(withGet ? { get: async () => undefined } : {}),
  }
}

function toolsFace(): McpToolFace {
  return { names: () => ({ restrictable: new Set<string>() }) }
}

describe('agentService', () => {
  it('prefers the preset isolated service and passes the host agent as scope', () => {
    const isolated = { tag: 'isolated' }
    const raw = { tag: 'raw' }
    const ref = { ctx: { get: vi.fn(() => 'own') }, raw }
    const serviceFor = vi.fn(() => isolated)
    const rootGet = vi.fn((_name: string) => 'root')
    const get = getter({ agentPresets: { serviceFor } })
    get.get = (name: string) => (name === 'agentPresets' ? { serviceFor } : rootGet(name))

    expect(agentService(get, ref, 'skills')).toBe(isolated)
    expect(serviceFor).toHaveBeenCalledWith(raw, 'skills')
    expect(ref.ctx.get).not.toHaveBeenCalled()
    expect(rootGet).not.toHaveBeenCalled()
  })

  it('falls back to the agent ctx and then to the plugin root', () => {
    const own = { tag: 'own' }
    const root = { tag: 'root' }
    const ref = { ctx: { get: (name: string) => (name === 'skills' ? own : undefined) } }
    const get = getter({ agentPresets: { serviceFor: () => undefined }, skills: root, tools: root })

    expect(agentService(get, ref, 'skills')).toBe(own)
    expect(agentService(get, ref, 'tools')).toBe(root)
  })

  it('uses the root service when there is no preset registry at all', () => {
    const root = { tag: 'root' }
    const ref = { ctx: { get: () => undefined } }
    expect(agentService(getter({ skills: root }), ref, 'skills')).toBe(root)
  })

  it('binds a preset-isolated service to the consumer ctx through getTraceable', () => {
    // 宿主与仓库的 cordis 可能是两个副本：这里用真实 Context 钉住「不靠 instanceof，
    // 靠 Symbol.for 共享的 tracker/ctx 绑定」——preset 返回的 raw 服务方法必须看到 agent.ctx。
    class Where extends Service {
      constructor(ctx: Context) {
        super(ctx, 'skills')
      }
      owner(): Context {
        return this.ctx
      }
    }
    const root = new Context()
    const raw = new Where(root)
    const agentCtx = root.isolate('skills')
    const get = getter({ agentPresets: { serviceFor: () => raw } })
    const ref = { ctx: agentCtx, raw: { id: 'host-agent' } }

    const bound = agentService(get, ref, 'skills') as Where
    expect(raw.owner()).toBe(root)
    expect(bound.owner()).toBe(agentCtx)
    const fallback = agentService(getter({ skills: getTraceable(root, raw) }), ref, 'skills') as Where
    expect(fallback.owner()).toBe(agentCtx)
  })
})

describe('scopeOf / readAgentRef', () => {
  it('prefers the host agent body and falls back to the wrapper', () => {
    const wrapper = { ctx: { get: () => undefined } }
    const raw = { tag: 'raw' }
    expect(scopeOf({ ...wrapper, raw })).toBe(raw)
    expect(scopeOf(wrapper)).toBe(wrapper)
  })

  it('rejects values that are not an agent with a callable ctx.get', () => {
    expect(readAgentRef(null)).toBeNull()
    expect(readAgentRef({})).toBeNull()
    expect(readAgentRef({ ctx: {} })).toBeNull()
    const ctx = { get: () => undefined }
    const input = { ctx }
    const ref = readAgentRef(input)
    expect(ref).toEqual({ ctx, raw: input })
    // `scopeOf` 必须回到入参本体：preset 的 `serviceFor` 与按对象身份索引的层都认它。
    expect(scopeOf(ref!)).toBe(input)
    expect(readAgentRef({ ctx, raw: { tag: 'raw' } })).toEqual({ ctx, raw: { tag: 'raw' } })
  })
})

describe('cwdOf', () => {
  it('reads workingDirectory.get with the real session and prefers it over the header', () => {
    const session = { id: 's1', header: { cwd: '/header' } }
    const raw = { session }
    const getCwd = vi.fn(() => '/from-service')
    const agent = makeAgent('a1', '/header', { workingDirectory: { get: getCwd } }, raw)

    expect(cwdOf(getter({}), agent)).toBe('/from-service')
    expect(getCwd).toHaveBeenCalledWith(session)
  })

  it('falls back to the header when the service is missing or returns a blank value', () => {
    const noService = makeAgent('a1', '/header')
    expect(cwdOf(getter({}), noService)).toBe('/header')
    const blank = makeAgent('a1', '/header', { workingDirectory: { get: () => '   ' } })
    expect(cwdOf(getter({}), blank)).toBe('/header')
    const empty = makeAgent('a1', '')
    expect(cwdOf(getter({}), empty)).toBeNull()
  })
})

describe('lookupOf', () => {
  it('without a workingDirectory service falls back to the header cwd and omits blanks', async () => {
    const signal = new AbortController().signal
    const agent = makeAgent('a1', '/header')
    expect(await lookupOf(getter({}), agent, signal)).toEqual({ scope: agent, cwd: '/header', signal })

    const blank = makeAgent('a2', '   ')
    const lookup = await lookupOf(getter({}), blank)
    expect(lookup).toEqual({ scope: blank })
    expect('cwd' in lookup).toBe(false)
    expect('signal' in lookup).toBe(false)
  })

  it('uses the host branch when a host is set, with canSwitchHosts === false meaning only-machine', async () => {
    const host = { id: 'remote', cwd: '/remote' }
    const ensure = vi.fn()
    const canSwitchHosts = vi.fn(() => false)
    const agent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => host, ensure },
      execHostPolicy: { canSwitchHosts },
    })
    const lookup = await lookupOf(getter({}), agent)
    expect(lookup).toEqual({ scope: agent, cwd: '/remote', host: 'remote', hostIsOnlyMachine: true })
    expect(canSwitchHosts).toHaveBeenCalledWith(agent.session)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('reports hostIsOnlyMachine as false when the agent can switch hosts', async () => {
    const agent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => ({ id: 'remote', cwd: '/remote' }), ensure: vi.fn() },
      execHostPolicy: { canSwitchHosts: () => true },
    })
    expect(await lookupOf(getter({}), agent)).toEqual({
      scope: agent,
      cwd: '/remote',
      host: 'remote',
      hostIsOnlyMachine: false,
    })
  })

  it('without a host calls ensure with the host agent body and passes the signal', async () => {
    const signal = new AbortController().signal
    const raw = { tag: 'raw' }
    const ensure = vi.fn(async () => '/ensured')
    const agent = makeAgent('a1', '/header', { workingDirectory: { host: () => undefined, ensure } }, raw)
    expect(await lookupOf(getter({}), agent, signal)).toEqual({ scope: raw, cwd: '/ensured', signal })
    expect(ensure).toHaveBeenCalledWith(raw, signal)
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('falls back to ensure when the host record is incomplete', async () => {
    const ensure = vi.fn(async () => '/ensured')
    const agent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => ({ id: 'remote' }), ensure },
    })
    expect(await lookupOf(getter({}), agent)).toEqual({ scope: agent, cwd: '/ensured' })
  })

  it('falls back to cwdOf when ensure returns nothing', async () => {
    const agent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => undefined, ensure: async () => '' },
    })
    expect(await lookupOf(getter({}), agent)).toEqual({ scope: agent, cwd: '/header' })
  })
})

describe('skillsOf / toolsOf / shadowSkillsOf', () => {
  it('prefers the preset isolated service and falls back to the given service', () => {
    const isolated = skillsFace(true)
    const fallback = skillsFace(true)
    const agent = makeAgent('a1', '/header')
    const get = getter({ agentPresets: { serviceFor: () => isolated } })
    expect(skillsOf(get, fallback, agent)).toBe(isolated)
    expect(skillsOf(getter({}), fallback, agent)).toBe(fallback)
    expect(skillsOf(getter({}), fallback, null)).toBe(fallback)
  })

  it('rejects a service with the wrong shape and uses the fallback', () => {
    const fallback = toolsFace()
    const agent = makeAgent('a1', '/header')
    const get = getter({ agentPresets: { serviceFor: () => ({ snapshot: async () => ({}) }) } })
    expect(toolsOf(get, fallback, agent)).toBe(fallback)

    const shadowFallback = skillsFace(true)
    expect(shadowSkillsOf(getter({}), shadowFallback, agent)).toBe(shadowFallback)
    expect(shadowSkillsOf(getter({}), skillsFace(false), agent)).toBeNull()
  })
})

describe('lookupOf 只读档', () => {
  it('does not call ensure when ensure is disabled and reads the projection instead', async () => {
    const ensure = vi.fn(async () => '/ensured')
    const agent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => undefined, ensure, get: () => '/projected' },
    })
    expect(await lookupOf(getter({}), agent, undefined, { ensure: false })).toEqual({
      scope: agent,
      cwd: '/projected',
    })
    expect(ensure).not.toHaveBeenCalled()
  })

  it('falls back to the projection when ensure rejects', async () => {
    const agent = makeAgent('a1', '/header', {
      workingDirectory: {
        host: () => undefined,
        ensure: async () => {
          throw new Error('EIO: directory unavailable')
        },
        get: () => '/projected',
      },
    })
    expect(await lookupOf(getter({}), agent)).toEqual({ scope: agent, cwd: '/projected' })
  })
})

describe('workspace place helpers', () => {
  it('placeOfLookup flattens a skill lookup and fills missing fields with null', () => {
    expect(placeOfLookup({ scope: {}, cwd: '/proj', host: 'remote' })).toEqual({
      cwd: '/proj',
      host: 'remote',
    })
    expect(placeOfLookup({ scope: {} })).toEqual({ cwd: null, host: null })
  })

  it('placeOfEvent prefers the nested host record over the top-level session cwd', () => {
    expect(
      placeOfEvent({ cwd: '/session-a', host: { id: 'remote', cwd: '/remote-b' } }),
    ).toEqual({ cwd: '/remote-b', host: 'remote' })
    expect(placeOfEvent({ cwd: '/session-a' })).toEqual({ cwd: '/session-a', host: null })
    expect(placeOfEvent({ cwd: '   ' })).toEqual({ cwd: null, host: null })
  })

  it('placeOfEvent returns null when no location field is readable', () => {
    expect(placeOfEvent(null)).toBeNull()
    expect(placeOfEvent({})).toBeNull()
    expect(placeOfEvent({ host: { id: 'remote' } })).toBeNull()
  })

  it('currentPlace reads the host record, then the projection, and null without the service or get', () => {
    const hostAgent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => ({ id: 'remote', cwd: '/remote' }) },
    })
    expect(currentPlace(getter({}), hostAgent)).toEqual({ cwd: '/remote', host: 'remote' })

    const localAgent = makeAgent('a1', '/header', {
      workingDirectory: { host: () => undefined, get: () => '/projected' },
    })
    expect(currentPlace(getter({}), localAgent)).toEqual({ cwd: '/projected', host: null })

    const ensureOnly = makeAgent('a1', '/header', {
      workingDirectory: { host: () => undefined, ensure: async () => '/x' },
    })
    expect(currentPlace(getter({}), ensureOnly)).toBeNull()
    expect(currentPlace(getter({}), makeAgent('a1', '/header'))).toBeNull()
  })

  it('samePlace compares cwd and host, and is false against null', () => {
    const place = { cwd: '/a', host: null }
    expect(samePlace(place, { cwd: '/a', host: null })).toBe(true)
    expect(samePlace(place, { cwd: '/a', host: 'remote' })).toBe(false)
    expect(samePlace(place, null)).toBe(false)
  })
})
