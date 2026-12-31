import React, { useEffect, useRef } from 'react'

// Compact canvas-server controls, rendered in Excalidraw's top-right slot.
// Owns the icons, the keyboard shortcuts and their labels, so App only
// passes state and two callbacks.

export type ToolbarSyncStatus = 'idle' | 'syncing' | 'success' | 'error'

type Action = 'sync' | 'clear'

interface Props {
  isConnected: boolean
  syncStatus: ToolbarSyncStatus
  syncLabel: string
  syncDisabled: boolean
  clearDisabled: boolean
  onSync: () => void
  onClear: () => void
}

// Ctrl+Alt (Cmd+Alt on Mac) avoids Excalidraw's own keys:
// Ctrl+Shift+S saves a file and Alt+Shift+C copies as PNG.
const SHORTCUTS: Record<Action, { codes: string[]; key: string; aria: string }> = {
  sync: { codes: ['KeyS'], key: 'S', aria: 'Control+Alt+S' },
  clear: { codes: ['Backspace', 'Delete'], key: 'Backspace', aria: 'Control+Alt+Backspace' }
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
const MODIFIER_LABEL = IS_MAC ? '⌘⌥' : 'Ctrl+Alt+'

const shortcutLabel = (action: Action): string => MODIFIER_LABEL + SHORTCUTS[action].key

const actionForKey = (event: KeyboardEvent): Action | null => {
  if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey) return null
  const match = (Object.keys(SHORTCUTS) as Action[]).find((a) => SHORTCUTS[a].codes.includes(event.code))
  return match ?? null
}

// Do not steal keys while the user types (AltGr is Ctrl+Alt on some layouts).
const isTyping = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('input, textarea, [contenteditable="true"]') !== null

function useShortcuts(handlers: Record<Action, () => void>): void {
  // A ref keeps one window listener while the handlers change every render.
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const action = actionForKey(event)
      if (!action || isTyping(event.target)) return
      event.preventDefault()
      handlersRef.current[action]()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}

export function CanvasToolbar(props: Props): JSX.Element {
  const { isConnected, syncStatus, syncLabel, syncDisabled, clearDisabled, onSync, onClear } = props
  useShortcuts({
    sync: () => { if (!syncDisabled) onSync() },
    clear: () => { if (!clearDisabled) onClear() }
  })
  const connection = isConnected ? 'Connected' : 'Disconnected'

  return (
    <div className="canvas-toolbar" role="toolbar" aria-label="Canvas server">
      <span
        className={`status-dot status-${connection.toLowerCase()}`}
        title={`${connection} to the canvas server`}
        role="status"
        aria-label={connection}
      />
      <button
        type="button"
        className={`toolbar-btn sync-${syncStatus}`}
        onClick={onSync}
        disabled={syncDisabled}
        title={`Sync to backend (${shortcutLabel('sync')})\n${syncLabel}`}
        aria-label="Sync to Backend"
        aria-keyshortcuts={SHORTCUTS.sync.aria}
      >
        {SYNC_ICONS[syncStatus]}
      </button>
      <button
        type="button"
        className="toolbar-btn toolbar-btn-danger"
        onClick={onClear}
        disabled={clearDisabled}
        title={`Clear canvas (${shortcutLabel('clear')})`}
        aria-label="Clear Canvas"
        aria-keyshortcuts={SHORTCUTS.clear.aria}
      >
        {ICON_TRASH}
      </button>
    </div>
  )
}

// Icons: 24px stroke paths, drawn in currentColor so the theme sets the colour.
const iconProps = {
  width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true
}
const ICON_SYNC = (
  <svg {...iconProps}><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 21v-5h5" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5" /></svg>
)
const ICON_CHECK = (<svg {...iconProps}><path d="M20 6 9 17l-5-5" /></svg>)
const ICON_ALERT = (
  <svg {...iconProps}><circle cx="12" cy="12" r="9" /><path d="M12 8v4" /><path d="M12 16h.01" /></svg>
)
const ICON_TRASH = (
  <svg {...iconProps}><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /></svg>
)
const SYNC_ICONS: Record<ToolbarSyncStatus, JSX.Element> = {
  idle: ICON_SYNC, syncing: ICON_SYNC, success: ICON_CHECK, error: ICON_ALERT
}
