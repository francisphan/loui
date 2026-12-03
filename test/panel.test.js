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
async function drag(dx) {
  const { grip } = await look();
  const steps = [{ type: 'mouseDown', ...grip }];
  for (let i = 1; i <= 5; i++) steps.push({ type: 'mouseMove', x: grip.x + Math.round((dx * i) / 5), y: grip.y, modifiers: ['leftButtonDown'] });
  steps.push({ type: 'mouseUp', x: grip.x + dx, y: grip.y });
  for (const s of steps) { await b.ui('chrome:mouse', [s]); await pause(30); }
}

test('dragging the left edge widens and narrows the panel, and the page follows', async () => {
  const before = await look();
  assert.equal(before.panel, 372);
  await drag(-150);
  const wider = await until(look, (l) => l.panel >= 515 && l.panel <= 525);
  assert.ok(wider.stage <= wider.window - wider.panel + 1, 'the page box ends where the panel starts');
  const kept = await until(saved, (w) => w >= 515 && w <= 525);
  // A page's view is placed where #stage is.
  const tab = (await b.state()).tabs.find((t) => t.group === 'you');
  const place = await until(() => b.ui('tab:place', tab.id), (p) => p.view.width === wider.stage - p.view.x);
  assert.ok(place.view.width > 0);
  await drag(100);
  await until(saved, (w) => w === kept - 100 || Math.abs(w - (kept - 100)) <= 3);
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
  const { grip } = await look();
  await b.ui('chrome:mouse', [{ type: 'mouseDown', ...grip }, { type: 'mouseUp', ...grip },
    { type: 'mouseDown', ...grip, clickCount: 2 }, { type: 'mouseUp', ...grip, clickCount: 2 }]);
  await until(look, (l) => l.panel === 372);
  await until(saved, (w) => w === undefined);
});
