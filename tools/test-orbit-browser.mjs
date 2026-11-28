import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const { chromium } = await import(process.env.MCORE_PLAYWRIGHT || 'playwright-core');
const kinds = ['fact', 'self', 'episode', 'promise', 'note'];
const date = '2026-11-01T12:00:00Z';
const cards = Array.from({ length: 96 }, (_, index) => ({
  id: `fixture-${index}`, kind: kinds[index % kinds.length], text: index === 13 ? '验证星辰 唯一记录' : `轨道样本 ${index}`,
  tags: ['测试'], source: 'test', origin: 'test', uses: 0, createdAt: date, updatedAt: date, weight: .5, status: 'active',
}));
const snapshot = { cards, turns: [], plans: [], stats: { byDay: [], total: cards.length, avgWeight: .5 }, docs: { enabled: false } };
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  try {
    if (path.startsWith('/api/')) {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify(path === '/api/snapshot' ? snapshot : { context: [], supersedes: [] }));
    }
    const file = path === '/next' ? '/next.html' : path;
    let body = await readFile(new URL(`../webui${file}`, import.meta.url));
    if (file === '/starfield/scene.js') body = String(body).replace('renderer.render(scene, camera);', `renderer.render(scene, camera);
      window.orbitFrame = { time, camera: camera.position.toArray(), center: projectPoint([0, 0, 0]),
        stars: Object.fromEntries(memories.map(card => [card.id, { ...projections.get(card), orbit: card.orbit }])) };
      window.orbitPixels = () => {
        const samples = [[disk, 122, .42], [disk, 279, .42], [veil, 104, 1.42]];
        const gl = renderer.getContext();
        const checks = samples.map(([layer, targetRadius, targetAngle]) => {
          const { position, orbitRate, profile } = layer.geometry.attributes;
          let best = Infinity, sample, sampleIndex;
          for (let index = 0; index < position.count; index += 1) {
            if (orbitRate.getX(index) < armRate * 1.01 || profile.getY(index) < (layer === disk ? .30 : .075)) continue;
            const [x, y, z] = ray.fromBufferAttribute(position, index).toArray();
            const radius = Math.hypot(x, z), angle = Math.atan2(z, x);
            const distance = Math.hypot(radius - targetRadius, (angle - targetAngle) * 55);
            if (distance >= best) continue;
            best = distance;
            sampleIndex = index;
            const rate = orbitRate.getX(index);
            sample = { radius, angle, rate, position: [Math.cos(angle + time * rate) * radius, y, Math.sin(angle + time * rate) * radius] };
          }
          const screen = projectPoint(sample.position);
          for (const object of scene.children) object.visible = object === layer;
          layer.geometry.setDrawRange(sampleIndex, 1);
          renderer.render(scene, camera);
          const pixels = new Uint8Array(7 * 7 * 4);
          gl.readPixels(Math.round(screen[0] * density.value) - 3, gl.drawingBufferHeight - Math.round(screen[1] * density.value) - 4, 7, 7, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          layer.geometry.setDrawRange(0, Infinity);
          return { ...sample, screen, alpha: Math.max(...pixels.filter((_, index) => index % 4 === 3)) };
        });
        for (const object of scene.children) object.visible = true;
        renderer.render(scene, camera);
        return checks;
      };`);
    response.setHeader('Content-Type', mime[file.split('.').at(-1)] ?? 'application/octet-stream');
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${server.address().port}/next`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.MCORE_EDGE, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 760 }, reducedMotion: 'no-preference',
    ...(process.env.MCORE_VIDEO && { recordVideo: { dir: process.env.MCORE_VIDEO, size: { width: 1280, height: 760 } } }) });
  const errors = [];
  desktop.on('pageerror', error => errors.push(error.message));
  const save = (page, name) => process.env.MCORE_SCREENSHOTS && page.screenshot({ path: `${process.env.MCORE_SCREENSHOTS}/${name}.png` });
  const frame = page => page.evaluate(() => orbitFrame);
  const canvas = page => page.locator('#orbit-galaxy');
  const panel = page => page.locator('#inspector');
  const full = async (page, width, height) => {
    assert.deepEqual(await canvas(page).boundingBox(), { x: 0, y: 0, width, height });
    assert.deepEqual(await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]), [width, height]);
    const { center } = await frame(page);
    assert.equal(await page.evaluate(([left, top]) => document.elementFromPoint(left, top)?.id, center), 'orbit-galaxy');
  };
  await desktop.goto(address);
  await desktop.waitForFunction(() => Object.keys(window.orbitFrame?.stars ?? {}).length === 96);
  assert.equal(await desktop.locator('#view-galaxy canvas').count(), 1);
  await desktop.goto(`${address}?view=galaxy&atlas=story`);
  await desktop.waitForFunction(() => Object.keys(window.orbitFrame?.stars ?? {}).length === 96);
  assert.match(await desktop.locator('#atlas-count').textContent(), /96 条.+96 条/);
  assert.equal(await panel(desktop).isHidden(), true);
  assert.equal(await desktop.locator('#atlas-edition,#orbit-demo,#orbit-pause,#view-galaxy #galaxy').count(), 0);
  assert.equal(await desktop.getByRole('button', { name: /新版星图|经典星图|播放演示/ }).count(), 0);
  await full(desktop, 1280, 760);
  const labels = () => desktop.locator('.orbit-sector:visible').evaluateAll(elements => elements.map(element => [element.textContent, element.style.transform]));
  const labelsAtStart = await labels();
  assert.deepEqual(labelsAtStart.map(([text]) => text), ['事实', '她自己', '经历', '承诺', '临时']);
  const beforePixels = await desktop.evaluate(() => orbitPixels());
  const start = await frame(desktop);
  const sorted = Object.entries(start.stars).sort(([, left], [, right]) => left.orbit.radius - right.orbit.radius);
  const sample = [4, 8, 44, 48, 86, 90].map(index => sorted[index][0]);
  const angle = ({ position }) => Math.atan2(position[2], position[0]);
  const advance = (from, to) => (angle(to) - angle(from) + 2 * Math.PI) % (2 * Math.PI);
  const firstImage = await desktop.screenshot({ path: process.env.MCORE_SCREENSHOTS && `${process.env.MCORE_SCREENSHOTS}/galaxy-0s.png` });
  await desktop.waitForFunction(time => orbitFrame.time >= time, start.time + 5);
  await save(desktop, 'galaxy-5s');
  await desktop.waitForFunction(time => orbitFrame.time >= time, start.time + 10);
  const current = await frame(desktop);
  const degrees = sample.map(id => advance(start.stars[id], current.stars[id]) * 180 / Math.PI);
  assert.deepEqual(current.camera, start.camera);
  assert.deepEqual(current.center, start.center);
  assert.ok(degrees[1] > degrees[2] && degrees[3] > degrees[4] && degrees[5] > 5, degrees.join(', '));
  for (const id of sample) assert.ok(Math.hypot(...current.stars[id].screen.slice(0, 2).map((value, index) => value - start.stars[id].screen[index])) > 13);
  console.log(`${(current.time - start.time).toFixed(2)}s, inner/middle/outer pairs: ${degrees.map(value => value.toFixed(2)).join('/')}`);
  const screenshot = await desktop.screenshot({ path: process.env.MCORE_SCREENSHOTS && `${process.env.MCORE_SCREENSHOTS}/galaxy-10s.png` });
  assert.ok((await labels()).every(([text, transform]) => labelsAtStart.find(([name]) => name === text)[1] !== transform));
  const afterPixels = await desktop.evaluate(() => orbitPixels());
  assert.ok([...beforePixels, ...afterPixels].every(sample => sample.alpha > 0), JSON.stringify({ beforePixels, afterPixels }));
  const layerDegrees = afterPixels.map((sample, index) => advance(beforePixels[index], sample) * 180 / Math.PI);
  assert.ok(layerDegrees[0] > layerDegrees[1] && layerDegrees.every(value => value > 5), layerDegrees.join(', '));
  console.log(`GPU inner disk / outer disk / cyan fog: ${layerDegrees.map(value => value.toFixed(2)).join('/')} degrees`);
  const exposure = await desktop.evaluate(async ({ first, last, centerAt, starAt }) => {
    const context = new OffscreenCanvas(1280, 760).getContext('2d');
    const load = async encoded => context.drawImage(await createImageBitmap(await (await fetch(`data:image/png;base64,${encoded}`)).blob()), 0, 0);
    const patch = (left, top, size) => context.getImageData(left, top, size, size).data;
    const mean = pixels => [0, 1, 2].map(channel => pixels.filter((_, index) => index % 4 === channel).reduce((sum, value) => sum + value, 0) / (pixels.length / 4));
    const leftSky = () => patch(80, 180, 36);
    await load(first);
    const stillSky = leftSky();
    await load(last);
    const leftSkyPixels = leftSky();
    return { center: mean(patch(centerAt[0] - 14, centerAt[1] - 14, 28)), dark: mean(patch(1160, 130, 36)),
      tint: mean(patch(210, 290, 36)), fixed: stillSky.every((value, index) => value === leftSkyPixels[index]),
      star: Math.max(...patch(starAt[0] - 6, starAt[1] - 6, 12).filter((_, index) => index % 4 === 0)) };
  }, { first: firstImage.toString('base64'), last: screenshot.toString('base64'), centerAt: start.center, starAt: current.stars[sample[4]].screen });
  assert.ok(exposure.fixed && exposure.dark[2] > 36 && exposure.tint[1] > exposure.dark[1] + 10 && exposure.center[0] > exposure.tint[0] + 45 && exposure.star > 155, JSON.stringify(exposure));
  await desktop.locator('[data-atlas-kind="promise"]').click();
  await desktop.waitForFunction(() => Object.keys(orbitFrame.stars).length === 19);
  assert.deepEqual((await labels()).map(([text]) => text), ['承诺']);
  await desktop.locator('#search').fill('验证星辰');
  await desktop.waitForFunction(() => Object.keys(orbitFrame.stars).length === 1 && orbitFrame.stars['fixture-13']);
  await desktop.locator('#orbit-label').waitFor();
  assert.match(await desktop.locator('#orbit-label').textContent(), /验证星辰/);
  assert.deepEqual((await frame(desktop)).stars['fixture-13'].orbit, start.stars['fixture-13'].orbit);
  assert.equal(await panel(desktop).isHidden(), true);
  await desktop.locator('[data-zoom="in"]').click();
  assert.equal(await desktop.locator('#atlas-scale').textContent(), '1.25×');
  await desktop.waitForFunction(camera => orbitFrame.camera[2] < camera[2], start.camera);
  const beforeOpen = await frame(desktop);
  const [left, top] = beforeOpen.stars['fixture-13'].screen;
  await desktop.mouse.click(left, top);
  await panel(desktop).getByText('验证星辰 唯一记录', { exact: true }).waitFor();
  await full(desktop, 1280, 760);
  await desktop.waitForFunction(time => orbitFrame.time > time + .4, beforeOpen.time);
  const opened = await frame(desktop);
  assert.deepEqual(opened.camera, beforeOpen.camera);
  assert.notDeepEqual(opened.stars['fixture-13'].screen, beforeOpen.stars['fixture-13'].screen);
  assert.equal(await desktop.locator('#story-inspector-close').evaluate(button => button === document.activeElement), true);
  await desktop.keyboard.press('Escape');
  assert.equal(await panel(desktop).isHidden(), true);
  assert.equal(await canvas(desktop).evaluate(element => element === document.activeElement), true);
  assert.deepEqual((await frame(desktop)).camera, beforeOpen.camera);
  assert.equal(await desktop.locator('#search').inputValue(), '验证星辰');
  assert.equal(await desktop.locator('#atlas-scale').textContent(), '1.25×');
  await desktop.locator('#search-clear').click();
  await desktop.locator('[data-atlas-kind="promise"]').click();
  const afterFilter = await frame(desktop);
  assert.ok(afterFilter.time >= opened.time);
  await desktop.locator('[data-zoom="reset"]').click();
  await desktop.waitForFunction(camera => orbitFrame.camera.every((value, index) => value === camera[index]), start.camera);
  await desktop.locator('#btn-details').click();
  await panel(desktop).getByRole('heading', { name: '观察记录' }).waitFor();
  await panel(desktop).locator('[data-atlas-card]').first().click();
  await panel(desktop).locator('#btn-edit').waitFor();
  await full(desktop, 1280, 760);
  assert.equal((await panel(desktop).boundingBox()).width, 410);
  await save(desktop, 'galaxy-detail');
  await desktop.keyboard.press('Enter');
  assert.equal(await panel(desktop).isHidden(), true);
  assert.equal(await desktop.locator('#btn-details').evaluate(button => button === document.activeElement), true);
  const beforeReload = await frame(desktop);
  await desktop.reload();
  await desktop.waitForFunction(() => window.orbitFrame?.stars['fixture-13']);
  const afterReload = await frame(desktop);
  assert.deepEqual(afterReload.stars['fixture-13'].orbit, beforeReload.stars['fixture-13'].orbit);
  assert.ok(afterReload.time >= beforeReload.time && afterReload.time - beforeReload.time < 2);
  await desktop.setViewportSize({ width: 900, height: 680 });
  await desktop.waitForFunction(() => Math.abs(orbitFrame.center[0] - 450) < .1);
  await full(desktop, 900, 680);
  await save(desktop, 'galaxy-900px');
  await desktop.emulateMedia({ reducedMotion: 'reduce' });
  await desktop.waitForTimeout(160);
  const reduced = await frame(desktop);
  const reducedPixels = await desktop.evaluate(() => orbitPixels());
  await desktop.waitForTimeout(500);
  const reducedMoving = await frame(desktop);
  assert.ok(reducedMoving.time > reduced.time);
  assert.notDeepEqual(reducedMoving.stars['fixture-13'].screen, reduced.stars['fixture-13'].screen);
  const reducedMovedPixels = await desktop.evaluate(() => orbitPixels());
  assert.notDeepEqual(reducedMovedPixels, reducedPixels);
  await desktop.locator('[data-zoom="in"]').click();
  await desktop.waitForFunction(camera => orbitFrame.camera[2] < camera[2], reduced.camera);
  assert.ok((await frame(desktop)).time >= reducedMoving.time);
  await desktop.emulateMedia({ reducedMotion: 'no-preference' });
  await desktop.waitForFunction(time => orbitFrame.time > time, reduced.time);
  await desktop.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  const hiddenTime = (await frame(desktop)).time;
  await desktop.waitForTimeout(650);
  assert.equal((await frame(desktop)).time, hiddenTime);
  await desktop.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  const resumed = await desktop.waitForFunction(hidden => orbitFrame.time > hidden && orbitFrame.time, hiddenTime);
  assert.ok(await resumed.jsonValue() - hiddenTime < .5);
  assert.deepEqual(errors, []);
  console.log('PASS: one atlas, fixed-camera orbits, visible stars, colored stationary sky, filters, click, detail, zoom/reset, reload, narrow desktop, reduced motion, visibility');
  if (desktop.video()) {
    await desktop.close();
    console.log(`Recording: ${await desktop.video().path()}`);
  }
  if (process.env.MCORE_LONG_RUN) {
    const longRun = await browser.newPage({ viewport: { width: 1280, height: 760 }, reducedMotion: 'no-preference' });
    await longRun.goto(`${address}?view=galaxy&atlas=story`);
    await longRun.waitForFunction(() => Object.keys(window.orbitFrame?.stars ?? {}).length === 96);
    const first = await frame(longRun);
    await longRun.waitForFunction(time => orbitFrame.time >= time + 180, first.time, { timeout: 210000 });
    assert.deepEqual((await frame(longRun)).camera, first.camera);
    await save(longRun, 'galaxy-180s');
    console.log('PASS: same browser page ran for 180 seconds with a fixed camera');
  }
} finally {
  await browser?.close();
  server.close();
}
