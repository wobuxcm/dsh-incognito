/**
 * dsh-incognito — browser client half.
 *
 * Registers a Claude-style incognito toggle button in BOTH:
 *   1. Active session header (`conversation.session.header.utilities`), and
 *   2. New/blank session header top-right corner (anchored via `conversation.hero.options`
 *      and portaled into the conversation root's top-right header area while `hideChrome`
 *      hides `conversation.session.header.utilities`).
 *
 * State reads and mutations talk to the host plugin's silent HTTP API
 * (`/dsh-incognito/api/*`) so querying or toggling on a blank new session never
 * appends `command/run` / `command/done` events to the transcript or kicks the
 * user off the new-session screen. Active sessions keep a `/incognito` command
 * fallback when the HTTP API is unavailable.
 */
window.__ModuleLoader__.load({
  id: 'dsh-incognito',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      if (typeof ReactDOM?.createPortal === 'function') createPortal = ReactDOM.createPortal
    } catch {
      /* fallback to inline positioning when react-dom is not exposed */
    }

    const FALLBACK_DEFAULTS = Object.freeze({
      injectMemory: false,
      writeMemory: false,
      burnAfterRead: true,
    })

    const I18N = {
      zh: {
        title: '无痕模式',
        dialogAria: '无痕模式设置',
        badgeOn: '本会话已开启',
        badgeOff: '未开启',
        btnActiveLabel: '无痕中',
        btnTitleIdle: '无痕模式',
        btnTitleActive: '无痕模式已开启（点击配置或退出）',
        btnTitleWarn: msg => `无痕模式告警：${msg}`,
        injectTitle: '带入历史记忆',
        injectDesc: '关闭时不注入旧记忆并拦截检索工具',
        writeTitle: '写入共享记忆',
        writeDesc: '关闭时不上报记忆守护进程并拦截写入工具',
        burnTitle: '阅后即焚',
        burnDesc: '开启时关闭/退出将永久删除整场会话（含开启前历史）',
        btnUpdate: '更新本会话开关',
        btnEnable: '开启无痕',
        btnConfirmDisable: '确认退出并删除',
        btnDisable: '退出无痕',
        autoEnableLabel: '新会话默认自动开启无痕',
        btnSaveDefault: '保存为默认组合',
        btnRefreshStatus: '刷新宿主状态',
        errNoHost: '无法连接到宿主插件，请确认已重启 DSH。',
        errCmdFailed: '命令执行失败',
        errNoCmd: '未找到 /incognito 命令，请确认已重启 DSH。',
        errExec: '执行出错',
        errEnableFailed: '开启失败',
        errDisableFailed: '退出失败',
        errSaveFailed: '保存失败',
        msgApplied: '已对本会话生效',
        msgExited: '已退出无痕模式',
        msgAlreadyOff: '当前会话已不在无痕模式。',
        msgConfirmBurnKnown:
          '宿主已开启阅后即焚：再次点击将退出无痕并永久删除整场会话本地记录（含开启无痕前的全部历史）。',
        msgConfirmBurnUnknown:
          '无法确认宿主阅后即焚状态（按会删除处理）：再次点击将退出无痕并确认删除。',
        msgSavedDefault: '已保存到本机默认配置（incognito.config.json）',
        msgAutoOn: '已开启：以后新建会话将自动进入无痕',
        msgAutoOff: '已关闭：新建会话需手动点击右上角开启无痕',
        msgSyncOn: burn => `已同步：无痕已开启（阅后即焚=${burn ? '开' : '关'}）`,
        msgSyncOff: '已同步：当前会话未开启无痕',
        msgSyncFailed: '未能同步宿主状态，请确认已重启 DSH',
        hookRestartWarn:
          '磁盘上的 AgentMemory 补丁已就位，但当前运行中的 DSH 进程尚未加载，请重启 DSH 使上报拦截生效。',
        hookUnpatchedWarn:
          'AgentMemory 上报拦截补丁尚未安装，关闭“写入共享记忆”时仍可能上报；请运行 scripts/patch-agentmemory.mjs 并重启 DSH。',
        hookPartialWarn:
          'AgentMemory 上报拦截补丁不完整，请重新运行 scripts/patch-agentmemory.mjs 并重启 DSH。',
        hookIncompleteWarn:
          '运行中的 AgentMemory 钩子守卫不完整，请运行 scripts/patch-agentmemory.mjs 并重启 DSH。',
      },
      en: {
        title: 'Incognito',
        dialogAria: 'Incognito settings',
        badgeOn: 'Active',
        badgeOff: 'Off',
        btnActiveLabel: 'Incognito',
        btnTitleIdle: 'Incognito mode',
        btnTitleActive: 'Incognito active (click to configure or exit)',
        btnTitleWarn: msg => `Incognito warning: ${msg}`,
        injectTitle: 'Recall memory',
        injectDesc: 'When off, skips memory injection and blocks recall tools',
        writeTitle: 'Save to memory',
        writeDesc: 'When off, skips reporting to memory daemon and blocks write tools',
        burnTitle: 'Burn after read',
        burnDesc: 'When on, closing/exiting permanently deletes this entire session (including prior history)',
        btnUpdate: 'Update switches',
        btnEnable: 'Enable incognito',
        btnConfirmDisable: 'Confirm exit & delete',
        btnDisable: 'Exit incognito',
        autoEnableLabel: 'Auto-enable for new sessions',
        btnSaveDefault: 'Save as default',
        btnRefreshStatus: 'Refresh status',
        errNoHost: 'Cannot reach host plugin. Please restart DSH.',
        errCmdFailed: 'Command failed',
        errNoCmd: '/incognito command not found. Please restart DSH.',
        errExec: 'Execution error',
        errEnableFailed: 'Failed to enable',
        errDisableFailed: 'Failed to exit',
        errSaveFailed: 'Failed to save',
        msgApplied: 'Applied to this session',
        msgExited: 'Exited incognito mode',
        msgAlreadyOff: 'This session is no longer in incognito mode.',
        msgConfirmBurnKnown:
          'Burn-after-read is active on host: click again to exit incognito and permanently delete all local records for this session (including prior history).',
        msgConfirmBurnUnknown:
          'Could not verify host burn-after-read status (assuming delete): click again to exit incognito and confirm deletion.',
        msgSavedDefault: 'Saved to local defaults (incognito.config.json)',
        msgAutoOn: 'Enabled: new sessions will start in incognito automatically',
        msgAutoOff: 'Disabled: enable incognito manually on new sessions',
        msgSyncOn: burn => `Synced: incognito active (burn-after-read=${burn ? 'on' : 'off'})`,
        msgSyncOff: 'Synced: incognito is off for this session',
        msgSyncFailed: 'Failed to sync host status. Please restart DSH.',
        hookRestartWarn:
          'AgentMemory hook patch is installed on disk but not loaded in this DSH process. Restart DSH to activate upload blocking.',
        hookUnpatchedWarn:
          'AgentMemory hook patch is missing; disabling memory writes may still report events. Run scripts/patch-agentmemory.mjs and restart DSH.',
        hookPartialWarn:
          'AgentMemory hook patch is incomplete. Re-run scripts/patch-agentmemory.mjs and restart DSH.',
        hookIncompleteWarn:
          'Live AgentMemory hook guards are incomplete. Run scripts/patch-agentmemory.mjs and restart DSH.',
      },
    }

    function detectLocale() {
      let raw = ''
      try {
        const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : ''
        if (typeof docLang === 'string' && docLang.trim()) {
          raw = docLang.trim()
        } else if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.trim()) {
          raw = navigator.language.trim()
        }
      } catch {
        /* ignore */
      }
      if (!raw) return 'zh'
      return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }

    function createTranslator(locale = detectLocale()) {
      const table = I18N[locale] || I18N.zh
      return (key, ...args) => {
        const entry = table[key] ?? I18N.zh[key]
        return typeof entry === 'function' ? entry(...args) : entry
      }
    }

    function computeHookWarning(hook, state, tr = createTranslator()) {
      if (!hook || typeof hook !== 'object') return null
      const active = Boolean(state?.active)
      const mode = state?.mode || null
      const autoEnable = Boolean(state?.autoEnable)
      const defaults = state?.defaults || hostDefaults
      const writeBlocked =
        (active && mode?.writeMemory === false) ||
        (autoEnable && defaults?.writeMemory === false)
      if (!writeBlocked) return null
      const live = Boolean(hook.live)
      const complete = Boolean(hook.complete)
      const disk = typeof hook.disk === 'string' ? hook.disk : ''
      if (disk === 'absent' && !live) return null
      if (disk === 'patched' && !live) {
        return { code: 'hook-restart-required', message: tr('hookRestartWarn') }
      }
      if (disk === 'unpatched' || disk === 'partial') {
        return {
          code: disk === 'partial' ? 'hook-partial' : 'hook-unpatched',
          message: tr(disk === 'partial' ? 'hookPartialWarn' : 'hookUnpatchedWarn'),
        }
      }
      if (live && !complete && disk !== 'patched') {
        return { code: 'hook-incomplete', message: tr('hookIncompleteWarn') }
      }
      return null
    }

    // In-memory mirror of the host's `incognito.config.json` (single source of truth).
    let hostDefaults = { ...FALLBACK_DEFAULTS }
    let hostAutoEnable = false

    // Bounded per-session UI state cache (cleared on plugin dispose).
    const MAX_CACHED_SESSIONS = 200
    const sessionUiState = new Map()
    function getSessionState(sessionId) {
      if (!sessionUiState.has(sessionId)) {
        return { active: false, mode: { ...hostDefaults }, dirty: false }
      }
      return sessionUiState.get(sessionId)
    }
    function setSessionState(sessionId, next) {
      if (!sessionId) return
      if (sessionUiState.has(sessionId)) {
        sessionUiState.delete(sessionId)
      } else if (sessionUiState.size >= MAX_CACHED_SESSIONS) {
        const oldest = sessionUiState.keys().next().value
        if (oldest !== undefined) sessionUiState.delete(oldest)
      }
      sessionUiState.set(sessionId, next)
    }

    function coerceModeObj(raw) {
      if (!raw || typeof raw !== 'object') return null
      if (
        typeof raw.injectMemory !== 'boolean' ||
        typeof raw.writeMemory !== 'boolean' ||
        typeof raw.burnAfterRead !== 'boolean'
      ) {
        return null
      }
      return {
        injectMemory: raw.injectMemory,
        writeMemory: raw.writeMemory,
        burnAfterRead: raw.burnAfterRead,
      }
    }

    function normalizeStatusData(data) {
      if (!data || typeof data !== 'object') return null
      return {
        active: typeof data.active === 'boolean' ? data.active : null,
        mode: coerceModeObj(data.mode),
        defaults: coerceModeObj(data.defaults),
        autoEnable: typeof data.autoEnable === 'boolean' ? data.autoEnable : null,
        hook: data.hook && typeof data.hook === 'object' ? data.hook : null,
        warning: data.warning && typeof data.warning === 'object' && typeof data.warning.message === 'string' ? data.warning : null,
      }
    }

    function parseStatusJson(text) {
      if (typeof text !== 'string' || !text) return null
      try {
        return normalizeStatusData(JSON.parse(text))
      } catch {
        return null
      }
    }

    function buildApiUrl(path) {
      if (typeof window === 'undefined' || typeof path !== 'string' || !path.startsWith('/')) return path
      try {
        const loc = window.location?.href || `${window.location?.origin || ''}/`
        const page = new URL(loc)
        let hasExplicitBase = false
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
          try {
            hasExplicitBase = Boolean(document.querySelector('base[href]'))
          } catch {
            /* ignore */
          }
        }
        if (typeof document !== 'undefined' && document.baseURI) {
          try {
            const declared = new URL(document.baseURI, page)
            if (declared.origin === page.origin && (declared.pathname !== page.pathname || hasExplicitBase)) {
              const root = new URL(declared.href)
              const marker = root.pathname.indexOf('/plugins/')
              if (marker >= 0) {
                root.pathname = root.pathname.slice(0, marker + 1)
              } else if (!root.pathname.endsWith('/')) {
                root.pathname = `${root.pathname.replace(/\/[^/]*$/u, '')}/`
              }
              root.search = ''
              root.hash = ''
              return new URL(path.slice(1), root).toString()
            }
          } catch {
            /* ignore */
          }
        }
        const marker = page.pathname.indexOf('/plugins/')
        if (marker >= 0) {
          const root = new URL(page.href)
          root.pathname = page.pathname.slice(0, marker + 1)
          root.search = ''
          root.hash = ''
          return new URL(path.slice(1), root).toString()
        }
        return new URL(path, page.origin).toString()
      } catch {
        return path
      }
    }

    async function requestHostApi(path, opts = {}) {
      if (typeof fetch !== 'function') return { unavailable: true }
      const method = opts.method || 'GET'
      const headers = { Accept: 'application/json' }
      let body
      if (method !== 'GET') {
        headers['Content-Type'] = 'application/json'
        headers['X-DSH-Incognito'] = '1'
        body = JSON.stringify(opts.body ?? {})
      }
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null
      try {
        const res = await fetch(buildApiUrl(path), {
          method,
          cache: 'no-store',
          credentials: 'same-origin',
          headers,
          body,
          signal: ctrl?.signal,
        })
        if (res.status === 404) return { unavailable: true }
        const text = await res.text()
        let data = null
        try {
          data = text ? JSON.parse(text) : null
        } catch {
          return { ok: false, status: res.status, error: `HTTP ${res.status}` }
        }
        return { ok: res.ok && data?.ok !== false, status: res.status, data }
      } catch (error) {
        return { unavailable: true, error: String(error?.message || error) }
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    const STYLE_ID = 'dsh-incognito-client-styles'
    const CSS = `
.dsh-incog-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.dsh-incog-hero-corner {
  position: absolute;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  -webkit-app-region: no-drag;
}
.dsh-incog-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #64748B);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  white-space: nowrap;
}
.dsh-incog-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.14));
  color: var(--dsw-alias-label-primary, #0F172A);
}
.dsh-incog-btn.active {
  background: rgba(99, 102, 241, 0.15);
  border-color: rgba(99, 102, 241, 0.42);
  color: #6366F1;
}
[data-theme="dark"] .dsh-incog-btn.active,
.dark .dsh-incog-btn.active {
  color: #A5B4FC;
  background: rgba(99, 102, 241, 0.22);
  border-color: rgba(129, 140, 248, 0.48);
}
.dsh-incog-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #6366F1;
  box-shadow: 0 0 6px rgba(99, 102, 241, 0.75);
}
.dsh-incog-dot.warn {
  background: #EF4444;
  box-shadow: 0 0 6px rgba(239, 68, 68, 0.8);
}
.dsh-incog-warn {
  margin-bottom: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: rgba(239, 68, 68, 0.10);
  color: #B91C1C;
  font-size: 11px;
  line-height: 1.4;
}
[data-theme="dark"] .dsh-incog-warn,
.dark .dsh-incog-warn {
  border-color: rgba(239, 68, 68, 0.42);
  background: rgba(239, 68, 68, 0.14);
  color: #FCA5A5;
}
.dsh-incog-pop {
  position: fixed;
  z-index: 9999;
  width: 300px;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 14px;
  border-radius: 12px;
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-elevated, #181B24));
  color: var(--dsw-alias-label-primary, #F8FAFC);
  border: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.22));
  box-shadow: var(--dsw-elevation-panel, 0 12px 32px rgba(0, 0, 0, 0.28));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(16px));
  font-family: inherit;
}
.dsh-incog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}
.dsh-incog-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-incog-badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  font-weight: 500;
  background: rgba(148, 163, 184, 0.16);
  color: var(--dsw-alias-label-tertiary, #94A3B8);
}
.dsh-incog-badge.on {
  background: rgba(99, 102, 241, 0.16);
  color: #4F46E5;
}
[data-theme="dark"] .dsh-incog-badge.on,
.dark .dsh-incog-badge.on {
  background: rgba(99, 102, 241, 0.22);
  color: #A5B4FC;
}
.dsh-incog-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}
.dsh-incog-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.08));
  cursor: pointer;
  user-select: none;
}
.dsh-incog-row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-incog-row-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-incog-row-desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--dsw-alias-label-tertiary, #94A3B8);
}
.dsh-incog-switch {
  position: relative;
  flex: none;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.35);
  transition: background 0.16s ease;
}
.dsh-incog-switch.on {
  background: #6366F1;
}
.dsh-incog-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: #FFFFFF;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 0.16s ease;
}
.dsh-incog-switch.on::after {
  transform: translateX(15px);
}
.dsh-incog-actions {
  display: flex;
  gap: 8px;
}
.dsh-incog-primary {
  flex: 1;
  height: 32px;
  border: none;
  border-radius: 8px;
  background: #6366F1;
  color: #FFFFFF;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease;
}
.dsh-incog-primary:hover:not(:disabled) { opacity: 0.9; }
.dsh-incog-primary:disabled { opacity: 0.55; cursor: default; }
.dsh-incog-danger {
  flex: 1;
  height: 32px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.1);
  color: #EF4444;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.dsh-incog-danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.18); }
.dsh-incog-danger:disabled { opacity: 0.55; cursor: default; }
.dsh-incog-auto {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 9px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.06));
  cursor: pointer;
  user-select: none;
}
.dsh-incog-auto-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #94A3B8);
}
.dsh-incog-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.16));
}
.dsh-incog-link {
  background: none;
  border: none;
  padding: 2px 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #94A3B8);
  cursor: pointer;
  border-radius: 4px;
}
.dsh-incog-link:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.12));
}
.dsh-incog-msg {
  margin-top: 8px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary, #94A3B8);
  white-space: pre-wrap;
}
.dsh-incog-msg.err {
  color: #EF4444;
}
`

    function mountStyle() {
      if (typeof document === 'undefined') return () => {}
      const existing = document.getElementById(STYLE_ID)
      if (existing) existing.remove()
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => {
        if (style.isConnected) style.remove()
      }
    }

    function IncognitoIcon(props) {
      const size = props?.size || 15
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M3 11h18' }),
        h('path', { d: 'M7 11l1.6-5.2A2 2 0 0 1 10.5 4.4h3a2 2 0 0 1 1.9 1.4L17 11' }),
        h('circle', { cx: 8, cy: 16.5, r: 2.5 }),
        h('circle', { cx: 16, cy: 16.5, r: 2.5 }),
        h('path', { d: 'M10.5 16.5h3' }),
      )
    }

    function modeArgs(mode) {
      return [
        `inject=${mode.injectMemory ? 'on' : 'off'}`,
        `write=${mode.writeMemory ? 'on' : 'off'}`,
        `burn=${mode.burnAfterRead ? 'on' : 'off'}`,
      ].join(' ')
    }

    const POPOVER_WIDTH = 300
    const VIEWPORT_PAD = 8

    function computePopoverPos(anchorEl) {
      if (!anchorEl || typeof window === 'undefined') return null
      const rect = anchorEl.getBoundingClientRect()
      const vw = window.innerWidth || document.documentElement?.clientWidth || 1024
      const vh = window.innerHeight || document.documentElement?.clientHeight || 768
      const width = Math.min(POPOVER_WIDTH, Math.max(220, vw - VIEWPORT_PAD * 2))
      let left = rect.right - width
      if (left < VIEWPORT_PAD) left = VIEWPORT_PAD
      if (left + width > vw - VIEWPORT_PAD) left = Math.max(VIEWPORT_PAD, vw - width - VIEWPORT_PAD)
      const top = Math.min(Math.max(VIEWPORT_PAD, rect.bottom + 8), Math.max(VIEWPORT_PAD, vh - 120))
      const maxHeight = Math.max(120, Math.round(vh - top - VIEWPORT_PAD))
      return { top: Math.round(top), left: Math.round(left), width, maxHeight }
    }

    function IncognitoHeaderButton(props) {
      const { sessionId, execute, subscribeUpdates, slotKind = 'utilities' } = props
      const locale = detectLocale()
      const tr = createTranslator(locale)
      const initial = getSessionState(sessionId)
      const [open, setOpen] = React.useState(false)
      const [popPos, setPopPos] = React.useState(null)
      const [active, setActive] = React.useState(initial.active)
      const [mode, setMode] = React.useState(initial.mode)
      const [autoEnable, setAutoEnable] = React.useState(hostAutoEnable)
      const [defaultsState, setDefaultsState] = React.useState({ ...hostDefaults })
      const [busy, setBusy] = React.useState(false)
      const [confirmBurn, setConfirmBurn] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [hostWarning, setHostWarning] = React.useState(null)
      const [hookState, setHookState] = React.useState(null)
      const wrapRef = React.useRef(null)
      const popRef = React.useRef(null)
      const executeRef = React.useRef(execute)
      executeRef.current = execute
      const sessionIdRef = React.useRef(sessionId)
      sessionIdRef.current = sessionId
      const slotKindRef = React.useRef(slotKind)
      slotKindRef.current = slotKind
      const mountedRef = React.useRef(true)
      const statusInFlightRef = React.useRef(new Set())
      const statusInFlightCountRef = React.useRef(new Map())
      const fetchSeqRef = React.useRef(0)
      const appliedGlobalSeqRef = React.useRef(0)
      const sessionEpochSeqRef = React.useRef(0)
      const suppressEventsUntilRef = React.useRef(0)
      const lastPassiveSyncRef = React.useRef(0)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          sessionEpochSeqRef.current = ++fetchSeqRef.current
        }
      }, [])

      const applyHostStatusData = React.useCallback(
        (parsed, forSessionId = sessionIdRef.current, { forceMode = false, seq } = {}) => {
          if (!parsed || !mountedRef.current) return null
          const isCurrent = forSessionId === sessionIdRef.current
          if (
            typeof seq === 'number' &&
            (seq < appliedGlobalSeqRef.current || seq < sessionEpochSeqRef.current || !isCurrent)
          ) {
            return null
          }
          if (typeof seq === 'number') {
            appliedGlobalSeqRef.current = seq
          }
          if (parsed.defaults) {
            hostDefaults = { ...parsed.defaults }
          }
          if (typeof parsed.autoEnable === 'boolean') {
            hostAutoEnable = parsed.autoEnable
          }
          if (isCurrent) {
            setHostWarning(parsed.warning || null)
            setHookState(parsed.hook || null)
            if (parsed.defaults) setDefaultsState({ ...parsed.defaults })
            if (typeof parsed.autoEnable === 'boolean') setAutoEnable(parsed.autoEnable)
          }
          if (parsed.active === true && parsed.mode) {
            const cached = getSessionState(forSessionId)
            const nextMode = !forceMode && cached.active && cached.dirty ? cached.mode : { ...parsed.mode }
            const nextDirty = !forceMode && cached.active && cached.dirty
            setSessionState(forSessionId, { active: true, mode: { ...nextMode }, dirty: nextDirty })
            if (isCurrent) {
              setActive(true)
              setMode(nextMode)
            }
            return parsed
          }
          if (parsed.active === false) {
            const cached = getSessionState(forSessionId)
            const nextMode = !forceMode && !cached.active && cached.dirty ? cached.mode : { ...hostDefaults }
            const nextDirty = !forceMode && !cached.active && cached.dirty
            setSessionState(forSessionId, { active: false, mode: { ...nextMode }, dirty: nextDirty })
            if (isCurrent) {
              setActive(false)
              setMode(nextMode)
            }
            return parsed
          }
          return parsed
        },
        [],
      )

      const applyHostStatus = React.useCallback(
        (text, forSessionId = sessionIdRef.current, opts) => {
          return applyHostStatusData(parseStatusJson(text), forSessionId, opts)
        },
        [applyHostStatusData],
      )

      const fetchHostStatus = React.useCallback(
        async (forSessionId = sessionIdRef.current, opts) => {
          if (!forSessionId) return null
          const inFlight = statusInFlightRef.current
          if (opts?.passive && (inFlight.has(forSessionId) || Date.now() < suppressEventsUntilRef.current)) {
            return null
          }
          const counts = statusInFlightCountRef.current
          counts.set(forSessionId, (counts.get(forSessionId) || 0) + 1)
          inFlight.add(forSessionId)
          const seq = ++fetchSeqRef.current
          const applyOpts = opts ? { ...opts, seq } : { seq }
          try {
            // Prefer silent host HTTP API (never writes command/run into the session log).
            const httpRes = await requestHostApi(`/dsh-incognito/api/status?sessionId=${encodeURIComponent(forSessionId)}`)
            if (httpRes.ok && httpRes.data) {
              return applyHostStatusData(normalizeStatusData(httpRes.data), forSessionId, applyOpts)
            }
            // Fallback to slash command ONLY on active sessions (never pollute a blank hero session).
            if (httpRes.unavailable && slotKindRef.current !== 'hero' && typeof executeRef.current === 'function') {
              suppressEventsUntilRef.current = Date.now() + 1800
              const res = await executeRef.current('/incognito status json')
              if (res?.ok && res.value?.kind === 'success') {
                return applyHostStatus(res.value.text, forSessionId, applyOpts)
              }
            }
            return null
          } catch {
            return null
          } finally {
            const remaining = (counts.get(forSessionId) || 1) - 1
            if (remaining <= 0) {
              counts.delete(forSessionId)
              inFlight.delete(forSessionId)
            } else {
              counts.set(forSessionId, remaining)
            }
            if (Date.now() < suppressEventsUntilRef.current) {
              suppressEventsUntilRef.current = Date.now() + 1800
            }
          }
        },
        [applyHostStatus, applyHostStatusData],
      )

      // Sync local React state & hydrate true host state on mount / session switch
      React.useEffect(() => {
        const targetSessionId = sessionId
        sessionEpochSeqRef.current = ++fetchSeqRef.current
        const next = getSessionState(targetSessionId)
        setActive(next.active)
        setMode({ ...next.mode })
        setAutoEnable(hostAutoEnable)
        setDefaultsState({ ...hostDefaults })
        setOpen(false)
        setBusy(false)
        setConfirmBurn(false)
        setNotice(null)

        let cancelled = false
        fetchHostStatus(targetSessionId).then(parsed => {
          if (cancelled || !parsed) return
        })
        return () => {
          cancelled = true
          sessionEpochSeqRef.current = ++fetchSeqRef.current
        }
      }, [sessionId, fetchHostStatus])

      // Also refresh from host whenever the popover opens (catches CLI /incognito changes)
      React.useEffect(() => {
        if (!open || !sessionId) return
        fetchHostStatus(sessionId)
      }, [open, sessionId, fetchHostStatus])

      // Refresh on window focus, visibilitychange, and host-pushed session message updates
      React.useEffect(() => {
        if (!sessionId) return
        let passiveTimer = null
        const sync = () => {
          if (sessionIdRef.current === sessionId) fetchHostStatus(sessionId)
        }
        const syncPassive = () => {
          if (sessionIdRef.current !== sessionId) return
          const now = Date.now()
          if (statusInFlightRef.current.has(sessionId) || now < suppressEventsUntilRef.current) return
          if (now - lastPassiveSyncRef.current < 3000) return
          if (passiveTimer !== null) clearTimeout(passiveTimer)
          passiveTimer = setTimeout(() => {
            passiveTimer = null
            if (sessionIdRef.current !== sessionId) return
            const t = Date.now()
            if (statusInFlightRef.current.has(sessionId) || t < suppressEventsUntilRef.current) return
            lastPassiveSyncRef.current = t
            fetchHostStatus(sessionId, { passive: true })
          }, 500)
        }
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') sync()
        }
        window.addEventListener('focus', sync)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        const unsubscribe = typeof subscribeUpdates === 'function' ? subscribeUpdates(sessionId, syncPassive) : null
        return () => {
          if (passiveTimer !== null) clearTimeout(passiveTimer)
          window.removeEventListener('focus', sync)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [sessionId, subscribeUpdates, fetchHostStatus])

      // Position fixed popover relative to header button without a continuous rAF loop
      React.useLayoutEffect(() => {
        if (!open) {
          setPopPos(null)
          setConfirmBurn(false)
          return
        }
        const update = () => {
          const next = computePopoverPos(wrapRef.current)
          setPopPos(prev =>
            prev &&
            next &&
            prev.top === next.top &&
            prev.left === next.left &&
            prev.width === next.width &&
            prev.maxHeight === next.maxHeight
              ? prev
              : next,
          )
        }
        update()
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        let ro = null
        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(update)
          if (wrapRef.current) {
            ro.observe(wrapRef.current)
            const headerEl = typeof wrapRef.current.closest === 'function' ? wrapRef.current.closest('header') : null
            if (headerEl) ro.observe(headerEl)
          }
          if (typeof document !== 'undefined' && document.body) ro.observe(document.body)
        }
        const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : null
        return () => {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
          if (ro) ro.disconnect()
          if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        }
      }, [open])

      // Close popover on outside click (capture phase), Escape, or window blur (iframe click)
      React.useEffect(() => {
        if (!open) return
        const onPointerDown = event => {
          const target = event.target
          const insideWrap = wrapRef.current && wrapRef.current.contains(target)
          const insidePop = popRef.current && popRef.current.contains(target)
          if (!insideWrap && !insidePop) {
            setOpen(false)
          }
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onBlur = () => setOpen(false)
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', onBlur)
        return () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('blur', onBlur)
        }
      }, [open])

      const toggleSwitch = key => {
        const updated = { ...mode, [key]: !mode[key] }
        setMode(updated)
        setConfirmBurn(false)
        setSessionState(sessionId, { active, mode: updated, dirty: true })
      }

      const runCmdFallback = async (line, onSuccess) => {
        const targetSessionId = sessionId
        const t = createTranslator()
        if (typeof executeRef.current !== 'function') {
          setNotice({ err: true, text: t('errNoHost') })
          return
        }
        try {
          const res = await executeRef.current(line)
          const stillCurrent = mountedRef.current && sessionIdRef.current === targetSessionId
          if (!res?.ok) {
            if (stillCurrent) setNotice({ err: true, text: res?.error?.message || t('errCmdFailed') })
            return
          }
          if (res.value === undefined) {
            if (stillCurrent) setNotice({ err: true, text: t('errNoCmd') })
            return
          }
          if (res.value?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: res.value.text || t('errExec') })
            return
          }
          onSuccess(res.value, { targetSessionId, stillCurrent })
        } catch (error) {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) {
            setNotice({ err: true, text: String(error?.message || error) })
          }
        }
      }

      const onEnable = async () => {
        const targetSessionId = sessionId
        const snapshot = { ...mode }
        const t = createTranslator()
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/enable', {
            method: 'POST',
            body: { sessionId: targetSessionId, ...snapshot },
          })
          const stillCurrent = mountedRef.current && sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(`/incognito on ${modeArgs(snapshot)}`, (_value, { stillCurrent: sc }) => {
              setSessionState(targetSessionId, { active: true, mode: snapshot, dirty: false })
              if (sc) {
                appliedGlobalSeqRef.current = ++fetchSeqRef.current
                setActive(true)
                setNotice({ err: false, text: t('msgApplied') })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || t('errEnableFailed') })
            return
          }
          if (httpRes.data?.status && stillCurrent) {
            const doneSeq = ++fetchSeqRef.current
            applyHostStatusData(normalizeStatusData(httpRes.data.status), targetSessionId, { forceMode: true, seq: doneSeq })
          } else {
            setSessionState(targetSessionId, { active: true, mode: snapshot, dirty: false })
            if (stillCurrent) {
              appliedGlobalSeqRef.current = ++fetchSeqRef.current
              setActive(true)
            }
          }
          if (stillCurrent) {
            const rawText = String(httpRes.data?.text || '')
            const warnLine = rawText.split('\n').find(l => l.startsWith('警告：') || l.startsWith('Warning:'))
            setNotice(warnLine ? { err: true, text: warnLine } : { err: false, text: t('msgApplied') })
          }
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const executeDisable = async (disableMode, snapshot) => {
        const targetSessionId = sessionId
        const t = createTranslator()
        const body =
          disableMode === 'burn-off'
            ? { sessionId: targetSessionId, burnAfterRead: false }
            : disableMode === 'confirm'
              ? { sessionId: targetSessionId, confirm: true }
              : { sessionId: targetSessionId }
        const cmd =
          disableMode === 'burn-off'
            ? '/incognito off burn=off'
            : disableMode === 'confirm'
              ? '/incognito off confirm'
              : '/incognito off'
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/disable', {
            method: 'POST',
            body,
          })
          const stillCurrent = mountedRef.current && sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(cmd, (value, { stillCurrent: sc }) => {
              setSessionState(targetSessionId, { active: false, mode: snapshot, dirty: false })
              if (sc) {
                appliedGlobalSeqRef.current = ++fetchSeqRef.current
                setActive(false)
                setConfirmBurn(false)
                setNotice({ err: false, text: value?.text || t('msgExited') })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || t('errDisableFailed') })
            return
          }
          setSessionState(targetSessionId, { active: false, mode: snapshot, dirty: false })
          if (stillCurrent) {
            appliedGlobalSeqRef.current = ++fetchSeqRef.current
            const statusParsed = normalizeStatusData(httpRes.data?.status)
            if (statusParsed) {
              setHostWarning(statusParsed.warning || null)
              setHookState(statusParsed.hook || null)
            }
            setActive(false)
            setConfirmBurn(false)
            setNotice({ err: false, text: httpRes.data?.text || t('msgExited') })
          }
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onDisable = async () => {
        const snapshot = { ...mode }
        const t = createTranslator()
        if (!snapshot.burnAfterRead) {
          setConfirmBurn(false)
          await executeDisable('burn-off', snapshot)
          return
        }
        if (confirmBurn) {
          setConfirmBurn(false)
          await executeDisable('confirm', snapshot)
          return
        }
        // First click when UI burnAfterRead is true: query host's real burn state before deciding to confirm.
        const targetSessionId = sessionId
        setBusy(true)
        setNotice(null)
        let hostStatus = null
        try {
          hostStatus = await fetchHostStatus(targetSessionId)
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
        if (!mountedRef.current || sessionIdRef.current !== targetSessionId) return
        if (hostStatus && hostStatus.active === false) {
          setNotice({ err: false, text: t('msgAlreadyOff') })
          return
        }
        if (hostStatus && hostStatus.mode && hostStatus.mode.burnAfterRead === false) {
          await executeDisable('plain', { ...snapshot, burnAfterRead: false })
          return
        }
        setConfirmBurn(true)
        setNotice({
          err: true,
          text: hostStatus ? t('msgConfirmBurnKnown') : t('msgConfirmBurnUnknown'),
        })
      }

      const onSaveDefault = async () => {
        const targetSessionId = sessionId
        const t = createTranslator()
        const snapshot = {
          injectMemory: Boolean(mode.injectMemory),
          writeMemory: Boolean(mode.writeMemory),
          burnAfterRead: Boolean(mode.burnAfterRead),
          autoEnableNewSessions: Boolean(autoEnable),
        }
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/default', {
            method: 'POST',
            body: snapshot,
          })
          const stillCurrent = mountedRef.current && sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(
              `/incognito default ${modeArgs(snapshot)} auto=${snapshot.autoEnableNewSessions ? 'on' : 'off'}`,
              (_value, { stillCurrent: sc }) => {
                hostDefaults = {
                  injectMemory: snapshot.injectMemory,
                  writeMemory: snapshot.writeMemory,
                  burnAfterRead: snapshot.burnAfterRead,
                }
                hostAutoEnable = snapshot.autoEnableNewSessions
                if (sc) {
                  appliedGlobalSeqRef.current = ++fetchSeqRef.current
                  setDefaultsState({ ...hostDefaults })
                  setNotice({ err: false, text: t('msgSavedDefault') })
                }
              },
            )
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || t('errSaveFailed') })
            return
          }
          hostDefaults = {
            injectMemory: snapshot.injectMemory,
            writeMemory: snapshot.writeMemory,
            burnAfterRead: snapshot.burnAfterRead,
          }
          hostAutoEnable = snapshot.autoEnableNewSessions
          if (stillCurrent) {
            appliedGlobalSeqRef.current = ++fetchSeqRef.current
            setDefaultsState({ ...hostDefaults })
            setNotice({ err: false, text: t('msgSavedDefault') })
          }
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onToggleAutoEnable = async () => {
        const targetSessionId = sessionId
        const t = createTranslator()
        const nextAuto = !autoEnable
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/default', {
            method: 'POST',
            body: { autoEnableNewSessions: nextAuto },
          })
          const stillCurrent = mountedRef.current && sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(`/incognito default auto=${nextAuto ? 'on' : 'off'}`, (_value, { stillCurrent: sc }) => {
              hostAutoEnable = nextAuto
              if (sc) {
                appliedGlobalSeqRef.current = ++fetchSeqRef.current
                setAutoEnable(nextAuto)
                setNotice({ err: false, text: nextAuto ? t('msgAutoOn') : t('msgAutoOff') })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || t('errSaveFailed') })
            return
          }
          hostAutoEnable = nextAuto
          if (stillCurrent) {
            appliedGlobalSeqRef.current = ++fetchSeqRef.current
            setAutoEnable(nextAuto)
            setNotice({ err: false, text: nextAuto ? t('msgAutoOn') : t('msgAutoOff') })
          }
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onCheckStatus = async () => {
        const targetSessionId = sessionId
        const t = createTranslator()
        setBusy(true)
        setNotice(null)
        try {
          const parsed = await fetchHostStatus(targetSessionId, { forceMode: true })
          if (mountedRef.current && sessionIdRef.current === targetSessionId) {
            const summary = parsed
              ? parsed.active
                ? t('msgSyncOn', Boolean(parsed.mode?.burnAfterRead))
                : t('msgSyncOff')
              : t('msgSyncFailed')
            setNotice({ err: !parsed, text: summary })
          }
        } finally {
          if (mountedRef.current && sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const hookWarning = computeHookWarning(
        hookState,
        { active, mode, autoEnable, defaults: defaultsState },
        tr,
      )
      const activeWarnings = []
      if (hostWarning?.message) activeWarnings.push({ key: 'host', message: hostWarning.message })
      if (hookWarning?.message) activeWarnings.push({ key: 'hook', message: hookWarning.message })
      const hasWarning = activeWarnings.length > 0
      const combinedWarningText = activeWarnings.map(w => w.message).join(' ')

      const switchRow = (key, title, desc) => {
        const checked = Boolean(mode[key])
        return h(
          'div',
          {
            key,
            className: 'dsh-incog-row',
            role: 'switch',
            'aria-checked': checked,
            tabIndex: 0,
            onClick: () => !busy && toggleSwitch(key),
            onKeyDown: e => {
              if (!busy && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault()
                toggleSwitch(key)
              }
            },
          },
          h(
            'div',
            { className: 'dsh-incog-row-text' },
            h('span', { className: 'dsh-incog-row-name' }, title),
            h('span', { className: 'dsh-incog-row-desc' }, desc),
          ),
          h('span', { className: `dsh-incog-switch${checked ? ' on' : ''}` }),
        )
      }

      const popoverNode =
        open && popPos
          ? h(
              'div',
              {
                ref: popRef,
                className: 'dsh-incog-pop',
                role: 'dialog',
                'aria-label': tr('dialogAria'),
                style: {
                  top: `${popPos.top}px`,
                  left: `${popPos.left}px`,
                  width: `${popPos.width}px`,
                  maxHeight: `${popPos.maxHeight}px`,
                },
              },
              h(
                'div',
                { className: 'dsh-incog-head' },
                h('span', { className: 'dsh-incog-title' }, h(IncognitoIcon, { size: 15 }), tr('title')),
                h('span', { className: `dsh-incog-badge${active ? ' on' : ''}` }, active ? tr('badgeOn') : tr('badgeOff')),
              ),
              ...activeWarnings.map(w =>
                h('div', { key: w.key, className: 'dsh-incog-warn', role: 'alert' }, w.message),
              ),
              h(
                'div',
                { className: 'dsh-incog-rows' },
                switchRow('injectMemory', tr('injectTitle'), tr('injectDesc')),
                switchRow('writeMemory', tr('writeTitle'), tr('writeDesc')),
                switchRow('burnAfterRead', tr('burnTitle'), tr('burnDesc')),
              ),
              h(
                'div',
                { className: 'dsh-incog-actions' },
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-primary', disabled: busy, onClick: onEnable },
                  active ? tr('btnUpdate') : tr('btnEnable'),
                ),
                active
                  ? h(
                      'button',
                      { type: 'button', className: 'dsh-incog-danger', disabled: busy, onClick: onDisable },
                      confirmBurn ? tr('btnConfirmDisable') : tr('btnDisable'),
                    )
                  : null,
              ),
              h(
                'div',
                {
                  className: 'dsh-incog-auto',
                  role: 'switch',
                  'aria-checked': autoEnable,
                  tabIndex: 0,
                  onClick: () => !busy && onToggleAutoEnable(),
                  onKeyDown: e => {
                    if (!busy && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault()
                      onToggleAutoEnable()
                    }
                  },
                },
                h('span', { className: 'dsh-incog-auto-label' }, tr('autoEnableLabel')),
                h('span', { className: `dsh-incog-switch${autoEnable ? ' on' : ''}` }),
              ),
              h(
                'div',
                { className: 'dsh-incog-foot' },
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-link', disabled: busy, onClick: onSaveDefault },
                  tr('btnSaveDefault'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-link', disabled: busy, onClick: onCheckStatus },
                  tr('btnRefreshStatus'),
                ),
              ),
              notice
                ? h('div', { className: `dsh-incog-msg${notice.err ? ' err' : ''}` }, notice.text)
                : null,
            )
          : null

      const renderedPopover =
        popoverNode && createPortal && typeof document !== 'undefined' && document.body
          ? createPortal(popoverNode, document.body)
          : popoverNode

      return h(
        'div',
        { ref: wrapRef, className: 'dsh-incog-wrap', 'data-incog-slot': slotKind },
        h(
          'button',
          {
            type: 'button',
            className: `dsh-incog-btn${active ? ' active' : ''}`,
            title: hasWarning
              ? tr('btnTitleWarn', combinedWarningText)
              : active
                ? tr('btnTitleActive')
                : tr('btnTitleIdle'),
            'aria-label': tr('title'),
            'aria-expanded': open,
            onClick: () => setOpen(v => !v),
          },
          h(IncognitoIcon, { size: 15 }),
          active ? h('span', null, tr('btnActiveLabel')) : null,
          hasWarning
            ? h('span', { className: 'dsh-incog-dot warn' })
            : active
              ? h('span', { className: 'dsh-incog-dot' })
              : null,
        ),
        renderedPopover,
      )
    }

    /**
     * New/blank session mount (`conversation.hero.options`):
     * When DSH shows the blank new-session hero screen, `ConversationSessionHeader`
     * hides `conversation.session.header.utilities` (`hideChrome: true`). This anchor
     * portals the exact same top-right incognito button into the enclosing conversation
     * root (`[data-phase]`, which has `position: relative`), aligned cleanly to the left
     * of `[data-conversation-header-corner]`.
     */
    function HeroIncognitoAnchor(props) {
      const markerRef = React.useRef(null)
      const [portalState, setPortalState] = React.useState({
        resolved: false,
        rootEl: null,
        top: 11,
        right: 28,
        suppressed: false,
      })

      React.useLayoutEffect(() => {
        const marker = markerRef.current
        const rootEl = marker && typeof marker.closest === 'function' ? marker.closest('[data-phase]') : null
        if (!rootEl) {
          setPortalState(prev =>
            prev.resolved && prev.rootEl === null && !prev.suppressed
              ? prev
              : { resolved: true, rootEl: null, top: 11, right: 28, suppressed: false },
          )
          return
        }

        const measure = () => {
          const hasUtilities = Boolean(rootEl.querySelector('[data-incog-slot="utilities"]'))
          const rootRect = rootEl.getBoundingClientRect()
          const headerEl = rootEl.querySelector('header')
          const cornerEl = rootEl.querySelector('[data-conversation-header-corner]')
          const top = headerEl
            ? Math.max(8, Math.round(headerEl.getBoundingClientRect().top - rootRect.top + 11))
            : 11
          let right = 28
          if (cornerEl) {
            const cornerRect = cornerEl.getBoundingClientRect()
            if (cornerRect.width > 0) {
              right = Math.max(12, Math.round(rootRect.right - cornerRect.left + 8))
            }
          }
          setPortalState(prev =>
            prev.resolved &&
            prev.rootEl === rootEl &&
            prev.top === top &&
            prev.right === right &&
            prev.suppressed === hasUtilities
              ? prev
              : { resolved: true, rootEl, top, right, suppressed: hasUtilities },
          )
        }

        measure()
        window.addEventListener('resize', measure)
        let ro = null
        let observedHeaderEl = null
        let observedCornerEl = null
        const syncResizeTargets = () => {
          if (!ro) return
          const cornerEl = rootEl.querySelector('[data-conversation-header-corner]')
          if (cornerEl && cornerEl !== observedCornerEl) {
            ro.observe(cornerEl)
            observedCornerEl = cornerEl
          }
          const headerEl = rootEl.querySelector('header')
          if (headerEl && headerEl !== observedHeaderEl) {
            ro.observe(headerEl)
            observedHeaderEl = headerEl
          }
        }
        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(measure)
          ro.observe(rootEl)
          syncResizeTargets()
        }
        let mo = null
        const HEADER_MO_OPTS = {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'data-incog-slot'],
        }
        const ROOT_MO_OPTS = { childList: true, subtree: false }
        if (typeof MutationObserver === 'function') {
          let observingHeader = null
          const initialHeader = rootEl.querySelector('header')
          mo = new MutationObserver(() => {
            if (!observingHeader || observingHeader.isConnected === false) {
              const foundHeader = rootEl.querySelector('header')
              if (foundHeader && foundHeader !== observingHeader) {
                observingHeader = foundHeader
                mo.disconnect()
                mo.observe(foundHeader, HEADER_MO_OPTS)
              } else if (observingHeader && observingHeader.isConnected === false) {
                observingHeader = null
                mo.disconnect()
                mo.observe(rootEl, ROOT_MO_OPTS)
              }
            }
            syncResizeTargets()
            measure()
          })
          if (initialHeader) {
            observingHeader = initialHeader
            mo.observe(initialHeader, HEADER_MO_OPTS)
          } else {
            mo.observe(rootEl, ROOT_MO_OPTS)
          }
        }
        return () => {
          window.removeEventListener('resize', measure)
          if (ro) ro.disconnect()
          if (mo) mo.disconnect()
        }
      }, [props.sessionId])

      if (!portalState.resolved || portalState.suppressed) {
        return h('span', { ref: markerRef, style: { display: 'none' }, 'aria-hidden': 'true' })
      }
      const button = h(IncognitoHeaderButton, { ...props, slotKind: 'hero' })
      if (createPortal && portalState.rootEl) {
        return h(
          React.Fragment,
          null,
          h('span', { ref: markerRef, style: { display: 'none' }, 'aria-hidden': 'true' }),
          createPortal(
            h(
              'div',
              {
                className: 'dsh-incog-hero-corner',
                style: { top: `${portalState.top}px`, right: `${portalState.right}px` },
              },
              button,
            ),
            portalState.rootEl,
          ),
        )
      }
      return h('div', { ref: markerRef, className: 'dsh-incog-wrap' }, button)
    }

    const inject = ['slots', 'remote', 'remote.commands']

    function apply(ctx) {
      const updateListeners = new Map()
      const notifySession = id => {
        if (!id) return
        const set = updateListeners.get(id)
        if (set) for (const fn of set) fn()
      }
      const subscribeUpdates = (id, fn) => {
        if (!id || typeof fn !== 'function') return () => {}
        let set = updateListeners.get(id)
        if (!set) {
          set = new Set()
          updateListeners.set(id, set)
        }
        set.add(fn)
        return () => {
          set.delete(fn)
          if (set.size === 0) updateListeners.delete(id)
        }
      }

      if (typeof ctx.on === 'function') {
        ctx.on('session/entry', payload => notifySession(payload?.sessionId ?? payload?.session?.id))
        ctx.on('session/updated', payload => notifySession(payload?.sessionId ?? payload?.session?.id))
      }

      ctx.effect(() => {
        const removeStyle = mountStyle()
        return () => {
          removeStyle()
          sessionUiState.clear()
          updateListeners.clear()
          hostDefaults = { ...FALLBACK_DEFAULTS }
          hostAutoEnable = false
        }
      })

      const makeInjectedProps = sessionId => ({
        sessionId,
        execute: line => ctx.remote.commands.execute(sessionId, line, []),
        subscribeUpdates,
      })

      // Active sessions (`hideChrome === false`): render in top-right header utilities.
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'incognito',
            order: -10,
            inject: makeInjectedProps,
          },
          IncognitoHeaderButton,
        ),
      )

      // New blank sessions (`hero === true`, where header utilities are hidden): portal into top-right header corner.
      ctx.slots.inject('conversation.hero.options', () =>
        ctx.slots.register(
          {
            name: 'conversation.hero.options',
            id: 'incognito',
            order: 99,
            inject: makeInjectedProps,
          },
          HeroIncognitoAnchor,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.IncognitoHeaderButton = IncognitoHeaderButton
    exports.HeroIncognitoAnchor = HeroIncognitoAnchor
    exports.buildApiUrl = buildApiUrl
    exports.computeHookWarning = computeHookWarning
    exports.detectLocale = detectLocale
    return module.exports
  },
})
