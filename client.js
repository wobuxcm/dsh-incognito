/**
 * dsh-incognito — browser client half.
 *
 * Registers a Claude-style incognito toggle button in DSH's top-right session
 * header (`conversation.session.header.utilities`) with a popover for the three
 * independent switches (injectMemory, writeMemory, burnAfterRead) and default
 * preset persistence. All mutations go through `/incognito` via
 * `ctx.remote.commands.execute`, keeping the host plugin as the single source
 * of truth.
 */
window.__ModuleLoader__.load({
  id: 'dsh-incognito',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const DEFAULT_STORAGE_KEY = 'dsh-incognito:defaults:v1'
    const FALLBACK_DEFAULTS = {
      injectMemory: false,
      writeMemory: false,
      burnAfterRead: true,
    }

    function loadSavedDefaults() {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(DEFAULT_STORAGE_KEY) : null
        if (!raw) return { ...FALLBACK_DEFAULTS }
        const parsed = JSON.parse(raw)
        return {
          injectMemory: typeof parsed?.injectMemory === 'boolean' ? parsed.injectMemory : FALLBACK_DEFAULTS.injectMemory,
          writeMemory: typeof parsed?.writeMemory === 'boolean' ? parsed.writeMemory : FALLBACK_DEFAULTS.writeMemory,
          burnAfterRead: typeof parsed?.burnAfterRead === 'boolean' ? parsed.burnAfterRead : FALLBACK_DEFAULTS.burnAfterRead,
        }
      } catch {
        return { ...FALLBACK_DEFAULTS }
      }
    }

    function saveLocalDefaults(mode) {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(DEFAULT_STORAGE_KEY, JSON.stringify({
            injectMemory: Boolean(mode.injectMemory),
            writeMemory: Boolean(mode.writeMemory),
            burnAfterRead: Boolean(mode.burnAfterRead),
          }))
        }
      } catch {
        /* ignore storage quota errors */
      }
    }

    // Per-session UI state cache (survives slot re-renders while the app is open)
    const sessionUiState = new Map()
    function getSessionState(sessionId) {
      if (!sessionUiState.has(sessionId)) {
        sessionUiState.set(sessionId, { active: false, mode: loadSavedDefaults() })
      }
      return sessionUiState.get(sessionId)
    }

    const STYLE_ID = 'dsh-incognito-client-styles'
    const CSS = `
.dsh-incog-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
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
.dsh-incog-pop {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 9999;
  width: 300px;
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
  background: rgba(99, 102, 241, 0.18);
  color: #818CF8;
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
}
.dsh-incog-msg.err {
  color: #EF4444;
}
`

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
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

    function IncognitoHeaderButton(props) {
      const { sessionId, execute } = props
      const initial = getSessionState(sessionId)
      const [open, setOpen] = React.useState(false)
      const [active, setActive] = React.useState(initial.active)
      const [mode, setMode] = React.useState(initial.mode)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const wrapRef = React.useRef(null)

      // Sync local React state when switching sessions
      React.useEffect(() => {
        const next = getSessionState(sessionId)
        setActive(next.active)
        setMode({ ...next.mode })
        setOpen(false)
        setNotice(null)
      }, [sessionId])

      // Close popover on outside click or Escape
      React.useEffect(() => {
        if (!open) return
        const onPointerDown = event => {
          if (wrapRef.current && !wrapRef.current.contains(event.target)) {
            setOpen(false)
          }
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      const toggleSwitch = key => {
        setMode(prev => {
          const updated = { ...prev, [key]: !prev[key] }
          sessionUiState.set(sessionId, { active, mode: updated })
          return updated
        })
      }

      const runCmd = async (line, onSuccess) => {
        setBusy(true)
        setNotice(null)
        try {
          const res = await execute(line)
          if (!res?.ok) {
            setNotice({ err: true, text: res?.error?.message || '命令执行失败' })
            return
          }
          if (res.value === undefined) {
            setNotice({ err: true, text: '未找到 /incognito 命令，请确认已重启 DSH。' })
            return
          }
          if (res.value?.kind === 'error') {
            setNotice({ err: true, text: res.value.text || '执行出错' })
            return
          }
          onSuccess(res.value)
        } catch (error) {
          setNotice({ err: true, text: String(error?.message || error) })
        } finally {
          setBusy(false)
        }
      }

      const onEnable = () => {
        runCmd(`/incognito on ${modeArgs(mode)}`, () => {
          setActive(true)
          sessionUiState.set(sessionId, { active: true, mode: { ...mode } })
          setNotice({ err: false, text: '已对本会话生效' })
        })
      }

      const onDisable = () => {
        runCmd('/incognito off', () => {
          setActive(false)
          sessionUiState.set(sessionId, { active: false, mode: { ...mode } })
          setNotice({ err: false, text: mode.burnAfterRead ? '已退出并焚毁本地记录' : '已退出无痕模式' })
        })
      }

      const onSaveDefault = () => {
        runCmd(`/incognito default ${modeArgs(mode)}`, () => {
          saveLocalDefaults(mode)
          setNotice({ err: false, text: '已保存为默认组合' })
        })
      }

      const onCheckStatus = () => {
        runCmd('/incognito status', () => {
          setOpen(false)
        })
      }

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

      return h(
        'div',
        { ref: wrapRef, className: 'dsh-incog-wrap' },
        h(
          'button',
          {
            type: 'button',
            className: `dsh-incog-btn${active ? ' active' : ''}`,
            title: active ? '无痕模式已开启（点击配置或退出）' : '无痕模式',
            'aria-label': '无痕模式',
            'aria-expanded': open,
            onClick: () => setOpen(v => !v),
          },
          h(IncognitoIcon, { size: 15 }),
          active ? h('span', null, '无痕中') : null,
          active ? h('span', { className: 'dsh-incog-dot' }) : null,
        ),
        open
          ? h(
              'div',
              { className: 'dsh-incog-pop', role: 'dialog', 'aria-label': '无痕模式设置' },
              h(
                'div',
                { className: 'dsh-incog-head' },
                h('span', { className: 'dsh-incog-title' }, h(IncognitoIcon, { size: 15 }), '无痕模式'),
                h('span', { className: `dsh-incog-badge${active ? ' on' : ''}` }, active ? '本会话已开启' : '未开启'),
              ),
              h(
                'div',
                { className: 'dsh-incog-rows' },
                switchRow('injectMemory', '带入历史记忆', '关闭时不注入旧记忆并拦截检索工具'),
                switchRow('writeMemory', '写入共享记忆', '关闭时不上报 3111 并拦截写入工具'),
                switchRow('burnAfterRead', '阅后即焚', '开启时退出或关闭会话自动删本地记录'),
              ),
              h(
                'div',
                { className: 'dsh-incog-actions' },
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-primary', disabled: busy, onClick: onEnable },
                  active ? '更新本会话开关' : '开启无痕',
                ),
                active
                  ? h(
                      'button',
                      { type: 'button', className: 'dsh-incog-danger', disabled: busy, onClick: onDisable },
                      '退出无痕',
                    )
                  : null,
              ),
              h(
                'div',
                { className: 'dsh-incog-foot' },
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-link', disabled: busy, onClick: onSaveDefault },
                  '保存为默认组合',
                ),
                h(
                  'button',
                  { type: 'button', className: 'dsh-incog-link', disabled: busy, onClick: onCheckStatus },
                  '查看详细状态',
                ),
              ),
              notice
                ? h('div', { className: `dsh-incog-msg${notice.err ? ' err' : ''}` }, notice.text)
                : null,
            )
          : null,
      )
    }

    const inject = ['slots', 'remote']

    function apply(ctx) {
      ensureStyle()
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'incognito',
            order: -10,
            inject: sessionId => ({
              sessionId,
              execute: line => ctx.remote.commands.execute(sessionId, line, []),
            }),
          },
          IncognitoHeaderButton,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.IncognitoHeaderButton = IncognitoHeaderButton
    return module.exports
  },
})
