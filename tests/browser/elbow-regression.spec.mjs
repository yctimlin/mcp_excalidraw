import { test, expect } from '@playwright/test';
test.use({ viewport: { width: 960, height: 540 } });

test('a native elbow arrow stays orthogonal when a bound shape moves', async ({ page, request, baseURL }, testInfo) => {
  process.env.EXPRESS_SERVER_URL = baseURL;
  process.env.EXCALIDRAW_NO_AUTOSTART = '1';
  const { importScene, buildSceneFile } = await import('../../dist/core/scene-io.js');
  const scene = [
    { id: 'box', type: 'rectangle', backgroundColor: '#d0ebff', fillStyle: 'solid', x: 200, y: 170, width: 160, height: 80,
      boundElements: [{ id: 'out', type: 'arrow' }] },
    { id: 'out', type: 'arrow', x: 368, y: 210, width: 400, height: 180,
      elbowed: true, strokeColor: '#1971c2', strokeWidth: 3, points: [[0, 0], [200, 0], [200, 180], [400, 180]],
      startBinding: { elementId: 'box', focus: 0, gap: 8, fixedPoint: [1, 0.5] },
      endBinding: null, endArrowhead: 'arrow' },
  ];
  await importScene({ data: JSON.stringify(scene), mode: 'replace' });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sync to Backend', exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('before.png') });
  expect((await request.put('/api/elements/box', { data: { y: 290 } })).ok()).toBeTruthy();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sync to Backend', exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('after.png') });
  const arrow = (await buildSceneFile()).scene.elements.find(e => e.id === 'out');
  expect(arrow.elbowed).toBe(true);
  for (let i = 1; i < arrow.points.length; i++) {
    const [x, y] = arrow.points[i];
    const [px, py] = arrow.points[i - 1];
    expect(Math.min(Math.abs(x - px), Math.abs(y - py)), 'segment ' + i).toBeLessThan(0.01);
  }
  expect(arrow.y).toBeCloseTo(330);
  expect(arrow.x + arrow.points.at(-1)[0]).toBeCloseTo(768);
  expect(arrow.y + arrow.points.at(-1)[1]).toBeCloseTo(390);
});

test('a straight elbow gains orthogonal bends when its target moves', async ({ request }) => {
  const elements = [
    { id: 'target', type: 'rectangle', x: 300, y: 60, width: 100, height: 80 },
    { id: 'in', type: 'arrow', x: 100, y: 100, elbowed: true,
      points: [[0, 0], [192, 0]], end: { id: 'target' } },
  ];
  expect((await request.post('/api/elements/batch', { data: { elements, replace: true } })).ok()).toBeTruthy();
  expect((await request.put('/api/elements/target', { data: { y: 160 } })).ok()).toBeTruthy();
  const scene = await (await request.get('/api/elements')).json();
  const arrow = scene.elements.find(e => e.id === 'in');
  expect(arrow).toMatchObject({ x: 100, y: 100, width: 192, height: 100,
    points: [[0, 0], [96, 0], [96, 100], [192, 100]] });
  expect((await request.put('/api/elements/target', { data: { y: 60 } })).ok()).toBeTruthy();
  const restored = await (await request.get('/api/elements/in')).json();
  expect(restored.element.points).toEqual([[0, 0], [192, 0]]);
});

test('resizing a source preserves its bottom gap and the remote end of a vertical elbow', async ({ request }) => {
  const elements = [
    { id: 'source', type: 'rectangle', x: 100, y: 100, width: 100, height: 80 },
    { id: 'vertical', type: 'arrow', x: 150, y: 188, elbowed: true,
      points: [[0, 0], [0, 100], [-100, 100]], startBinding: { elementId: 'source', focus: 0, gap: 8 } },
  ];
  expect((await request.post('/api/elements/batch', { data: { elements, replace: true } })).ok()).toBeTruthy();
  const resize = await request.put('/api/elements/source', { data: { width: 140, height: 120 } });
  expect(resize.ok()).toBeTruthy();
  const result = await (await request.get('/api/elements/vertical')).json();
  expect(result.element).toMatchObject({ x: 170, y: 228, width: 120, height: 60,
    points: [[0, 0], [0, 60], [-120, 60]] });
});
