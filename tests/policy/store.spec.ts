import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, afterEach, beforeEach } from 'vitest'
import {
  EMPTY_POLICY,
  serializeGlobalPolicy,
} from '../../src/policy/schema.ts'
import { globalPolicyPath, workspacePolicyPath } from '../../src/policy/paths.ts'
import { PolicyStore, nodePolicyFs, sha256Hex, type PolicyFsLike } from '../../src/policy/store.ts'

/** 内存文件系统替身：把 `Map` 当作磁盘，并记录被抛错模拟的写。 */
function makeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial))
  let throwing = false
  const fs: PolicyFsLike = {
    readFile: async (path) => {
      const text = files.get(path)
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return text
    },
    fileExists: async (path) => files.has(path),
    writeFile: async (path, text) => {
      if (throwing) throw new Error('EIO: simulated write failure')
      files.set(path, text)
    },
  }
  return {
    fs,
    files,
    setThrowing: (value: boolean) => {
      throwing = value
    },
  }
}

/** 记账用的锁替身：直接执行，并记下每次锁到的路径。 */
function makeLock() {
  const lockFiles: string[] = []
  const lock = async <T>(file: string, operation: () => Promise<T>): Promise<T> => {
    lockFiles.push(file)
    return await operation()
  }
  return { lock, lockFiles }
}

function makeStore(initial: Record<string, string> = {}) {
  const { fs, files, setThrowing } = makeFs(initial)
  const { lock, lockFiles } = makeLock()
  const warnings: string[] = []
  const store = new PolicyStore({
    fs,
    lock,
    logger: {
      warn: (message) => {
        warnings.push(message)
      },
    },
  })
  return { store, files, setThrowing, lockFiles, warnings }
}

