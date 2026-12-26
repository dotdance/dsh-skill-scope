import { describe, expect, it, vi } from 'vitest'
import { classifyMcp, onDemandServersOf, serverNameOf } from '../../src/inventory/mcp.ts'

describe('serverNameOf', () => {
  it.each([
    ['mcp__foo__bar__lookup', 'foo__bar', 2],
    ['mcp__unknown__nested__lookup', 'unknown', 2],
  ])('bounds known-set work by name boundaries for %s', (tool, want, maxLookups) => {
    // 回归：防止重新引入对每个无关已配置 server 的扫描。
    const known = new Set([...Array.from({ length: 512 }, (_, i) => `unrelated_${i}`), 'foo__bar'])
    const iterator = vi.spyOn(known, Symbol.iterator)
    const has = vi.spyOn(known, 'has')
    expect(serverNameOf(tool, known)).toBe(want)
    expect(iterator).not.toHaveBeenCalled()
    expect(has.mock.calls.length).toBeGreaterThan(0)
    expect(has.mock.calls.length).toBeLessThanOrEqual(maxLookups)
  })

  it('takes the server name after the mcp__ prefix, not the text before the first __', () => {
    expect(serverNameOf('mcp__gbrain__search')).toBe('gbrain')
    // 工具名本身含 `__`：取紧跟 `mcp__` 之后的那一段，而不是第一个 `__` 之前。
    expect(serverNameOf('mcp__codegraph__codegraph_explore')).toBe('codegraph')
  })

  it('returns null when the prefix is absent', () => {
    expect(serverNameOf('read_file')).toBeNull()
    expect(serverNameOf('mcp_gbrain__search')).toBeNull()
  })

  it('rejects a server segment longer than 32 characters', () => {
    expect(serverNameOf(`mcp__${'a'.repeat(33)}__tool`)).toBeNull()
  })

  /**
   * 有已知 server 名集合时走最长前缀匹配：server 名允许下划线，启发式会把
   * `mcp__server_na__me__tool` 切成 `server_na`；有权威集合时不该猜。
   */
  it('uses longest-prefix matching against a known server set', () => {
    const known = new Set(['server_na__me', 'server_na'])
    // 两个候选都是前缀时取更长的。
    expect(serverNameOf('mcp__server_na__me__tool', known)).toBe('server_na__me')
    // 只有短的匹配得上时用短的。
    expect(serverNameOf('mcp__server_na__other', known)).toBe('server_na')
  })

  it('recognizes an undefined, not a partial, prefix match', () => {
    // `foo` 是 `foobar` 的前缀，但工具名是 `foobar__x`，边界不成立。
    const known = new Set(['foo'])
    expect(serverNameOf('mcp__foobar__x', known)).toBe('foobar')
  })

  it.each([
    { tool: 'mcp__a___tool', known: ['a', 'a_'], want: 'a_' },
    { tool: 'mcp__a____tool', known: ['a', 'a_', 'a__'], want: 'a__' },
    { tool: 'mcp__a__b__tool', known: ['a', 'a__b'], want: 'a__b' },
    { tool: 'mcp____tool', known: [''], want: '' },
    { tool: 'mcp__a__', known: ['a'], want: 'a' },
    { tool: 'mcp__a__', known: [], want: null },
    { tool: 'mcp__a__', known: undefined, want: null },
    { tool: 'mcp__foobar__tool', known: ['foo'], want: 'foobar' },
    { tool: 'mcp__unknown__tool', known: [], want: 'unknown' },
    { tool: `mcp__${'a'.repeat(32)}__tool`, known: undefined, want: 'a'.repeat(32) },
    { tool: `mcp__${'a'.repeat(33)}__tool`, known: [], want: null },
    { tool: `mcp__${'a'.repeat(33)}__tool`, known: ['a'.repeat(33)], want: 'a'.repeat(33) },
  ])('preserves boundary behavior for $tool with known=$known', ({ tool, known, want }) => {
    expect(serverNameOf(tool, known === undefined ? undefined : new Set(known))).toBe(want)
  })

  it('falls back to the heuristic when the known set misses', () => {
    const known = new Set(['unrelated'])
    expect(serverNameOf('mcp__codegraph__codegraph_explore', known)).toBe('codegraph')
  })
})

