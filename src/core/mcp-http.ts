import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { Request as ExpressRequest, Response as ExpressResponse, RequestHandler } from 'express';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { excalidrawMcpServerFactory } from './mcp-server.js';
import logger from '../utils/logger.js';

const LOOPBACK_BIND_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export interface McpHttpMiddlewareOptions {
  /** The bind host the HTTP server listens on (e.g. `127.0.0.1` or `0.0.0.0`). */
  bindHost: string;
  /** Optional comma-separated extra hostnames allowed in the `Host` header. */
  allowedHostsEnv?: string;
  /** Optional comma-separated extra hostnames/origins allowed in the `Origin` header. */
  allowedOriginsEnv?: string;
}

export interface MountedMcpHttp {
  middleware: RequestHandler;
  close: () => Promise<void>;
}

/**
 * Parses a comma-separated list of hostnames or URLs into normalized hostnames
 * matching `new URL(...).hostname` (the format expected by MCP SDK validators).
 */
function parseAllowedHostnames(raw: string | undefined): string[] {
  if (!raw) return [];
  const hostnames: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
      const hostname = new URL(candidate).hostname;
      if (hostname) hostnames.push(hostname);
    } catch {
      logger.warn(`Ignoring invalid MCP allowlist entry: ${trimmed}`);
    }
  }
  return hostnames;
}

function toWebRequest(req: ExpressRequest, signal: AbortSignal): Request {
  const protocol = req.protocol || 'http';
  let url: URL;
  try {
    url = new URL(req.originalUrl, `${protocol}://${req.headers.host || '127.0.0.1'}`);
  } catch {
    // Malformed Host headers still need to reach hostHeaderValidationResponse
    // so they are rejected with 403 rather than crashing URL construction.
    url = new URL(req.originalUrl, `${protocol}://127.0.0.1`);
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return new Request(url, {
    method: req.method,
    headers,
    signal,
  });
}

async function writeWebResponse(webResponse: Response, res: ExpressResponse): Promise<void> {
  if (res.headersSent) return;

  res.status(webResponse.status);
  webResponse.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') {
      res.append(key, value);
    } else {
      res.setHeader(key, value);
    }
  });

  if (!webResponse.body) {
    res.end();
    return;
  }

  if (webResponse.headers.get('content-type')?.includes('text/event-stream')) {
    res.flushHeaders();
  }

  const nodeStream = Readable.fromWeb(webResponse.body as unknown as NodeWebReadableStream);
  await new Promise<void>((resolve, reject) => {
    const onClose = (): void => {
      nodeStream.destroy();
      resolve();
    };
    res.once('close', onClose);
    nodeStream.once('error', error => {
      res.off('close', onClose);
      reject(error);
    });
    nodeStream.once('end', () => {
      res.off('close', onClose);
      resolve();
    });
    nodeStream.pipe(res);
  });
}

/**
 * Creates an Express middleware serving MCP over Streamable HTTP (both modern
 * 2026-07-28 and 2025-era stateless traffic) backed by the shared Excalidraw
 * MCP server factory.
 *
 * On loopback binds (`127.0.0.1`, `localhost`, `::1`), `Host` and `Origin`
 * headers are validated against localhost allowlists plus any entries in
 * `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` to prevent DNS rebinding.
 * On non-loopback binds (e.g. `0.0.0.0` in Docker), validation applies when
 * `MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_ORIGINS` is explicitly configured.
 */
export function createMcpHttpMiddleware(options: McpHttpMiddlewareOptions): MountedMcpHttp {
  const isLoopback = LOOPBACK_BIND_HOSTS.has(options.bindHost.trim().toLowerCase());
  const extraHosts = parseAllowedHostnames(options.allowedHostsEnv);
  const extraOrigins = parseAllowedHostnames(options.allowedOriginsEnv);

  const allowedHosts = isLoopback || extraHosts.length > 0
    ? [...new Set([...localhostAllowedHostnames(), ...extraHosts])]
    : null;
  const allowedOrigins = isLoopback || extraOrigins.length > 0
    ? [...new Set([...localhostAllowedOrigins(), ...extraOrigins])]
    : null;

  const handler: McpHttpHandler = createMcpHandler(excalidrawMcpServerFactory, {
    legacy: 'stateless',
    onerror: error => {
      logger.warn('MCP HTTP error:', error.message);
    },
  });

  const middleware: RequestHandler = async (req, res) => {
    const abortController = new AbortController();
    const onDisconnect = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', onDisconnect);

    try {
      const webRequest = toWebRequest(req, abortController.signal);

      const rejected =
        (allowedHosts ? hostHeaderValidationResponse(webRequest, allowedHosts) : undefined) ??
        (allowedOrigins ? originValidationResponse(webRequest, allowedOrigins) : undefined);

      if (rejected) {
        await writeWebResponse(rejected, res);
        return;
      }

      const parsedBody = req.method.toUpperCase() === 'POST' ? req.body : undefined;
      const webResponse = await handler.fetch(webRequest, { parsedBody });
      await writeWebResponse(webResponse, res);
    } catch (error) {
      logger.error('Failed to handle MCP HTTP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off('close', onDisconnect);
    }
  };

  return {
    middleware,
    close: () => handler.close(),
  };
}