describe('PolicyStore transactional read failures', () => {
  const cases = ['EIO', 'EACCES'].flatMap((code) =>
    (['global', 'workspace', 'dependency', 'display'] as const).flatMap((operation) =>
      [true, false].map((reportsExists) => ({ code, operation, reportsExists })),
    ),
  )
  it.each(cases)('blocks $operation on $code (exists=$reportsExists)', async ({ code, operation, reportsExists }) => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-sm-unreadable-'))
    try {
      const globalPath = globalPolicyPath()
      const workspacePath = workspacePolicyPath(cwd)
      const globalText = serializeGlobalPolicy({ ...EMPTY_POLICY, skills: ['keep'] })
      const workspaceText = '{"note":"keep","workspace":{"skills":{"keep":true}}}'
      const files = new Map([[globalPath, globalText], [workspacePath, workspaceText]])
      const failedPath = operation === 'workspace' ? workspacePath : globalPath
      let writes = 0
      const store = new PolicyStore({
        fs: {
          fileExists: async (path) => path === failedPath ? reportsExists : files.has(path),
          readFile: async (path) => {
            if (path === failedPath) throw Object.assign(new Error(`${code}: unreadable`), { code })
            return files.get(path)!
          },
          writeFile: async (path, text) => {
            writes++
            files.set(path, text)
          },
        },
        lock: makeLock().lock,
        logger: { warn: () => {} },
      })
      const outcome = operation === 'global'
        ? await store.saveGlobal(EMPTY_POLICY, null)
        : operation === 'display'
          ? await store.setGlobalShowOfficialSkills(true)
          : await store.saveWorkspace(cwd, { skills: { keep: false }, mcps: {} }, operation === 'workspace' ? null : sha256Hex(workspaceText))
      expect(outcome, `${operation}, exists=${reportsExists}`).toMatchObject({ ok: false, code: 'write-failed' })
      expect(writes, operation).toBe(0)
      expect(files.get(globalPath)).toBe(globalText)
      expect(files.get(workspacePath)).toBe(workspaceText)
      // 展示/执行读取仍按空策略回退；写事务不能使用这个回退值。
      const loaded = operation === 'workspace' ? await store.loadWorkspace(cwd) : await store.loadGlobal()
      expect(loaded).toMatchObject({ exists: false, revision: null })
      expect(loaded.policy).toEqual(operation === 'workspace' ? { skills: {}, mcps: {} } : EMPTY_POLICY)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('PolicyStore', () => {
  it('returns exists:false and revision:null for a missing file', async () => {
    const { store } = makeStore()
    const r = await store.loadGlobal()
    expect(r).toMatchObject({ exists: false, revision: null })
    expect(r.policy).toEqual(EMPTY_POLICY)
  })

  it('does not overwrite a broken file and reports a warning', async () => {
    const { store, files } = makeStore({ [globalPolicyPath()]: '{ not json' })
    const r = await store.loadGlobal()
    expect(r.warning).toBeTruthy()
    expect(files.get(globalPolicyPath())).toBe('{ not json')
  })

  /*
   * 解析警告必须在唯一数据源处落日志：`loadGlobal` 有三个消费方（面板、工作区视图、执行路径），只在路由层记
   * 的话「用户从不打开面板」时坏策略一行日志都没有；按 `revision + warning` 去重，因为 `agent/created` 反复读。
   */
  it('reports the global parse warning once per revision', async () => {
    const broken = '{ "skills": ["a", "Bad Name"] }'
    const { store, warnings, files } = makeStore({ [globalPolicyPath()]: broken })
    const first = await store.loadGlobal()
    expect(first.warning).toBeTruthy()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(globalPolicyPath())
    expect(warnings[0]).toContain('Bad Name')
    // 内容不变：再读两次不刷日志。
    await store.loadGlobal()
    await store.loadGlobal()
    expect(warnings).toHaveLength(1)
    // 内容变了（同一条警告、不同 revision）：立刻再记一次。
    files.set(globalPolicyPath(), '{ "skills": ["b", "Bad Name"] }')
    await store.loadGlobal()
    expect(warnings).toHaveLength(2)
  })

  it('does not log anything when the global file is clean', async () => {
    const { store, warnings } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    await store.loadGlobal()
    await store.loadGlobal()
    expect(warnings).toEqual([])
  })

  it('derives revision from a sha256 of the file content', async () => {
    const { store } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    const r = await store.loadGlobal()
    expect(r.revision).toBe(sha256Hex(serializeGlobalPolicy(EMPTY_POLICY)))
  })

  it('creates a missing file when expected is null', async () => {
    const { store, files } = makeStore()
    const outcome = await store.saveGlobal({ mode: 'blacklist', skills: ['a'], mcps: [], showOfficialSkills: false }, null)
    expect(outcome.ok).toBe(true)
    expect(outcome).toMatchObject({ revision: sha256Hex(files.get(globalPolicyPath())!) })
  })

  it('replaces a present file when expected matches the current revision', async () => {
    const { store, files } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    const first = await store.loadGlobal()
    const outcome = await store.saveGlobal({ mode: 'blacklist', skills: ['a'], mcps: [], showOfficialSkills: false }, first.revision)
    expect(outcome.ok).toBe(true)
    expect(files.get(globalPolicyPath())).toContain('"a"')
  })

  /**
   * 工作区面板也展示「显示官方 Skill」，而它存在全局文件里、面板没有全局 revision：该方法走锁内读—改—写，只动那个键。
   */
  it('updates only the display switch and keeps the name lists', async () => {
    const { store, files } = makeStore({
      [globalPolicyPath()]: serializeGlobalPolicy({
        mode: 'blacklist',
        skills: ['a'],
        mcps: ['gbrain'],
        showOfficialSkills: false,
      }),
    })
    const outcome = await store.setGlobalShowOfficialSkills(true)
    expect(outcome.ok).toBe(true)
    // 名单逐字保留：这是「只改一个键」，不能用面板手里的旧名单覆盖磁盘。
    expect(JSON.parse(files.get(globalPolicyPath())!)).toEqual({
      mode: 'blacklist',
      skills: ['a'],
      mcps: ['gbrain'],
      showOfficialSkills: true,
    })
  })

  it('creates the global file when the display switch is set for the first time', async () => {
    const { store, files } = makeStore()
    const outcome = await store.setGlobalShowOfficialSkills(true)
    expect(outcome.ok).toBe(true)
    expect(JSON.parse(files.get(globalPolicyPath())!)).toEqual({
      mode: 'blacklist',
      skills: [],
      mcps: [],
      showOfficialSkills: true,
    })
  })

  it('rejects a save whose expected revision does not match', async () => {
    const { store } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    const again = await store.saveGlobal({ mode: 'blacklist', skills: ['b'], mcps: [], showOfficialSkills: false }, 'stale-version')
    expect(again).toEqual({ ok: false, code: 'stale-revision', message: expect.any(String) })
  })

  it('rejects a null-expected save when the file already exists', async () => {
    const { store } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    const again = await store.saveGlobal(EMPTY_POLICY, null)
    expect(again).toEqual({ ok: false, code: 'stale-revision', message: expect.any(String) })
  })

  it('runs every save inside the file lock, passing the policy path itself', async () => {
    const { store, lockFiles } = makeStore()
    await store.saveGlobal(EMPTY_POLICY, null)
    // 必须传策略文件路径：库自己拼 `${filename}.lock`，传已带 `.lock` 的会变成 `*.lock.lock`。
    expect(lockFiles.at(-1)).toBe(globalPolicyPath())
    expect(lockFiles.at(-1)).not.toBe(`${globalPolicyPath()}.lock`)
  })

  it('serializes concurrent saves through one queue', async () => {
    const { store } = makeStore()
    const [a, b] = await Promise.all([
      store.saveGlobal({ mode: 'blacklist', skills: ['a'], mcps: [], showOfficialSkills: false }, null),
      store.saveGlobal({ mode: 'blacklist', skills: ['b'], mcps: [], showOfficialSkills: false }, 'stale-version'),
    ])
    expect(a.ok).toBe(true)
    expect(b).toEqual({ ok: false, code: 'stale-revision', message: expect.any(String) })
  })

  it('reports write-failed and preserves the file when the write throws', async () => {
    const { store, files, setThrowing } = makeStore({ [globalPolicyPath()]: serializeGlobalPolicy(EMPTY_POLICY) })
    setThrowing(true)
    const before = files.get(globalPolicyPath())
    expect(await store.saveGlobal(EMPTY_POLICY, sha256Hex(before!))).toEqual({
      ok: false,
      code: 'write-failed',
      message: expect.any(String),
    })
    expect(files.get(globalPolicyPath())).toBe(before)
  })
})

/**
 * 真实文件系统回归：内存替身不经过 `withFileLock`，复现不了这个缺陷——缺陷出在用 `wx` 建锁文件时父目录不存在
 * （`ENOENT … open '…/global.json.lock.lock'`：父目录未建 + 锁名多拼一次）。重定向手法：不注入路径（`StoreDeps`
 * 没有该字段，也不该为测试加宽生产接口），改 `process.env.DSH_HOME`——`dshHomePath()` 每次经 `resolveDshHome()` 现读。
 */
describe('真实文件系统：全局策略目录不存在时也能写入（回归）', () => {
  let home: string
  let previousHome: string | undefined

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-sm-store-'))
    previousHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = previousHome
    await rm(home, { recursive: true, force: true })
  })

  it('creates the missing parent directory and succeeds on the first global save', async () => {
    const target = globalPolicyPath()
    // 前置断言：`$DSH_HOME/skill-scope/` 必须不存在——线上首写即此情形。
    expect(existsSync(dirname(target))).toBe(false)

    const store = new PolicyStore({ fs: nodePolicyFs, logger: { warn: () => {} } })

    const outcome = await store.saveGlobal({ mode: 'blacklist', skills: ['b', 'a'], mcps: [], showOfficialSkills: false }, null)
    expect(outcome.ok).toBe(true)
    expect(existsSync(target)).toBe(true)
    // 落盘形状是扁平的 `{mode,skills,mcps}`（没有 `.default` 包装，那是工作区层才有的），名字去重升序。
    const written = JSON.parse(await readFile(target, 'utf8'))
    expect(written).toEqual({ mode: 'blacklist', skills: ['a', 'b'], mcps: [], showOfficialSkills: false })
  })
})

describe('工作区策略', () => {
  // 必须用真实存在的 cwd：`saveWorkspace` 内部真实 `mkdir`（不走注入的 fs 替身），固定路径只在作者本机存在、CI 上 EACCES。
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dsh-sm-ws-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('roundtrips special own capability keys and unknown fields through save and load', async () => {
    const previous = '{"__proto__":{"keep":true},"constructor":"other-tool","workspace":{}}'
    const policy = JSON.parse('{"skills":{"constructor":false,"__proto__":false},"mcps":{"constructor":true,"__proto__":true}}')
    const { store, files } = makeStore({
      [workspacePolicyPath(cwd)]: previous,
      [globalPolicyPath()]: serializeGlobalPolicy({ ...EMPTY_POLICY, mcps: ['constructor', '__proto__'] }),
    })
    const result = await store.saveWorkspace(cwd, policy, sha256Hex(previous))
    expect(result.ok).toBe(true)
    const written = JSON.parse(files.get(workspacePolicyPath(cwd))!)
    expect(written.workspace).toEqual(policy)
    expect(Object.hasOwn(written, '__proto__')).toBe(true)
    expect(written['__proto__']).toEqual({ keep: true })
    expect(written['constructor']).toBe('other-tool')
    const loaded = await store.loadWorkspace(cwd)
    expect(loaded.policy).toEqual(policy)
    expect(loaded.revision).toBe(sha256Hex(files.get(workspacePolicyPath(cwd))!))
  })

  it('loads from the workspace path and reports it', async () => {
    // 旧格式：`default` 行 + 数组，元素一律读成 false；`mode` 不再参与（工作区层存逐项绝对状态）。
    const { store } = makeStore({
      [workspacePolicyPath(cwd)]: '{"default":{"mode":"whitelist","skills":["a"],"mcps":[]}}',
    })
    const r = await store.loadWorkspace(cwd)
    expect(r.path).toBe(workspacePolicyPath(cwd))
    expect(r.policy).toEqual({ skills: { a: false }, mcps: {} })
  })

  it('keeps unknown top-level keys when saving the workspace policy', async () => {
    const { store, files } = makeStore({
      [workspacePolicyPath(cwd)]: '{"note":"keep me","default":{"mode":"default","skills":[],"mcps":[]}}',
    })
    const loaded = await store.loadWorkspace(cwd)
    const outcome = await store.saveWorkspace(cwd, { skills: { a: false }, mcps: {} }, loaded.revision)
    expect(outcome.ok).toBe(true)
    expect(JSON.parse(files.get(workspacePolicyPath(cwd))!).note).toBe('keep me')
  })

  it('drops entries that agree with the global layer when saving', async () => {
    // 写盘按全局当前状态剔除同向条目；全局在锁内读取，才不会在两次读之间漂移。
    const { store, files } = makeStore({
      [globalPolicyPath()]: serializeGlobalPolicy({ mode: 'blacklist', skills: ['a'], mcps: [], showOfficialSkills: false }),
    })
    const outcome = await store.saveWorkspace(cwd, { skills: { a: false, b: false }, mcps: {} }, null)
    expect(outcome.ok).toBe(true)
    const written = JSON.parse(files.get(workspacePolicyPath(cwd))!)
    // a 全局已关 ⇒ false 与全局同向 ⇒ 不写；b 全局开着 ⇒ false 是真实差异 ⇒ 写。
    expect(written.workspace.skills).toEqual({ b: false })
  })
})
