import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import logger from './utils/logger.js';
import {
  elements,
  files,
  snapshots,
  generateId,
  EXCALIDRAW_ELEMENT_TYPES,
  ServerElement,
  ExcalidrawElementType,
  ExcalidrawFile,
  WebSocketMessage,
  ElementCreatedMessage,
  ElementUpdatedMessage,
  ElementDeletedMessage,
  BatchCreatedMessage,
  SyncStatusMessage,
  InitialElementsMessage,
  Snapshot,
  normalizeFontFamily
} from './types.js';
import { z } from 'zod';
import WebSocket from 'ws';
import { boundTextSize, labelAnchor } from './core/expand-elements.js';
import { isMainModule } from './core/entry.js';
import { writePidFile, removePidFile } from './core/pidfile.js';
import { renderScene, RenderError, MAX_SCALE } from './core/render/index.js';
import {
  CanvasFileImmutabilityError,
  CanvasFileReferenceError,
  CanvasPersistenceError,
  acquireDurableStateLock,
  advanceCanvasRevision,
  canvasRevision,
  commitCanvasMutation,
  durableStatePath,
  loadDurableState,
  releaseDurableStateLock,
} from './core/canvas-persistence.js';

function mutationErrorStatus(error: unknown, fallback: number): number {
  if (error instanceof CanvasPersistenceError) return 500;
  if (error instanceof CanvasFileImmutabilityError ||
      error instanceof CanvasFileReferenceError) return 409;
  return fallback;
}

// Load environment variables
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Serve static files from the build directory
const staticDir = path.join(__dirname, '../dist');
app.use(express.static(staticDir));
// Also serve frontend assets
app.use(express.static(path.join(__dirname, '../dist/frontend')));
// Serve Excalidraw fonts so the font subsetting worker can fetch them for export
app.use('/assets/fonts', express.static(
  path.join(__dirname, '../node_modules/@excalidraw/excalidraw/dist/prod/fonts')
));

// WebSocket connections
const clients = new Set<WebSocket>();

// In-memory canvas selection tracked across active tabs.
// The most recently active tab wins; cleared when its tab closes.
interface TabSelection {
  selectedElementIds: string[];
  updatedAt: number;
}
const clientSelections = new Map<WebSocket, TabSelection>();

function getActiveSelection(): string[] {
  let latestTab: TabSelection | null = null;
  for (const [ws, sel] of clientSelections.entries()) {
    if (ws.readyState === WebSocket.OPEN) {
      if (!latestTab || sel.updatedAt > latestTab.updatedAt) {
        latestTab = sel;
      }
    } else {
      clientSelections.delete(ws);
    }
  }
  return latestTab ? latestTab.selectedElementIds : [];
}

// Broadcast to all connected clients
function broadcast(message: WebSocketMessage): void {
  // Every message carries the scene revision, so a tab knows which state it holds.
  const data = JSON.stringify({ revision: canvasRevision(), ...message });
  clients.forEach(client => {
    try {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    } catch (err) {
      logger.warn('Failed to send to client, removing');
      clients.delete(client);
    }
  });
}

// Announce one committed change that needs several messages. Each message gets
// its own revision, so a tab that saw only some of them is not up to date.
function broadcastSceneChange(messages: WebSocketMessage[]): void {
  const first = advanceCanvasRevision(messages.length - 1) - (messages.length - 1);
  messages.forEach((message, index) => broadcast({ ...message, revision: first + index }));
}

// Mermaid diagrams that no tab has taken yet. Every tab converts a diagram, and
// only the tab that claims it adds it, so two open tabs do not add it twice.
const MAX_UNCLAIMED_DIAGRAMS = 100;
const unclaimedDiagrams = new Set<string>();

function normalizeLineBreakMarkup(text: string): string {
  return text
    .replace(/<\s*b\s*r\s*\/?\s*>/gi, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

function prepareFileWrites(fileList: unknown[]): ExcalidrawFile[] {
  const durable = Boolean(durableStatePath());

  // Preserve the pre-persistence endpoint exactly when durability is disabled:
  // valid entries overwrite in request order, omitted metadata uses the same
  // truthy defaults, and an existing file contributes no implicit defaults.
  if (!durable) {
    const prepared: ExcalidrawFile[] = [];
    for (const value of fileList) {
      if (value === null || typeof value !== 'object') continue;
      const candidate = value as Partial<ExcalidrawFile>;
      if (!candidate.id || !candidate.dataURL) continue;
      prepared.push({
        id: candidate.id,
        dataURL: candidate.dataURL,
        mimeType: candidate.mimeType || 'image/png',
        created: candidate.created || Date.now(),
      });
    }
    return prepared;
  }

  const prepared = new Map<string, ExcalidrawFile>();

  for (const value of fileList) {
    if (value === null || typeof value !== 'object') continue;
    const candidate = value as Partial<ExcalidrawFile>;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0 ||
        typeof candidate.dataURL !== 'string' || candidate.dataURL.length === 0) {
      continue;
    }

    const previous = prepared.get(candidate.id) ?? files.get(candidate.id);
    const mimeType = typeof candidate.mimeType === 'string' && candidate.mimeType.length > 0
      ? candidate.mimeType
      : previous?.mimeType ?? 'image/png';

    if (previous) {
      if (previous.dataURL !== candidate.dataURL || previous.mimeType !== mimeType) {
        throw new CanvasFileImmutabilityError(candidate.id);
      }
      prepared.set(candidate.id, previous);
      continue;
    }

    prepared.set(candidate.id, {
      id: candidate.id,
      dataURL: candidate.dataURL,
      mimeType,
      // Preserve the original in-memory endpoint's overwrite behavior:
      // an omitted/zero timestamp is replaced with the current time. Durable
      // retries of an existing immutable id returned above keep prior metadata.
      created: typeof candidate.created === 'number' && Number.isFinite(candidate.created) && candidate.created > 0
        ? candidate.created
        : Date.now(),
    });
  }

  return [...prepared.values()];
}

// WebSocket connection handling
wss.on('connection', (ws: WebSocket) => {
  clients.add(ws);
  logger.info('New WebSocket connection established');

  // Send current elements to new client
  const filesObj: Record<string, ExcalidrawFile> = {};
  files.forEach((f, id) => { filesObj[id] = f; });
  const initialMessage: InitialElementsMessage & { files?: Record<string, ExcalidrawFile> } = {
    type: 'initial_elements',
    elements: Array.from(elements.values()),
    revision: canvasRevision(),
    ...(files.size > 0 ? { files: filesObj } : {})
  };
  ws.send(JSON.stringify(initialMessage));

  // Send sync status to new client
  const syncMessage: SyncStatusMessage = {
    type: 'sync_status',
    elementCount: elements.size,
    timestamp: new Date().toISOString()
  };
  ws.send(JSON.stringify(syncMessage));

  ws.on('message', (raw: WebSocket.Data) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg && msg.type === 'selection_updated' && Array.isArray(msg.selectedElementIds)) {
        clientSelections.set(ws, {
          selectedElementIds: msg.selectedElementIds.filter((id: unknown) => typeof id === 'string'),
          updatedAt: Date.now()
        });
      }
    } catch {
      // Ignore malformed client frames
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    clientSelections.delete(ws);
    logger.info('WebSocket connection closed');
  });

  ws.on('error', (error) => {
    logger.error('WebSocket error:', error);
    clients.delete(ws);
    clientSelections.delete(ws);
  });
});

