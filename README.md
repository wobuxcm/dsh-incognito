# dsh-incognito · 无痕模式

> Per-session incognito mode plugin for **DeepSeek Harness (DSH)** — independent memory in/out switches, header UI (including new blank sessions), universal visibility isolation, and live burn-after-read.

给 **DeepSeek Harness (DSH)** 提供**按会话独立生效**的无痕模式：既可以从界面右上角一键开启，也可以通过 `/incognito` 命令精细控制，并可选联动 `@agentmemory/agentmemory` 阻断共享记忆注入与上报。

![dsh-incognito preview](docs/preview.svg)

---

## 核心特性

### 1. 三个独立按会话开关（默认：`关 / 关 / 开`）

| 开关 | 关闭 / 开启行为 |
| --- | --- |
| **`injectMemory` 带入历史记忆** | **关闭时**：不注入 `AgentMemory` 历史记忆，并拦截 `memory_recall` / `memory_smart_search` / `memory_lesson_recall` / `memory_sessions` 及未知 `memory_*` 工具（兼容 `mcp__<server>__` 前缀） |
| **`writeMemory` 写入共享记忆** | **关闭时**：阻断 `agentmemory-hooks` 向记忆守护进程（默认 `127.0.0.1:3111`，自动识别 `AGENTMEMORY_URL` / `AGENTMEMORY_PORT`）上报会话开始、提示、回复、工具调用、审批、压缩与结束事件，拦截 `memory_save` / `memory_lesson_save` / `memory_consolidate` / `memory_reflect` 工具，并尽力拦截通过 `run_code` / `terminal_*` / Shell / HTTP 工具直连记忆服务或 CLI |
| **`burnAfterRead` 阅后即焚** | **开启时**：会话关闭/释放、归档或确认退出无痕时，立即彻底删除**本会话**的全部本地记录、索引、缓存与孤立附件（含 `$DSH_HOME/attachments/v1/` 持久化附件及开启无痕前同一会话的历史），绝不触碰其他会话 |

三个开关完全解耦，可任意组合；**子代理（subagent）会话会自动继承父会话的无痕开关，且父会话触发阅后即焚时会级联焚毁其子代理会话**。

### 2. 顶栏右上角无痕按钮与静默 HTTP API

- **活跃会话 + 新建空白会话双插槽无缝衔接**：无论是在已有会话中，还是在新建空白会话的 Hero 欢迎页，右上角都直接显示无痕图标按钮；在空白页点开无痕不会跳转页面、也不会往对话日志里写入任何 `/incognito` 命令记录。
- **静默宿主接口（鉴权 + Owner 校验）**：通过宿主注册的 `/dsh-incognito/api/{status,enable,disable,default}` 接口实现静默读写（当宿主连接层提供 `connection.admit` 时强制校验请求鉴权与 `owner` 身份，并叠加回环/受信 Host、同源校验、严格 `Sec-Fetch-Site` 限制与 `X-DSH-Incognito: 1` 自定义请求头），并在不可用时自动降级到斜杠命令。
- **快捷配置与 Hook 告警**：弹层内支持随时调整本会话 3 个开关并点击「更新本会话开关」热生效，支持「新会话默认自动开启无痕」、「保存为默认组合」与「刷新宿主状态」，支持中英双语界面；当关闭写入记忆但 `AgentMemory` 钩子补丁未打或未重启生效时，顶栏与弹层会给出高对比度告警提示（未安装 AgentMemory 时不误报）；退出阅后即焚会话前需核实宿主状态并**二次点击确认**防误删。

### 3. 进行中无痕会话通用可见性隔离

- 开启无痕后，仅在 DSH 侧边栏会话列表与当前会话自身视图中可见，且支持跨进程状态双向同步；
- 对 `sessionQuery`（含侧边栏全文搜索、SQLite FTS5、`dsh-context` 上下文洞察、会话引用/导出等插件）全面过滤进行中与已焚毁的无痕会话，开启无痕时立即清理既有 FTS5 索引与 `dsh-context` 概览缓存；
- 接入 DSH 官方 `sessionLogDeepSeek.registerExclusion` 排除机制，阻止无痕及已焚毁会话进入 DeepSeek 会话日志归集；
- 阻断 `sessionProjectionCache` 缓存落盘与 `sessionTitle` 自动标题生成（防止首条敏感提示词泄露到标题或触发额外 LLM 命名请求，保留手动重命名）。

### 4. 8 步即时焚毁管线（无需重启生效）

