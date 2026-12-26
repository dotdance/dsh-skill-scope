import { describe, expect, it } from 'vitest'
import {
  UNGROUPED_KEY,
  groupKeyOf,
  groupLabelOf,
  readAgentSkills,
  readGlobalSkills,
  sourceLabelOf,
  type SkillInventory,
  type SkillRow,
  type SkillsServiceLike,
} from '../../src/inventory/skills.ts'

/** 造一行只有分组/来源关心的字段的 skill；缺省 provider 用 `filesystem`（磁盘 skill 常态）。 */
function row(overrides: Partial<SkillRow> & { name: string }): SkillRow {
  // 缺省 `source` 不能写成 `'filesystem'`：它不在宿主 `SkillSource` 联合里，会把源字符串与 provider 名混同。
  return { description: '', source: 'custom', provider: 'filesystem', modelInvocable: true, ...overrides }
}

/** 假服务：记录每次 `snapshot` 的实参并返回预设清单——「空对象」与「活 agent」只能从实参区分。 */
function fakeSkills(options: {
  complete?: boolean
  rows?: Array<{
    name: string
    description?: string
    source?: string
    provider?: string
    path?: string
    resourceBase?: { path?: string }
    invocation?: { modelInvocable?: boolean }
  }>
}): SkillsServiceLike & { calls: Array<{ cwd?: string; scope?: unknown }> } {
  const calls: Array<{ cwd?: string; scope?: unknown }> = []
  return {
    calls,
    async snapshot(args) {
      calls.push(args)
      return { skills: options.rows ?? [], complete: options.complete ?? true }
    },
  }
}

describe('readGlobalSkills', () => {
  it('reads the global layer with an empty options object', async () => {
    const fake = fakeSkills({ rows: [{ name: 'a' }] })
    await readGlobalSkills(fake, { showOfficialSkills: false })
    // 必须是空对象：带 cwd 会把全局读变成工作区读，带 scope 会误取某一 agent 的层。
    expect(fake.calls).toEqual([{}])
  })

  it('treats only literal true as a complete snapshot', async () => {
    const invalidComplete = {
      snapshot: async () => ({ skills: [], complete: 1 }),
    } as unknown as SkillsServiceLike
    const global = await readGlobalSkills(invalidComplete, { showOfficialSkills: false })
    const agent = await readAgentSkills(
      invalidComplete,
      { scope: { id: 's1' }, cwd: '/w' },
      { showOfficialSkills: false },
    )

    expect(global.complete).toBe(false)
    expect(agent.complete).toBe(false)
  })
})

describe('readAgentSkills', () => {
  it('passes cwd and the live agent as scope', async () => {
    const agent = { id: 's1' }
    const fake = fakeSkills({ rows: [] })
    await readAgentSkills(fake, { scope: agent, cwd: '/home/user/proj/demo' }, { showOfficialSkills: false })
    // scope 必须是活 agent 对象本身（不是 id 字符串、不是副本），dsh-skill 只认显式传入的 scope。
    expect(fake.calls).toEqual([{ cwd: '/home/user/proj/demo', scope: agent }])
  })
})

