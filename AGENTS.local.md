# dsh-skill-scope 本地规则

**Q1 遮蔽不许有窗口**：任意时刻（含交接那一瞬），被隐藏 server 的每个可收窄工具（`names(scope).restrictable` 里的继承面；agent own 层已加载的 on-demand 工具宿主豁免 `restrict`，不在覆盖范围）都必须被至少一层 `restrict` deny 覆盖，被隐藏 skill 必须有生效 shadow。做法固定走 `seal.ts` 的 `swap`：先装新后放旧、装失败不动旧句柄、空状态返回 `{ key, release: null }` 而非 `null`、同 key 不重装、shadow 不撕了重贴、deny 只随策略解除变小（保留名 run_code 除外，宿主不校验其余 deny 名）。

**Q2 新建会话不许变慢**：`agent/created` 必须 `await` 落地，宿主 `skills.snapshot`（全盘扫描）次数硬预算 = create ≤ 4、稳态轮 ≤ 2；多一次就得在同一提交给实测对比并改这两行。

**口径唯一**：名字解析只用 `serverNameOf`，名册只用 `rosterOf`；`hiddenNames`（面板求交）与 `deniedNames`（执行层不求交）不许合并；清单 `complete !== true` 不改状态、只重读一次。

**改完必须验证**：`pnpm check` 绿；凡动上面任一条，跑覆盖集探针——每层 deny 存成 Set，每个事件后断言 `隐藏 server 的可收窄工具 ⊆ ∪layers` 且 `restrict` 先于 `release`（探针跑完删，数字进提交说明）。

**这些是故障不是偶发**：worker `SIGABRT`/堆耗尽 = 自激重装；静默挂死 = `inFlight` 没共享；`exit 1` 零条 `×` = 只报 UnhandledError；`hooks.spec` 变分钟级 = 重复落地。

背景与不变量正文见 [design.md](docs/design.md) §5.2/§5.3/§9。
