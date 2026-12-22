// A page that says it holds unsaved changes (beforeunload): in the user's tab
// they are asked whether to leave it; a session's tab never waits on a question.
const test = require('node:test');
const assert = require('node:assert/strict');
const { launch } = require('./drive');

let b;
test.before(async () => { b = await launch(); });
test.after(async () => { await b?.close(); });

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const tab = async (id) => (await b.state()).tabs.find((t) => t.id === id);
async function until(check, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) {
    const got = await check();
    if (got) return got;
  }
  assert.fail(`timed out waiting for ${what}`);
}
const value = (id) => b.ui('tab:js', { id, code: 'document.querySelector("textarea")?.value' });
// Types into the page's field, as from the user's keyboard.
async function write(id) {
  await b.ui('tab:js', { id, code: 'document.querySelector("textarea").focus()' });
  for (const type of ['keyDown', 'char', 'keyUp']) await b.ui('tab:key', { id, type, key: 'x' });
  await until(async () => (await value(id)) === 'x', 'the text');
}
// The unsaved page in a new tab of the user's, with something typed in it.
async function unsaved() {
  await b.ui('tab:new', b.base + '/unsaved.html');
  const { id } = await until(async () => (await b.state()).tabs.find((t) => t.active && t.title === 'Unsaved' && !t.loading), 'the page');
  await write(id);
  return id;
}

test('the user is asked before an address or Reload leaves unsaved changes, and stays or leaves', async () => {
  const id = await unsaved();
  await b.ui('go', b.base + '/second.html');
  await pause(1000);
  assert.equal(await value(id), 'x', 'told to stay: the page is as it was');
  assert.deepEqual(await b.ui('leave:answer', true), [id], 'asked once');
  await b.ui('reload');
  await until(async () => (await value(id)) === '' && !(await tab(id)).loading, 'the page to load again');
  await write(id);
  await b.ui('go', b.base + '/second.html');
  await until(async () => (await tab(id)).title === 'Second', 'the address');
  assert.deepEqual(await b.ui('leave:answer', false), [id, id]);
});

test('a page out of sight stays as it is, without a question', async () => {
  const id = await unsaved();
  await b.ui('tab:new', b.base);
  await b.ui('tab:js', { id, code: 'location.href = "/second.html"; 1' });
  await pause(1000);
  assert.equal(await value(id), 'x');
  assert.deepEqual(await b.ui('leave:answer', false), []);
});

test('the Claude panel is told when the user chose to stay', async () => {
  const id = await unsaved();
  await assert.rejects(b.ui('panel', { tool: 'navigate', args: { url: b.base + '/second.html' } }), /did not leave.*unsaved changes/);
  assert.equal(await value(id), 'x');
  assert.deepEqual(await b.ui('leave:answer', false), [id]);
});

test("a session leaves its own page without a question, and is told", async () => {
  const s = b.as('own', 'Claude Code');
  const page = await s.text('navigate', { url: b.base + '/unsaved.html' });
  await s.text('type', { ref: /textbox "Note" \[(e\d+)\]/.exec(page)[1], text: 'draft' });
  const said = await s.text('navigate', { url: b.base + '/second.html' });
  assert.match(said, /unsaved changes, which are gone/);
  assert.match(said, /Second page/);
  assert.deepEqual(await b.ui('leave:answer', false), []);
  s.end();
});

test("a session cannot leave the user's unsaved changes in a tab lent to it, and is told", async () => {
  const s = b.as('lent', 'Claude Code');
  await s.text('navigate', { url: b.base });
  const id = await unsaved();
  await b.ui('tab:move', { id, group: 'lent' });
  await b.ui('tab:select', id);
  assert.equal(await value(id), 'x');
  for (const [tool, args] of [['navigate', { url: b.base + '/second.html' }], ['history', { action: 'reload' }]]) {
    await assert.rejects(s.text(tool, args), /did not leave.*unsaved changes/);
    assert.equal(await value(id), 'x');
  }
  assert.deepEqual(await b.ui('leave:answer', true), []);
  // The user, at the controls of it, is asked.
  await b.ui('go', b.base + '/second.html');
  await until(async () => (await tab(id)).title === 'Second', 'the address');
  assert.deepEqual(await b.ui('leave:answer', false), [id]);
  s.end();
});
