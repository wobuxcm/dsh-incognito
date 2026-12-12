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
/incognito off              退出无痕；阅后即焚开着就立刻焚毁
/incognito status           当前状态、三个开关、日志路径
/incognito default          查看默认组合
/incognito default inject=on write=off burn=on
/incognito burn             标记为待焚毁（下次释放时删）
/incognito burn now         立刻焚毁（先归档停写，再删文件）
/incognito logs             最近的焚毁审计
```

取值接受 `on|off|true|false|1|0|开|关|启用|关闭`，键接受 `inject|write|burn|记忆|带入|写入|焚`。
子命令支持中文别名：`/incognito 开`、`/incognito 状态`、`/incognito 焚`、`/incognito 默认`、`/incognito 日志`。

默认组合存在 `$DSH_HOME/incognito.config.json`，焚毁审计写在 `$DSH_HOME/dsh-incognito/burn.log`。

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
`@agentmemory/agentmemory/dist/integrations/dsh.mjs` 在四处无条件上报，需要各加一条守卫：

| 守卫 | 位置 | 作用 |
| --- | --- | --- |
| `helper` | `post()` 之前 | 读 `globalThis.__DSH_INCOGNITO__` |
| `observe` | `observe()` 开头 | spool 落盘之前就返回 |
| `session-start` | `sessionState()` | 不向 daemon 注册会话 |
| `session-end` | `finish()` | 不上报会话结束 |
| `pre-step` | `agent/pre-step` | 记忆带入关时不取 `/context` |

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

当前结果：27 项全过。覆盖默认组合读写、每个开关的开/关两侧真实拦截效果（含 `mcp__agentmemory__*` 真实前缀命名）、
焚毁只删本会话（同目录下别的会话毫发无损）、路径/非法 ID 拒绝删除、`archiveSession` 重入去重、两条释放路径
（`session/disposed` 与 `workspace/session-archived`）、以及记忆写入关闭时
`/context` 仍能注入（证明两个开关真的解耦）。

## 边界

- 焚毁只删**本会话目录**与它的投影缓存（`storages/session_projcache/sessions/<id>.json`）。
  `cache/attachments` 是内容寻址、跨会话共享的，动它会连坐别人的记录，所以不碰；若启用了 `dsh-session-query-sqlite` 全文读模型，其 SQLite 索引行需待索引刷新后自然失效。
- 焚毁不追回已经写进 `127.0.0.1:3111` 的记忆——那是上一个开关管的事。另注意：新建会话瞬间 `session/created` 可能在用户输入 `/incognito` 前已发送 `/session/start`，开启无痕后所有后续观察记录、工具调用与 `/session/end` 均会被阻断。
- 只影响被登记的那一个会话；普通会话的行 `incognito` 不存在，任何路径都不会碰它。
- 记忆写入的拦截依赖 `dsh.mjs` 的补丁。补丁没打时，`/incognito` 仍能挡住工具调用，
  但拦不住 `agentmemory-hooks` 的自动上报——`/incognito status` 会提示这一点。
