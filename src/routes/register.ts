import type { RouteDeps, Envelope } from './handlers.ts'
import { handleGlobal, handleGlobalSave, handleWorkspace, handleWorkspaceSave } from './handlers.ts'
import type { PluginContextLike } from './session.ts'
import { API_PATH } from '../shared/routes.ts'

/** 宿主精确 Fetch 路由支持的 HTTP 方法（与 `dsh-client-connection` 的 `ConnectionFetchMethod` 同形）。 */
export type FetchRouteMethod = 'GET' | 'HEAD' | 'POST'

/** 宿主 `HostConnectionFetch.register` 的最小结构面（Fetch 形，`dsh-client-connection/src/rpc.ts`）。
 * `path` 必须是含 `/api` 前缀的完整 pathname：宿主用 `fetchRoutes.get(url.pathname)` 精确匹配
 * （`dsh-client-connection/lib/index.js`），少前缀永远匹配不上、静默 404。`methods` 用数组，disposer 异步。 */
export interface FetchRouteSpec {
  path: string
  methods: readonly FetchRouteMethod[]
  requestBody: 'buffered' | 'streaming'
  fetch(request: Request): Promise<Response>
}

export interface FetchRegisterFace {
  register(spec: FetchRouteSpec): () => void | Promise<void>
}

/** 四条路由的完整 pathname。补前导斜杠，因为宿主按完整 pathname 匹配。只有 POST，非 POST 由宿主落到 404。 */
export const ROUTES = {
  global: `/${API_PATH.global}`,
  globalSave: `/${API_PATH.globalSave}`,
  workspace: `/${API_PATH.workspace}`,
  workspaceSave: `/${API_PATH.workspaceSave}`,
} as const

/** 信封 → HTTP 响应。状态码一律 200，`ok:false` 只体现在信封里：客户端 `createWebConnectionRpc`
 * 在 `!response.ok` 时直接抛错并丢弃响应体（`dsh-client-connection` 客户端 bundle 压缩发行，
 * 按文案 grep、不引行号），400/409 会让 `stale-revision` 这个前端唯一能用来提示「请刷新重载」
 * 的信号丢失。`cache-control: no-store` 必须在这里真实设置，不能指望宿主代劳：响应是实时状态。 */
function toResponse(envelope: Envelope<unknown>): Response {
  return Response.json(envelope, { headers: { 'cache-control': 'no-store' } })
}

/** 处理函数 → Fetch 处理器的适配器：解析请求体（`buffered` 模式宿主已缓冲）、兜底 try/catch
 * （宿主对抛错的处理器只回 `500 handler failure: ...`，那个响应体不是我们的信封、前端无法解析），
 * 并统一加 `no-store`。 */
function wrap(handler: (body: unknown) => Promise<Envelope<unknown>>): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      // 空体合法：`/global` 与 `/workspace` 的 body 可选或自带默认。
      body = {}
    }
    try {
      return toResponse(await handler(body))
    } catch (error) {
      return toResponse({ ok: false, error: { code: 'internal', message: `路由处理失败：${String(error)}` } })
    }
  }
}

/** 注册四条精确路由，返回幂等的异步 disposer。每条只声明 `POST`：宿主按
 * `route.methods.has(request.method)` 匹配，不匹配就不进我们的 `fetch`、直接 404
 * （`dsh-client-connection/lib/index.js:505`），因此不需要 `method-not-allowed`。 */
export function registerRoutes(
  ctx: PluginContextLike,
  deps: RouteDeps,
  fetchRegister: FetchRegisterFace,
): () => Promise<void> {
  if (fetchRegister === undefined || fetchRegister === null) {
    // 未接入 connection（如以纯 host 方式启动）：路由是可选能力，不能让插件加载失败。
    ctx.logger.warn('dsh-skill-scope: 未提供 fetch 注册面，路由未注册')
    return async () => {}
  }

  const disposers: Array<{ path: string; dispose: () => void | Promise<void> }> = []
  const specs: Array<{ path: string; handler: (body: unknown, deps: RouteDeps) => Promise<Envelope<unknown>> }> = [
    { path: ROUTES.global, handler: handleGlobal },
    { path: ROUTES.globalSave, handler: handleGlobalSave },
    { path: ROUTES.workspace, handler: handleWorkspace },
    { path: ROUTES.workspaceSave, handler: handleWorkspaceSave },
  ]

  for (const { path, handler } of specs) {
    try {
      disposers.push({
        path,
        dispose: fetchRegister.register({
          path,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: wrap(async (body) => await handler(body, deps)),
        }),
      })
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: 注册路由失败（${path}）：${String(error)}`)
    }
  }

  let cleanup: Promise<void> | null = null
  return (): Promise<void> => {
    if (cleanup !== null) return cleanup
    cleanup = (async (): Promise<void> => {
      await Promise.all(
        disposers.map(async ({ path, dispose }) => {
          try {
            await dispose()
          } catch (error) {
            ctx.logger.warn(`dsh-skill-scope: 释放路由失败（${path}）：${String(error)}`)
          }
        }),
      )
    })()
    return cleanup
  }
}
