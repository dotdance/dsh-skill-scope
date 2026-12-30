import { createHash } from 'node:crypto'
import { readFile as readFileNode, access, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import {
  EMPTY_POLICY,
  parseGlobalPolicy,
  serializeGlobalPolicy,
  type LayerPolicy,
} from './schema.ts'
import {
  EMPTY_WORKSPACE_POLICY,
  parseWorkspacePolicy,
  serializeWorkspacePolicy,
  type WorkspacePolicy,
} from './workspace-schema.ts'
import { globalPolicyPath, workspacePolicyPath } from './paths.ts'

// 策略文件的读写：原子写 + 文件锁 + `sha256` revision 乐观锁。
/** 策略文件的最小文件系统面。默认实现**刻意不经过 `ctx.fs`**：`$DSH_HOME` 不在可写根内
 * （见 `docs/dsh-runtime-facts.md`）；注入替身便于纯内存测试。 */
export interface PolicyFsLike {
  readFile(path: string): Promise<string>
  fileExists(path: string): Promise<boolean>
  writeFile(path: string, text: string): Promise<void>
}

/** 宿主侧默认实现：写走 `writeFileAtomic`（随机后缀兄弟文件 + `rename` 提交），目录权限收敛到 `0o700`。 */
export const nodePolicyFs: PolicyFsLike = {
  async readFile(path) {
    return await readFileNode(path, 'utf8')
  },
  async fileExists(path) {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  },
  async writeFile(path, text) {
    await writeFileAtomic(path, text, { mode: 0o600, dirMode: 0o700 })
  },
}

/** 稳定 revision：文件内容的 sha256 十六进制。 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 建出文件所在目录（递归，`0o700`）：`withFileLock` 直接写 `<file>.lock` 但**不建父目录**
 * （`@deepseek-ai/dsh-atomic-write` 的 `withFileLock`），而 `writeFileAtomic` 的 mkdir 在拿锁之后。 */
async function ensureParentDir(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
}

/** 读结果：`revision` 为 `null` 表示文件不存在。 */
export interface LoadResult {
  policy: LayerPolicy
  revision: string | null
  exists: boolean
  warning?: string
}

/** 工作区层的读结果：`policy` 是逐项绝对状态，与 `LayerPolicy` 不能互相赋值。 */
export interface WorkspaceLoadResult {
  policy: WorkspacePolicy
  revision: string | null
  exists: boolean
  path: string
  warning?: string
}

/** 写结果。失败码只有 `stale-revision` 与 `write-failed` 两种。 */
export type SaveOutcome =
  | { ok: true; revision: string }
  | { ok: false; code: 'stale-revision' | 'write-failed'; message: string }

/** 锁函数签名（默认 `@deepseek-ai/dsh-atomic-write` 的 `withFileLock`）。 */
export type LockLike = <T>(file: string, operation: () => Promise<T>) => Promise<T>

interface StoreDeps {
  fs?: PolicyFsLike
  lock?: LockLike
  logger: { warn(message: string): void }
}

/** 策略文件存取。读侧不加锁（rename 提交原子，读者只见完整版本）；写侧把「读 → 校验 → 写」
 * 整体放进文件锁，进程内再叠一条按路径的 promise 队列。 */
export class PolicyStore {
  private readonly fs: PolicyFsLike
  private readonly lock: LockLike
  private readonly logger: { warn(message: string): void }
  /** 上一次已上报的全局警告指纹（`revision + warning`）。 */
  private reportedGlobalWarning = ''
  /** 按路径串行化的队列尾。 */
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(deps: StoreDeps) {
    this.fs = deps.fs ?? nodePolicyFs
    this.lock = deps.lock ?? ((file, operation) => withFileLock(file, operation))
    this.logger = deps.logger
  }

  async loadGlobal(): Promise<LoadResult> {
    const path = globalPolicyPath()
    const text = await this.readText(path)
    if (text === null) return { policy: EMPTY_POLICY, revision: null, exists: false }
    const revision = sha256Hex(text)
    const { policy, warning } = parseGlobalPolicy(text)
    if (warning !== undefined) this.reportGlobalWarning(path, revision, warning)
    return { policy, revision, exists: true, ...(warning === undefined ? {} : { warning }) }
  }

  /**
   * 把全局文件的解析警告**就地**记一条日志，按 `revision + warning` 去重：内容不变只记一次。
   * 不在调用方分别记——「用户从不打开面板」时坏策略会一行日志都没有。
   */
  private reportGlobalWarning(path: string, revision: string, warning: string): void {
    const stamp = `${revision}\n${warning}`
    if (stamp === this.reportedGlobalWarning) return
    this.reportedGlobalWarning = stamp
    this.logger.warn(`dsh-skill-scope: 全局策略文件（${path}）：${warning}`)
  }

  async saveGlobal(policy: LayerPolicy, expected: string | null | undefined): Promise<SaveOutcome> {
    const path = globalPolicyPath()
    return await this.write(path, expected, () => serializeGlobalPolicy(policy))
  }

  /**
   * 只改全局层的**展示开关**，两份名单保持磁盘现值。不复用 `saveGlobal`：工作区面板拿不到
   * 全局文件的 revision，回写旧名单会覆盖别人刚做的改动，所以在锁内「读—改—写」。
   * 无 revision 守卫是**有意**的：调用方没有期望值，并发写仍由文件锁串行化。
   */
  async setGlobalShowOfficialSkills(next: boolean): Promise<SaveOutcome> {
    const path = globalPolicyPath()
    return await this.write(
      path,
      null,
      (currentText) => {
        const current = currentText === null ? EMPTY_POLICY : parseGlobalPolicy(currentText).policy
        return serializeGlobalPolicy({ ...current, showOfficialSkills: next })
      },
      // 跳过 revision 守卫：这是「只改一个键」的局部更新，不要求调用方持有版本。
      false,
    )
  }

  async loadWorkspace(cwd: string): Promise<WorkspaceLoadResult> {
    const path = workspacePolicyPath(cwd)
    const text = await this.readText(path)
    if (text === null) return { policy: EMPTY_WORKSPACE_POLICY, revision: null, exists: false, path }
    const { policy, warning } = parseWorkspacePolicy(text)
    return { policy, revision: sha256Hex(text), exists: true, path, ...(warning === undefined ? {} : { warning }) }
  }

  /**
   * 保存工作区策略。写盘要按全局状态剔除同向条目，所以**必须**拿到全局策略，且在锁**内部**
   * 读取：进锁前读的话全局可能在两者之间变化，静默改变用户配置。全局读侧无锁。
   */
  async saveWorkspace(
    cwd: string,
    policy: WorkspacePolicy,
    expected: string | null | undefined,
  ): Promise<SaveOutcome> {
    const path = workspacePolicyPath(cwd)
    return await this.write(path, expected, async (current) => {
      const globalText = await this.readTransactionText(globalPolicyPath())
      const global = parseGlobalPolicy(globalText ?? undefined).policy
      return serializeWorkspacePolicy(policy, current ?? undefined, global)
    })
  }

  /** 读全文；文件不存在返回 `null`。读侧无锁，见类注释。 */
  private async readText(path: string): Promise<string | null> {
    if (!(await this.fs.fileExists(path))) return null
    try {
      return await this.fs.readFile(path)
    } catch (error) {
      this.logger.warn(`dsh-skill-scope: 读取策略文件失败（按不存在处理）：${path}：${String(error)}`)
      return null
    }
  }

  /** 写事务只能把 ENOENT 当作不存在；探测失败不能成为覆盖旧文件的依据。 */
  private async readTransactionText(path: string): Promise<string | null> {
    try {
      return await this.fs.readFile(path)
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }

  /** 一次写事务：入队列 → 文件锁 → 读现状 → revision 守卫 → 序列化 → 原子写；`serialize` 拿到锁内旧全文。 */
  private async write(
    path: string,
    expected: string | null | undefined,
    serialize: (currentText: string | null) => string | Promise<string>,
    guard = true,
  ): Promise<SaveOutcome> {
    const previous = this.queues.get(path) ?? Promise.resolve()
    // 队列尾只用来串行化，不传递结果：下一个写入者无条件接在上一个之后，成败各自返回。
    const next = previous.then(() => this.writeLocked(path, expected, serialize, guard))
    this.queues.set(
      path,
      next.catch(() => {}),
    )
    return await next
  }

  private async writeLocked(
    path: string,
    expected: string | null | undefined,
    serialize: (currentText: string | null) => string | Promise<string>,
    guard: boolean,
  ): Promise<SaveOutcome> {
    try {
      // 先确保父目录存在：`withFileLock` 加 `wx` 建锁文件但**不建父目录**，而
      // `writeFileAtomic` 的 mkdir 在拿锁之后，所以首次写全局策略时锁会先报 ENOENT。
      await ensureParentDir(path)
      // **传策略文件路径**：`withFileLock` 自己拼 `${filename}.lock`，传已带 `.lock` 的路径
      // 会得到 `*.lock.lock`，锁就不落在预期位置。
      return await this.lock(path, async (): Promise<SaveOutcome> => {
        const current = await this.readTransactionText(path)
        const currentRevision = current === null ? null : sha256Hex(current)

        // revision 守卫：`expected == null` 只允许创建新文件，非空 expected 必须与现状一致，
        // 否则说明别人改过。`guard === false` 只用于锁内单键局部更新（不覆盖名单，无需版本依据）。
        if (guard) {
          if (expected === null || expected === undefined) {
            if (currentRevision !== null) {
              return {
                ok: false,
                code: 'stale-revision',
                message: '策略文件已存在，但本次保存没有携带 revision；请重新加载后再保存',
              }
            }
          } else if (currentRevision !== expected) {
            return {
              ok: false,
              code: 'stale-revision',
              message: `策略文件已被其他写者修改（期望 revision ${expected}，当前 ${currentRevision ?? '不存在'}）；请重新加载后再保存`,
            }
          }
        }

        const text = await serialize(current)
        await this.fs.writeFile(path, text)
        return { ok: true, revision: sha256Hex(text) }
      })
    } catch (error) {
      // 不改动原文件：`writeFileAtomic` 自身承诺原子替换，抛错时目标保持旧内容。
      return { ok: false, code: 'write-failed', message: `写入策略文件失败：${path}：${String(error)}` }
    }
  }
}