触发焚毁后按序执行完整清理，无需重启 DSH（对尚未落盘的空白会话同样完整清理内存、索引、缓存与状态，并级联焚毁 `burn=on` 子代理会话）：
1. 标记 `burned` 集合（立即阻断任何迟到事件与缓存写入）
2. 停止运行中活动
3. 释放内存 `AgentLoop` / `Agent` / `Session` 并关闭 JSONL 写句柄释放文件锁
4. 通过 `storageDomain` 官方表接口清除 `session_projcache`
5. 从 `workspaceRegistry` 的常规/置顶/归档列表中彻底移出
6. 清理 `sessionQuery` 内存缓存与 SQLite FTS5 全文检索索引
7. 递归扫描并按引用计数清理孤立附件（覆盖 `$DSH_HOME/attachments/v1/` 持久化对象与文件别名目录及 `$DSH_HOME/cache/attachments`，自动处理只读文件权限、多帧 `.zstd` / `.gz` 日志解压与超大明文流式扫描）、加锁清空待上报 spool（含 `.sent-*` / `.draining-*` 分片）、删除会话目录
8. 原子剔除 `dsh-context` 概览缓存对应项

若遇文件锁占用或异常崩溃退出，会自动记录到 `pendingBurns` 并在后台重试或下次启动 DSH 时自动补删。

---

## 快速安装

> 环境要求：Node.js `>= 22.15`（多帧 `.zstd` 日志解压与自测依赖内置 `zlib.zstdDecompressSync`），已安装 DeepSeek Harness (DSH)。

```bash
git clone https://github.com/wobuxcm/dsh-incognito.git
cd dsh-incognito

# 挂载到默认 DSH profile（自动读取 $DSH_HOME/profiles/${DSH_PROFILE:-desktop}）
npm run mount
# 或直接执行脚本：
node scripts/mount-profile.mjs
```

如需指定自定义 DSH 目录或 Profile，可通过环境变量覆盖：

```bash
# Linux / macOS
DSH_HOME=/path/to/dsh-home DSH_PROFILE=desktop npm run mount

# Windows PowerShell
$env:DSH_HOME = "C:\path\to\dsh-home"
npm run mount
```

挂载脚本仅复制 `package.json` `files` 白名单内的包文件（自动跳过未跟踪文件与 `.bak`/`.tmp` 临时文件），并原子写入目标 profile 的 `package.json`。挂载完成后**完全重启 DSH 进程**，即可在插件面板和对话右上角看到无痕模式按钮。

常用维护命令：

```bash
npm run mount:force   # 或 node scripts/mount-profile.mjs --force    修改源码后重新同步到 profile
npm run mount:status  # 或 node scripts/mount-profile.mjs --status   查看当前挂载状态
npm run unmount       # 或 node scripts/mount-profile.mjs --unmount  从 profile 完整卸载并备份原目录
node scripts/mount-profile.mjs --help                                查看完整参数与环境变量说明
```

---

## 使用方式

### 方式一：右上角图形界面
1. 点击对话右上角的无痕图标打开设置弹层。
2. 按需切换「带入历史记忆」「写入共享记忆」「阅后即焚」，点击**「开启无痕」**（已开启后按钮变为**「更新本会话开关」**，可中途热更新本会话配置）。
3. 如希望以后每次新建会话自动进入无痕，打开**「新会话默认自动开启无痕」**开关即可。
4. 点击**「退出无痕」**退出；若本会话开启了阅后即焚，需二次点击「确认退出并删除」（如需保留记录退出，可先关闭「阅后即焚」再点「退出无痕」）。

### 方式二：斜杠命令

```text
/incognito                                           交互选择本次会话的三个开关
/incognito on                                        按默认组合开启（可覆写：on inject=on burn=off）
/incognito off                                       退出无痕（burn=on 时会拦截并要求二次确认）
/incognito off confirm                               确认退出无痕并永久删除整场会话本地记录
/incognito off burn=off                              退出无痕但保留本地会话记录
/incognito status [json]                             查看当前状态、三个开关、补丁握手与告警
/incognito default                                   查看默认组合
/incognito default inject=off write=off burn=on auto=off   修改默认组合与新会话自动开启
/incognito burn                                      标记当前会话为待焚毁（关闭/归档时删）
/incognito burn now                                  立刻焚毁当前会话
/incognito logs                                      查看最近脱敏焚毁审计日志
```

- 参数值支持：`on|off|true|false|1|0|开|关|启用|关闭`
- 参数键支持：`inject|write|burn|auto|记忆|带入|写入|焚|自动`
- 子命令支持中文别名：`/incognito 开`、`/incognito 关 确认`、`/incognito 状态`、`/incognito 默认`、`/incognito 焚`、`/incognito 日志`

---

## 可选：AgentMemory 外部 Hook 守卫补丁

如果你安装了 `@agentmemory/agentmemory` 的 DSH 集成（`dsh.mjs`），仅靠插件本体可以拦截模型调用 `memory_*` 工具，但无法拦截 `dsh.mjs` 监听会话事件后主动上报给记忆守护进程。

