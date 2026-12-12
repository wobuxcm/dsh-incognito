# dsh-incognito · 无痕模式

给 DeepSeek Harness 加一个**按会话生效**的无痕开关，三个开关各自独立：

| 开关 | 生效行为 |
| --- | --- |
| `injectMemory` 记忆带入 | **关闭时**：不把 `AgentMemory` 的历史注入本次会话，并禁止模型调用 `memory_recall` / `memory_smart_search` / `memory_lesson_recall` / `memory_sessions`（含 `mcp__<server>__` 前缀） |
| `writeMemory` 记忆写入 | **关闭时**：阻止 `agentmemory-hooks` 把开启后的提示、回复、工具调用、审批、压缩、会话结束上报到 `http://127.0.0.1:3111`，并禁止模型调用 `memory_save` / `memory_lesson_save` / `memory_consolidate` / `memory_reflect` |
| `burnAfterRead` 阅后即焚 | **开启时**：会话释放或显式退出无痕时，抹掉**这个会话自己**在磁盘上的记录 |

三个开关互不耦合，任意组合都成立。默认组合是 `关 / 关 / 开`。

## 命令

```
/incognito                  交互选择本次会话的三个开关
/incognito on               按默认组合开启（可带参数：on inject=on burn=off）
/incognito off              退出无痕；阅后即焚开着时会拦截并要求确认（保留记录请用 off burn=off）
/incognito off confirm      确认退出无痕并永久删除整场会话目录（含开启无痕前的全部历史）
/incognito status           当前状态、三个开关、日志路径（可带 json 输出结构化对象与告警）
/incognito default          查看默认组合
/incognito default inject=on write=off burn=on auto=off   修改默认组合及新会话自动开启
/incognito burn             标记为待焚毁（下次释放或退出时删）
/incognito burn now         立刻焚毁（先归档停写，再删文件）
/incognito logs             最近的焚毁审计
```

取值接受 `on|off|true|false|1|0|开|关|启用|关闭`，键接受 `inject|write|burn|记忆|带入|写入|焚`。
子命令支持中文别名：`/incognito 开`、`/incognito 状态`、`/incognito 焚`、`/incognito 默认`、`/incognito 日志`、`/incognito 关 确认`。

默认组合存在 `$DSH_HOME/incognito.config.json`，活跃会话、待焚毁队列与待重试 spool 清理持久化在 `$DSH_HOME/dsh-incognito/sessions.json`（`sessions` 节仅保存开关与时间戳，不保存工作目录或日志路径；`pendingBurns` 仅在待焚毁期间暂存目录并在重试前重新校验路径安全；`burn=off` 会话跨释放与归档均保留，防止取消归档后失守，仅在显式 `/incognito off` 时清除；`burn=on` 会话在进程退出或下次重启恢复时自动回收），焚毁审计写在 `$DSH_HOME/dsh-incognito/burn.log`（路径已脱敏）。若 `sessions.json` 损坏，会自动备份并在 `/incognito status` 与顶栏按钮显著告警。

## 装法

包已经拷进 profile 并登记为 bundle，重启 DSH 进程后行 `incognito` 会自动出现在插件面板里（带图标、标题、说明和详情页）。

手工重挂或卸载：

```bash
node scripts/mount-profile.mjs            # 挂载（幂等）
node scripts/mount-profile.mjs --status   # 看状态
node scripts/mount-profile.mjs --unmount  # 撤回
```

`pnpm install` 在这台机器上暂时用不了：profile 的 `node_modules` 记录的 store 是
`D:\deepseek-harness\pnpm-store\v11`（已不存在），现在的 pnpm 想用
`D:\dev-tools\pnpm-store\v11`，两边对不上。所以 `mount-profile.mjs` 直接做等价的事
——拷目录、写依赖、加 bundle 列表，不经过包管理器。

## 记忆拦截为什么要打补丁

`writeMemory` 必须在**上报前**就拦住，否则数据已经出进程。集成脚本
`@agentmemory/agentmemory/dist/integrations/dsh.mjs` 共需写入 8 处补丁（2 处共享状态与握手 + 6 处上报/注入/新会话/spool 守卫）：

| 守卫 | 位置 | 作用 |
| --- | --- | --- |
| `helper` | `post()` 之前 | 读 `globalThis.__DSH_INCOGNITO__`（同时感知 `burned` 集合，确保焚毁后迟到事件全部拦截） |
| `handshake` | `post()` 之前（`helper` 之后） | 写入运行时握手 `globalThis.__DSH_INCOGNITO_HOOK__`，支持旧版补丁增量升级 |
| `observe` | `observe()` 开头 | spool 落盘之前就返回，并向握手登记 `observe` |
| `session-start` | `sessionState()` | 不向 daemon 注册会话，并向握手登记 `session-start` |
| `session-created` | `ctx.on("session/created")` | 仅在真正新建会话时调用 `maybeAutoEnable()`，绝不在续接旧会话的 `session/event` 中误标焚毁 |
| `session-end` | `finish()` | 不上报会话结束，并向握手登记 `session-end` |
| `pre-step` | `agent/pre-step` | 记忆带入关时不取 `/context`，并向握手登记 `pre-step` |
| `spool-drain` | `drain()` | 后台回放 spool 时拦截已关闭写入或已焚毁会话的待发项 |

