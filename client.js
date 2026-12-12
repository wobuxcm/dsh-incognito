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
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      if (typeof ReactDOM?.createPortal === 'function') createPortal = ReactDOM.createPortal
    } catch {
      /* fallback to inline fixed positioning when react-dom is not exposed */
    }

    const FALLBACK_DEFAULTS = Object.freeze({
      injectMemory: false,
      writeMemory: false,
      burnAfterRead: true,
    })

    // In-memory mirror of the host's `incognito.config.json` (single source of truth).
    // Hydrated from `/incognito status` and updated on `/incognito default`.
    let hostDefaults = { ...FALLBACK_DEFAULTS }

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

    function parseStatusJson(text) {
      if (typeof text !== 'string' || !text) return null
      try {
        const data = JSON.parse(text)
        if (!data || typeof data !== 'object') return null
        return {
          active: typeof data.active === 'boolean' ? data.active : null,
          mode: coerceModeObj(data.mode),
          defaults: coerceModeObj(data.defaults),
          hook: data.hook && typeof data.hook === 'object' ? data.hook : null,
          warning: data.warning && typeof data.warning === 'object' && typeof data.warning.message === 'string' ? data.warning : null,
        }
      } catch {
        return null
      }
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
.dsh-incog-dot.warn {
  background: #EF4444;
  box-shadow: 0 0 6px rgba(239, 68, 68, 0.8);
}
.dsh-incog-warn {
  margin-bottom: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.42);
  background: rgba(239, 68, 68, 0.12);
  color: #FCA5A5;
  font-size: 11px;
  line-height: 1.4;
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
      const { sessionId, execute, subscribeUpdates } = props
      const initial = getSessionState(sessionId)
      const [open, setOpen] = React.useState(false)
      const [popPos, setPopPos] = React.useState(null)
      const [active, setActive] = React.useState(initial.active)
      const [mode, setMode] = React.useState(initial.mode)
      const [busy, setBusy] = React.useState(false)
      const [confirmBurn, setConfirmBurn] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [hostWarning, setHostWarning] = React.useState(null)
      const wrapRef = React.useRef(null)
      const popRef = React.useRef(null)
      const executeRef = React.useRef(execute)
      executeRef.current = execute
      const sessionIdRef = React.useRef(sessionId)
      sessionIdRef.current = sessionId
      const statusInFlightRef = React.useRef(false)
      const suppressEventsUntilRef = React.useRef(0)
      const lastPassiveSyncRef = React.useRef(0)

      const applyHostStatus = React.useCallback(
        (text, forSessionId = sessionIdRef.current, { forceMode = false } = {}) => {
          const parsed = parseStatusJson(text)
          if (!parsed) return null
          if (parsed.defaults) {
            hostDefaults = { ...parsed.defaults }
          }
          const isCurrent = forSessionId === sessionIdRef.current
          if (isCurrent) {
            setHostWarning(parsed.warning || null)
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

      const fetchHostStatus = React.useCallback(
        (forSessionId = sessionIdRef.current, opts) => {
          if (!forSessionId || typeof executeRef.current !== 'function') return Promise.resolve(null)
          if (opts?.passive && (statusInFlightRef.current || Date.now() < suppressEventsUntilRef.current)) {
            return Promise.resolve(null)
          }
          statusInFlightRef.current = true
          // Suppress echo session/entry & session/updated events caused by executing `/incognito status json`.
          suppressEventsUntilRef.current = Date.now() + 1800
          return Promise.resolve(executeRef.current('/incognito status json'))
            .then(res => {
              if (res?.ok && res.value?.kind === 'success') {
                return applyHostStatus(res.value.text, forSessionId, opts)
              }
              return null
            })
            .catch(() => null)
            .finally(() => {
              statusInFlightRef.current = false
              suppressEventsUntilRef.current = Date.now() + 1800
            })
        },
        [applyHostStatus],
      )

      // Sync local React state & hydrate true host state on mount / session switch
      React.useEffect(() => {
        const targetSessionId = sessionId
        const next = getSessionState(targetSessionId)
        setActive(next.active)
        setMode({ ...next.mode })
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
        }
      }, [sessionId, fetchHostStatus])

      // Also refresh from host whenever the popover opens (catches CLI /incognito changes)
      React.useEffect(() => {
        if (!open || !sessionId) return
        fetchHostStatus(sessionId)
      }, [open, sessionId, fetchHostStatus])

      // Refresh on window focus, visibilitychange, and host-pushed session message updates (debounced & echo-suppressed)
      React.useEffect(() => {
        if (!sessionId) return
        let passiveTimer = null
        const sync = () => {
          if (sessionIdRef.current === sessionId) fetchHostStatus(sessionId)
        }
        const syncPassive = () => {
          if (sessionIdRef.current !== sessionId) return
          const now = Date.now()
          if (statusInFlightRef.current || now < suppressEventsUntilRef.current) return
          if (now - lastPassiveSyncRef.current < 3000) return
          if (passiveTimer !== null) clearTimeout(passiveTimer)
          passiveTimer = setTimeout(() => {
            passiveTimer = null
            if (sessionIdRef.current !== sessionId) return
            const t = Date.now()
            if (statusInFlightRef.current || t < suppressEventsUntilRef.current) return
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

      // Position fixed popover relative to header button; poll via rAF while open to catch pure-position shifts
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
          if (wrapRef.current) ro.observe(wrapRef.current)
          if (typeof document !== 'undefined' && document.body) ro.observe(document.body)
        }
        let rafId = null
        const tick = () => {
          update()
          rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(tick) : null
        }
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(tick)
        }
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

      const runCmd = async (line, onSuccess) => {
        const targetSessionId = sessionId
        setBusy(true)
        setNotice(null)
        try {
          const res = await executeRef.current(line)
          const stillCurrent = sessionIdRef.current === targetSessionId
          if (!res?.ok) {
            if (stillCurrent) setNotice({ err: true, text: res?.error?.message || '命令执行失败' })
            return
          }
          if (res.value === undefined) {
            if (stillCurrent) setNotice({ err: true, text: '未找到 /incognito 命令，请确认已重启 DSH。' })
            return
          }
          if (res.value?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: res.value.text || '执行出错' })
            return
          }
          onSuccess(res.value, { targetSessionId, stillCurrent })
        } catch (error) {
          if (sessionIdRef.current === targetSessionId) {
            setNotice({ err: true, text: String(error?.message || error) })
          }
        } finally {
          if (sessionIdRef.current === targetSessionId) {
            setBusy(false)
          }
        }
      }

      const onEnable = () => {
        const snapshot = { ...mode }
        runCmd(`/incognito on ${modeArgs(snapshot)}`, (_value, { targetSessionId, stillCurrent }) => {
          setSessionState(targetSessionId, { active: true, mode: snapshot, dirty: false })
          if (stillCurrent) {
            setActive(true)
            setNotice({ err: false, text: '已对本会话生效' })
          }
        })
      }

      const executeDisable = (disableMode, snapshot) => {
        // Never pass burn=on from the client; send `burn=off` when user turned burn off,
        // `confirm` only after explicit two-click confirmation, or bare `off` when host confirmed burn=off.
        const cmd =
          disableMode === 'burn-off'
            ? '/incognito off burn=off'
            : disableMode === 'confirm'
              ? '/incognito off confirm'
              : '/incognito off'
        runCmd(cmd, (value, { targetSessionId, stillCurrent }) => {
          setSessionState(targetSessionId, { active: false, mode: snapshot, dirty: false })
          if (stillCurrent) {
            setActive(false)
            setConfirmBurn(false)
            setNotice({ err: false, text: value?.text || '已退出无痕模式' })
          }
        })
      }

      const onDisable = async () => {
        const snapshot = { ...mode }
        if (!snapshot.burnAfterRead) {
          setConfirmBurn(false)
          executeDisable('burn-off', snapshot)
          return
        }
        if (confirmBurn) {
          setConfirmBurn(false)
          executeDisable('confirm', snapshot)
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
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
        if (sessionIdRef.current !== targetSessionId) return
        if (hostStatus && hostStatus.active === false) {
          setNotice({ err: false, text: '当前会话已不在无痕模式。' })
          return
        }
        if (hostStatus && hostStatus.mode && hostStatus.mode.burnAfterRead === false) {
          executeDisable('plain', { ...snapshot, burnAfterRead: false })
          return
        }
        setConfirmBurn(true)
        setNotice({
          err: true,
          text: hostStatus
            ? '宿主已开启阅后即焚：再次点击将退出无痕并永久删除整场会话本地记录（含开启无痕前的全部历史）。'
            : '无法确认宿主阅后即焚状态（按会删除处理）：再次点击将退出无痕并确认删除。',
        })
      }

      const onSaveDefault = () => {
        const snapshot = {
          injectMemory: Boolean(mode.injectMemory),
          writeMemory: Boolean(mode.writeMemory),
          burnAfterRead: Boolean(mode.burnAfterRead),
        }
        runCmd(`/incognito default ${modeArgs(snapshot)}`, (_value, { stillCurrent }) => {
          hostDefaults = snapshot
          if (stillCurrent) {
            setNotice({ err: false, text: '已保存到本机默认配置（incognito.config.json）' })
          }
        })
      }

      const onCheckStatus = () => {
        runCmd('/incognito status json', (value, { targetSessionId, stillCurrent }) => {
          const parsed = applyHostStatus(value?.text, targetSessionId, { forceMode: true })
          if (stillCurrent) {
            const summary = parsed
              ? parsed.active
                ? `已同步：无痕已开启（阅后即焚=${parsed.mode?.burnAfterRead ? '开' : '关'}）`
                : '已同步：当前会话未开启无痕'
              : '已与宿主状态同步'
            setNotice({ err: false, text: summary })
          }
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

      const popoverNode =
        open && popPos
          ? h(
              'div',
              {
                ref: popRef,
                className: 'dsh-incog-pop',
                role: 'dialog',
                'aria-label': '无痕模式设置',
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
                h('span', { className: 'dsh-incog-title' }, h(IncognitoIcon, { size: 15 }), '无痕模式'),
                h('span', { className: `dsh-incog-badge${active ? ' on' : ''}` }, active ? '本会话已开启' : '未开启'),
              ),
              hostWarning
                ? h('div', { className: 'dsh-incog-warn', role: 'alert' }, hostWarning.message)
                : null,
              h(
                'div',
                { className: 'dsh-incog-rows' },
                switchRow('injectMemory', '带入历史记忆', '关闭时不注入旧记忆并拦截检索工具'),
                switchRow('writeMemory', '写入共享记忆', '关闭时不上报 3111 并拦截写入工具'),
                switchRow('burnAfterRead', '阅后即焚', '开启时关闭/退出将永久删除整场会话（含开启前历史）'),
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
                      confirmBurn ? '确认退出并删除' : '退出无痕',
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
                  '刷新宿主状态',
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
        { ref: wrapRef, className: 'dsh-incog-wrap' },
        h(
          'button',
          {
            type: 'button',
            className: `dsh-incog-btn${active ? ' active' : ''}`,
            title: hostWarning
              ? `无痕模式告警：${hostWarning.message}`
              : active
                ? '无痕模式已开启（点击配置或退出）'
                : '无痕模式',
            'aria-label': '无痕模式',
            'aria-expanded': open,
            onClick: () => setOpen(v => !v),
          },
          h(IncognitoIcon, { size: 15 }),
          active ? h('span', null, '无痕中') : null,
          hostWarning
            ? h('span', { className: 'dsh-incog-dot warn' })
            : active
              ? h('span', { className: 'dsh-incog-dot' })
              : null,
        ),
        renderedPopover,
      )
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
        }
      })
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'incognito',
            order: -10,
            inject: sessionId => ({
              sessionId,
              execute: line => ctx.remote.commands.execute(sessionId, line, []),
              subscribeUpdates,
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
