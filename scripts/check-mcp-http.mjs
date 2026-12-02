#!/usr/bin/env node

// Wire-level checks for the Streamable HTTP MCP endpoint (/mcp) hosted inside
// dist/server.js when ENABLE_MCP_HTTP=true. Drives real server processes over
// HTTP so every check exercises the same Express middleware, MCP SDK handler,
// and in-process canvas REST sync that clients hit in production.

import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');
const serverPath = join(repoRoot, 'dist', 'server.js');

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSION = '2025-06-18';
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';

function envelope(version = MODERN_VERSION) {
  return {
    [PROTOCOL_VERSION_META_KEY]: version,
    [CLIENT_CAPABILITIES_META_KEY]: {},
    [CLIENT_INFO_META_KEY]: { name: 'excalidraw-http-wire-test', version: '0.0.0' },
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(
    actual === expected,
    `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpRequest({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? undefined
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (payload !== undefined && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: reqHeaders },
      res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          let json;
          try {
            json = data ? JSON.parse(data) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: data, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function parseSseOrJson(response) {
  if (response.json !== undefined) return response.json;
  const contentType = String(response.headers['content-type'] || '');
  if (contentType.includes('text/event-stream')) {
    const dataLines = response.text
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).trim())
      .filter(Boolean);
    if (dataLines.length > 0) {
      return JSON.parse(dataLines[dataLines.length - 1]);
    }
  }
  throw new Error(`Expected JSON or SSE response, got status=${response.status} body=${JSON.stringify(response.text)}`);
}

async function startCanvasServer(extraEnv = {}) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    LOG_LEVEL: 'error',
    ...extraEnv,
  };
  // Ensure callers test automatic self-URL resolution unless they explicitly set it.
  if (!('EXPRESS_SERVER_URL' in extraEnv)) {
    delete env.EXPRESS_SERVER_URL;
  }
  if (!('ENABLE_MCP_HTTP' in extraEnv)) {
    delete env.ENABLE_MCP_HTTP;
  }
  if (!('MCP_ALLOWED_HOSTS' in extraEnv)) {
    delete env.MCP_ALLOWED_HOSTS;
  }
  if (!('MCP_ALLOWED_ORIGINS' in extraEnv)) {
    delete env.MCP_ALLOWED_ORIGINS;
  }

  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}.\n${stderr}`);
    }
    try {
      const res = await httpRequest({ port, path: '/health' });
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // keep polling
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`Server failed to become healthy on port ${port}.\n${stderr}`);
  }

  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000).unref();
  });

  return { port, stop };
}

async function postMcp(port, body, extraHeaders = {}) {
  const modernHeaders = {};
  if (body && typeof body === 'object' && body.params?._meta?.[PROTOCOL_VERSION_META_KEY]) {
    modernHeaders['MCP-Protocol-Version'] = body.params._meta[PROTOCOL_VERSION_META_KEY];
    if (body.method) modernHeaders['MCP-Method'] = body.method;
    if (body.method === 'tools/call' && body.params?.name) {
      modernHeaders['MCP-Name'] = body.params.name;
    }
  }
  return httpRequest({
    port,
    method: 'POST',
    path: '/mcp',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...modernHeaders,
      ...extraHeaders,
    },
    body,
  });
}

async function checkDisabledByDefault() {
  const { port, stop } = await startCanvasServer();
  try {
    const health = await httpRequest({ port, path: '/health' });
    assertEqual(health.status, 200, 'default /health status');
    assertEqual(health.json?.mcp_http_enabled, undefined, 'default /health must not report mcp_http_enabled');

    const mcpRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: envelope() },
    });
    assertEqual(mcpRes.status, 404, 'POST /mcp must return 404 when ENABLE_MCP_HTTP is unset');
  } finally {
    await stop();
  }
}

