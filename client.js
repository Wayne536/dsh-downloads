/**
 * dsh-downloads — browser half: the floating downloads card in `shell.overlay`.
 *
 * The card polls the Host's read-only JSON route while it is mounted, so it
 * shows transfers started by any session, keeps rendering after a turn ends,
 * and offers its own paste-a-link entry point.
 */
window.__ModuleLoader__.load({
  id: 'dsh-downloads',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'downloads'
    const STATE_URL = '/plugins/dsh-downloads/state'
    const START_URL = '/plugins/dsh-downloads/start'
    const WATCH_URL = '/plugins/dsh-downloads/watch'
    const CANCEL_URL = '/plugins/dsh-downloads/cancel'
    const CLEAR_URL = '/plugins/dsh-downloads/clear'
    /** Poll cadence while a transfer runs, and while nothing does. */
    const ACTIVE_POLL_MS = 600
    const IDLE_POLL_MS = 2000

    const zh = {
      'panel.title': '下载',
      'panel.running': '进行中',
      'action.clear': '清除已完成',
      'action.cancel': '取消',
      'action.stopWatching': '停止监视',
      'action.collapse': '收起',
      'action.expand': '展开',
      'action.start': '下载',
      'action.starting': '添加中',
      'status.done': '已完成',
      'status.error': '失败',
      'status.cancelled': '已取消',
      'status.watching': '监视中',
      'meta.remaining': '剩',
      'meta.files': '个文件',
      'hint.url': '粘贴下载链接，或文件夹路径',
      'hint.location': '链接下载到「下载」文件夹，贴路径可监视',
      'hint.empty': '还没有下载任务',
      'hint.offline': '无法读取下载状态，正在重试…',
      'error.invalidUrl': '只支持 http(s) 链接',
      'error.invalidPath': '这个路径不存在',
      'error.forbidden': '请求被拒绝',
      'error.generic': '无法开始这个下载',
    }

    const en = {
      'panel.title': 'Downloads',
      'panel.running': 'active',
      'action.clear': 'Clear finished',
      'action.cancel': 'Cancel',
      'action.stopWatching': 'Stop watching',
      'action.collapse': 'Collapse',
      'action.expand': 'Expand',
      'action.start': 'Download',
      'action.starting': 'Adding',
      'status.done': 'Done',
      'status.error': 'Failed',
      'status.cancelled': 'Cancelled',
      'status.watching': 'Watching',
      'meta.remaining': 'left',
      'meta.files': 'files',
      'hint.url': 'Paste a link, or a folder path',
      'hint.location': 'Links save to Downloads; paste a path to watch',
      'hint.empty': 'No downloads yet',
      'hint.offline': "Can't read download state; retrying…",
      'error.invalidUrl': 'Only http(s) links are supported',
      'error.invalidPath': 'That path does not exist',
      'error.forbidden': 'The request was rejected',
      'error.generic': 'Could not start this download',
    }

    /** Human byte size. */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
    }

    /** Bytes per second as a rate label. */
    function formatSpeed(bytesPerSecond) {
      if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return ''
      return `${formatBytes(bytesPerSecond)}/s`
    }

    /** Seconds as a short remaining-time label. */
    function formatEta(seconds) {
      if (!Number.isFinite(seconds) || seconds < 0) return ''
      const total = Math.round(seconds)
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      const rest = total % 60
      if (minutes < 60) return `${minutes}:${String(rest).padStart(2, '0')}`
      const hours = Math.floor(minutes / 60)
      return `${hours}:${String(minutes % 60).padStart(2, '0')}`
    }

    /** Elapsed milliseconds as a short duration label. */
    function formatElapsed(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      return formatEta(ms / 1000)
    }

    const styles = {
      card: {
        position: 'absolute',
        right: '16px',
        bottom: '16px',
        width: '312px',
        maxWidth: 'calc(100vw - 32px)',
        display: 'flex',
        flexDirection: 'column',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        boxShadow: '0 10px 30px var(--dsw-alias-bg-mask-2)',
        overflow: 'hidden',
        fontFamily: 'inherit',
        fontSize: '12px',
        lineHeight: 1.45,
        outline: 'none',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '9px 10px 9px 12px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      title: { fontWeight: 600, fontSize: '12.5px' },
      count: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
      headerSpacer: { flex: '1 1 auto' },
      iconButton: {
        appearance: 'none',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        padding: '2px 4px',
        borderRadius: '6px',
        fontSize: '11px',
        lineHeight: 1.2,
        fontFamily: 'inherit',
      },
      clearButton: {
        appearance: 'none',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
        padding: '2px 4px',
        borderRadius: '6px',
        fontSize: '11px',
        fontFamily: 'inherit',
      },
      list: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '10px 12px 12px',
        maxHeight: '38vh',
        overflowY: 'auto',
        outline: 'none',
      },
      empty: {
        padding: '14px 12px 12px',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '11.5px',
      },
      row: { display: 'flex', flexDirection: 'column', gap: '5px' },
      rowTop: { display: 'flex', alignItems: 'center', gap: '6px' },
      name: {
        flex: '1 1 auto',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontWeight: 500,
      },
      cancel: {
        appearance: 'none',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
        fontSize: '13px',
        lineHeight: 1,
        padding: '0 2px',
        borderRadius: '4px',
        fontFamily: 'inherit',
      },
      track: {
        position: 'relative',
        height: '4px',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-skeleton)',
        overflow: 'hidden',
      },
      fill: { height: '100%', borderRadius: '999px', transition: 'width 240ms linear' },
      meta: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '11px',
      },
      metaDetail: {
        marginLeft: 'auto',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        maxWidth: '64%',
        textAlign: 'right',
      },
      addRow: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '9px 12px 10px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      form: { display: 'flex', alignItems: 'center', gap: '6px' },
      input: {
        flex: '1 1 auto',
        minWidth: 0,
        height: '28px',
        padding: '0 8px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
        fontSize: '12px',
      },
      submit: {
        appearance: 'none',
        height: '28px',
        padding: '0 10px',
        borderRadius: '8px',
        border: 'none',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary-inverted)',
        cursor: 'pointer',
        fontSize: '12px',
        fontFamily: 'inherit',
        flex: '0 0 auto',
      },
      hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '10.5px' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '11px' },
      pill: {
        position: 'absolute',
        right: '16px',
        bottom: '16px',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '7px 12px',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        boxShadow: '0 6px 20px var(--dsw-alias-bg-mask-2)',
        cursor: 'pointer',
        fontFamily: 'inherit',
        fontSize: '12px',
        lineHeight: 1.2,
      },
      pillBar: {
        display: 'inline-block',
        width: '44px',
        height: '4px',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-skeleton)',
        overflow: 'hidden',
        verticalAlign: 'middle',
      },
      launcher: {
        position: 'absolute',
        right: '16px',
        bottom: '16px',
        width: '32px',
        height: '32px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
        boxShadow: '0 4px 14px var(--dsw-alias-bg-mask-2)',
        cursor: 'pointer',
        padding: 0,
      },
    }

    /** The row's status word. */
    function statusLabel(item, t) {
      if (item.status === 'done') return t('status.done')
      if (item.status === 'error') return t('status.error')
      if (item.status === 'cancelled') return t('status.cancelled')
      if (item.kind === 'watch' || item.kind === 'watchdir') return t('status.watching')
      return ''
    }

    /** The row's right-hand detail. */
    function statusDetail(item, t) {
      const size = formatBytes(item.bytes)
      const speed = formatSpeed(item.speed)
      if (item.status === 'running') {
        if (item.kind === 'watchdir') {
          const parts = [`${item.files} ${t('meta.files')}`, size]
          if (speed !== '') parts.push(speed)
          return parts.join(' · ')
        }
        const parts = []
        if (item.percent !== null) parts.push(`${item.percent}%`)
        if (speed !== '') parts.push(speed)
        if (item.etaSec !== null) parts.push(`${t('meta.remaining')} ${formatEta(item.etaSec)}`)
        if (parts.length === 0) parts.push(size)
        return parts.join(' · ')
      }
      if (item.status === 'error') return item.error === null ? '' : item.error
      if (item.kind === 'watchdir') return `${item.files} ${t('meta.files')} · ${size}`
      if (item.status === 'cancelled') return size
      const elapsed = formatElapsed(item.elapsedMs)
      return elapsed === '' ? size : `${size} · ${elapsed}`
    }

    /** Whether typed text names a local path rather than a URL. */
    function looksLikePath(value) {
      return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/') || value.startsWith('~/')
    }

    /** The status color for one row: settled rows recede, only failure stays loud. */
    function statusColor(item) {
      if (item.status === 'error') return 'var(--dsw-alias-state-error-primary)'
      if (item.status === 'done') return 'var(--dsw-alias-label-secondary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    /**
     * One progress track. Only a running row may animate; a settled row either
     * shows its last fraction or a full bar once a total is known. Finished rows
     * use a neutral tone so they recede beside the running row's accent bar.
     */
    function ProgressTrack({ percent, status, label }) {
      const running = status === 'running'
      const sized = percent !== null && Number.isFinite(percent)
      const tone = status === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : running
          ? 'var(--dsw-alias-brand-primary)'
          : 'var(--dsw-alias-label-tertiary)'
      let width = '0%'
      if (sized) width = `${Math.max(2, Math.min(100, percent))}%`
      else if (running) width = '35%'
      else if (status === 'done') width = '100%'
      const animation = !sized && running ? 'dshDlSweep 1.5s ease-in-out infinite' : ''
      return h('div', {
        style: styles.track,
        role: 'progressbar',
        'aria-label': label,
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': sized ? Math.round(percent) : undefined,
      },
        h('div', {
          style: {
            height: '100%',
            borderRadius: '999px',
            transition: 'width 240ms linear',
            width,
            background: tone,
            ...(animation === '' ? {} : { animation }),
          },
        }),
      )
    }

    /** One download row. */
    function Row({ item, t, onCancel }) {
      const active = item.status === 'running'
      const action = item.kind === 'watch' ? t('action.stopWatching') : t('action.cancel')
      const detail = statusDetail(item, t)
      const quiet = item.status === 'done' || item.status === 'cancelled'
      return h('div', { style: styles.row, role: 'listitem' },
        h('div', { style: styles.rowTop },
          h('span', {
            style: quiet
              ? Object.assign({}, styles.name, { color: 'var(--dsw-alias-label-secondary)', fontWeight: 400 })
              : styles.name,
            title: item.path || item.name,
          }, item.label || item.name),
          active
            ? h('button', {
                type: 'button',
                style: styles.cancel,
                title: action,
                'aria-label': action,
                onClick: () => onCancel(item.id),
              }, '×')
            : null,
        ),
        h(ProgressTrack, { percent: item.percent, status: item.status, label: item.label || item.name }),
        h('div', { style: styles.meta },
          h('span', { style: { color: statusColor(item) } }, statusLabel(item, t)),
          h('span', { style: styles.metaDetail, title: detail }, detail),
        ),
      )
    }

    /** Small launcher glyph. */
    function Glyph() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
        h('path', {
          d: 'M8 2.5v7.2M5 7l3 3 3-3',
          stroke: 'var(--dsw-alias-brand-primary)',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M3.4 11.4v1.1c0 .6.5 1.1 1.1 1.1h7c.6 0 1.1-.5 1.1-1.1v-1.1',
          stroke: 'var(--dsw-alias-label-tertiary)',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      )
    }

    /** Localized text for a Host request error, falling back to its message. */
    function requestErrorText(t, code, message) {
      if (code === 'invalid_url') return t('error.invalidUrl')
      if (code === 'invalid_path') return t('error.invalidPath')
      if (code === 'forbidden') return t('error.forbidden')
      if (code === 'directory_failed' || code === 'start_failed' || code === 'watch_failed') return t('error.generic')
      return message
    }

    /** The floating panel; it renders a launcher until a transfer exists. */
    function DownloadsPanel(props) {
      const t = typeof props.t === 'function' ? props.t : key => en[key] || key
      const [items, setItems] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const [reachable, setReachable] = React.useState(true)
      const [draft, setDraft] = React.useState('')
      const [formError, setFormError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [nonce, setNonce] = React.useState(0)

      const launcherRef = React.useRef(null)
      const cardRef = React.useRef(null)
      const inputRef = React.useRef(null)
      const returnFocusRef = React.useRef(false)
      const countRef = React.useRef(0)

      React.useEffect(() => {
        let stopped = false
        let timer = null
        let controller = null
        const tick = async () => {
          let delay = IDLE_POLL_MS
          controller = new AbortController()
          try {
            const response = await fetch(STATE_URL, {
              signal: controller.signal,
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await response.json()
            if (stopped) return
            const rows = Array.isArray(data.items) ? data.items : []
            setItems(rows)
            setReachable(true)
            delay = rows.some(item => item.status === 'running') ? ACTIVE_POLL_MS : IDLE_POLL_MS
          } catch (pollError) {
            if (stopped || (pollError !== null && pollError !== undefined && pollError.name === 'AbortError')) return
            if (!stopped) setReachable(false)
            delay = 3000
          }
          if (!stopped) timer = window.setTimeout(tick, delay)
        }
        void tick()
        return () => {
          stopped = true
          if (timer !== null) window.clearTimeout(timer)
          if (controller !== null) controller.abort()
        }
      }, [nonce])

      React.useEffect(() => {
        const count = items.length
        if (count > 0 && countRef.current === 0) setOpen(true)
        countRef.current = count
      }, [items.length])

      React.useEffect(() => {
        if (open) {
          const target = items.length === 0 ? inputRef.current : cardRef.current
          if (target !== null) target.focus({ preventScroll: true })
          return
        }
        if (returnFocusRef.current && launcherRef.current !== null) {
          launcherRef.current.focus({ preventScroll: true })
          returnFocusRef.current = false
        }
      }, [open])

      const refresh = () => setNonce(value => value + 1)

      const collapse = () => {
        returnFocusRef.current = true
        setOpen(false)
      }

      const cancel = id => {
        setItems(current => current.map(item => (item.id === id ? { ...item, status: 'cancelled' } : item)))
        void fetch(CANCEL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ id }),
        }).catch(() => {})
      }

      const clearFinished = () => {
        setItems(current => current.filter(item => item.status === 'running'))
        void fetch(CLEAR_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: '{}',
        }).catch(() => {})
      }

      const submit = async event => {
        if (event !== undefined && event !== null) event.preventDefault()
        const value = draft.trim()
        if (value === '' || busy) return
        const watchPath = looksLikePath(value)
        setBusy(true)
        setFormError('')
        try {
          const response = await fetch(watchPath ? WATCH_URL : START_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(watchPath ? { path: value } : { url: value }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) {
            throw new Error(requestErrorText(t, data.code, typeof data.error === 'string' ? data.error : `HTTP ${response.status}`))
          }
          setDraft('')
          setOpen(true)
          refresh()
        } catch (submitError) {
          setFormError(submitError instanceof Error ? submitError.message : String(submitError))
        } finally {
          setBusy(false)
        }
      }

      const running = items.filter(item => item.status === 'running')
      const finished = items.length - running.length
      const sized = running.filter(item => item.percent !== null)
      const overall = sized.length > 0
        ? sized.reduce((sum, item) => sum + item.percent, 0) / sized.length
        : null

      const styleSheet = h('style', { key: 'dsh-downloads-keyframes' },
        '@keyframes dshDlSweep { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }'
        + '@media (prefers-reduced-motion: reduce) { @keyframes dshDlSweep { 0% { transform: none; } 100% { transform: none; } } }',
      )

      if (!open && items.length === 0) {
        return h(React.Fragment, null,
          styleSheet,
          h('button', {
            type: 'button',
            ref: launcherRef,
            style: styles.launcher,
            title: t('panel.title'),
            'aria-label': t('panel.title'),
            onClick: () => setOpen(true),
          }, h(Glyph)),
        )
      }

      if (!open) {
        const animation = overall === null ? 'dshDlSweep 1.5s ease-in-out infinite' : ''
        return h(React.Fragment, null,
          styleSheet,
          h('button', {
            type: 'button',
            ref: launcherRef,
            style: styles.pill,
            title: t('action.expand'),
            'aria-label': t('action.expand'),
            onClick: () => setOpen(true),
          },
            h('span', { style: { fontWeight: 600 } }, t('panel.title')),
            h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } },
              running.length > 0 ? String(running.length) : String(items.length)),
            running.length > 0
              ? h('span', { style: styles.pillBar },
                  h('span', {
                    style: {
                      display: 'block',
                      height: '100%',
                      width: overall === null ? '35%' : `${Math.max(2, Math.min(100, overall))}%`,
                      background: 'var(--dsw-alias-brand-primary)',
                      borderRadius: '999px',
                      ...(animation === '' ? {} : { animation }),
                    },
                  }),
                )
              : null,
          ),
        )
      }

      return h(React.Fragment, null,
        styleSheet,
        h('section', {
          style: styles.card,
          ref: cardRef,
          tabIndex: -1,
          role: 'region',
          'aria-label': t('panel.title'),
          'data-dsh-downloads': '',
        },
          h('div', { style: styles.header },
            h('span', { style: styles.title }, t('panel.title')),
            h('span', { style: styles.count },
              running.length > 0 ? `${running.length} ${t('panel.running')}` : ''),
            h('span', { style: styles.headerSpacer }),
            finished > 0
              ? h('button', {
                  type: 'button',
                  style: styles.clearButton,
                  onClick: clearFinished,
                }, t('action.clear'))
              : null,
            h('button', {
              type: 'button',
              style: styles.iconButton,
              title: t('action.collapse'),
              'aria-label': t('action.collapse'),
              onClick: collapse,
            }, '▾'),
          ),
          reachable
            ? null
            : h('div', { style: Object.assign({}, styles.empty, { paddingBottom: 0 }) }, t('hint.offline')),
          items.length === 0
            ? h('div', { style: styles.empty }, t('hint.empty'))
            : h('div', { style: styles.list, role: 'list', tabIndex: 0, 'aria-label': t('panel.title') },
                items.map(item => h(Row, { key: item.id, item, t, onCancel: cancel })),
              ),
          h('div', { style: styles.addRow },
            h('form', { style: styles.form, onSubmit: submit },
              h('input', {
                type: 'text',
                ref: inputRef,
                value: draft,
                placeholder: t('hint.url'),
                'aria-label': t('hint.url'),
                style: styles.input,
                onChange: event => setDraft(event.target.value),
                disabled: busy,
                spellCheck: false,
              }),
              h('button', {
                type: 'submit',
                style: Object.assign({}, styles.submit, busy ? { opacity: 0.6, cursor: 'default' } : {}),
                disabled: busy,
              }, busy ? t('action.starting') : t('action.start')),
            ),
            formError === ''
              ? h('div', { style: styles.hint }, t('hint.location'))
              : h('div', { style: styles.error }, formError),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-downloads: dictionaries')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'downloads.panel',
          order: 40,
          locale: NS,
        }, DownloadsPanel))
      },
    }
  },
})