```bash
node scripts/patch-agentmemory.mjs --check   # 只体检
node scripts/patch-agentmemory.mjs           # 备份 dsh.mjs → dsh.mjs.bak 后打补丁
node scripts/patch-agentmemory.mjs --restore # 还原
```

补丁按标记串幂等：已打过就跳过，锚点找不到就整份不写并退出码 3。升级
`@agentmemory/agentmemory` 会覆盖 `dsh.mjs`，重跑一次即可；`.bak` 只在不存在时创建，
所以原件永远留着。

## 自测

```bash
node scripts/selftest.mjs
AGENTMEMORY_HOOK=<path to dsh.mjs> node scripts/selftest.mjs   # 连拦截一起测
```

当前结果：默认模式（Phase A）与带 `AGENTMEMORY_HOOK` 的全量模式（Phase A + Phase B）全部通过。覆盖默认组合与 `autoEnableNewSessions` 读写、每个开关的开/关两侧真实拦截效果（含 `mcp__<server>__*` 及含下划线服务器名、未知 `memory_*` 失败即关闭、shell/网络直连 3111 尽力拦截、子代理父会话继承）、
焚毁只删本会话（同目录下别的会话毫发无损）、路径/非法 ID/末尾带点/保留名拒绝删除、多进程 `sessions.json` 加锁合并与进程归属隔离、`pendingBurns` 完整重试清理（含附件与 spool）与改 `burn=off` 取消重试、多帧 `.zstd` 与嵌套附件引用计数清理、`archiveSession` 重入去重、以及 Phase B 8 处守卫（含 `burned` 焚毁后迟到事件拦截与 `spool-drain` 阻断）。

## 边界

- 焚毁会删除**本会话目录**（含开启无痕前的该会话历史；开启 `burn=on` 时会明确提醒，命令行执行 `/incognito off` 时会要求 `/incognito off confirm` 确认，如需保留记录请用 `/incognito off burn=off`）、投影缓存（`storages/session_projcache/sessions/<id>.json`）、未加锁 spool 中该会话的未发送记录（遇 `.lock` 时记入待重试队列并由 `spool-drain` 守卫阻断上报），并支持解压多帧 `.zstd` 与 `.gz` 日志、递归扫描 `cache/attachments`（含 `request-images/<prefix>/<hash>`）按引用计数清理孤立附件；遇损坏压缩日志、未知压缩格式或扫描超时仍保守跳过不误删，并在回复中明确说明残留项。若宿主暴露 `sessionQuery`/`sessionSearch`/`sessionIndex` 删除接口会同步调用，否则不直接触碰 SQLite 文件。
- 焚毁不追回已经写进 `127.0.0.1:3111` 的记忆——那是 `writeMemory` 管的事。如需从新会话创建瞬间就阻断 `/session/start`，可执行 `/incognito default auto=on` 开启 `autoEnableNewSessions`（仅对真正的新建会话生效，自动拒绝已有磁盘记录或旧 `createdAt` 的续接会话）；子代理若带有父会话字段（`parentSessionId`/`rootSessionId` 等）会自动继承父会话的无痕开关；开启无痕或焚毁时也会清理 spool 中尚未发出的本会话待发项。
- 多进程共用同一 `DSH_HOME`（如桌面端与 CLI 同时运行）时，`sessions.json` 写入前会加锁并先读盘合并，每条记录绑定所属进程 `ownerPid`/`ownerBootId`；启动回收仅清理已退出进程残留的 `burn=on` 会话，不会干扰存活进程中的活跃会话，插件重载/禁用也不会误删活跃会话。
- Shell / 网络类工具在 `tools/pre-execute` 中会按关键字尽力拦截对 `127.0.0.1:3111`/`localhost:3111` 与 `agentmemory` CLI 的直连（属于尽力层，彻底防绕过需在守护进程侧加会话级鉴权）。
- 只影响被登记的那一个会话（及其继承的子会话）；普通会话的行 `incognito` 不存在，任何路径都不会碰它。
- 记忆写入的拦截依赖 `dsh.mjs` 的 8 处补丁（含 `handshake` 运行时握手、`session-created`、`spool-drain` 及焚毁后迟到事件拦截）。补丁没打或未重启 DSH 时，`/incognito` 仍能挡住工具调用，但拦不住 `agentmemory-hooks` 的自动上报——`/incognito status` 会明确提示。
