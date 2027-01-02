import React, { useState, useEffect, useRef } from 'react'
import {
  Excalidraw,
  convertToExcalidrawElements,
  CaptureUpdateAction,
  exportToBlob,
  exportToSvg,
  elementsOverlappingBBox,
  useHandleLibrary
} from '@excalidraw/excalidraw'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type {
  LibraryPersistedData,
  LibraryPersistenceAdapter
} from '@excalidraw/excalidraw/data/library'
import { convertMermaidToExcalidraw, DEFAULT_MERMAID_CONFIG } from './utils/mermaidConverter'
import {
  cleanElementForExcalidraw,
  prepareServerScene,
  assertScenePreserved,
  hasEdits,
  mergeUnsavedEdits
} from './utils/scene'
import { preloadCanvasFonts } from './utils/fonts'
import { CanvasToolbar } from './CanvasToolbar'
import type { ServerElement, UnsavedEdits } from './utils/scene'
import type { MermaidConfig } from '@excalidraw/mermaid-to-excalidraw'

const LIBRARY_STORAGE_KEY = 'excalidraw-canvas-library'

/**
 * Persists the user's library in this browser.
 *
 * The scene is in-memory by design, but the library is not scene data — it is a
 * user asset: shapes they added themselves, or a pack they installed from
 * libraries.excalidraw.com. Without an adapter the library panel resets to empty
 * on every reload, which makes it useless, and `useHandleLibrary` below needs one
 * to accept installs in the first place.
 */
const libraryAdapter: LibraryPersistenceAdapter = {
  load: () => {
    try {
      const raw = window.localStorage?.getItem(LIBRARY_STORAGE_KEY)
      return raw ? { libraryItems: JSON.parse(raw) } : null
    } catch (error) {
      console.warn('Failed to read library from localStorage:', error)
      return null
    }
  },
  save: (data: LibraryPersistedData) => {
    try {
      window.localStorage?.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(data.libraryItems))
    } catch (error) {
      // Most likely the 5MB quota, which a large icon pack can exceed. The
      // library stays usable for this session; it just will not survive reload.
      console.warn('Failed to save library to localStorage:', error)
    }
  }
}

/**
 * Takes an element link (`?element=<id>`) out of the URL before Excalidraw mounts.
 *
 * Excalidraw resolves the link once, while it mounts. Here the scene comes from
 * the server after that, so the lookup always runs on an empty scene and shows
 * "Linked object wasn't found". The link is resolved after the first scene loads.
 */
const takeElementLink = (): string | null => {
  const url = new URL(window.location.href)
  if (!url.searchParams.has('element')) return null
  const link = url.href
  url.searchParams.delete('element')
  window.history.replaceState(window.history.state, '', url)
  return link
}
let pendingElementLink = typeof window === 'undefined' ? null : takeElementLink()

// Type definitions
type ExcalidrawAPIRefValue = ExcalidrawImperativeAPI;

interface ExportImageOptions {
  background?: boolean;
  dark?: boolean;
  scale?: number;
  padding?: number;
  elementIds?: string[];
  frameId?: string;
  embedScene?: boolean;
}

interface WebSocketMessage {
  type: string;
  // Server scene revision after this message (see canvasRevision on the server).
  revision?: number;
  format?: 'png' | 'svg';
  background?: boolean;
  options?: ExportImageOptions;
  element?: ServerElement;
  elements?: ServerElement[];
  elementId?: string;
  count?: number;
  timestamp?: string;
  source?: string;
  mermaidDiagram?: string;
  config?: MermaidConfig;
  requestId?: string;
  syncId?: string;
  scrollToContent?: boolean;
  scrollToElementId?: string;
  scrollToElementIds?: string[];
  viewportZoomFactor?: number;
  zoom?: number;
  offsetX?: number;
  offsetY?: number;
}

interface ApiResponse {
  success: boolean;
  elements?: ServerElement[];
  element?: ServerElement;
  files?: Record<string, unknown>;
  count?: number;
  error?: string;
  message?: string;
  revision?: number;
}

type SyncStatus = 'idle' | 'syncing' | 'success' | 'error';
type SceneLoadStatus = 'loading' | 'ready' | 'failed';
const AUTO_SYNC_DEBOUNCE_MS = 1200;
// How often to check whether the user finished a drag or a text edit
const GESTURE_POLL_MS = 150;
// A refused sync reloads, merges and tries again, up to this many times
const MAX_SYNC_ATTEMPTS = 4;
const EDITED_HERE = -1;
const SCENE_MUTATIONS = new Set([
  'element_created', 'element_updated', 'element_deleted', 'elements_batch_created'
]);
// Excalidraw hides its theme toggle once the theme prop is set.
const UI_OPTIONS = { canvasActions: { toggleTheme: true } };

const withoutIds = (edits: UnsavedEdits, ids: string[]): UnsavedEdits => {
  for (const id of ids) {
    edits.edited.delete(id)
    edits.added.delete(id)
    edits.deleted.delete(id)
  }
  return edits
}

