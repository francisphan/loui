// The Claude panel's width: dragged by its left edge, kept in settings.json,
// moved by the arrow keys, put back by a double-click, and never so wide that
// the page has no room.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch } = require('./drive');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loui-test-'));
let b;
test.before(async () => { b = await launch({}, { home }); });
test.after(async () => {
  await b?.close();
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
});

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = (code) => b.ui('chrome:eval', code);
const saved = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).panelWidth; } catch { return undefined; } };
const look = () => chrome(`(() => {
  const g = document.getElementById('panel-grip').getBoundingClientRect();
  const s = document.getElementById('stage').getBoundingClientRect();
  return { panel: document.getElementById('panel').clientWidth,
    stage: Math.round(s.right), grip: { x: Math.round(g.left + g.width / 2), y: Math.round(g.top + g.height / 2) }, window: innerWidth };
})()`);
async function until(what, ok, ms = 10000) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) {
    last = await what();
    if (ok(last)) return last;
  }
  assert.fail(`gave up waiting; last saw ${JSON.stringify(last)}`);
}
// Drags the edge dx pixels, staying inside the window as a real pointer would.
// One move: once the page's view is placed anew, Chromium ends the capture of
// injected input (no button is down as far as the system knows). A real
// drag keeps it (tried with XTEST input under Xvfb).
async function drag(dx) {
  const { grip, window } = await look();
  const x = Math.max(1, Math.min(window - 1, grip.x + dx));
  const steps = [{ type: 'mouseDown', ...grip }, { type: 'mouseMove', x, y: grip.y, modifiers: ['leftButtonDown'] }, { type: 'mouseUp', x, y: grip.y }];
  for (const s of steps) { await b.ui('chrome:mouse', [s]); await pause(30); }
}

test('dragging the left edge widens and narrows the panel, and the page follows', async () => {
  const before = await look();
  assert.equal(before.panel, 372);
  await drag(-150);
  const wider = await until(look, (l) => l.panel === 522);
  assert.ok(wider.stage <= wider.window - wider.panel + 1, 'the page box ends where the panel starts');
  await until(saved, (w) => w === 522);
  // A page's view is placed where #stage is.
  const tab = (await b.state()).tabs.find((t) => t.group === 'you');
  const place = await until(() => b.ui('tab:place', tab.id), (p) => p.view.width === wider.stage - p.view.x);
  assert.ok(place.view.width > 0);
  await drag(100);
  await until(saved, (w) => w === 422);
});

test('a press on the edge that does not move it saves nothing', async () => {
  await chrome(`document.body.style.removeProperty('--panel-w')`);
  await b.ui('chrome:eval', `loui.send('panel:width', null)`);
  await until(saved, (w) => w === undefined);
  const { grip } = await look();
  await b.ui('chrome:mouse', [{ type: 'mouseDown', ...grip }, { type: 'mouseUp', ...grip }]);
  await pause(500);
  assert.equal(saved(), undefined);
  assert.equal((await look()).panel, 372);
});

test('with vertical tabs the page keeps its room beside the sidebar', async () => {
  await chrome(`loui.send('tabs:layout', { vertical: true })`);
  await until(() => chrome(`document.body.classList.contains('vertical')`), (v) => v);
  await drag(-5000);
  const room = await chrome(`(() => { const s = document.getElementById('stage').getBoundingClientRect(); return Math.round(s.width); })()`);
  assert.ok(room >= 359, `the page has ${room}px`);
  await chrome(`loui.send('tabs:layout', { vertical: false })`);
  await until(() => chrome(`document.body.classList.contains('vertical')`), (v) => !v);
});

test('the panel has a smallest width and always leaves the page room', async () => {
  await drag(1000);
  assert.equal((await until(look, (l) => l.panel === 280)).panel, 280);
  await drag(-5000);
  const l = await until(look, (x) => x.panel === x.window - 360);
  assert.equal(l.panel, l.window - 360);
});

test('arrow keys move the edge, and a double-click puts back the usual width', async () => {
  await chrome(`document.getElementById('panel-grip').focus()`);
  const start = (await look()).panel;
  await b.ui('chrome:press', { key: 'Right' });
  await until(look, (l) => l.panel === start - 24);
  await until(saved, (w) => w === start - 24);
  assert.equal(await chrome(`document.getElementById('panel-grip').getAttribute('aria-valuenow')`), String(start - 24));
  const { grip } = await look();
  await b.ui('chrome:mouse', [{ type: 'mouseDown', ...grip }, { type: 'mouseUp', ...grip },
    { type: 'mouseDown', ...grip, clickCount: 2 }, { type: 'mouseUp', ...grip, clickCount: 2 }]);
  await until(look, (l) => l.panel === 372);
  await until(saved, (w) => w === undefined);
});
