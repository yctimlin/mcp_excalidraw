import { test, expect } from '@playwright/test';
import { frameScene } from './fixtures.mjs';

// Several tabs and agents edit one canvas. No change that reached the server may
// be erased by a tab that did not see it, and no tab may lose its unsaved edits.

const syncButton = page => page.getByRole('button', { name: 'Sync to Backend', exact: true });
const isSync = r => r.url().endsWith('/api/elements/sync');
const box = (id, x = 600, y = 0) => ({ id, type: 'rectangle', x, y, width: 80, height: 60, backgroundColor: '#d0ebff', fillStyle: 'solid' });

async function serverScene(request) {
  return (await (await request.get('/api/elements')).json()).elements;
}
const serverIds = async request => (await serverScene(request)).map(e => e.id);

async function post(request, path, data) {
  expect((await request.post(path, { data })).ok()).toBeTruthy();
}
const add = (request, element) => post(request, '/api/elements', element);
const outsideSync = (request, elements) => post(request, '/api/elements/sync', { elements });

async function open(page) {
  await page.goto('/');
  await expect(syncButton(page)).toBeEnabled();
}

async function pickRectangle(page) {
  await page.mouse.click(1000, 780); // keyboard shortcuts are scoped to the editor
  await page.keyboard.press('r');
  await expect(page.getByRole('radio', { name: 'Rectangle', exact: true })).toBeChecked();
}

async function draw(page, x = 750) {
  await pickRectangle(page);
  await page.mouse.move(x, 450);
  await page.mouse.down();
  await page.mouse.move(x + 100, 550, { steps: 5 });
  await page.mouse.up();
}

async function filterMessages(page, deliver) {
  await page.routeWebSocket('**', socket => {
    const upstream = socket.connectToServer();
    upstream.onMessage(raw => deliver(JSON.parse(String(raw)), () => socket.send(raw)));
  });
}

function gate() {
  let open;
  const opened = new Promise(resolve => { open = resolve; });
  return { open, opened };
}

// Rectangles drawn by hand have generated ids
const drawn = scene => scene.filter(e => e.type === 'rectangle' && !e.id.includes('-box'));

test.beforeEach(async ({ request }) => {
  await outsideSync(request, []);
});

test('an element added during an image upload survives the sync', async ({ page, request }) => {
  await open(page);
  const uploading = gate();
  const finish = gate();
  await page.route('**/api/files', async route => {
    if (route.request().method() === 'POST') {
      uploading.open();
      await finish.opened;
    }
    await route.continue();
  });
  await page.mouse.click(1000, 780);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0')}`;
    ctx.fillRect(0, 0, 40, 40);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'square.png', { type: 'image/png' }));
    document.querySelector('.excalidraw').dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: 500, clientY: 400, dataTransfer: transfer,
    }));
  });
  await uploading.opened;
  await add(request, box('agent-box'));
  await page.waitForTimeout(300);
  finish.open();
  await expect.poll(async () => (await serverScene(request)).map(e => e.type).sort()).toEqual(['image', 'rectangle']);
  expect(await serverIds(request)).toContain('agent-box');
});

test('a tab that missed one change notices it at the next change', async ({ page, request }) => {
  await filterMessages(page, (message, send) => {
    if (message.type !== 'element_created' || message.element.id !== 'missed-box') send();
  });
  await open(page);
  await add(request, box('missed-box'));
  await add(request, box('seen-box', 300));
  await draw(page);
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(1);
  expect(await serverIds(request)).toEqual(expect.arrayContaining(['missed-box', 'seen-box']));
});

test('a tab that saw only half of a replace import cannot erase it', async ({ page, request }) => {
  await add(request, box('old-box'));
  await filterMessages(page, (message, send) => {
    if (message.type !== 'elements_batch_created') send();
  });
  await open(page);
  await post(request, '/api/elements/batch', { replace: true, elements: [box('new-box')] });
  await draw(page);
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(1);
  const ids = await serverIds(request);
  expect(ids).toContain('new-box');
  expect(ids).not.toContain('old-box');
});

test('a late sync response does not make the tab stale', async ({ page, request }) => {
  await open(page);
  const saved = gate();
  const respond = gate();
  const statuses = [];
  page.on('response', r => { if (isSync(r)) statuses.push(r.status()); });
  await page.route('**/api/elements/sync', async route => {
    const response = await route.fetch();
    saved.open();
    await respond.opened;
    await route.fulfill({ response });
  }, { times: 1 });
  await draw(page, 300);
  await saved.opened;
  await add(request, box('agent-box'));
  await page.waitForTimeout(300);
  respond.open();
  await draw(page, 850);
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(2);
  expect(await serverIds(request)).toContain('agent-box');
  expect(statuses).not.toContain(409);
});