describe('classifyMcp', () => {
  it('keeps a denied tool under its original switch until that policy is lifted', () => {
    const name = 'mcp__foo__bar__lookup'
    const input = {
      scopeToolNames: [name], restrictableNames: new Set([name]),
      configuredServers: [{ name: 'foo', toolLoading: null }, { name: 'foo__bar', toolLoading: null }],
      previousOwners: new Map([[name, 'foo']]),
    }
    expect(classifyMcp({ ...input, policyNames: ['foo'] }).map(row => row.toolNames)).toEqual([[name], []])
    expect(classifyMcp({ ...input, policyNames: [] }).map(row => row.toolNames)).toEqual([[], [name]])
  })

  it('keeps overlapping trailing underscores under their configured server', () => {
    const name = 'mcp__a____lookup'
    expect(classifyMcp({
      scopeToolNames: [name], restrictableNames: new Set([name]), configuredServers: [{ name: 'a_', toolLoading: null }, { name: 'a__', toolLoading: null }],
    }).map(row => [row.serverName, row.toolNames, row.restrictable])).toEqual([
      ['a_', [], false], ['a__', [name], true],
    ])
  })
  it('groups ambiguous names under the longest configured server prefix', () => {
    const name = 'mcp__foo__bar__lookup'
    expect(classifyMcp({
      scopeToolNames: [name], ownToolNames: [name],
      restrictableNames: new Set([name]), configuredServers: [{ name: 'foo', toolLoading: null }, { name: 'foo__bar', toolLoading: null }],
    })).toEqual([
      { serverName: 'foo', toolCount: 0, toolNames: [], source: 'global', restrictable: false, loaded: false, toolLoading: null },
      { serverName: 'foo__bar', toolCount: 1, toolNames: [name], source: 'scope', restrictable: true, loaded: true, toolLoading: null },
    ])
  })

  it('requires an exact separator boundary and falls back for unknown servers', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__foobar__lookup', 'mcp__unknown__nested__lookup'],
      restrictableNames: new Set(), configuredServers: [{ name: 'foo', toolLoading: null }],
    })
    expect(rows.map(row => [row.serverName, row.toolCount])).toEqual([
      ['foo', 0], ['foobar', 1], ['unknown', 1],
    ])
  })
  it('marks a server restrictable only when one of its tools is inherited', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__gbrain__search', 'mcp__codegraph__x'],
      restrictableNames: new Set(['mcp__gbrain__search']),
      configuredServers: [],
    })
    expect(rows).toEqual([
      {
        serverName: 'codegraph',
        toolCount: 1,
        toolNames: ['mcp__codegraph__x'],
        source: 'scope',
        restrictable: false,
        loaded: true,
        toolLoading: null,
      },
      {
        serverName: 'gbrain',
        toolCount: 1,
        toolNames: ['mcp__gbrain__search'],
        source: 'scope',
        restrictable: true,
        loaded: true,
        toolLoading: null,
      },
    ])
  })

  it('lists a loader server with no tools as read-only and not loaded', () => {
    const rows = classifyMcp({
      scopeToolNames: [],
      restrictableNames: new Set(),
      configuredServers: [{ name: 'ghost', toolLoading: null }],
    })
    expect(rows).toEqual([
      {
        serverName: 'ghost',
        toolCount: 0,
        // loader-only server 没有工具 ⇒ 空数组：「没有」是确定事实。
        toolNames: [],
        source: 'global',
        restrictable: false,
        loaded: false,
        toolLoading: null,
      },
    ])
  })

  it('never marks a tool owned only by the agent layer as restrictable', () => {
    const rows = classifyMcp({
      scopeToolNames: [],
      restrictableNames: new Set(),
      configuredServers: [],
      ownToolNames: ['mcp__local__x'],
    })
    expect(rows).toEqual([
      {
        serverName: 'local',
        toolCount: 1,
        toolNames: ['mcp__local__x'],
        source: 'scope',
        restrictable: false,
        loaded: true,
        toolLoading: null,
      },
    ])
  })

  it('counts a tool once when it appears in both the scope and own lists', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__gbrain__search'],
      restrictableNames: new Set(['mcp__gbrain__search']),
      configuredServers: [{ name: 'gbrain', toolLoading: null }],
      ownToolNames: ['mcp__gbrain__search'],
    })
    expect(rows).toEqual([
      {
        serverName: 'gbrain',
        toolCount: 1,
        // `toolNames` 与 `toolCount` 必须来自同一批去重后的名字，否则展开区 2 条、摘要写 1。
        toolNames: ['mcp__gbrain__search'],
        source: 'scope',
        restrictable: true,
        loaded: true,
        toolLoading: null,
      },
    ])
  })

  it('ignores tool names without a usable server segment', () => {
    const rows = classifyMcp({
      scopeToolNames: ['read_file', 'mcp__ghost__'],
      restrictableNames: new Set(),
      configuredServers: [{ name: 'solo', toolLoading: null }],
    })
    expect(rows).toEqual([
      {
        serverName: 'solo',
        toolCount: 0,
        toolNames: [],
        source: 'global',
        restrictable: false,
        loaded: false,
        toolLoading: null,
      },
    ])
  })

  it('sorts each server’s tool names ascending, keeping the full mcp__ form', () => {
    // 次序由服务端固定（前端不再排一次），且不剥前缀：用户要拿这串字符对照日志与源码。
    const rows = classifyMcp({
      scopeToolNames: ['mcp__gbrain__search', 'mcp__gbrain__capture', 'mcp__gbrain__put_page'],
      restrictableNames: new Set(),
      configuredServers: [],
    })
    expect(rows).toEqual([
      {
        serverName: 'gbrain',
        toolCount: 3,
        toolNames: ['mcp__gbrain__capture', 'mcp__gbrain__put_page', 'mcp__gbrain__search'],
        source: 'scope',
        restrictable: false,
        loaded: true,
        toolLoading: null,
      },
    ])
  })

  it('carries toolLoading from the configuration row on both loaded and unloaded servers', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__lazy__search'],
      restrictableNames: new Set(['mcp__lazy__search']),
      configuredServers: [
        { name: 'lazy', toolLoading: 'on-demand' },
        { name: 'idle', toolLoading: 'on-demand' },
        { name: 'plain', toolLoading: null },
      ],
    })
    expect(rows.map((row) => [row.serverName, row.loaded, row.toolLoading])).toEqual([
      ['idle', false, 'on-demand'],
      ['lazy', true, 'on-demand'],
      ['plain', false, null],
    ])
  })

  it('sorts a mixed result by server name ascending', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__zeta__a', 'mcp__alpha__b'],
      restrictableNames: new Set(['mcp__alpha__b']),
      configuredServers: [{ name: 'mid', toolLoading: null }],
    })
    expect(rows.map((row) => row.serverName)).toEqual(['alpha', 'mid', 'zeta'])
  })

  it('marks an unconfigured server on-demand from the loader tool it exposes', () => {
    const rows = classifyMcp({
      scopeToolNames: ['mcp__scoped__load_tools', 'mcp__scoped__search'],
      restrictableNames: new Set(['mcp__scoped__load_tools', 'mcp__scoped__search']),
      configuredServers: [],
      onDemandServers: new Set(['scoped']),
    })
    expect(rows.map((row) => [row.serverName, row.toolLoading])).toEqual([['scoped', 'on-demand']])
  })
})