// Schema validation
const CreateElementSchema = z.object({
  id: z.string().optional(), // Allow passing ID for MCP sync
  type: z.enum(Object.values(EXCALIDRAW_ELEMENT_TYPES) as [ExcalidrawElementType, ...ExcalidrawElementType[]]),
  x: z.number(),
  y: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  backgroundColor: z.string().optional(),
  strokeColor: z.string().optional(),
  strokeWidth: z.number().optional(),
  strokeStyle: z.string().optional(),
  roughness: z.number().optional(),
  opacity: z.number().optional(),
  text: z.string().optional(),
  label: z.object({
    text: z.string()
  }).optional(),
  fontSize: z.number().optional(),
  fontFamily: z.union([z.string(), z.number()]).optional(),
  // Bound-text back-pointer — without it, zod strips containerId on import
  // and re-imported bound labels detach from their containers
  containerId: z.string().nullable().optional(),
  // Excalidraw identity fields — preserve through import so re-exported
  // scenes keep their stacking order, roughness seeds, and timestamps, and
  // no-op import→export cycles stay byte-stable
  index: z.string().nullable().optional(),
  seed: z.number().optional(),
  versionNonce: z.number().optional(),
  updated: z.number().optional(),
  groupIds: z.array(z.string()).optional(),
  locked: z.boolean().optional(),
  roundness: z.object({ type: z.number(), value: z.number().optional() }).nullable().optional(),
  fillStyle: z.string().optional(),
  // Arrow-specific properties
  points: z.any().optional(),
  start: z.object({ id: z.string() }).optional(),
  end: z.object({ id: z.string() }).optional(),
  startArrowhead: z.string().nullable().optional(),
  endArrowhead: z.string().nullable().optional(),
  elbowed: z.boolean().optional(),
  // Arrow binding properties (preserved for Excalidraw frontend)
  startBinding: z.object({
    elementId: z.string(),
    focus: z.number().optional(),
    gap: z.number().optional(),
    fixedPoint: z.tuple([z.number(), z.number()]).nullable().optional(),
    mode: z.string().optional(),
  }).nullable().optional(),
  endBinding: z.object({
    elementId: z.string(),
    focus: z.number().optional(),
    gap: z.number().optional(),
    fixedPoint: z.tuple([z.number(), z.number()]).nullable().optional(),
    mode: z.string().optional(),
  }).nullable().optional(),
  boundElements: z.array(z.object({
    id: z.string(),
    type: z.enum(['arrow', 'text']),
  })).nullable().optional(),
  // Image-specific properties
  fileId: z.string().optional(),
  status: z.string().optional(),
  scale: z.tuple([z.number(), z.number()]).optional(),
}).passthrough();

const UpdateElementSchema = z.object({
  id: z.string(),
  type: z.enum(Object.values(EXCALIDRAW_ELEMENT_TYPES) as [ExcalidrawElementType, ...ExcalidrawElementType[]]).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  backgroundColor: z.string().optional(),
  strokeColor: z.string().optional(),
  strokeWidth: z.number().optional(),
  strokeStyle: z.string().optional(),
  roughness: z.number().optional(),
  opacity: z.number().optional(),
  text: z.string().optional(),
  originalText: z.string().optional(),
  label: z.object({
    text: z.string()
  }).optional(),
  fontSize: z.number().optional(),
  fontFamily: z.union([z.string(), z.number()]).optional(),
  // Bound-text back-pointer — without it, zod strips containerId on import
  // and re-imported bound labels detach from their containers
  containerId: z.string().nullable().optional(),
  // Excalidraw identity fields — preserve through import so re-exported
  // scenes keep their stacking order, roughness seeds, and timestamps, and
  // no-op import→export cycles stay byte-stable
  index: z.string().nullable().optional(),
  seed: z.number().optional(),
  versionNonce: z.number().optional(),
  updated: z.number().optional(),
  groupIds: z.array(z.string()).optional(),
  locked: z.boolean().optional(),
  roundness: z.object({ type: z.number(), value: z.number().optional() }).nullable().optional(),
  fillStyle: z.string().optional(),
  points: z.array(z.union([
    z.tuple([z.number(), z.number()]),
    z.object({ x: z.number(), y: z.number() })
  ])).optional(),
  start: z.object({ id: z.string() }).optional(),
  end: z.object({ id: z.string() }).optional(),
  startArrowhead: z.string().nullable().optional(),
  endArrowhead: z.string().nullable().optional(),
  elbowed: z.boolean().optional(),
  // Arrow binding properties (preserved for Excalidraw frontend)
  startBinding: z.object({
    elementId: z.string(),
    focus: z.number().optional(),
    gap: z.number().optional(),
    fixedPoint: z.tuple([z.number(), z.number()]).nullable().optional(),
    mode: z.string().optional(),
  }).nullable().optional(),
  endBinding: z.object({
    elementId: z.string(),
    focus: z.number().optional(),
    gap: z.number().optional(),
    fixedPoint: z.tuple([z.number(), z.number()]).nullable().optional(),
    mode: z.string().optional(),
  }).nullable().optional(),
  boundElements: z.array(z.object({
    id: z.string(),
    type: z.enum(['arrow', 'text']),
  })).nullable().optional(),
  // Image-specific properties
  fileId: z.string().optional(),
  status: z.string().optional(),
  scale: z.tuple([z.number(), z.number()]).optional(),
}).passthrough();

// API Routes

// Get current canvas selection
app.get('/api/selection', (_req: Request, res: Response) => {
  const selectedElementIds = getActiveSelection();
  res.json({
    success: true,
    selectedElementIds,
    count: selectedElementIds.length
  });
});