async function checkAllInOneLoopback() {
  const { port, stop } = await startCanvasServer({ ENABLE_MCP_HTTP: 'true' });
  try {
    // 1. Health reports MCP HTTP active
    const health = await httpRequest({ port, path: '/health' });
    assertEqual(health.status, 200, 'enabled /health status');
    assertEqual(health.json?.mcp_http_enabled, true, '/health must report mcp_http_enabled: true');

    // 2. Modern 2026-07-28 server/discover
    const discoverRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: envelope() },
    });
    assertEqual(discoverRes.status, 200, 'modern server/discover HTTP status');
    const discoverMsg = parseSseOrJson(discoverRes);
    assert(
      Array.isArray(discoverMsg.result?.supportedVersions) &&
        discoverMsg.result.supportedVersions.includes(MODERN_VERSION),
      'server/discover must advertise modern protocol version'
    );
    assertEqual(
      discoverMsg.result?._meta?.[SERVER_INFO_META_KEY]?.name,
      'mcp-excalidraw-server',
      'server/discover serverInfo.name'
    );

    // 3. Modern direct tools/list + canvas-free tool call
    const listRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: envelope() },
    });
    assertEqual(listRes.status, 200, 'modern tools/list status');
    const listMsg = parseSseOrJson(listRes);
    assert(
      Array.isArray(listMsg.result?.tools) &&
        listMsg.result.tools.some(t => t.name === 'create_element'),
      'modern tools/list must include create_element'
    );

    const guideRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read_diagram_guide', arguments: {}, _meta: envelope() },
    });
    assertEqual(guideRes.status, 200, 'modern read_diagram_guide status');
    const guideMsg = parseSseOrJson(guideRes);
    assert(guideMsg.result?.isError !== true, 'read_diagram_guide must succeed');

    // 4. End-to-end MCP -> same-process Canvas sync on ephemeral port (no EXPRESS_SERVER_URL set)
    const createRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'create_element',
        arguments: { type: 'rectangle', x: 40, y: 50, width: 120, height: 80 },
        _meta: envelope(),
      },
    });
    assertEqual(createRes.status, 200, 'modern create_element HTTP status');
    const createMsg = parseSseOrJson(createRes);
    assert(createMsg.result?.isError !== true, `create_element failed: ${JSON.stringify(createMsg)}`);

    const elementsRes = await httpRequest({ port, path: '/api/elements' });
    assertEqual(elementsRes.status, 200, 'GET /api/elements status');
    assertEqual(elementsRes.json?.elements?.length, 1, 'canvas must contain element created via /mcp');
    const createdId = elementsRes.json.elements[0].id;

    const deleteRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'delete_element',
        arguments: { id: createdId },
        _meta: envelope(),
      },
    });
    assertEqual(deleteRes.status, 200, 'modern delete_element HTTP status');
    const afterDelete = await httpRequest({ port, path: '/api/elements' });
    assertEqual(afterDelete.json?.elements?.length, 0, 'canvas element must be deleted via /mcp');

    // 5. Legacy 2025-06-18 stateless Streamable HTTP handshake + tool call
    const initRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: {
        protocolVersion: LEGACY_VERSION,
        capabilities: {},
        clientInfo: { name: 'legacy-http-test', version: '0.0.0' },
      },
    });
    assertEqual(initRes.status, 200, 'legacy initialize HTTP status');
    const initMsg = parseSseOrJson(initRes);
    assertEqual(initMsg.result?.protocolVersion, LEGACY_VERSION, 'legacy negotiated protocolVersion');
    assertEqual(initMsg.result?.serverInfo?.name, 'mcp-excalidraw-server', 'legacy serverInfo.name');

    const notifRes = await postMcp(port, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assertEqual(notifRes.status, 202, 'legacy notifications/initialized must return 202');

    const legacyCreateRes = await postMcp(port, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'create_element',
        arguments: { type: 'ellipse', x: 10, y: 20, width: 60, height: 60 },
      },
    });
    assertEqual(legacyCreateRes.status, 200, 'legacy create_element HTTP status');
    const legacyCreateMsg = parseSseOrJson(legacyCreateRes);
    assert(legacyCreateMsg.result?.isError !== true, `legacy create_element failed: ${JSON.stringify(legacyCreateMsg)}`);
    const afterLegacy = await httpRequest({ port, path: '/api/elements' });
    assertEqual(afterLegacy.json?.elements?.length, 1, 'legacy /mcp tool call must sync to canvas');

    // 6. Protocol / content-type / malformed JSON checks
    const getRes = await httpRequest({ port, method: 'GET', path: '/mcp' });
    assertEqual(getRes.status, 405, 'GET /mcp must return 405 in stateless mode');

    const plainRes = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not json',
    });
    assertEqual(plainRes.status, 415, 'non-JSON POST /mcp must return 415');

    const badJsonRes = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assertEqual(badJsonRes.status, 400, 'malformed JSON POST /mcp must return 400');
    assertEqual(badJsonRes.json?.error?.code, -32700, 'malformed JSON must return JSON-RPC parse error -32700');

    // 7. Loopback DNS rebinding protection (Host and Origin)
    const badHostRes = await postMcp(
      port,
      { jsonrpc: '2.0', id: 20, method: 'server/discover', params: { _meta: envelope() } },
      { Host: 'evil.example.com' }
    );
    assertEqual(badHostRes.status, 403, 'loopback /mcp must reject foreign Host header with 403');

    const badOriginRes = await postMcp(
      port,
      { jsonrpc: '2.0', id: 21, method: 'server/discover', params: { _meta: envelope() } },
      { Origin: 'https://evil.example.com' }
    );
    assertEqual(badOriginRes.status, 403, 'loopback /mcp must reject foreign Origin header with 403');

    const goodOriginRes = await postMcp(
      port,
      { jsonrpc: '2.0', id: 22, method: 'server/discover', params: { _meta: envelope() } },
      { Origin: `http://localhost:${port}` }
    );
    assertEqual(goodOriginRes.status, 200, 'loopback /mcp must allow localhost Origin');
  } finally {
    await stop();
  }
}