describe('onDemandServersOf', () => {
  it('uses the long name only for a confirmed loader', () => {
    const name = 'mcp__foo__admin__load_tools'
    expect(serverNameOf(name)).toBe('foo')
    const rows = classifyMcp({
      scopeToolNames: [name], configuredServers: [], restrictableNames: new Set([name]),
      onDemandServers: new Set(['foo__admin']),
    })
    expect(rows[0]?.serverName).toBe('foo__admin')
  })

  const names = ['mcp__lazy__load_tools', 'mcp__eager__load_tools', 'mcp__lazy__search', 'read_file']
  const definitions: Record<string, { description: string }> = {
    'mcp__lazy__load_tools': { description: 'Add tools from MCP server lazy to your tool list.' },
    'mcp__eager__load_tools': { description: 'An ordinary tool that happens to be named load_tools.' },
  }

  it('reads the loader tool definition and accepts only the loader description', () => {
    const getRegistration = vi.fn((name: string, _scope?: unknown) => definitions[name])
    const tools = {
      names: () => ({ restrictable: new Set(names), known: new Set(names) }),
      getRegistration,
    }
    const scope = { id: 'agent' }
    expect([...onDemandServersOf(tools, scope)]).toEqual(['lazy'])
    expect(getRegistration).toHaveBeenCalledWith('mcp__lazy__load_tools', scope)
    expect(getRegistration).not.toHaveBeenCalledWith('read_file', scope)
  })

  it('returns an empty set when the face cannot read registrations or the names', () => {
    expect(onDemandServersOf({ names: () => ({ restrictable: new Set(names) }) }).size).toBe(0)
    expect(onDemandServersOf({ getRegistration: () => definitions['mcp__lazy__load_tools'] }).size).toBe(0)
  })

  it('recovers a server name containing double underscores from the fixed loader suffix', () => {
    const loader = 'mcp__foo__bar__load_tools'
    const tools = {
      names: () => ({ restrictable: new Set([loader]), known: new Set([loader]) }),
      getRegistration: () => ({ description: 'Add tools from MCP server foo__bar to your list.' }),
    }
    expect([...onDemandServersOf(tools)]).toEqual(['foo__bar'])
  })

  it('skips a registration that throws instead of failing the whole inventory', () => {
    const tools = {
      names: () => ({ restrictable: new Set(names), known: new Set(names) }),
      getRegistration: (name: string) => {
        if (name === 'mcp__lazy__load_tools') throw new Error('gone')
        return definitions[name]
      },
    }
    expect(onDemandServersOf(tools).size).toBe(0)
  })
})