function App(): JSX.Element {
  const [excalidrawAPI, setExcalidrawAPI] = useState<ExcalidrawAPIRefValue | null>(null)
  // Ref so WS message handlers (captured in stale closures) always see the latest API instance
  const excalidrawAPIRef = useRef<ExcalidrawAPIRefValue | null>(null)
  useEffect(() => {
    excalidrawAPIRef.current = excalidrawAPI
  }, [excalidrawAPI])

  // Handles the `#addLibrary=...` callback that libraries.excalidraw.com sends
  // back after "Add to Excalidraw", and loads/saves the library through the
  // adapter above. Without this hook the Browse-libraries button opens the site
  // and correctly points it back here, but nothing receives what it returns —
  // the install silently does nothing.
  useHandleLibrary({ excalidrawAPI, adapter: libraryAdapter })
  const [isConnected, setIsConnected] = useState<boolean>(false)
  const websocketRef = useRef<WebSocket | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light'
    try {
      const saved = window.localStorage?.getItem('excalidraw-canvas-theme')
      if (saved === 'light' || saved === 'dark') return saved
    } catch (error) {
      console.warn('Failed to read theme from localStorage:', error)
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })

  // Sync state management
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle')
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null)
  const autoSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncInFlightRef = useRef<boolean>(false)
  const suppressAutoSyncCountRef = useRef<number>(0)
  const userInteractedRef = useRef<boolean>(false)
  // versionNonce of each element the server holds, as this tab shows it.
  // Excalidraw changes the nonce with every edit, so a difference is an unsaved
  // edit. EDITED_HERE marks an element whose edit is not saved yet. Excalidraw
  // calls onChange on every re-render, including the one each sync causes, so
  // autosync only runs when the scene differs from this.
  const serverNoncesRef = useRef<Map<string, number>>(new Map())
  // Server revision of the scene this tab shows. Sent with each sync so the
  // server can refuse to overwrite changes this tab has not seen.
  const sceneRevisionRef = useRef<number | null>(null)
  // Newest revision the server told this tab about
  const latestRevisionRef = useRef<number>(0)
  const rememberRevision = (revision: unknown): void => {
    sceneRevisionRef.current = typeof revision === 'number' ? revision : null
  }
  const noteLatestRevision = (revision: unknown): void => {
    if (typeof revision === 'number') latestRevisionRef.current = Math.max(latestRevisionRef.current, revision)
  }
  // The sync the server has not confirmed yet, by HTTP response or WebSocket
  const pendingSyncRef = useRef<{ id: string; nonces: Map<string, number> } | null>(null)
  const refreshRef = useRef<Promise<void> | null>(null)
  // Image files the server already holds, so each sync uploads only new ones
  const serverFileIdsRef = useRef<Set<string>>(new Set())
  const lastReportedSelectionRef = useRef<string>('')
  const rememberServerFiles = (files: unknown): void => {
    const list = Array.isArray(files) ? files : Object.values((files as Record<string, unknown>) || {})
    for (const file of list as { id?: unknown }[]) {
      if (typeof file?.id === 'string') serverFileIdsRef.current.add(file.id)
    }
  }
  const [sceneLoadStatus, setSceneLoadStatus] = useState<SceneLoadStatus>('loading')
  const sceneLoadStatusRef = useRef<SceneLoadStatus>('loading')
  const sceneGenerationRef = useRef(0)

  const pauseSceneSync = (status: SceneLoadStatus = 'loading'): number => {
    sceneGenerationRef.current += 1
    sceneLoadStatusRef.current = status
    setSceneLoadStatus(status)
    if (autoSyncTimerRef.current) {
      clearTimeout(autoSyncTimerRef.current)
      autoSyncTimerRef.current = null
    }
    return sceneGenerationRef.current
  }

  const failSceneLoad = (error: unknown, generation = sceneGenerationRef.current): void => {
    if (generation !== sceneGenerationRef.current) return
    console.error('Scene load failed; backend sync is paused:', error)
    pauseSceneSync('failed')
  }

  const canSyncScene = (): boolean =>
    sceneLoadStatusRef.current === 'ready' && websocketRef.current?.readyState === WebSocket.OPEN

  const applySceneUpdateWithoutAutoSync = (
    api: ExcalidrawImperativeAPI,
    scene: Parameters<ExcalidrawImperativeAPI['updateScene']>[0]
  ): void => {
    suppressAutoSyncCountRef.current += 1
    try {
      api.updateScene(scene)
    } finally {
      setTimeout(() => {
        suppressAutoSyncCountRef.current = Math.max(0, suppressAutoSyncCountRef.current - 1)
      }, 0)
    }
  }

  const unsavedEdits = (): UnsavedEdits => {
    const edits: UnsavedEdits = { edited: new Set(), added: new Set(), deleted: new Set() }
    const api = excalidrawAPIRef.current
    // A tab nobody touched has nothing of its own to protect
    if (!api || !userInteractedRef.current) return edits
    const current = api.getSceneElements()
    for (const element of current) {
      const nonce = serverNoncesRef.current.get(element.id)
      if (nonce === undefined) edits.added.add(element.id)
      else if (nonce !== element.versionNonce) edits.edited.add(element.id)
    }
    const currentIds = new Set(current.map(el => el.id))
    for (const id of serverNoncesRef.current.keys()) {
      if (!currentIds.has(id)) edits.deleted.add(id)
    }
    return edits
  }

  // `unsaved` names the elements of `incoming` that the server does not hold in
  // this form, so they stay unsaved after the scene is replaced.
  const applyServerScene = (
    incoming: readonly Partial<ExcalidrawElement>[],
    generation: number,
    files?: Record<string, unknown>,
    opts: { refreshDimensions?: boolean; unsaved?: UnsavedEdits } = {}
  ): void => {
    const api = excalidrawAPIRef.current
    if (!api || generation !== sceneGenerationRef.current) return
    // Prepare everything before replacing the visible scene. restoreElements()
    // can silently filter elements, so both conversion and API readback need checks.
    const prepared = prepareServerScene(incoming, opts)
    const previous = api.getSceneElementsIncludingDeleted()
    try {
      if (files) {
        api.addFiles(Object.values(files) as Parameters<typeof api.addFiles>[0])
        rememberServerFiles(files)
      }
      applySceneUpdateWithoutAutoSync(api, { elements: prepared, captureUpdate: CaptureUpdateAction.NEVER })
      assertScenePreserved(prepared, api.getSceneElements())
      const nonces = new Map<string, number>()
      for (const element of api.getSceneElements()) {
        if (opts.unsaved?.added.has(element.id)) continue
        nonces.set(element.id, opts.unsaved?.edited.has(element.id) ? EDITED_HERE : element.versionNonce)
      }
      opts.unsaved?.deleted.forEach(id => nonces.set(id, EDITED_HERE))
      serverNoncesRef.current = nonces
    } catch (error) {
      applySceneUpdateWithoutAutoSync(api, { elements: previous, captureUpdate: CaptureUpdateAction.NEVER })
      throw error
    }
    sceneLoadStatusRef.current = 'ready'
    setSceneLoadStatus('ready')
    // Replacing the scene cancelled the autosync that would have saved these
    if (opts.unsaved && hasEdits(opts.unsaved)) queueAutoSync()
    if (pendingElementLink) {
      const link = pendingElementLink
      pendingElementLink = null
      // Put the link back so the address bar still shows it
      window.history.replaceState(window.history.state, '', link)
      api.scrollToContent(link, { animate: false })
    }
  }

  // Replace the scene with a complete server scene, keeping unsaved edits.
  const applyFullScene = (
    elements: readonly ServerElement[],
    revision: unknown,
    generation: number,
    files?: Record<string, unknown>
  ): void => {
    const api = excalidrawAPIRef.current
    if (!api || generation !== sceneGenerationRef.current) return
    const incoming = elements.map(cleanElementForExcalidraw)
    const edits = unsavedEdits()
    if (hasEdits(edits)) {
      // Expand shorthand labels first, so they are matched by their own ids
      const { elements: merged, unsaved } = mergeUnsavedEdits(
        prepareServerScene(incoming), api.getSceneElements(), edits
      )
      applyServerScene(merged, generation, files, { refreshDimensions: true, unsaved })
    } else {
      applyServerScene(incoming, generation, files)
    }
    rememberRevision(revision)
  }

  // Replacing the scene in the middle of a drag or a text edit would break it
  const isUserMidEdit = (): boolean => {
    const state = excalidrawAPIRef.current?.getAppState()
    return Boolean(state && (state.cursorButton === 'down' || state.newElement || state.multiElement ||
      state.editingTextElement || state.resizingElement || state.selectedElementsAreBeingDragged))
  }

  // Catch up with the server without pausing the editor. Until this finishes the
  // tab keeps its old revision, so the server refuses any sync it sends.
  const refreshScene = (): Promise<void> => {
    refreshRef.current ??= catchUpWithServer().finally(() => { refreshRef.current = null })
    return refreshRef.current
  }

  // The server may have changed while a full load was running
  const refreshIfBehind = (): void => {
    const current = sceneRevisionRef.current
    if (current !== null && current < latestRevisionRef.current) void refreshScene()
  }

  const catchUpWithServer = async (): Promise<void> => {
    const socket = websocketRef.current
    const stopped = (): boolean => websocketRef.current !== socket || !canSyncScene()
    try {
      while (!stopped()) {
        const response = await fetch('/api/elements', { signal: AbortSignal.timeout(10000) })
        const result: ApiResponse = await response.json()
        if (!response.ok || !result.success || !Array.isArray(result.elements)) {
          throw new Error(result.error || 'Invalid scene response')
        }
        let files: Record<string, unknown> | undefined
        if (result.elements.some(el => el.fileId && !serverFileIdsRef.current.has(el.fileId))) {
          const filesResponse = await fetch('/api/files', { signal: AbortSignal.timeout(10000) })
          files = (await filesResponse.json() as ApiResponse).files
          if (!filesResponse.ok || !files) throw new Error('Could not load scene files')
        }
        while (!stopped() && isUserMidEdit()) {
          await new Promise(resolve => setTimeout(resolve, GESTURE_POLL_MS))
        }
        if (stopped()) return
        const current = sceneRevisionRef.current
        if (typeof result.revision !== 'number' || current === null || result.revision > current) {
          applyFullScene(result.elements, result.revision, pauseSceneSync(), files)
        }
        // More changes can arrive while this one loads
        if (sceneRevisionRef.current === null || sceneRevisionRef.current >= latestRevisionRef.current) return
      }
    } catch (error) {
      if (!stopped()) failSceneLoad(error)
    }
  }

  useEffect(() => {
    return () => {
      if (autoSyncTimerRef.current) {
        clearTimeout(autoSyncTimerRef.current)
      }
    }
  }, [])

  // The first scene waits for the Latin fonts (preloadCanvasFonts). Fonts
  // that arrive later, such as CJK subsets or a preload that timed out, find
  // text already measured with a fallback font, which leaves it clipped.
  // Excalidraw itself only redraws then, so re-measure once fonts load.
  useEffect(() => {
    const fontSet = document.fonts
    if (!fontSet?.addEventListener) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const remeasureText = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const api = excalidrawAPIRef.current
        if (!api || sceneLoadStatusRef.current !== 'ready') return
        const current = api.getSceneElements()
        if (!current.some(el => el.type === 'text')) return
        try {
          applyServerScene(current, sceneGenerationRef.current, undefined, {
            refreshDimensions: true,
            unsaved: unsavedEdits()
          })
        } catch (error) {
          console.warn('Could not re-measure text after fonts loaded:', error)
        }
      }, 50)
    }
    fontSet.addEventListener('loadingdone', remeasureText)
    return () => {
      fontSet.removeEventListener('loadingdone', remeasureText)
      clearTimeout(timer)
    }
  }, [])

  // WebSocket connection
  useEffect(() => {
    connectWebSocket()
    return () => {
      sceneGenerationRef.current += 1
      sceneLoadStatusRef.current = 'loading'
      const socket = websocketRef.current
      websocketRef.current = null
      socket?.close()
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
    }
  }, [])

  // Load existing elements when Excalidraw API becomes available
  useEffect(() => {
    if (excalidrawAPI) {
      // initial_elements may arrive before the API exists. HTTP is the fallback;
      // later WebSocket scenes invalidate this request through its generation.
      if (sceneLoadStatusRef.current !== 'ready') void loadExistingElements()
    }
  }, [excalidrawAPI])

  const loadExistingElements = async (): Promise<void> => {
    if (!excalidrawAPIRef.current) return
    const generation = pauseSceneSync()
    try {
      const response = await fetch('/api/elements', { signal: AbortSignal.timeout(10000) })
      const result: ApiResponse = await response.json()
      if (generation !== sceneGenerationRef.current) return
      if (!response.ok || !result.success || !Array.isArray(result.elements)) {
        throw new Error(result.error || 'Invalid scene response')
      }
      const filesResponse = await fetch('/api/files', { signal: AbortSignal.timeout(10000) })
      const filesResult = await filesResponse.json() as ApiResponse
      if (generation !== sceneGenerationRef.current) return
      if (!filesResponse.ok || !filesResult.files) {
        throw new Error('Could not load scene files')
      }
      await preloadCanvasFonts()
      if (generation !== sceneGenerationRef.current) return
      applyFullScene(result.elements, result.revision, generation, filesResult.files)
      refreshIfBehind()
    } catch (error) {
      failSceneLoad(error, generation)
    }
  }

  const connectWebSocket = (): void => {
    // Guard CONNECTING too: the mount effect and the excalidrawAPI effect can
    // both run before the first socket opens, orphaning a live duplicate
    // connection whose handlers then process every broadcast twice.
    if (websocketRef.current &&
        (websocketRef.current.readyState === WebSocket.CONNECTING ||
         websocketRef.current.readyState === WebSocket.OPEN)) {
      return
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}`

    const socket = new WebSocket(wsUrl)
    websocketRef.current = socket

    socket.onopen = () => {
      if (websocketRef.current !== socket) return
      setIsConnected(true)
      // A restarted server counts from zero again
      latestRevisionRef.current = 0
      void loadExistingElements()
    }

    socket.onmessage = (event: MessageEvent) => {
      if (websocketRef.current !== socket) return
      try {
        const data: WebSocketMessage = JSON.parse(event.data)
        void handleWebSocketMessage(data)
      } catch (error) {
        failSceneLoad(error)
      }
    }

    socket.onclose = (event: CloseEvent) => {
      if (websocketRef.current !== socket) return
      setIsConnected(false)
      pauseSceneSync()

      // Reconnect after 3 seconds if not a clean close
      if (event.code !== 1000) {
        reconnectTimerRef.current = setTimeout(connectWebSocket, 3000)
      }
    }

    socket.onerror = (error: Event) => {
      if (websocketRef.current !== socket) return
      console.error('WebSocket error:', error)
      setIsConnected(false)
      pauseSceneSync()
    }
  }

  const handleWebSocketMessage = async (data: WebSocketMessage): Promise<void> => {
    const excalidrawAPI = excalidrawAPIRef.current
    if (!excalidrawAPI) {
      return
    }

    if (SCENE_MUTATIONS.has(data.type) && sceneLoadStatusRef.current !== 'ready') {
      // An incremental event cannot prove that a failed or pending full load
      // was complete. Fetch the current full scene instead of reopening sync.
      void loadExistingElements()
      return
    }

    if ((SCENE_MUTATIONS.has(data.type) || data.type === 'canvas_cleared') &&
        sceneLoadStatusRef.current === 'ready' && typeof data.revision === 'number') {
      noteLatestRevision(data.revision)
      const current = sceneRevisionRef.current
      // A full load already included this change
      if (current !== null && data.revision <= current) return
      // A gap means this tab missed a change. A clear needs no earlier scene.
      if (data.type !== 'canvas_cleared' && (current === null || data.revision !== current + 1)) {
        void refreshScene()
        return
      }
    }

    try {
      const currentElements = excalidrawAPI.getSceneElements()
      const mergeAndApplySceneElements = (incomingElements: Partial<ExcalidrawElement>[]): void => {
        if (incomingElements.length === 0) return

        const incomingById = new Map<string, Partial<ExcalidrawElement>>()
        incomingElements.forEach((element) => {
          if (element.id) {
            incomingById.set(element.id, element)
          }
        })

        const mergedElements: Partial<ExcalidrawElement>[] = currentElements.map((element) => {
          const incoming = incomingById.get(element.id)
          if (!incoming) return element
          incomingById.delete(element.id)
          return { ...element, ...incoming }
        })

        mergedElements.push(...incomingById.values())

        // `refreshDimensions` re-wraps bound text from its `originalText`. An
        // update can resize a container (`update_element` with a new width),
        // and without this the label keeps the line breaks computed for the old
        // box — the shape grows, the text stays broken where it was.
        applyServerScene(mergedElements, pauseSceneSync(), undefined, {
          refreshDimensions: true,
          unsaved: withoutIds(unsavedEdits(), incomingElements.map(el => el.id!))
        })
      }

      switch (data.type) {
        case 'initial_elements':
          {
            const generation = pauseSceneSync()
            if (!Array.isArray(data.elements)) throw new Error('Invalid initial scene')
            // Measure the first scene with the real fonts, not a fallback
            await preloadCanvasFonts()
            if (generation !== sceneGenerationRef.current) return
            applyFullScene(data.elements, data.revision, generation, (data as any).files)
            refreshIfBehind()
          }
          break

        case 'files_added':
          if (Array.isArray((data as any).files)) {
            excalidrawAPI.addFiles((data as any).files)
            rememberServerFiles((data as any).files)
          }
          break

        case 'file_deleted':
          // Upload it again if an image on the canvas still uses it
          if (typeof (data as any).fileId === 'string') {
            serverFileIdsRef.current.delete((data as any).fileId)
          }
          break

        case 'element_created':
          if (!data.element) throw new Error('Missing created element')
          if (data.element) {
            const cleanedNewElement = cleanElementForExcalidraw(data.element)
            // Rebuild against full scene so text/container bindings remain intact.
            mergeAndApplySceneElements([cleanedNewElement])
          }
          break

        case 'element_updated':
          if (!data.element) throw new Error('Missing updated element')
          if (data.element) {
            const cleanedUpdatedElement = cleanElementForExcalidraw(data.element)
            // Convert with full scene context so text metrics/container placement can refresh.
            mergeAndApplySceneElements([cleanedUpdatedElement])
          }
          break

        case 'element_deleted':
          if (!data.elementId) throw new Error('Missing deleted element ID')
          if (data.elementId) {
            const filteredElements = currentElements.filter(el => el.id !== data.elementId)
            applyServerScene(filteredElements, pauseSceneSync(), undefined, {
              unsaved: withoutIds(unsavedEdits(), [data.elementId])
            })
          }
          break

        case 'elements_batch_created':
          if (!Array.isArray(data.elements)) throw new Error('Invalid element batch')
          if (data.elements) {
            const cleanedBatchElements = data.elements.map(cleanElementForExcalidraw)
            mergeAndApplySceneElements(cleanedBatchElements)
          }
          break

        case 'elements_synced':
          if (data.syncId && data.syncId === pendingSyncRef.current?.id) {
            confirmSync(data.syncId, data.revision)
            if (sceneLoadStatusRef.current === 'ready') break
          }
          // Another tab synced. The message has no elements, so get the scene.
          // A load that is still running checks for this when it finishes. A
          // failed tab keeps its "Retry loading".
          noteLatestRevision(data.revision)
          if (sceneLoadStatusRef.current === 'ready' && typeof data.revision === 'number' &&
              data.revision > (sceneRevisionRef.current ?? -1)) {
            void refreshScene()
          }
          break

        case 'sync_status':
          console.log(`Server sync status: ${data.count} elements`)
          break

        case 'canvas_cleared':
          console.log('Canvas cleared by server')
          applyServerScene([], pauseSceneSync())
          break

        case 'export_image_request':
          if (data.requestId) {
            try {
              if (!canSyncScene()) throw new Error('Scene is not fully loaded; export is paused')
              // Same option surface as the headless renderer (renderer:'node'),
              // so `--renderer browser` accepts identical flags.
              const opts = data.options ?? {}
              const embedScene = opts.embedScene === true
              if (embedScene && data.format !== 'png') throw new Error('embedScene is only supported for PNG exports')
              const allElements = excalidrawAPI.getSceneElements()
              const wanted = opts.elementIds ? new Set(opts.elementIds) : null
              const elements = wanted
                ? allElements.filter(el => wanted.has(el.id) || (el.type === 'text' && (el as any).containerId && wanted.has((el as any).containerId)))
                : allElements
              const exportingFrame = opts.frameId
                ? (allElements.find(el => el.id === opts.frameId && (el.type === 'frame' || el.type === 'magicframe')) as any) ?? null
                : null
              if (opts.frameId && !exportingFrame) throw new Error(`Unknown frame id: ${opts.frameId}`)
              let exportElements = embedScene && exportingFrame
                ? elementsOverlappingBBox({ elements, bounds: exportingFrame, type: 'overlap' })
                  .filter((el: ExcalidrawElement) => !el.frameId || el.frameId === exportingFrame.id)
                : elements
              if (embedScene) {
                const exportedIds = new Set(exportElements.map((el: ExcalidrawElement) => el.id))
                exportElements = exportElements.map((el: ExcalidrawElement) =>
                  el.frameId && !exportedIds.has(el.frameId) ? { ...el, frameId: null } : el)
              }
              const appState = excalidrawAPI.getAppState()
              const exportAppState = {
                ...appState,
                exportBackground: data.background !== false,
                exportEmbedScene: embedScene,
                ...(opts.dark !== undefined ? { exportWithDarkMode: opts.dark } : {}),
                exportScale: opts.scale ?? 1
              }
              const files = excalidrawAPI.getFiles()

              if (data.format === 'svg') {
                const svg = await exportToSvg({
                  elements,
                  appState: exportAppState,
                  files,
                  exportPadding: opts.padding,
                  exportingFrame
                })
                const svgString = new XMLSerializer().serializeToString(svg)
                await fetch('/api/export/image/result', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    requestId: data.requestId,
                    format: 'svg',
                    data: svgString
                  })
                })
              } else {
                const blob = await exportToBlob({
                  elements: exportElements,
                  appState: exportAppState,
                  files,
                  mimeType: 'image/png',
                  exportPadding: opts.padding,
                  exportingFrame
                })
                const reader = new FileReader()
                reader.onload = async () => {
                  try {
                    const resultString = reader.result as string
                    const base64 = resultString?.split(',')[1]
                    if (!base64) {
                      throw new Error('Could not extract base64 data from result')
                    }
                    await fetch('/api/export/image/result', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        requestId: data.requestId,
                        format: 'png',
                        data: base64
                      })
                    })
                  } catch (readerError) {
                    console.error('Image export (FileReader) failed:', readerError)
                    await fetch('/api/export/image/result', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        requestId: data.requestId,
                        error: (readerError as Error).message
                      })
                    }).catch(() => { })
                  }
                }
                reader.onerror = async () => {
                  console.error('FileReader error:', reader.error)
                  await fetch('/api/export/image/result', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      requestId: data.requestId,
                      error: reader.error?.message || 'FileReader failed'
                    })
                  }).catch(() => { })
                }
                reader.readAsDataURL(blob)
              }
            } catch (exportError) {
              console.error('Image export failed:', exportError)
              await fetch('/api/export/image/result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: data.requestId,
                  error: (exportError as Error).message
                })
              })
            }
          }
          break

        case 'set_viewport':
          console.log('Received viewport control request', data)
          if (data.requestId) {
            try {
              if (data.scrollToContent) {
                const allElements = excalidrawAPI.getSceneElements()
                if (allElements.length > 0) {
                  excalidrawAPI.scrollToContent(allElements, {
                    fitToViewport: true,
                    viewportZoomFactor: data.viewportZoomFactor,
                    animate: true
                  })
                }
              } else if (data.scrollToElementIds !== undefined) {
                if (!Array.isArray(data.scrollToElementIds) ||
                    data.scrollToElementIds.length === 0 ||
                    !data.scrollToElementIds.every(id => typeof id === 'string' && id.length > 0)) {
                  throw new Error('scrollToElementIds must be a non-empty array of element IDs')
                }
                const allElements = excalidrawAPI.getSceneElements()
                const requestedIds = new Set(data.scrollToElementIds)
                const targetElements = allElements.filter(el => requestedIds.has(el.id))
                const foundIds = new Set(targetElements.map(el => el.id))
                const missingIds = data.scrollToElementIds.filter(id => !foundIds.has(id))
                if (missingIds.length > 0) {
                  throw new Error(`Elements not found for IDs: ${missingIds.join(', ')}`)
                }
                excalidrawAPI.scrollToContent(targetElements, {
                  fitToViewport: true,
                  viewportZoomFactor: data.viewportZoomFactor,
                  animate: true
                })
              } else if (data.scrollToElementId) {
                const allElements = excalidrawAPI.getSceneElements()
                const targetElement = allElements.find(el => el.id === data.scrollToElementId)
                if (targetElement) {
                  excalidrawAPI.scrollToContent([targetElement], { fitToViewport: false, animate: true })
                } else {
                  throw new Error(`Element ${data.scrollToElementId} not found`)
                }
              } else {
                // Direct zoom/scroll control
                const appState: any = {}
                if (data.zoom !== undefined) {
                  appState.zoom = { value: data.zoom }
                }
                if (data.offsetX !== undefined) {
                  appState.scrollX = data.offsetX
                }
                if (data.offsetY !== undefined) {
                  appState.scrollY = data.offsetY
                }
                if (Object.keys(appState).length > 0) {
                  applySceneUpdateWithoutAutoSync(excalidrawAPI, { appState })
                }
              }

              await fetch('/api/viewport/result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: data.requestId,
                  success: true,
                  message: 'Viewport updated'
                })
              })
            } catch (viewportError) {
              console.error('Viewport control failed:', viewportError)
              await fetch('/api/viewport/result', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestId: data.requestId,
                  error: (viewportError as Error).message
                })
              }).catch(() => { })
            }
          }
          break

        case 'mermaid_convert':
          console.log('Received Mermaid conversion request from MCP')
          if (data.mermaidDiagram) {
            try {
              if (!canSyncScene()) throw new Error('Scene is not fully loaded; Mermaid import is paused')
              const result = await convertMermaidToExcalidraw(data.mermaidDiagram, data.config || DEFAULT_MERMAID_CONFIG)
              if (result.error) {
                console.error('Mermaid conversion error:', result.error)
                return
              }

              if (result.elements && result.elements.length > 0) {
                if (sceneLoadStatusRef.current === 'failed' || websocketRef.current?.readyState !== WebSocket.OPEN) return
                // Every open tab converts the diagram. Only one may add it.
                if (data.requestId) {
                  const claim = await fetch(`/api/elements/from-mermaid/${encodeURIComponent(data.requestId)}/claim`, { method: 'POST' })
                  if (!claim.ok) return
                }
                // The diagram is now an unsaved edit of this tab. If the scene
                // changes before it is saved, the merge keeps it.
                userInteractedRef.current = true
                // Regenerate ids so repeated conversions of the same diagram
                // (mermaid emits stable ids like "A", "B") can't collide with
                // elements already on the canvas.
                const convertedElements = convertToExcalidrawElements([...result.elements] as Parameters<typeof convertToExcalidrawElements>[0], { regenerateIds: true })
                // Merge with the existing scene — updateScene() replaces the
                // element list wholesale, and syncToBackend() would otherwise
                // propagate that wipe to the server.
                applySceneUpdateWithoutAutoSync(excalidrawAPI, {
                  elements: [...excalidrawAPI.getSceneElements(), ...convertedElements],
                  captureUpdate: CaptureUpdateAction.IMMEDIATELY
                })

                if (result.files) {
                  excalidrawAPI.addFiles(Object.values(result.files))
                }

                console.log('Mermaid diagram converted successfully:', result.elements.length, 'elements')

                // Sync to backend automatically after creating elements
                await syncToBackend()
              }
            } catch (error) {
              console.error('Error converting Mermaid diagram from WebSocket:', error)
            }
          }
          break

        default:
          console.log('Unknown WebSocket message type:', data.type)
      }
      if (data.type === 'canvas_cleared' || SCENE_MUTATIONS.has(data.type)) {
        rememberRevision(data.revision)
        noteLatestRevision(data.revision)
      }
    } catch (error) {
      console.error('Error processing WebSocket message:', error, data)
      if (data.type === 'initial_elements' || data.type === 'canvas_cleared' || SCENE_MUTATIONS.has(data.type)) {
        failSceneLoad(error)
      }
    }
  }

  // Data format conversion for backend
  const convertToBackendFormat = (element: ExcalidrawElement): ServerElement => {
    return {
      ...element
    } as ServerElement
  }

  // Format sync time display
  const formatSyncTime = (time: Date | null): string => {
    if (!time) return ''
    return time.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  }

  // The server saved this tab's sync. Its WebSocket message and its HTTP
  // response can arrive in either order; whichever is first counts.
  const confirmSync = (id: string, revision: unknown): void => {
    const pending = pendingSyncRef.current
    if (pending?.id !== id) return
    pendingSyncRef.current = null
    // A newer full scene may already be on screen. Never step back from it.
    if (typeof revision === 'number' && revision <= (sceneRevisionRef.current ?? -1)) return
    serverNoncesRef.current = pending.nonces
    rememberRevision(revision)
    noteLatestRevision(revision)
  }

  // Sends the scene on screen. Returns 'stale' if the server refused it because
  // this tab missed a change.
  const postScene = async (api: ExcalidrawImperativeAPI): Promise<'saved' | 'stale'> => {
    // Read the elements and their revision together. The image uploads below
    // take time, and changes that arrive meanwhile are not in these elements.
    const activeElements = api.getSceneElements().filter(el => !el.isDeleted)
    const baseRevision = sceneRevisionRef.current ?? undefined
    // crypto.randomUUID() needs HTTPS, which a shared canvas often lacks
    const syncId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    pendingSyncRef.current = {
      id: syncId,
      nonces: new Map(activeElements.map(el => [el.id, el.versionNonce]))
    }
    console.log(`Syncing ${activeElements.length} elements to backend`)

    // Upload image files the server lacks, before the elements that use
    // them. An image element only holds a fileId; without the file the
    // server keeps a dangling reference and a reload shows a broken image.
    // One request per file keeps each body under the server's JSON limit.
    const usedFileIds = new Set(activeElements.flatMap(el =>
      el.type === 'image' && el.fileId ? [el.fileId as string] : []))
    const newFiles = Object.values(api.getFiles()).filter(file =>
      usedFileIds.has(file.id) && file.dataURL && !serverFileIdsRef.current.has(file.id))
    for (const file of newFiles) {
      const fileResponse = await fetch('/api/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: [{
          id: file.id, dataURL: file.dataURL, mimeType: file.mimeType, created: file.created
        }] })
      })
      if (!fileResponse.ok) throw new Error(`Image upload failed: HTTP ${fileResponse.status}`)
      serverFileIdsRef.current.add(file.id)
    }

    const response = await fetch('/api/elements/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        elements: activeElements.map(convertToBackendFormat),
        timestamp: new Date().toISOString(),
        baseRevision,
        syncId
      })
    })
    const result: ApiResponse = await response.json()
    if (response.status === 409) {
      pendingSyncRef.current = null
      noteLatestRevision(result.revision)
      return 'stale'
    }
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
    confirmSync(syncId, result.revision)
    console.log(`Sync successful: ${result.count} elements synced`)
    return 'saved'
  }

  // Main sync function
  const syncToBackend = async (options: { silent?: boolean } = {}): Promise<void> => {
    const { silent = false } = options
    // Every caller, including manual sync and Mermaid, must respect a failed
    // restore. A user interaction alone is not evidence of a complete scene.
    if (!canSyncScene()) return
    // Syncing now would only be refused
    if (refreshRef.current) await refreshRef.current
    if (!canSyncScene()) return

    // Read through the ref: WS message handlers attached at mount capture a
    // stale closure where the excalidrawAPI state is still null.
    const api = excalidrawAPIRef.current
    if (!api) {
      console.warn('Excalidraw API not available')
      return
    }

    if (syncInFlightRef.current) {
      return
    }

    if (autoSyncTimerRef.current) {
      clearTimeout(autoSyncTimerRef.current)
      autoSyncTimerRef.current = null
    }

    syncInFlightRef.current = true
    if (!silent) {
      setSyncStatus('syncing')
    }

    let saved = false
    try {
      for (let attempt = 0; !saved && attempt < MAX_SYNC_ATTEMPTS; attempt++) {
        saved = await postScene(api) === 'saved'
        if (saved) break
        // This tab missed a change. Load it, keep the unsaved edits, try again.
        console.warn('Sync refused: the canvas changed on the server. Reloading the scene.')
        await refreshScene()
        if (!canSyncScene()) break
        // Nothing of ours is left to save, so the tab already matches the server
        saved = !hasEdits(unsavedEdits())
      }
      if (!saved) throw new Error('The canvas keeps changing on the server')
      setLastSyncTime(new Date())
      if (!silent) {
        setSyncStatus('success')
        // Reset status after 2 seconds
        setTimeout(() => setSyncStatus('idle'), 2000)
      }
    } catch (error) {
      console.error('Sync error:', error)
      if (!silent) {
        setSyncStatus('error')
      }
    } finally {
      syncInFlightRef.current = false
    }
    // Edits made while this sync was running
    if (saved && !autoSyncTimerRef.current && hasEdits(unsavedEdits())) queueAutoSync()
  }

  const scheduleAutoSync = (): void => {
    if (!canSyncScene() || suppressAutoSyncCountRef.current > 0) {
      return
    }
    if (!hasEdits(unsavedEdits())) {
      return
    }
    queueAutoSync()
  }

  const queueAutoSync = (): void => {
    if (autoSyncTimerRef.current) {
      clearTimeout(autoSyncTimerRef.current)
    }

    autoSyncTimerRef.current = setTimeout(() => {
      autoSyncTimerRef.current = null
      if (suppressAutoSyncCountRef.current > 0 || syncInFlightRef.current) {
        return
      }
      void syncToBackend({ silent: true })
    }, AUTO_SYNC_DEBOUNCE_MS)
  }

  const clearCanvas = async (): Promise<void> => {
    if (!canSyncScene()) return
    if (!window.confirm('Clear the canvas? This deletes every element for all viewers.')) return
    const generation = pauseSceneSync()
    try {
      const response = await fetch('/api/elements/clear', {
        method: 'DELETE', signal: AbortSignal.timeout(10000)
      })
      if (!response.ok) throw new Error('Could not clear the saved canvas')
      // The server broadcasts canvas_cleared. HTTP is a fallback when that
      // message has not arrived; do not overwrite a newer WebSocket scene.
      // The user cleared everything, so there are no edits left to keep.
      if (generation === sceneGenerationRef.current) applyServerScene([], generation)
      if (generation === sceneGenerationRef.current) await loadExistingElements()
    } catch (error) {
      failSceneLoad(error, generation)
    }
  }

  const syncDisabled = syncStatus === 'syncing' || !excalidrawAPI || !isConnected || sceneLoadStatus !== 'ready'
  const clearDisabled = !isConnected || sceneLoadStatus !== 'ready'

  const syncLabel = syncStatus === 'syncing' ? 'Syncing…'
    : syncStatus === 'success' ? 'Synced'
    : syncStatus === 'error' ? 'Sync failed'
    : lastSyncTime ? `Last sync: ${formatSyncTime(lastSyncTime)}` : 'Not synced yet'

  const renderTopRightUI = (): JSX.Element => (
    <CanvasToolbar
      isConnected={isConnected}
      syncStatus={syncStatus}
      syncLabel={syncLabel}
      syncDisabled={syncDisabled}
      clearDisabled={clearDisabled}
      onSync={() => void syncToBackend()}
      onClear={() => void clearCanvas()}
    />
  )

  return (
    <div className="app" data-theme={theme}>

      {sceneLoadStatus !== 'ready' && (
        <div className="scene-load-status" role={sceneLoadStatus === 'failed' ? 'alert' : 'status'}>
          <span>{sceneLoadStatus === 'failed'
            ? 'Canvas could not be loaded. Sync is paused to protect your saved scene.'
            : 'Loading canvas. Sync is paused until the scene is ready.'}</span>
          {sceneLoadStatus === 'failed' && (
            <button className="btn-secondary" onClick={() => void loadExistingElements()}>Retry loading</button>
          )}
        </div>
      )}

      {/* Canvas Container */}
      <div className="canvas-container">
        <div
          onPointerDownCapture={() => {
            userInteractedRef.current = true
          }}
          onKeyDownCapture={() => {
            userInteractedRef.current = true
          }}
          style={{ width: '100%', height: '100%' }}
        >
          <Excalidraw
            // Controlled: Excalidraw resets to light when an action result
            // omits the theme and no theme prop is set (e.g. copy element link).
            theme={theme}
            UIOptions={UI_OPTIONS}
            renderTopRightUI={renderTopRightUI}
            viewModeEnabled={sceneLoadStatus !== 'ready'}
            excalidrawAPI={(api: ExcalidrawAPIRefValue) => setExcalidrawAPI(api)}
            onChange={(_elements, appState) => {
              if (appState?.theme && appState.theme !== theme) {
                setTheme(appState.theme)
                try {
                  window.localStorage?.setItem('excalidraw-canvas-theme', appState.theme)
                } catch (error) {
                  console.warn('Failed to save theme to localStorage:', error)
                }
              }
              if (appState?.selectedElementIds && websocketRef.current?.readyState === WebSocket.OPEN) {
                const selectedIds = Object.keys(appState.selectedElementIds)
                  .filter((id) => appState.selectedElementIds[id])
                  .sort()
                const serialized = selectedIds.join(',')
                if (serialized !== lastReportedSelectionRef.current) {
                  lastReportedSelectionRef.current = serialized
                  try {
                    websocketRef.current.send(
                      JSON.stringify({
                        type: 'selection_updated',
                        selectedElementIds: selectedIds
                      })
                    )
                  } catch (error) {
                    console.warn('Failed to report selection update:', error)
                  }
                }
              }
              scheduleAutoSync()
            }}
            initialData={{
              elements: [],
              appState: {
                theme
              }
            }}
          />
        </div>
      </div>
    </div>
  )
}

export default App