为此本仓库提供幂等补丁脚本，在 `dsh.mjs` 中注入 **10 处守卫**（并自动保留原件备份 `dsh.mjs.bak`）：

| 守卫 | 作用 |
| --- | --- |
| `helper` | 读取共享状态 `globalThis.__DSH_INCOGNITO__`（同时感知 `burned` 集合，阻断焚毁后迟到事件） |
| `handshake` | 暴露 v2 运行时握手 `globalThis.__DSH_INCOGNITO_HOOK__`（加载时即导出静态 `guards` 集合），供 `/incognito status` 与前端告警校验补丁是否真正加载生效 |
| `observe` | `writeMemory=off` 时在 spool 落盘前直接返回，零上报 |
| `session-start`（惰性启动） | 延迟 `/session/start` 至首条非无痕观察/步进，彻底避免空白新会话在点无痕前就在共享记忆留下空会话 |
| `session-created` | 仅在真正新建会话时触发 `maybeAutoEnable()`，绝不误标续接的旧会话 |
| `session-end` | 未启动过或 `writeMemory=off` 的会话关闭时不上报 `/session/end` |
| `pre-step` | `injectMemory=off` 时跳过 `/context` 注入；中途打开后下一轮自动补注一次 |
| `spool-drain` | 后台回放 spool 队列时丢弃已关闭写入或已焚毁会话的残留待发项 |
| `session-archived` | 监听 `workspace/session-archived`：普通会话归档时自动结单，无痕/已焚毁会话严格拦截 |
| 增量升级支持 | 兼容从旧版补丁幂等升级，锚点不匹配时拒绝写入并以退出码 3 报错 |

使用方法：

```bash
npm run patch:check                                          # 或 node scripts/patch-agentmemory.mjs --check
npm run patch:agentmemory                                    # 或 node scripts/patch-agentmemory.mjs
node scripts/patch-agentmemory.mjs --file /path/to/dsh.mjs   # 手动指定 dsh.mjs 路径
node scripts/patch-agentmemory.mjs --restore                 # 从 dsh.mjs.bak 完整还原
```

> 升级 `@agentmemory/agentmemory` 后会覆盖 `dsh.mjs`，重新执行一次 `npm run patch:agentmemory`（脚本会自动将旧版备份轮转归档为 `dsh.mjs.bak.prev-*` 并保存新版原件）并重启 DSH 即可。

---

## 自测与包校验

```bash
# 静态包结构与清单校验
npm run verify
# 或：node scripts/verify-package.mjs

# Phase A：宿主插件、HTTP API、双插槽前端、可见性隔离与即时焚毁自测
npm test
# 或：node scripts/selftest.mjs

# Phase A + Phase B：连同真实 AgentMemory dsh.mjs 钩子一起全量自测
AGENTMEMORY_HOOK=/path/to/agentmemory/dist/integrations/dsh.mjs npm test
```

---

## 数据存储与安全边界

### 配置文件位置（均位于 `$DSH_HOME` 下）
- `$DSH_HOME/incognito.config.json`：默认开关组合与 `autoEnableNewSessions` 的唯一真相源。
- `$DSH_HOME/dsh-incognito/sessions.json`：活跃无痕会话与待焚毁队列（加文件锁防多进程覆盖；`sessions` 节不保存 `cwd` 或日志路径；损坏时自动备份并在 UI 显著告警）。
- `$DSH_HOME/dsh-incognito/burn.log`：脱敏焚毁审计日志，仅记录时间戳、随机 `session=<id>`、清理项类别与状态码，**不含聊天内容、标题或敏感路径**（超过 1 MiB 时自动原子裁剪保留最新记录，亦可随时手动删除）。

### 明确边界
1. **工作区文件不会被回滚**：阅后即焚只删除该会话的对话目录、索引、缓存与孤立附件；你在对话中让 AI 创建或修改的本地项目文件会被保留。
2. **`AGENTS.md` 等规则文件照常读取**：「带入历史记忆」只管控 AgentMemory 记忆库，不屏蔽 DSH 原生加载的 `AGENTS.md` 静态规则文件；若规则文件中包含调用 `memory_*` 的指引，仍会被无痕工具守卫硬性拦截。
3. **不追回已上报的历史记忆**：焚毁本地会话不会删除先前已写入 AgentMemory 的记录；若希望新会话零上报，请确保 `writeMemory=off`（或开启「新会话默认自动开启无痕」）。
4. **云端模型 API 侧**：本插件仅负责本机数据（DSH 与 AgentMemory）的隔离与清理，发送至远程大模型 API 服务商的请求受对应服务商隐私条款约束。

---

## License

[MIT](./LICENSE) © 2026 wobuxcm