// Get all elements
app.get('/api/elements', (req: Request, res: Response) => {
  try {
    const elementsArray = Array.from(elements.values());
    res.json({
      success: true,
      elements: elementsArray,
      count: elementsArray.length,
      revision: canvasRevision()
    });
  } catch (error) {
    logger.error('Error fetching elements:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Create new element
app.post('/api/elements', (req: Request, res: Response) => {
  try {
    const params = CreateElementSchema.parse(req.body);
    logger.info('Creating element via API', { type: params.type });

    // Prioritize passed ID (for MCP sync), otherwise generate new ID
    const id = params.id || generateId();
    const element: ServerElement = {
      id,
      ...params,
      fontFamily: normalizeFontFamily(params.fontFamily),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: 1
    };

    // Resolve arrow bindings against existing elements
    if (element.type === 'arrow' || element.type === 'line') {
      resolveArrowBindings([element]);
    }

    commitCanvasMutation(() => elements.set(id, element));

    // Broadcast to all connected clients
    const message: ElementCreatedMessage = {
      type: 'element_created',
      element: element
    };
    broadcast(message);

    res.json({
      success: true,
      element: element
    });
  } catch (error) {
    logger.error('Error creating element:', error);
    res.status(mutationErrorStatus(error, 400)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Update element
app.put('/api/elements/:id', (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updates = UpdateElementSchema.parse({ id, ...body });

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'Element ID is required'
      });
    }

    const existingElement = elements.get(id);
    if (!existingElement) {
      return res.status(404).json({
        success: false,
        error: `Element with ID ${id} not found`
      });
    }

    const updatedElement: ServerElement = {
      ...existingElement,
      ...updates,
      fontFamily: updates.fontFamily !== undefined ? normalizeFontFamily(updates.fontFamily) : existingElement.fontFamily,
      updatedAt: new Date().toISOString(),
      version: (existingElement.version || 0) + 1
    };

    // Keep Excalidraw text source in sync when clients update text via REST.
    // If originalText lags behind text, rendered wrapping/position can drift.
    const hasTextUpdate = Object.prototype.hasOwnProperty.call(body, 'text');
    const hasOriginalTextUpdate = Object.prototype.hasOwnProperty.call(body, 'originalText');
    if (updatedElement.type === EXCALIDRAW_ELEMENT_TYPES.TEXT && hasTextUpdate && !hasOriginalTextUpdate) {
      const incomingText = updates.text ?? '';
      const existingText = typeof existingElement.text === 'string' ? existingElement.text : '';
      const existingOriginalText = typeof existingElement.originalText === 'string'
        ? existingElement.originalText
        : '';
      const existingOriginalHasBr = /<\s*b\s*r\s*\/?\s*>/i.test(existingOriginalText);
      const normalizedExistingText = normalizeLineBreakMarkup(existingText);
      const normalizedExistingOriginalText = normalizeLineBreakMarkup(existingOriginalText);

      // Handle common cleanup flow: caller normalizes the rendered text value.
      // In this case, prefer normalized originalText so words aren't split by stale wraps.
      if (existingOriginalHasBr && incomingText === normalizedExistingText && normalizedExistingOriginalText) {
        updatedElement.text = normalizedExistingOriginalText;
        updatedElement.originalText = normalizedExistingOriginalText;
      } else {
        updatedElement.originalText = incomingText;
      }
    }

    // Keep the element, its bound text and its connectors in one checkpoint.
    const geometryChanged = ['x', 'y', 'width', 'height']
      .some(key => Object.prototype.hasOwnProperty.call(body, key));
    const changed = commitCanvasMutation(() => {
      elements.set(id, updatedElement);
      const related: ServerElement[] = [];
      updateBoundText(existingElement, updatedElement, related, updates.label?.text ?? updates.text);
      if (geometryChanged && updatedElement.type !== 'arrow' && updatedElement.type !== 'line') {
        rerouteBoundArrows(existingElement, updatedElement, related);
      }
      return related;
    });

    // Publish only after the complete mutation has been checkpointed.
    const message: ElementUpdatedMessage = {
      type: 'element_updated',
      element: updatedElement
    };
    broadcastSceneChange([
      message,
      ...changed.map(element => ({ type: 'element_updated', element }) as ElementUpdatedMessage)
    ]);

    res.json({
      success: true,
      element: updatedElement
    });
  } catch (error) {
    logger.error('Error updating element:', error);
    res.status(mutationErrorStatus(error, 400)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Clear all elements (must be before /:id route)
app.delete('/api/elements/clear', (req: Request, res: Response) => {
  try {
    const count = elements.size;
    commitCanvasMutation(() => elements.clear());

    broadcast({
      type: 'canvas_cleared',
      timestamp: new Date().toISOString()
    });

    logger.info(`Canvas cleared: ${count} elements removed`);

    res.json({
      success: true,
      message: `Cleared ${count} elements`,
      count
    });
  } catch (error) {
    logger.error('Error clearing canvas:', error);
    res.status(mutationErrorStatus(error, 500)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Delete element
app.delete('/api/elements/:id', (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'Element ID is required'
      });
    }

    if (!elements.has(id)) {
      return res.status(404).json({
        success: false,
        error: `Element with ID ${id} not found`
      });
    }

    commitCanvasMutation(() => elements.delete(id));

    // Broadcast to all connected clients
    const message: ElementDeletedMessage = {
      type: 'element_deleted',
      elementId: id!
    };
    broadcast(message);

    res.json({
      success: true,
      message: `Element ${id} deleted successfully`
    });
  } catch (error) {
    logger.error('Error deleting element:', error);
    res.status(mutationErrorStatus(error, 500)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Query elements with filters
app.get('/api/elements/search', (req: Request, res: Response) => {
  try {
    const { type, x_min, x_max, y_min, y_max, ...filters } = req.query;
    let results = Array.from(elements.values());

    // Filter by type if specified
    if (type && typeof type === 'string') {
      results = results.filter(element => element.type === type);
    }

    // Filter by bounding box if specified
    if (x_min !== undefined || x_max !== undefined || y_min !== undefined || y_max !== undefined) {
      const xMin = x_min !== undefined ? Number(x_min) : -Infinity;
      const xMax = x_max !== undefined ? Number(x_max) : Infinity;
      const yMin = y_min !== undefined ? Number(y_min) : -Infinity;
      const yMax = y_max !== undefined ? Number(y_max) : Infinity;

      results = results.filter(el =>
        el.x >= xMin &&
        el.x <= xMax &&
        el.y >= yMin &&
        el.y <= yMax
      );
    }

    // Apply additional exact-match filters
    if (Object.keys(filters).length > 0) {
      results = results.filter(element => {
        return Object.entries(filters).every(([key, value]) => {
          return (element as any)[key] === value;
        });
      });
    }

    res.json({
      success: true,
      elements: results,
      count: results.length
    });
  } catch (error) {
    logger.error('Error querying elements:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Get element by ID
app.get('/api/elements/:id', (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'Element ID is required'
      });
    }

    const element = elements.get(id);

    if (!element) {
      return res.status(404).json({
        success: false,
        error: `Element with ID ${id} not found`
      });
    }

    res.json({
      success: true,
      element: element
    });
  } catch (error) {
    logger.error('Error fetching element:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Helper: compute edge point for an element given a direction toward a target
function computeEdgePoint(
  el: ServerElement,
  targetCenterX: number,
  targetCenterY: number
): { x: number; y: number } {
  const cx = el.x + (el.width || 0) / 2;
  const cy = el.y + (el.height || 0) / 2;
  const dx = targetCenterX - cx;
  const dy = targetCenterY - cy;

  if (el.type === 'diamond') {
    // Diamond edge: use diamond geometry (rotated square)
    const hw = (el.width || 0) / 2;
    const hh = (el.height || 0) / 2;
    if (dx === 0 && dy === 0) return { x: cx, y: cy + hh };
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    // Scale factor to reach diamond edge
    const scale = (absDx / hw + absDy / hh) > 0
      ? 1 / (absDx / hw + absDy / hh)
      : 1;
    return { x: cx + dx * scale, y: cy + dy * scale };
  }

  if (el.type === 'ellipse') {
    // Ellipse edge: parametric intersection
    const a = (el.width || 0) / 2;
    const b = (el.height || 0) / 2;
    if (dx === 0 && dy === 0) return { x: cx, y: cy + b };
    const angle = Math.atan2(dy, dx);
    return { x: cx + a * Math.cos(angle), y: cy + b * Math.sin(angle) };
  }

  // Rectangle: find intersection with edges
  const hw = (el.width || 0) / 2;
  const hh = (el.height || 0) / 2;
  if (dx === 0 && dy === 0) return { x: cx, y: cy + hh };
  const angle = Math.atan2(dy, dx);
  const tanA = Math.tan(angle);
  // Check if ray intersects top/bottom edge or left/right edge
  if (Math.abs(tanA * hw) <= hh) {
    // Intersects left or right edge
    const signX = dx >= 0 ? 1 : -1;
    return { x: cx + signX * hw, y: cy + signX * hw * tanA };
  } else {
    // Intersects top or bottom edge
    const signY = dy >= 0 ? 1 : -1;
    return { x: cx + signY * hh / tanA, y: cy + signY * hh };
  }
}

// Helper: resolve arrow bindings in a batch
function resolveArrowBindings(batchElements: ServerElement[], includeExisting = true): void {
  const elementMap = new Map<string, ServerElement>();
  batchElements.forEach(el => elementMap.set(el.id, el));

  // Also check existing elements for cross-batch references
  if (includeExisting) {
    elements.forEach((el, id) => {
      if (!elementMap.has(id)) elementMap.set(id, el);
    });
  }

  // Only shorthand refs need routing on creation. Importing native bindings
  // must preserve the original points until an endpoint actually moves.
  routeArrows(batchElements.filter(el => el.start || el.end), elementMap);
}

function routeArrows(arrows: ServerElement[], elementMap: ReadonlyMap<string, ServerElement>): void {
  for (const el of arrows) {
    if (el.type !== 'arrow' && el.type !== 'line') continue;
    const startId = el.start?.id ?? el.startBinding?.elementId;
    const endId = el.end?.id ?? el.endBinding?.elementId;
    const startEl = startId ? elementMap.get(startId) : undefined;
    const endEl = endId ? elementMap.get(endId) : undefined;

    // Waypoints the caller gave (anything between the first and last point) are kept
    // where they were put. Only the two ends are re-anchored, each facing the waypoint
    // next to it instead of the other shape. With no waypoints this is the edge-to-edge
    // line it has always been.
    // Two points also carry the free endpoint when only one end is bound.
    const given = Array.isArray(el.points) && el.points.length >= 2
      ? el.points.map((point: number[] | { x: number; y: number }) => {
          const [px, py] = Array.isArray(point) ? point : [point.x, point.y];
          return { x: el.x + (px ?? 0), y: el.y + (py ?? 0) };
        })
      : null;
    const waypoints = given ? given.slice(1, -1) : [];

    // Calculate arrow path from edge to edge
    const startCenter = startEl
      ? { x: startEl.x + (startEl.width || 0) / 2, y: startEl.y + (startEl.height || 0) / 2 }
      : given?.[0] ?? { x: el.x, y: el.y };
    const endCenter = endEl
      ? { x: endEl.x + (endEl.width || 0) / 2, y: endEl.y + (endEl.height || 0) / 2 }
      : given?.[given.length - 1] ?? { x: el.x + (el.width ?? 100), y: el.y + (el.height ?? 0) };

    const GAP = 8;
    const startFaces = waypoints[0] ?? endCenter;
    const endFaces = waypoints[waypoints.length - 1] ?? startCenter;
    const startPt = startEl
      ? computeEdgePoint(startEl, startFaces.x, startFaces.y)
      : startCenter;
    const endPt = endEl
      ? computeEdgePoint(endEl, endFaces.x, endFaces.y)
      : endCenter;

    // Apply gap: move start point slightly away from source, end point slightly away from target
    const startAim = waypoints[0] ?? endPt;
    const endAim = waypoints[waypoints.length - 1] ?? startPt;
    const startDx = startAim.x - startPt.x;
    const startDy = startAim.y - startPt.y;
    const startDist = Math.sqrt(startDx * startDx + startDy * startDy) || 1;
    const endDx = endAim.x - endPt.x;
    const endDy = endAim.y - endPt.y;
    const endDist = Math.sqrt(endDx * endDx + endDy * endDy) || 1;

    // An unbound end of a routed arrow stays exactly where the caller put it.
    const finalStart = !startEl ? startPt : {
      x: startPt.x + (startDx / startDist) * GAP,
      y: startPt.y + (startDy / startDist) * GAP
    };
    const finalEnd = !endEl ? endPt : {
      x: endPt.x + (endDx / endDist) * GAP,
      y: endPt.y + (endDy / endDist) * GAP
    };

    // Set arrow position and points
    el.x = finalStart.x;
    el.y = finalStart.y;
    el.points = [
      [0, 0],
      ...waypoints.map(pt => [pt.x - finalStart.x, pt.y - finalStart.y]),
      [finalEnd.x - finalStart.x, finalEnd.y - finalStart.y]
    ];

    // Do NOT delete `start` and `end` here.
    // Excalidraw's frontend `convertToExcalidrawElements` method looks for these exact properties
    // to calculate mathematically sound `startBinding`, `endBinding`, `focus`, `gap`, and `boundElements`.
  }
}

// Move an imported label by its container's displacement, keeping any
// custom offset, style and ID. Arrow labels follow the midpoint used by export.
function updateBoundText(before: ServerElement, after: ServerElement, changed: ServerElement[], text?: string): void {
  const ref = after.boundElements?.find(b => b.type === 'text');
  const label = ref && elements.get(ref.id);
  if (label?.type !== 'text' || label.containerId !== after.id) return;

  const [oldX, oldY] = labelAnchor(before);
  const [newX, newY] = labelAnchor(after);
  if (text === undefined && oldX === newX && oldY === newY) return;
  if (text !== undefined) {
    // The existing text element owns the content. A second shorthand
    // label would overwrite later edits when the canvas renders the scene.
    delete after.label;
    delete after.text;
    if (text !== label.text) {
      const { width, height } = boundTextSize(after, text, label);
      // Keep the label's center (including any manual offset) while resizing.
      if (label.width) label.x += (label.width - width) / 2;
      if (label.height) label.y += (label.height - height) / 2;
      label.width = width;
      label.height = height;
    }
    label.text = label.originalText = text;
  }
  label.x += newX - oldX;
  label.y += newY - oldY;
  label.updatedAt = after.updatedAt;
  label.version = (label.version || 0) + 1;
  changed.push(label);
}

// Preserve an elbow's attachment and terminal segment direction when its
// shape moves. A ray towards a stationary bend would make the segment diagonal.
function moveElbow(el: ServerElement, from: ServerElement, to: ServerElement): boolean {
  if (!el.elbowed || !Array.isArray(el.points) || el.points.length < 2) return false;
  const path = el.points.map((p: [number, number] | { x: number; y: number }) => ({
    x: el.x + (Array.isArray(p) ? p[0] : p.x),
    y: el.y + (Array.isArray(p) ? p[1] : p.y),
  }));
  const last = path.length - 1;
  const start = path[0]!;
  const end = path[last]!;
  // Tiny floating point offsets from edge intersection should not flip an axis.
  const isHorizontal = (a: typeof start, b: typeof start) =>
    Math.abs(a.x - b.x) >= Math.abs(a.y - b.y);
  const horizontal = isHorizontal(start, path[1]!);
  const endHorizontal = isHorizontal(end, path[last - 1]!);
  const move = (p: { x: number; y: number }) => {
    // Keep the gap outside the shape and scale offsets along its edge.
    const fraction = (v: number, size = 0) => size ? Math.min(1, Math.max(0, v / size)) : 0;
    p.x += to.x - from.x + fraction(p.x - from.x, from.width) * ((to.width ?? 0) - (from.width ?? 0));
    p.y += to.y - from.y + fraction(p.y - from.y, from.height) * ((to.height ?? 0) - (from.height ?? 0));
  };
  if ((el.start?.id ?? el.startBinding?.elementId) === from.id) move(start);
  if ((el.end?.id ?? el.endBinding?.elementId) === from.id) move(end);
  if (last === 1) {
    // A formerly straight elbow needs two bends once its ends stop lining up.
    if (start.x !== end.x && start.y !== end.y) {
      const x = (start.x + end.x) / 2;
      const y = (start.y + end.y) / 2;
      if (horizontal) path.splice(1, 0, { x, y: start.y }, { x, y: end.y });
      else path.splice(1, 0, { x: start.x, y }, { x: end.x, y });
    }
  } else {
    if (horizontal) path[1]!.y = start.y;
    else path[1]!.x = start.x;
    if (endHorizontal) path[last - 1]!.y = end.y;
    else path[last - 1]!.x = end.x;
  }
  // Moving a straightened connector back into alignment can collapse both bends.
  if (path.length === 4 && path[1]!.x === path[2]!.x && path[1]!.y === path[2]!.y &&
      (start.x === end.x || start.y === end.y)) {
    path.splice(1, 2);
  }
  el.x = start.x;
  el.y = start.y;
  el.points = path.map(p => [p.x - start.x, p.y - start.y]);
  let minX = start.x, maxX = start.x, minY = start.y, maxY = start.y;
  for (const p of path) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  el.width = maxX - minX;
  el.height = maxY - minY;
  return true;
}

function rerouteBoundArrows(from: ServerElement, to: ServerElement, changed: ServerElement[]): void {
  const movedId = from.id;
  elements.forEach(el => {
    if (el.type !== 'arrow' && el.type !== 'line') return;
    if ((el.start?.id ?? el.startBinding?.elementId) !== movedId &&
        (el.end?.id ?? el.endBinding?.elementId) !== movedId) return;
    const before = { ...el };
    if (!moveElbow(el, from, to)) routeArrows([el], elements);
    el.updatedAt = new Date().toISOString();
    el.version = (el.version || 0) + 1;
    changed.push(el);
    updateBoundText(before, el, changed);
  });
}

// Batch create elements
app.post('/api/elements/batch', (req: Request, res: Response) => {
  try {
    const { elements: elementsToCreate, replace = false } = req.body ?? {};

    if (!Array.isArray(elementsToCreate)) {
      return res.status(400).json({
        success: false,
        error: 'Expected an array of elements'
      });
    }
    if (typeof replace !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'replace must be a boolean'
      });
    }

    const createdElements: ServerElement[] = [];

    elementsToCreate.forEach(elementData => {
      const params = CreateElementSchema.parse(elementData);
      // Prioritize passed ID (for MCP sync), otherwise generate new ID
      const id = params.id || generateId();
      const element: ServerElement = {
        id,
        ...params,
        fontFamily: normalizeFontFamily(params.fontFamily),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1
      };

      createdElements.push(element);
    });

    // Fully prepare the batch before mutating storage. Replacement imports do
    // not resolve bindings against elements that are about to be discarded.
    resolveArrowBindings(createdElements, !replace);

    const replacedCount = replace ? elements.size : 0;
    commitCanvasMutation(() => {
      if (replace) elements.clear();
      createdElements.forEach(el => elements.set(el.id, el));
    });

    // Publish only after clear + replacement have reached one checkpoint.
    const message: BatchCreatedMessage = {
      type: 'elements_batch_created',
      elements: createdElements
    };
    if (replace) {
      broadcastSceneChange([
        { type: 'canvas_cleared', timestamp: new Date().toISOString() },
        message
      ]);
      logger.info(`Canvas replaced: ${replacedCount} existing elements removed`);
    } else {
      broadcast(message);
    }

    res.json({
      success: true,
      elements: createdElements,
      count: createdElements.length
    });
  } catch (error) {
    logger.error('Error batch creating elements:', error);
    res.status(mutationErrorStatus(error, 400)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Convert Mermaid diagram to Excalidraw elements
app.post('/api/elements/from-mermaid', (req: Request, res: Response) => {
  try {
    const { mermaidDiagram, config } = req.body;

    if (!mermaidDiagram || typeof mermaidDiagram !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Mermaid diagram definition is required'
      });
    }

    logger.info('Received Mermaid conversion request', {
      diagramLength: mermaidDiagram.length,
      hasConfig: !!config
    });

    const requestId = generateId();
    unclaimedDiagrams.add(requestId);
    if (unclaimedDiagrams.size > MAX_UNCLAIMED_DIAGRAMS) {
      unclaimedDiagrams.delete(unclaimedDiagrams.values().next().value!);
    }

    // Broadcast to all WebSocket clients to process the Mermaid diagram
    broadcast({
      type: 'mermaid_convert',
      requestId,
      mermaidDiagram,
      config: config || {},
      timestamp: new Date().toISOString()
    });

    // Return the diagram for frontend processing
    res.json({
      success: true,
      mermaidDiagram,
      config: config || {},
      message: 'Mermaid diagram sent to frontend for conversion.'
    });
  } catch (error) {
    logger.error('Error processing Mermaid diagram:', error);
    res.status(400).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// The first tab that converted a diagram claims it; the others get a 409
app.post('/api/elements/from-mermaid/:requestId/claim', (req: Request, res: Response) => {
  if (!unclaimedDiagrams.delete(req.params.requestId!)) {
    return res.status(409).json({ success: false, error: 'Another tab already added this diagram' });
  }
  res.json({ success: true });
});

// Sync elements from frontend (overwrite sync)
app.post('/api/elements/sync', (req: Request, res: Response) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { elements: frontendElements, timestamp, baseRevision, syncId } = body;

    // Validate input data
    if (!Array.isArray(frontendElements)) {
      return res.status(400).json({
        success: false,
        error: 'Expected elements to be an array'
      });
    }

    logger.info(`Sync request received: ${frontendElements.length} elements`, {
      timestamp,
      elementCount: frontendElements.length,
      baseRevision
    });

    // A sync replaces the whole scene. If the tab's scene is older than the
    // server's, the tab missed a change, and saving it would erase that change.
    // Callers that send no baseRevision (older tabs, scripts) keep the old behaviour.
    if (typeof baseRevision === 'number' && baseRevision !== canvasRevision()) {
      logger.warn(`Rejected stale sync: tab revision ${baseRevision}, server revision ${canvasRevision()}`);
      return res.status(409).json({
        success: false,
        error: 'The canvas changed since this tab loaded it. Reload the scene before syncing.',
        revision: canvasRevision()
      });
    }

    // Record element count before sync
    const beforeCount = elements.size;
    let successCount = 0;
    const processedElements: ServerElement[] = [];

    commitCanvasMutation(() => {
      elements.clear();
      frontendElements.forEach((element: any, index: number) => {
        try {
          // Ensure element has ID, generate one if missing
          const elementId = element.id || generateId();

          // Add server metadata
          const processedElement: ServerElement = {
            ...element,
            id: elementId,
            syncedAt: new Date().toISOString(),
            source: 'frontend_sync',
            syncTimestamp: timestamp,
            version: 1
          };

          elements.set(elementId, processedElement);
          processedElements.push(processedElement);
          successCount++;
        } catch (elementError) {
          logger.warn(`Failed to process element ${index}:`, elementError);
        }
      });
    });

    logger.info(`Cleared existing elements: ${beforeCount} elements removed`);
    logger.info(`Sync completed: ${successCount}/${frontendElements.length} elements synced`);

    // 3. Broadcast sync event to all WebSocket clients
    broadcast({
      type: 'elements_synced',
      count: successCount,
      timestamp: new Date().toISOString(),
      source: 'manual_sync',
      // Lets the tab that sent this sync recognise it as its own
      ...(typeof syncId === 'string' ? { syncId } : {})
    });

    // 4. Return sync results
    res.json({
      success: true,
      message: `Successfully synced ${successCount} elements`,
      count: successCount,
      syncedAt: new Date().toISOString(),
      beforeCount,
      afterCount: elements.size,
      revision: canvasRevision()
    });

  } catch (error) {
    logger.error('Sync error:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message,
      details: 'Internal server error during sync operation'
    });
  }
});

// ─── Files API (for image elements) ───────────────────────────
// GET all files
app.get('/api/files', (_req: Request, res: Response) => {
  const filesObj: Record<string, ExcalidrawFile> = {};
  files.forEach((f, id) => { filesObj[id] = f; });
  res.json({ files: filesObj });
});

// POST add/update files (batch)
app.post('/api/files', (req: Request, res: Response) => {
  try {
    const body = req.body;
    // Keep the existing endpoint's accepted wrapper/array shapes and count
    // behavior. Durable mode adds publication guarantees without redefining
    // the memory-only request contract.
    const fileList = (Array.isArray(body) ? body : (body?.files || [])) as unknown[];
    const preparedFiles = prepareFileWrites(fileList);

    commitCanvasMutation(() => {
      preparedFiles.forEach(file => files.set(file.id, file));
    }, { changesElements: false });
    // Broadcast only after every referenced blob and the checkpoint are durable.
    broadcast({ type: 'files_added', files: fileList });
    res.json({ success: true, count: fileList.length });
  } catch (error) {
    logger.error('Error storing canvas files:', error);
    if (!durableStatePath()) throw error;
    res.status(mutationErrorStatus(error, 400)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// DELETE a file
app.delete('/api/files/:id', (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    if (!files.has(id)) {
      return res.status(404).json({ success: false, error: `File with ID ${id} not found` });
    }
    commitCanvasMutation(() => files.delete(id), { changesElements: false });
    broadcast({ type: 'file_deleted', fileId: id });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting canvas file:', error);
    res.status(mutationErrorStatus(error, 500)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Image export: request (MCP -> Express -> WebSocket -> Frontend)
interface PendingExport {
  resolve: (data: { format: string; data: string }) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  collectionTimeout: ReturnType<typeof setTimeout> | null;
  bestResult: { format: string; data: string } | null;
}
const pendingExports = new Map<string, PendingExport>();

const exportImageSchema = z.object({
  format: z.enum(['png', 'svg']),
  background: z.boolean().optional(),
  renderer: z.enum(['auto', 'node', 'browser']).optional(),
  dark: z.boolean().optional(),
  scale: z.number().min(1).max(MAX_SCALE).optional(),
  padding: z.number().min(0).optional(),
  elementIds: z.array(z.string()).min(1).optional(),
  frameId: z.string().optional(),
  embedScene: z.boolean().default(false),
  embedFonts: z.boolean().optional()
});
type ExportImageBody = z.infer<typeof exportImageSchema>;

const NO_BROWSER_TAB_ERROR = 'No frontend client connected. Open the canvas in a browser first.';

// Ask the open browser tab(s) to render — Excalidraw's own exporter in a real
// browser. Slower (re-sync + 3 s collection window) and needs a tab, but it
// is the reference rendering, so it stays available as renderer:'browser'.
function exportViaBrowserTab(options: ExportImageBody): Promise<{ format: string; data: string }> {
  const { format, background, renderer: _renderer, ...rest } = options;
  const requestId = generateId();

  const exportPromise = new Promise<{ format: string; data: string }>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const pending = pendingExports.get(requestId);
      pendingExports.delete(requestId);
      // If we collected any result during the window, use it
      if (pending?.bestResult) {
        resolve(pending.bestResult);
      } else {
        reject(new Error('Export timed out after 30 seconds'));
      }
    }, 30000);

    pendingExports.set(requestId, { resolve, reject, timeout, collectionTimeout: null, bestResult: null });
  });

  // Re-broadcast current elements so all connected clients (including stale ones)
  // sync to the canonical server state before exporting
  const filesObj: Record<string, ExcalidrawFile> = {};
  files.forEach((f, id) => { filesObj[id] = f; });
  broadcast({
    type: 'initial_elements',
    elements: Array.from(elements.values()),
    ...(files.size > 0 ? { files: filesObj } : {})
  } as InitialElementsMessage & { files?: Record<string, ExcalidrawFile> });

  // Give browsers time to process the reload before requesting export
  setTimeout(() => {
    broadcast({
      type: 'export_image_request',
      requestId,
      format,
      background: background ?? true,
      options: { background, ...rest }
    });
  }, 800);

  return exportPromise;
}

app.post('/api/export/image', async (req: Request, res: Response) => {
  const parsed = exportImageSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.');
    return res.status(400).json({
      success: false,
      error: where === 'format'
        ? 'format must be "png" or "svg"'
        : `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`
    });
  }
  const options = parsed.data;
  if (options.embedScene && options.format !== 'png') {
    return res.status(400).json({ success: false, error: 'embedScene is only supported for PNG exports' });
  }
  const renderer = options.renderer ?? 'auto';

  const respondBrowser = async () => {
    if (clients.size === 0) {
      return res.status(503).json({ success: false, error: NO_BROWSER_TAB_ERROR });
    }
    try {
      const result = await exportViaBrowserTab(options);
      res.json({ success: true, format: result.format, data: result.data, renderer: 'browser' });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  };

  if (renderer === 'browser') return respondBrowser();

  try {
    const { renderer: _renderer, ...renderOptions } = options;
    const scene = { elements: Array.from(elements.values()), files: Object.fromEntries(files) };
    const result = await renderScene(scene, renderOptions);
    res.json({
      success: true,
      format: result.format,
      data: result.data,
      renderer: 'node',
      width: result.width,
      height: result.height,
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {})
    });
  } catch (error) {
    if (error instanceof RenderError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    logger.error('Headless image export failed:', error);
    if (renderer === 'auto' && clients.size > 0) {
      // The reference renderer is available; use it rather than fail
      logger.warn('Falling back to the browser tab for this export');
      return respondBrowser();
    }
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// Image export: result (Frontend -> Express -> MCP)
app.post('/api/export/image/result', (req: Request, res: Response) => {
  try {
    const { requestId, format, data, error } = req.body;

    if (!requestId) {
      return res.status(400).json({
        success: false,
        error: 'requestId is required'
      });
    }

    const pending = pendingExports.get(requestId);
    if (!pending) {
      // Already resolved by another client, or expired — ignore silently
      return res.json({ success: true });
    }

    if (error) {
      // Don't reject on error — another WebSocket client may still succeed.
      logger.warn(`Export error from one client (requestId=${requestId}): ${error}`);
      return res.json({ success: true });
    }

    // Keep the largest response (most complete canvas state wins)
    if (!pending.bestResult || data.length > pending.bestResult.data.length) {
      pending.bestResult = { format, data };
    }

    // Start a short collection window on the first response, then resolve with best
    if (!pending.collectionTimeout) {
      pending.collectionTimeout = setTimeout(() => {
        const p = pendingExports.get(requestId);
        if (p?.bestResult) {
          clearTimeout(p.timeout);
          pendingExports.delete(requestId);
          p.resolve(p.bestResult);
        }
      }, 3000);
    }

    res.json({ success: true });
  } catch (error) {
    logger.error('Error processing export result:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Viewport control: request (MCP -> Express -> WebSocket -> Frontend)
interface PendingViewport {
  resolve: (data: { success: boolean; message: string }) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}
const pendingViewports = new Map<string, PendingViewport>();

const viewportRequestSchema = z.object({
  scrollToContent: z.boolean().optional(),
  scrollToElementIds: z.array(z.string().min(1)).min(1).optional(),
  viewportZoomFactor: z.number().positive().max(1).optional(),
  scrollToElementId: z.string().min(1).optional(),
  zoom: z.number().min(0.1).max(10).optional(),
  offsetX: z.number().optional(),
  offsetY: z.number().optional()
}).superRefine((params, ctx) => {
  const modes = [
    params.scrollToContent === true,
    params.scrollToElementIds !== undefined,
    params.scrollToElementId !== undefined,
    params.zoom !== undefined || params.offsetX !== undefined || params.offsetY !== undefined
  ].filter(Boolean).length;

  if (modes !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Specify exactly one viewport mode: scrollToContent, scrollToElementIds, scrollToElementId, or manual zoom/offset'
    });
  }
  if (params.viewportZoomFactor !== undefined &&
      params.scrollToContent !== true &&
      params.scrollToElementIds === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['viewportZoomFactor'],
      message: 'viewportZoomFactor requires scrollToContent or scrollToElementIds'
    });
  }
});

app.post('/api/viewport', (req: Request, res: Response) => {
  try {
    const {
      scrollToContent,
      scrollToElementIds,
      scrollToElementId,
      viewportZoomFactor,
      zoom,
      offsetX,
      offsetY
    } = viewportRequestSchema.parse(req.body);

    if (clients.size === 0) {
      return res.status(503).json({
        success: false,
        error: 'No frontend client connected. Open the canvas in a browser first.'
      });
    }

    const requestId = generateId();

    const viewportPromise = new Promise<{ success: boolean; message: string }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingViewports.delete(requestId);
        reject(new Error('Viewport request timed out after 10 seconds'));
      }, 10000);

      pendingViewports.set(requestId, { resolve, reject, timeout });
    });

    broadcast({
      type: 'set_viewport',
      requestId,
      scrollToContent,
      scrollToElementIds,
      scrollToElementId,
      viewportZoomFactor,
      zoom,
      offsetX,
      offsetY
    });

    viewportPromise
      .then(result => {
        res.json(result);
      })
      .catch(error => {
        res.status(500).json({
          success: false,
          error: (error as Error).message
        });
      });
  } catch (error) {
    logger.error('Error initiating viewport change:', error);
    res.status(error instanceof z.ZodError ? 400 : 500).json({
      success: false,
      error: error instanceof z.ZodError
        ? error.issues.map(issue => issue.message).join('; ')
        : (error as Error).message
    });
  }
});

// Viewport control: result (Frontend -> Express -> MCP)
app.post('/api/viewport/result', (req: Request, res: Response) => {
  try {
    const { requestId, success, message, error } = req.body;

    if (!requestId) {
      return res.status(400).json({
        success: false,
        error: 'requestId is required'
      });
    }

    const pending = pendingViewports.get(requestId);
    if (!pending) {
      return res.json({ success: true });
    }

    if (error || success === false) {
      clearTimeout(pending.timeout);
      pendingViewports.delete(requestId);
      pending.reject(new Error(error || message || 'Viewport update failed'));
      return res.json({ success: true });
    }

    clearTimeout(pending.timeout);
    pendingViewports.delete(requestId);
    pending.resolve({ success: true, message: message || 'Viewport updated' });

    res.json({ success: true });
  } catch (error) {
    logger.error('Error processing viewport result:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Snapshots: save
app.post('/api/snapshots', (req: Request, res: Response) => {
  try {
    const { name } = req.body;

    if (!name || typeof name !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Snapshot name is required'
      });
    }

    const snapshot: Snapshot = {
      name,
      // Snapshots are historical values, not aliases to live mutable elements.
      // Bound-arrow rerouting mutates arrow objects in place. structuredClone
      // is available across the supported Node.js >=20 runtime range.
      elements: structuredClone(Array.from(elements.values())),
      createdAt: new Date().toISOString()
    };

    commitCanvasMutation(() => snapshots.set(name, snapshot), { changesElements: false });
    logger.info(`Snapshot saved: "${name}" with ${snapshot.elements.length} elements`);

    res.json({
      success: true,
      name,
      elementCount: snapshot.elements.length,
      createdAt: snapshot.createdAt
    });
  } catch (error) {
    logger.error('Error saving snapshot:', error);
    res.status(mutationErrorStatus(error, 500)).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Snapshots: list
app.get('/api/snapshots', (req: Request, res: Response) => {
  try {
    const list = Array.from(snapshots.values()).map(s => ({
      name: s.name,
      elementCount: s.elements.length,
      createdAt: s.createdAt
    }));

    res.json({
      success: true,
      snapshots: list,
      count: list.length
    });
  } catch (error) {
    logger.error('Error listing snapshots:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Snapshots: get by name
app.get('/api/snapshots/:name', (req: Request, res: Response) => {
  try {
    const { name } = req.params;
    const snapshot = snapshots.get(name!);

    if (!snapshot) {
      return res.status(404).json({
        success: false,
        error: `Snapshot "${name}" not found`
      });
    }

    res.json({
      success: true,
      snapshot
    });
  } catch (error) {
    logger.error('Error fetching snapshot:', error);
    res.status(500).json({
      success: false,
      error: (error as Error).message
    });
  }
});

// Serve the frontend
app.get('/', (req: Request, res: Response) => {
  const htmlFile = path.join(__dirname, '../dist/frontend/index.html');
  res.sendFile(htmlFile, (err) => {
    if (err) {
      logger.error('Error serving frontend:', err);
      res.status(404).send('Frontend not found. Please run "npm run build" first.');
    }
  });
});

// Health check endpoint
app.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    elements_count: elements.size,
    websocket_clients: clients.size,
    // Image renderers available right now: headless (always, in-process) and
    // the number of browser tabs that can render on request
    renderers: { node: true, browser: clients.size },
    ...(durableStatePath() ? { durable_state_enabled: true } : {}),
    // Identity for `stop`: it must only ever signal a process that both
    // identifies as this service AND self-reports its pid — never a pid
    // from a stale pidfile or an unrelated app squatting on the port.
    service: 'mcp-excalidraw-canvas',
    pid: process.pid
  });
});

// Sync status endpoint
app.get('/api/sync/status', (req: Request, res: Response) => {
  res.json({
    success: true,
    elementCount: elements.size,
    ...(durableStatePath() ? { durableStateEnabled: true } : {}),
    timestamp: new Date().toISOString(),
    memoryUsage: {
      heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024), // MB
      heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024), // MB
    },
    websocketClients: clients.size
  });
});

// Error handling middleware
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  logger.error('Unhandled error:', err);
  res.status(500).json({
    success: false,
    error: 'Internal server error'
  });
});

// Start server
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const LOOPBACK_GUARD_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);
const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1'];

function formatHostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const finish = (isOpen: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(isOpen);
    };

    socket.setTimeout(250);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function findExistingLoopbackListener(port: number): Promise<string | null> {
  for (const host of LOOPBACK_ADDRESSES) {
    if (await canConnect(host, port)) {
      return host;
    }
  }
  return null;
}

function releaseDurableStateLockSafely(): void {
  try {
    releaseDurableStateLock();
  } catch (error) {
    logger.error('Failed to release canvas data-directory lock:', error);
  }
}

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    const address = (error as NodeJS.ErrnoException & { address?: string }).address || HOST;
    logger.error(`Canvas server port ${PORT} is already in use on ${formatHostForUrl(address)}.`);
  } else if (error.code === 'EACCES') {
    logger.error(`Canvas server cannot bind ${formatHostForUrl(HOST)}:${PORT}: permission denied.`);
  } else {
    logger.error('Failed to start canvas server:', error);
  }
  releaseDurableStateLockSafely();
  process.exit(1);
});

async function startServer(): Promise<void> {
  acquireDurableStateLock();
  let durableState: ReturnType<typeof loadDurableState>;
  try {
    durableState = loadDurableState();
  } catch (error) {
    releaseDurableStateLockSafely();
    throw error;
  }

  if (durableState.loaded) {
    logger.info('Loaded durable canvas state', {
      elements: durableState.elements,
      files: durableState.files,
      snapshots: durableState.snapshots
    });
  } else if (durableState.enabled) {
    logger.info('Durable canvas state enabled; starting without an existing checkpoint');
  }

  if (LOOPBACK_GUARD_HOSTS.has(HOST)) {
    const existingHost = await findExistingLoopbackListener(PORT);
    if (existingHost) {
      logger.error(
        `Refusing to start canvas server on ${formatHostForUrl(HOST)}:${PORT}: ` +
        `${formatHostForUrl(existingHost)}:${PORT} is already listening. ` +
        'This prevents duplicate IPv4/IPv6 canvas servers from splitting state.'
      );
      releaseDurableStateLockSafely();
      process.exit(1);
    }
  }

  // The pidfile identifies the listening process for CLI lifecycle commands.
  // The data-directory lock independently protects durable-state ownership.
  let ownsPidFile = false;

  server.listen(PORT, HOST, () => {
    const hostForUrl = formatHostForUrl(HOST);
    logger.info(`POC server running on http://${hostForUrl}:${PORT}`);
    logger.info(`WebSocket server running on ws://${hostForUrl}:${PORT}`);

    // Written only after listen succeeds so stale files can't shadow a
    // server that never came up; lets `excalidraw-canvas stop` find us.
    writePidFile(PORT, process.pid);
    ownsPidFile = true;
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info(`Received ${signal}, shutting down canvas server`);
    if (ownsPidFile) removePidFile(PORT);
    server.close(() => {
      releaseDurableStateLockSafely();
      process.exit(0);
    });
    // Force-exit if open sockets keep the server from closing promptly.
    setTimeout(() => {
      releaseDurableStateLockSafely();
      process.exit(0);
    }, 2000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('exit', () => {
    if (ownsPidFile) removePidFile(PORT);
    releaseDurableStateLockSafely();
  });
}

// Start the canvas server only when this file is the process entry point
// (`node dist/server.js`, `npm run canvas`, or spawned by the CLI/MCP
// auto-start). Importing this module must never start the server.
if (isMainModule(import.meta.url)) {
  void startServer().catch(error => {
    logger.error('Failed to start canvas server:', error);
    releaseDurableStateLockSafely();
    process.exit(1);
  });
}

export { startServer };
export default app;
