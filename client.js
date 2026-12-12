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
        let base = page
        if (typeof document !== 'undefined' && document.baseURI) {
          try {
            const declared = new URL(document.baseURI, page)
            if (declared.origin === page.origin) base = declared
          } catch {
            /* ignore */
          }
        }
        const root = new URL(base.href)
        const marker = root.pathname.indexOf('/plugins/')
        if (marker >= 0) {
          root.pathname = root.pathname.slice(0, marker + 1)
        } else if (!root.pathname.endsWith('/')) {
          root.pathname = `${root.pathname.replace(/\/[^/]*$/u, '')}/`
        }
        root.search = ''
        root.hash = ''
        return new URL(path.slice(1), root).toString()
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
      const initial = getSessionState(sessionId)
      const [open, setOpen] = React.useState(false)
      const [popPos, setPopPos] = React.useState(null)
      const [active, setActive] = React.useState(initial.active)
      const [mode, setMode] = React.useState(initial.mode)
      const [autoEnable, setAutoEnable] = React.useState(hostAutoEnable)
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
      const slotKindRef = React.useRef(slotKind)
      slotKindRef.current = slotKind
      const statusInFlightRef = React.useRef(false)
      const suppressEventsUntilRef = React.useRef(0)
      const lastPassiveSyncRef = React.useRef(0)

      const applyHostStatusData = React.useCallback(
        (parsed, forSessionId = sessionIdRef.current, { forceMode = false } = {}) => {
          if (!parsed) return null
          if (parsed.defaults) {
            hostDefaults = { ...parsed.defaults }
          }
          if (typeof parsed.autoEnable === 'boolean') {
            hostAutoEnable = parsed.autoEnable
          }
          const isCurrent = forSessionId === sessionIdRef.current
          if (isCurrent) {
            setHostWarning(parsed.warning || null)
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
          if (opts?.passive && (statusInFlightRef.current || Date.now() < suppressEventsUntilRef.current)) {
            return null
          }
          statusInFlightRef.current = true
          try {
            // Prefer silent host HTTP API (never writes command/run into the session log).
            const httpRes = await requestHostApi(`/dsh-incognito/api/status?sessionId=${encodeURIComponent(forSessionId)}`)
            if (httpRes.ok && httpRes.data) {
              return applyHostStatusData(normalizeStatusData(httpRes.data), forSessionId, opts)
            }
            // Fallback to slash command ONLY on active sessions (never pollute a blank hero session).
            if (httpRes.unavailable && slotKindRef.current !== 'hero' && typeof executeRef.current === 'function') {
              suppressEventsUntilRef.current = Date.now() + 1800
              const res = await executeRef.current('/incognito status json')
              if (res?.ok && res.value?.kind === 'success') {
                return applyHostStatus(res.value.text, forSessionId, opts)
              }
            }
            return null
          } catch {
            return null
          } finally {
            statusInFlightRef.current = false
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
        const next = getSessionState(targetSessionId)
        setActive(next.active)
        setMode({ ...next.mode })
        setAutoEnable(hostAutoEnable)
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

      const runCmdFallback = async (line, onSuccess) => {
        const targetSessionId = sessionId
        if (typeof executeRef.current !== 'function') {
          setNotice({ err: true, text: '无法连接到宿主插件，请确认已重启 DSH。' })
          return
        }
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
        }
      }

      const onEnable = async () => {
        const targetSessionId = sessionId
        const snapshot = { ...mode }
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/enable', {
            method: 'POST',
            body: { sessionId: targetSessionId, ...snapshot },
          })
          const stillCurrent = sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(`/incognito on ${modeArgs(snapshot)}`, (_value, { stillCurrent: sc }) => {
              setSessionState(targetSessionId, { active: true, mode: snapshot, dirty: false })
              if (sc) {
                setActive(true)
                setNotice({ err: false, text: '已对本会话生效' })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || '开启失败' })
            return
          }
          if (httpRes.data?.status) {
            applyHostStatusData(normalizeStatusData(httpRes.data.status), targetSessionId, { forceMode: true })
          } else {
            setSessionState(targetSessionId, { active: true, mode: snapshot, dirty: false })
            if (stillCurrent) setActive(true)
          }
          if (stillCurrent) {
            const rawText = String(httpRes.data?.text || '')
            const warnLine = rawText.split('\n').find(l => l.startsWith('警告：'))
            setNotice(warnLine ? { err: true, text: warnLine } : { err: false, text: '已对本会话生效' })
          }
        } finally {
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const executeDisable = async (disableMode, snapshot) => {
        const targetSessionId = sessionId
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
          const stillCurrent = sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(cmd, (value, { stillCurrent: sc }) => {
              setSessionState(targetSessionId, { active: false, mode: snapshot, dirty: false })
              if (sc) {
                setActive(false)
                setConfirmBurn(false)
                setNotice({ err: false, text: value?.text || '已退出无痕模式' })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || '退出失败' })
            return
          }
          setSessionState(targetSessionId, { active: false, mode: snapshot, dirty: false })
          if (stillCurrent) {
            setActive(false)
            setConfirmBurn(false)
            setNotice({ err: false, text: httpRes.data?.text || '已退出无痕模式' })
          }
        } finally {
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onDisable = async () => {
        const snapshot = { ...mode }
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
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
        if (sessionIdRef.current !== targetSessionId) return
        if (hostStatus && hostStatus.active === false) {
          setNotice({ err: false, text: '当前会话已不在无痕模式。' })
          return
        }
        if (hostStatus && hostStatus.mode && hostStatus.mode.burnAfterRead === false) {
          await executeDisable('plain', { ...snapshot, burnAfterRead: false })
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

      const onSaveDefault = async () => {
        const targetSessionId = sessionId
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
          const stillCurrent = sessionIdRef.current === targetSessionId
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
                if (sc) setNotice({ err: false, text: '已保存到本机默认配置（incognito.config.json）' })
              },
            )
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || '保存失败' })
            return
          }
          hostDefaults = {
            injectMemory: snapshot.injectMemory,
            writeMemory: snapshot.writeMemory,
            burnAfterRead: snapshot.burnAfterRead,
          }
          hostAutoEnable = snapshot.autoEnableNewSessions
          if (stillCurrent) setNotice({ err: false, text: '已保存到本机默认配置（incognito.config.json）' })
        } finally {
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onToggleAutoEnable = async () => {
        const targetSessionId = sessionId
        const nextAuto = !autoEnable
        setBusy(true)
        setNotice(null)
        try {
          const httpRes = await requestHostApi('/dsh-incognito/api/default', {
            method: 'POST',
            body: { autoEnableNewSessions: nextAuto },
          })
          const stillCurrent = sessionIdRef.current === targetSessionId
          if (httpRes.unavailable) {
            await runCmdFallback(`/incognito default auto=${nextAuto ? 'on' : 'off'}`, (_value, { stillCurrent: sc }) => {
              hostAutoEnable = nextAuto
              if (sc) {
                setAutoEnable(nextAuto)
                setNotice({ err: false, text: nextAuto ? '已开启：以后新建会话将自动进入无痕' : '已关闭：新建会话需手动点击右上角开启无痕' })
              }
            })
            return
          }
          if (!httpRes.ok || httpRes.data?.kind === 'error') {
            if (stillCurrent) setNotice({ err: true, text: httpRes.data?.text || httpRes.data?.error || '保存失败' })
            return
          }
          hostAutoEnable = nextAuto
          if (stillCurrent) {
            setAutoEnable(nextAuto)
            setNotice({ err: false, text: nextAuto ? '已开启：以后新建会话将自动进入无痕' : '已关闭：新建会话需手动点击右上角开启无痕' })
          }
        } finally {
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
      }

      const onCheckStatus = async () => {
        const targetSessionId = sessionId
        setBusy(true)
        setNotice(null)
        try {
          const parsed = await fetchHostStatus(targetSessionId, { forceMode: true })
          if (sessionIdRef.current === targetSessionId) {
            const summary = parsed
              ? parsed.active
                ? `已同步：无痕已开启（阅后即焚=${parsed.mode?.burnAfterRead ? '开' : '关'}）`
                : '已同步：当前会话未开启无痕'
              : '未能同步宿主状态，请确认已重启 DSH'
            setNotice({ err: !parsed, text: summary })
          }
        } finally {
          if (sessionIdRef.current === targetSessionId) setBusy(false)
        }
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
                h('span', { className: 'dsh-incog-auto-label' }, '新会话默认自动开启无痕'),
                h('span', { className: `dsh-incog-switch${autoEnable ? ' on' : ''}` }),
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
        { ref: wrapRef, className: 'dsh-incog-wrap', 'data-incog-slot': slotKind },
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
        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(measure)
          ro.observe(rootEl)
          const cornerEl = rootEl.querySelector('[data-conversation-header-corner]')
          if (cornerEl) ro.observe(cornerEl)
          const headerEl = rootEl.querySelector('header')
          if (headerEl) ro.observe(headerEl)
        }
        let mo = null
        if (typeof MutationObserver === 'function') {
          const headerEl = rootEl.querySelector('header') || rootEl
          mo = new MutationObserver(measure)
          mo.observe(headerEl, { childList: true, subtree: true, attributes: true })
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
    return module.exports
  },
})