async function checkDockerBindAllowlists() {
  const { port, stop } = await startCanvasServer({
    HOST: '0.0.0.0',
    ENABLE_MCP_HTTP: 'true',
    MCP_ALLOWED_HOSTS: 'excalidraw.internal',
    MCP_ALLOWED_ORIGINS: 'https://draw.internal:8443',
  });
  try {
    const allowedRes = await postMcp(
      port,
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: envelope() } },
      { Host: `excalidraw.internal:${port}`, Origin: 'https://draw.internal:8443' }
    );
    assertEqual(allowedRes.status, 200, 'allowlisted Host and Origin must succeed on 0.0.0.0');

    const rejectedHost = await postMcp(
      port,
      { jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: envelope() } },
      { Host: 'evil.example.com' }
    );
    assertEqual(rejectedHost.status, 403, 'unlisted Host must be rejected when MCP_ALLOWED_HOSTS is set');

    const rejectedOrigin = await postMcp(
      port,
      { jsonrpc: '2.0', id: 3, method: 'server/discover', params: { _meta: envelope() } },
      { Host: `excalidraw.internal:${port}`, Origin: 'https://evil.example.com' }
    );
    assertEqual(rejectedOrigin.status, 403, 'unlisted Origin must be rejected when MCP_ALLOWED_ORIGINS is set');
  } finally {
    await stop();
  }
}

const checks = [
  ['MCP HTTP endpoint is disabled by default', checkDisabledByDefault],
  ['All-in-one /mcp serves modern + legacy MCP, syncs to canvas, and guards loopback', checkAllInOneLoopback],
  ['HOST=0.0.0.0 honors MCP_ALLOWED_HOSTS and MCP_ALLOWED_ORIGINS', checkDockerBindAllowlists],
];

let failed = 0;
for (const [name, check] of checks) {
  try {
    await check();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failed > 0) {
  console.error(`${failed} of ${checks.length} MCP HTTP checks failed.`);
  process.exit(1);
}

console.log(`All ${checks.length} MCP HTTP checks passed.`);