describe('official infrastructure skills are hidden by default', () => {
  /** 官方 preset skill 的真实路径。 */
  const OFFICIAL = '/home/user/node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'
  const OWN = '/home/user/proj/sand/skills/academic-verify/SKILL.md'

  it('drops official preset skills from the global inventory', async () => {
    const fake = fakeSkills({
      rows: [
        { name: 'agent-experience', path: OFFICIAL },
        { name: 'academic-verify', path: OWN },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.rows.map((r) => r.name)).toEqual(['academic-verify'])
  })

  it('drops official preset skills from the agent inventory too, keeping one口径', async () => {
    // 两个读函数必须同口径，否则会出现「全局视图藏了、工作区视图还在」。
    const fake = fakeSkills({
      rows: [
        { name: 'agent-experience', path: OFFICIAL },
        { name: 'academic-verify', path: OWN },
      ],
    })
    const inventory = await readAgentSkills(fake, { scope: { id: 's1' }, cwd: '/w' }, { showOfficialSkills: false })
    expect(inventory.rows.map((r) => r.name)).toEqual(['academic-verify'])
  })

  it('keeps local skills whose `filesystem` provider is shared with the official preset ones', async () => {
    /* 官方与自建同为 provider `filesystem` / source `custom`：改成按 provider 粗判官方时这条会红。 */
    const fake = fakeSkills({
      rows: [
        { name: 'agent-experience', source: 'custom', provider: 'filesystem', path: OFFICIAL },
        { name: 'academic-verify', source: 'custom', provider: 'filesystem', path: OWN },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.rows.map((r) => r.name)).toEqual(['academic-verify'])
    expect(inventory.rows[0]?.provider).toBe('filesystem')
  })

  it('drops a path-less official provider row (`dsh-office`) at the inventory level', async () => {
    /* `office-*` 行无 `path`：路径规则盖不住，只有 provider 白名单能兜——钉住过滤走的是 `isOfficialSkill`。 */
    const fake = fakeSkills({
      rows: [
        { name: 'office-export-pdf', source: 'bundled', provider: 'dsh-office' },
        { name: 'academic-verify', source: 'custom', provider: 'filesystem', path: OWN },
        { name: 'browser-skill', source: 'runtime', provider: 'runtime' },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    // runtime 行必须保留：它是「用户要能单独关掉」的对象，不在官方白名单里。
    expect(inventory.rows.map((r) => r.name)).toEqual(['academic-verify', 'browser-skill'])
  })

  it('drops a path-less official row that proves itself by resource root (`dsh-badge`)', async () => {
    const fake = fakeSkills({
      rows: [
        {
          name: 'dsh-badge',
          source: 'bundled',
          provider: 'dsh-badge',
          resourceBase: { path: '/g/node_modules/@deepseek-ai/dsh-skill-badge/assets' },
        },
        { name: 'academic-verify', source: 'custom', provider: 'filesystem', path: OWN },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.rows.map((r) => r.name)).toEqual(['academic-verify'])
  })

  it('leaves completeness untouched when hiding rows', async () => {
    const fake = fakeSkills({ complete: false, rows: [{ name: 'agent-experience', path: OFFICIAL }] })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory).toEqual({ rows: [], complete: false })
  })
})

describe('official infrastructure skills when the display switch is on', () => {
  const OFFICIAL = '/home/user/node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'
  /* 开关打开只改「列不列」，不改任何名字的开/关；行的关闭动作由策略层决定。 */
  it('keeps official preset skills in the global inventory', async () => {
    const fake = fakeSkills({
      rows: [
        { name: 'agent-experience', path: OFFICIAL },
        { name: 'academic-verify', path: '/home/user/proj/sand/skills/academic-verify/SKILL.md' },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: true })
    expect(inventory.rows.map((r) => r.name)).toEqual(['agent-experience', 'academic-verify'])
  })

  it('keeps the path-less official provider rows too (`dsh-office`)', async () => {
    const fake = fakeSkills({
      rows: [{ name: 'office-export-pdf', source: 'bundled', provider: 'dsh-office' }],
    })
    const inventory = await readAgentSkills(fake, { scope: { id: 's1' }, cwd: '/w' }, { showOfficialSkills: true })
    expect(inventory.rows.map((r) => r.name)).toEqual(['office-export-pdf'])
  })
})

describe('inventory completeness', () => {
  it('surfaces complete === false instead of pretending the inventory is empty', async () => {
    const fake = fakeSkills({ complete: false, rows: [{ name: 'a' }] })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.complete).toBe(false)
  })

  it('passes complete === true through unchanged', async () => {
    const fake = fakeSkills({ complete: true, rows: [] })
    const inventory: SkillInventory = await readAgentSkills(fake, { scope: { id: 's1' }, cwd: '/tmp/w' }, { showOfficialSkills: false })
    expect(inventory).toEqual({ rows: [], complete: true })
  })
})

describe('row mapping', () => {
  it('maps absent optional fields to stable defaults', async () => {
    const fake = fakeSkills({ rows: [{ name: 'a' }] })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    // `provider` 缺失归一为 `'unknown'`，不能退成 filesystem：否则 `sourceLabelOf` 会给它拼磁盘路径标签。
    expect(inventory.rows).toEqual([
      { name: 'a', description: '', source: 'unknown', provider: 'unknown', modelInvocable: true },
    ])
  })

  it('keeps present optional fields and an explicit modelInvocable: false', async () => {
    const fake = fakeSkills({
      rows: [
        {
          name: 'b',
          description: 'B',
          source: 'custom',
          provider: 'superpowers-dsh',
          invocation: { modelInvocable: false },
        },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.rows).toEqual([
      {
        name: 'b',
        description: 'B',
        source: 'custom',
        provider: 'superpowers-dsh',
        modelInvocable: false,
      },
    ])
  })

  it('carries path through when present and omits the key entirely when absent', async () => {
    const fake = fakeSkills({
      rows: [
        { name: 'with-path', path: '/home/user/.agents/skills/with-path' },
        { name: 'no-path' },
      ],
    })
    const inventory = await readGlobalSkills(fake, { showOfficialSkills: false })
    expect(inventory.rows[0]?.path).toBe('/home/user/.agents/skills/with-path')
    // 不能补 `''`：`''` 与「没有 path」是两种事实，补空串会让分组分不清 runtime 注入与空路径。
    expect(Object.hasOwn(inventory.rows[1] ?? {}, 'path')).toBe(false)
  })
})

describe('groupKeyOf', () => {
  it('walks up to the nearest `skills` directory (the registration root)', () => {
    // path 是指令文件（或旧版本给的技能目录），直接按它分组会得到每组 1 个。
    expect(groupKeyOf(row({ name: 'gbrain-status', path: '/home/user/node_modules/gbrain/skills/gbrain-status' }))).toBe(
      '/home/user/node_modules/gbrain/skills',
    )
    expect(groupKeyOf(row({ name: 'why', path: '/home/user/.agents/skills/why' }))).toBe('/home/user/.agents/skills')
  })

  it('picks the innermost `skills` when the path contains more than one', () => {
    expect(groupKeyOf(row({ name: 'x', path: '/a/skills/b/skills/x' }))).toBe('/a/skills/b/skills')
  })

  it('falls back to the parent directory when no `skills` segment exists', () => {
    // 自定义目录名：兜底到技能目录的父目录，绝不退化成「每个技能一组」。
    expect(groupKeyOf(row({ name: 'x', path: '/opt/myskills/x' }))).toBe('/opt/myskills')
  })

  it('strips the instruction file before walking up', () => {
    /* `SkillSummary.path` 是指令文件路径而非技能目录：两种形态必须同 key，否则同批会分叉。 */
    expect(groupKeyOf(row({ name: 'x', path: '/home/user/.agents/skills/x/SKILL.md' }))).toBe(
      '/home/user/.agents/skills',
    )
    expect(groupKeyOf(row({ name: 'x', path: '/home/user/.agents/skills/x' }))).toBe('/home/user/.agents/skills')
    expect(groupKeyOf(row({ name: 'x', path: '/home/user/.agents/skills/x.md' }))).toBe('/home/user/.agents/skills')
    expect(groupKeyOf(row({ name: 'x', path: 'C:\\Users\\me\\.agents\\skills\\x\\SKILL.md' }))).toBe(
      'C:/Users/me/.agents/skills',
    )
  })

  it('groups a packaged provider whose root is not named `skills` into one group', () => {
    /* 打包 provider 的注册根不叫 `skills`，循环命中不了；兜底若 `slice(0,-1)` 会落到技能目录自己、N 条摊成 N 组。 */
    const root = '/home/user/.dsh/profiles/web/node_modules/dsh-mattpocock-skills-deck/bundled-skills'
    const keys = ['ask-matt', 'code-review', 'tdd', 'writing-for-agents'].map((name) =>
      groupKeyOf(row({ name, provider: 'bundled-mattpocock', source: 'bundled', path: `${root}/${name}/SKILL.md` })),
    )
    expect(new Set(keys)).toEqual(new Set([root]))
    expect(groupLabelOf(root)).toBe('dsh-mattpocock-skills-deck')
  })

  it('treats a Windows path spelled with backslashes like the same path spelled with `/`', () => {
    /* Windows 宿主给反斜杠原生形态且不规范化；入口不统一则整条路径只有一段、兜底成空串，所有磁盘 skill 并组。 */
    expect(groupKeyOf(row({ name: 'x', path: 'C:\\Users\\me\\.agents\\skills\\x' }))).toBe(
      'C:/Users/me/.agents/skills',
    )
    // 正斜杠拼写必须给出同一个 key（两种拼写混用时不分裂成两组）。
    expect(groupKeyOf(row({ name: 'x', path: 'C:/Users/me/.agents/skills/x' }))).toBe('C:/Users/me/.agents/skills')
    // UNC 共享路径：前导双斜杠要保住。
    expect(groupKeyOf(row({ name: 'y', path: '\\\\server\\share\\skills\\y' }))).toBe('//server/share/skills')
    expect(groupKeyOf(row({ name: 'z', path: 'C:\\Users\\me\\myskills\\z' }))).toBe('C:/Users/me/myskills')
  })

  it('returns the sentinel for a row without a path', () => {
    expect(groupKeyOf(row({ name: 'browser-skill' }))).toBe(UNGROUPED_KEY)
  })

  it('groups a path-less row by its plugin provider, not as runtime-injected', async () => {
    /* 部分 provider 只给 `locator`/`resourceBase` 不给 `path`；provider 是强制约束，这类行按 provider 成组。 */
    expect(groupKeyOf(row({ name: 'office-docx', provider: 'dsh-office' }))).toBe('provider:dsh-office')
    expect(groupKeyOf(row({ name: 'x', provider: 'superpowers-dsh' }))).toBe('provider:superpowers-dsh')
  })

  it('keeps built-in providers in the ungrouped sentinel', () => {
    // `runtime` 真没有出处；`filesystem` 无 path 属异常形态；两者都不能冒充某个插件的分组。
    expect(groupKeyOf(row({ name: 'browser-skill', provider: 'runtime' }))).toBe(UNGROUPED_KEY)
    expect(groupKeyOf(row({ name: 'x', provider: 'filesystem' }))).toBe(UNGROUPED_KEY)
    expect(groupKeyOf(row({ name: 'y', provider: 'unknown' }))).toBe(UNGROUPED_KEY)
  })

  it('does not collide the sentinel with a real path', () => {
    // 哨兵含 NUL，真实路径不可能等于它；用 `''` 会在「路径为空」时静默并组。
    expect(UNGROUPED_KEY).not.toBe('')
    expect(groupKeyOf(row({ name: 'x', path: '/x' }))).not.toBe(UNGROUPED_KEY)
  })
})

describe('groupLabelOf', () => {
  it('names a plugin group after its package under node_modules', () => {
    // 从 `<...>/node_modules/<包名>/skills` 取包名，而不是渲染整串绝对路径。
    expect(
      groupLabelOf('/home/user/.dsh/profiles/debug/node_modules/superpowers-dsh/skills'),
    ).toBe('superpowers-dsh')
  })

  it('names a folder group after its basename', () => {
    expect(groupLabelOf('/home/user/node_modules/gbrain/skills')).toBe('gbrain')
    expect(groupLabelOf('/home/user/proj/sand/skills')).toBe('sand')
  })

  it('reads a key that still carries Windows backslashes', () => {
    // `groupKeyOf` 已统一成正斜杠；这里再兜一层，防止调用方直接传宿主原生路径。
    expect(groupLabelOf('C:\\Users\\me\\.agents\\skills')).toBe('.agents')
    expect(groupLabelOf('C:\\Users\\me\\node_modules\\gbrain\\skills')).toBe('gbrain')
  })

  it('steps up one level when the basename is `skills` itself', () => {
    // 常见情况是多组 basename 都是 `skills`：不退这一级会得到多个同名组，与分组目标相反。
    expect(groupLabelOf('/home/user/.agents/skills')).toBe('.agents')
    expect(groupLabelOf('/home/user/Library/Application Support/Tabbit/LocalAgent/skills')).toBe('LocalAgent')
  })

  it('distinguishes the folder groups that share the `skills` basename', () => {
    // 三条真实路径必须给出三个互不相同的标签。
    const labels = [
      '/home/user/.agents/skills',
      '/home/user/proj/sand/skills',
      '/home/user/Library/Application Support/Tabbit/LocalAgent/skills',
    ].map((key) => groupLabelOf(key))
    expect(new Set(labels).size).toBe(3)
  })

  it('returns an empty label for the ungrouped sentinel', () => {
    // 空串是给前端的信号：前端换成本地化文案，而不是渲染哨兵值。
    expect(groupLabelOf(UNGROUPED_KEY)).toBe('')
  })

  it('names a provider group after the provider itself', () => {
    // 与行详情的「来源」逐字一致：用户看到的就是注册它的那个 provider。
    expect(groupLabelOf('provider:dsh-office')).toBe('dsh-office')
  })

  it('is independent of the host path prefix', () => {
    expect(groupLabelOf('/home/other/.dsh/profiles/web/node_modules/superpowers-dsh/skills')).toBe('superpowers-dsh')
  })
})

describe('sourceLabelOf', () => {
  it('names the plugin when a non-builtin provider owns the skill', () => {
    /* 非内置 provider 由同名 npm 包注册、故意自报 `source: 'custom'`，只有看 `provider` 才认得出插件。 */
    expect(
      sourceLabelOf(
        row({
          name: 'brainstorming',
          source: 'custom',
          provider: 'superpowers-dsh',
          path: '/home/user/.dsh/profiles/debug/node_modules/superpowers-dsh/skills/brainstorming/SKILL.md',
        }),
      ),
    ).toBe('superpowers-dsh')
  })

  it('writes the registration root path for a filesystem skill, not the per-skill path', () => {
    /* 取注册根而非每条各自目录：同一根下几十个 skill 应显示同一来源，逐条写路径会让「来源」退化成路径列表。 */
    expect(
      sourceLabelOf(
        row({ name: 'academic-verify', provider: 'filesystem', path: '/home/user/node_modules/gbrain/skills/academic-verify' }),
      ),
    ).toBe('/home/user/node_modules/gbrain/skills')
  })

  it('normalizes a Windows path to `/`, so the origin reads the same everywhere', () => {
    /* 「来源」复用分组 key（注册根）并统一正斜杠，与 DSH 资源地址规范一致（`sessionFileAddress` 会换 `/`）。 */
    expect(
      sourceLabelOf(row({ name: 'x', provider: 'filesystem', path: 'C:\\Users\\me\\.agents\\skills\\x' })),
    ).toBe('C:/Users/me/.agents/skills')
  })

  it('gives every skill under one filesystem root the same source label', () => {
    // 三个不同 skill 目录必须归到同一来源字符串，否则「来源」会变成路径清单。
    const labels = [
      '/home/user/node_modules/gbrain/skills/academic-verify',
      '/home/user/node_modules/gbrain/skills/briefing',
      '/home/user/node_modules/gbrain/skills/capture',
    ].map((path) => sourceLabelOf(row({ name: 'x', provider: 'filesystem', path })))
    expect(new Set(labels).size).toBe(1)
    expect(labels[0]).toBe('/home/user/node_modules/gbrain/skills')
  })

  it('returns null for runtime-injected skills so the client can localize', () => {
    // 注册表直接注入的 skill 没有磁盘出处；返回 `null` 而不是空串或中文，文案由前端给。
    expect(sourceLabelOf(row({ name: 'browser-skill', source: 'runtime', provider: 'runtime' }))).toBeNull()
    expect(sourceLabelOf(row({ name: 'bundled-one', source: 'bundled', provider: 'runtime' }))).toBeNull()
  })

  it('falls back to the path when the provider could not be determined', () => {
    /* `provider` 缺失时不返回 null：还有 `path` 就给路径，比显示 unknown 或留空有用。 */
    expect(
      sourceLabelOf(row({ name: 'a', provider: 'unknown', path: '/home/user/proj/sand/skills/foo' })),
    ).toBe('/home/user/proj/sand/skills')
  })

  it('returns null when neither a provider identity nor a path is available', () => {
    // 既不是已知 provider、又没有 path → 无出处可写。
    expect(sourceLabelOf(row({ name: 'a', provider: 'unknown' }))).toBeNull()
  })

  it('never returns the raw `source` bucket, which carries no origin information', () => {
    /* 回归：直接把服务端 `source`（`custom`）渲染给用户正是「来源都是 custom」的报障；钉住返回值不是它。 */
    const labels = [
      sourceLabelOf(row({ name: 'a', source: 'custom', provider: 'filesystem', path: '/r/gbrain/skills/a' })),
      sourceLabelOf(row({ name: 'b', source: 'custom', provider: 'superpowers-dsh' })),
      sourceLabelOf(row({ name: 'c', source: 'user-agents', provider: 'filesystem', path: '/r/.agents/skills/c' })),
    ]
    for (const label of labels) expect(label).not.toBe('custom')
  })
})
