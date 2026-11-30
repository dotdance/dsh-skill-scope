/**
 * 面板与宿主之间的唯一传输面。
 *
 * URL 一律是 `'/' + route`：面板可能渲染在任意路由下（`/workspace/xxx`…），相对路径会
 * 拼到当前路由上。子路径部署下打不到路由时超时中止并抛 `ApiError('network')`，面板显示
 * 可重试的错误态，不静默挂起。
 */

import { API_PATH } from '../shared/routes.ts'
import { asRecord } from '../shared/unknown.ts'

/** 与宿主 `ErrorCode` 对齐的前端错误码；`network` 由前端自己产生（网络/中止/非 JSON）。 */
export type ApiErrorCode = 'bad-request' | 'stale-revision' | 'unknown-session' | 'internal' | 'network'

/** 传输层失败。`code` 承重：面板靠它区分「刷新重载」与「输入非法」。 */
export class ApiError extends Error {
  override readonly name = 'ApiError'
  readonly code: ApiErrorCode

  constructor(code: ApiErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** 路径段的唯一来源（`shared/routes.ts`），`post` 会补前导斜杠。 */
export const ROUTES = API_PATH

/** 默认超时：面板是交互入口，10 秒足够，但不能没有兜底。 */
const DEFAULT_TIMEOUT_MS = 10000

function errorCodeOf(error: unknown): ApiErrorCode {
  const record = asRecord(error)
  const code = record?.['code']
  if (code === 'bad-request' || code === 'stale-revision' || code === 'unknown-session' || code === 'internal') {
    return code
  }
  return 'internal'
}

function errorMessageOf(error: unknown): string {
  const record = asRecord(error)
  const message = record?.['message']
  return typeof message === 'string' && message !== '' ? message : '请求失败'
}

/** POST 一个 JSON 请求体并解包 `{ ok: true, value }`；失败路径全部折成 `ApiError`，面板只认 `ApiError.code`。 */
export async function post<T>(route: string, body: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController()
  // 只在 finally 里清：活动 handle 会让进程无法退出。
  const timer = setTimeout(() => {
    controller.abort()
  }, timeoutMs)

  try {
    let response: Response
    try {
      response = await fetch(`/${route}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      // 网络失败、中止（含超时）、DNS/连接错误都在这里。
      throw new ApiError('network', describeNetworkFailure(error, timeoutMs))
    }

    // 先读 body 再看状态码：`register.ts` 有意让 HTTP 保持 200，错误码在信封里。
    // 按状态码短路会丢掉 `stale-revision` 这个前端唯一的「请刷新」信号。
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      throw new ApiError('network', `响应不是合法 JSON：${String(error)}`)
    }

    const record = asRecord(payload)
    if (record === null || typeof record['ok'] !== 'boolean') {
      throw new ApiError('network', '响应信封形状非法')
    }
    if (record['ok'] === false) {
      throw new ApiError(errorCodeOf(record['error']), errorMessageOf(record['error']))
    }
    return record['value'] as T
  } finally {
    clearTimeout(timer)
  }
}

function describeNetworkFailure(error: unknown, timeoutMs: number): string {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return `请求超时（${timeoutMs}ms）或已被取消`
  }
  // jsdom 等运行时的中止异常不是 DOMException，只能按名字判断。
  const name = asRecord(error)?.['name']
  if (name === 'AbortError') return `请求超时（${timeoutMs}ms）或已被取消`
  return `网络请求失败：${String(error)}`
}