test('two open tabs add a Mermaid diagram once', async ({ page, context, request }) => {
  const slow = await context.newPage();
  await filterMessages(slow, (message, send) => {
    if (message.type === 'mermaid_convert') setTimeout(send, 1500);
    else send();
  });
  await open(page);
  await open(slow);
  await post(request, '/api/elements/from-mermaid', { mermaidDiagram: 'graph TD; Alpha-->Beta' });
  const labels = async () => (await serverScene(request)).filter(e => e.type === 'text').map(e => e.text).sort();
  await expect.poll(labels).toEqual(['Alpha', 'Beta']);
  await page.waitForTimeout(4000);
  expect(await labels()).toEqual(['Alpha', 'Beta']);
});

test('a Mermaid diagram survives a change that arrives while it is saved', async ({ page, request }) => {
  await open(page);
  await page.route('**/api/elements/sync', async route => {
    await add(request, box('agent-box'));
    await route.continue();
  }, { times: 1 });
  await post(request, '/api/elements/from-mermaid', { mermaidDiagram: 'graph TD; Alpha-->Beta' });
  await expect.poll(async () => (await serverScene(request)).filter(e => e.type === 'text').length).toBe(2);
  expect(await serverIds(request)).toContain('agent-box');
});

test('a sync that arrives while the tab loads an earlier one is shown', async ({ page, request }) => {
  await open(page);
  const loading = gate();
  const finish = gate();
  await page.route('**/api/elements', async route => {
    const response = await route.fetch();
    loading.open();
    await finish.opened;
    await route.fulfill({ response });
  }, { times: 1 });
  await outsideSync(request, [box('first-box')]);
  await loading.opened;
  await outsideSync(request, frameScene());
  await page.waitForTimeout(300);
  finish.open();
  await expect(page.getByText('repro-frame', { exact: true })).toBeVisible();
});

test('a sync that arrives during the first load is shown', async ({ page, request }) => {
  await filterMessages(page, (message, send) => {
    if (message.type !== 'initial_elements') send();
  });
  const loading = gate();
  const finish = gate();
  await page.route('**/api/files', async route => {
    loading.open();
    await finish.opened;
    await route.continue();
  });
  await page.goto('/');
  await loading.opened;
  await outsideSync(request, frameScene());
  await page.waitForTimeout(300);
  finish.open();
  await expect(syncButton(page)).toBeEnabled();
  await expect(page.getByText('repro-frame', { exact: true })).toBeVisible();
});

test('two people who draw at the same time keep both drawings', async ({ page, context, request }) => {
  const other = await context.newPage();
  await open(page);
  await open(other);
  for (const x of [300, 500]) {
    await draw(page, x);
    await draw(other, x + 400);
  }
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(4);
  await page.waitForTimeout(3000);
  expect(drawn(await serverScene(request))).toHaveLength(4);
});

test('a drag in progress is not interrupted by a sync from another tab', async ({ page, request }) => {
  await open(page);
  await pickRectangle(page);
  await page.mouse.move(300, 300);
  await page.mouse.down();
  await page.mouse.move(400, 400, { steps: 4 });
  await outsideSync(request, frameScene());
  await page.waitForTimeout(500);
  await page.mouse.move(600, 550, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(1);
  const scene = await serverScene(request);
  expect(drawn(scene)[0]).toMatchObject({ width: 300, height: 250 });
  expect(scene.some(e => e.id === 'frame-repro-1')).toBe(true);
});

test('unsaved deletes and moves merge into a scene from another tab', async ({ page, request }) => {
  // Three boxes, placed so that the page can find them again after a reload
  const boxes = [box('delete-box', 300, 300), box('move-box', 500, 300), box('gone-box', 700, 300)];
  await outsideSync(request, boxes);
  await open(page);
  const pick = async x => {
    await page.keyboard.press('v');
    await page.mouse.click(x + 40, 330);
  };
  await page.mouse.click(1000, 780);
  await pick(300);
  await page.keyboard.press('Delete');
  await pick(500);
  await page.keyboard.press('ArrowDown');
  await pick(700);
  await page.keyboard.press('ArrowDown');
  // The other tab removed gone-box and added other-box
  await outsideSync(request, [boxes[0], boxes[1], box('other-box', 900, 300)]);
  await expect.poll(async () => (await serverIds(request)).sort()).toEqual(['move-box', 'other-box']);
  const moved = (await serverScene(request)).find(e => e.id === 'move-box');
  expect(moved.y).toBeGreaterThan(300);
});

test('a tab nobody touched follows other tabs and never syncs', async ({ page, request }) => {
  const writes = [];
  page.on('request', r => { if (isSync(r)) writes.push(r); });
  await open(page);
  await add(request, { ...box('label-box'), label: { text: 'Agent label' } });
  await outsideSync(request, frameScene());
  await expect(page.getByText('repro-frame', { exact: true })).toBeVisible();
  await page.waitForTimeout(2000);
  expect(writes).toHaveLength(0);
});

test('an agent change does not cancel the autosync of a drawing', async ({ page, request }) => {
  await open(page);
  await draw(page);
  await add(request, box('agent-box'));
  await expect.poll(async () => drawn(await serverScene(request)).length).toBe(1);
  expect(await serverIds(request)).toContain('agent-box');
});
