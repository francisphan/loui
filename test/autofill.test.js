// Autofill: addresses and cards offered for saving after a form is sent, kept
// encrypted, suggested in a list under the field and filled only when the user
// picks a row; what was typed into forms suggested again; all of it out of
// Claude's reach.
//
// As in passwords.test.js: the test-only cipher (LOUI_TEST_SAFESTORAGE=fake),
// and the last test runs with encryption unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { launch } = require('./drive');
const TOOLS = require('../src/shared/tools');

let b;
test.before(async () => {
  b = await launch({ LOUI_TEST_SAFESTORAGE: 'fake' });
  await b.ui('guard:set', { on: false }); // a session's evaluate on a card page would otherwise wait for the user
});
test.after(async () => { await b?.close(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const got = await check();
    if (got) return got;
  }
  assert.fail(`timed out waiting for ${what}`);
}
const onScreen = async () => (await b.state()).tabs.find((t) => t.active);
const af = async () => (await b.state()).autofill;
async function visit(url, title) {
  await b.ui('go', url);
  await until(async () => { const t = await onScreen(); return t.url === url && !t.loading && t.title === title; }, `${url} to load`);
  await sleep(200); // the page script goes in at DOM ready
}
const js = async (code) => b.ui('tab:js', { id: (await onScreen()).id, code });
// As the user's own click on Send: forms sent by a page's script save nothing.
const jsByUser = async (code) => b.ui('tab:js', { id: (await onScreen()).id, code, acted: true });
// The user clicks into a field, as with the mouse.
async function press(id) {
  const r = await js(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + 8, y: r.top + r.height / 2 }; })()`);
  await b.ui('tab:press', { id: (await onScreen()).id, x: Math.round(r.x), y: Math.round(r.y) });
}
// The user presses a key in the page.
async function key(k, modifiers = []) {
  const id = (await onScreen()).id;
  const name = k === ' ' ? 'Space' : k;
  await b.ui('tab:key', { id, type: 'keyDown', key: name, modifiers });
  if (k.length === 1) await b.ui('tab:key', { id, type: 'char', key: k, modifiers });
  await b.ui('tab:key', { id, type: 'keyUp', key: name, modifiers });
}
// The user types into the field that has the keyboard.
async function type(text) { for (const ch of text) await key(ch); }
const shown = () => b.ui('autofill:shown');
// A click on a row, once the list has been in place long enough to take one.
const clickRow = async (n) => { await sleep(600); return b.ui('autofill:click', n); };
// Open, and the page told so (a person sees it before pressing a key on it).
const listOpen = async () => {
  const s = await until(async () => { const x = await shown(); return x.open && x.rows.length ? x : null; }, 'the autofill list');
  await sleep(200);
  return s;
};
const listShut = async () => { await sleep(700); assert.equal((await shown()).open, false); };
const value = (id) => js(`document.getElementById(${JSON.stringify(id)}).value`);
// (A note after a partial fill shows in the same strip: not an offer.)
const offered = async () => { const o = (await af()).offer; return o?.kind === 'note' ? null : o; };
const offer = () => until(offered, 'an offer to save');
const noOffer = async () => { await sleep(1200); assert.equal(await offered(), null); };
const answer = async (choice) => {
  const o = await offer();
  await b.ui('autofill', { do: 'answer', id: o.id, choice });
  await until(async () => !(await offered()), 'the offer to go');
  return o;
};
const store = () => b.ui('autofill:list');
const secrets = ['Ana Silva', '12 Vine Street', 'ana@example.org', '4111111111111111', '555-0100', 'Louisa', '737'];

// The user types into a field: clicks into it, types. Only what the user typed (or chose, or had
// Loui fill in) is offered for saving: values a page put in fields never are.
async function typeInto(id, text) { await press(id); await type(text); }
const send = () => jsByUser(`document.getElementById('form').requestSubmit()`);
async function fillAddress({ street = '12 Vine Street' } = {}) {
  for (const [id, v] of [['name', 'Ana Silva'], ['email', 'ana@example.org'], ['line1', street], ['line2', 'Apt 3'], ['city', 'Springfield']]) await typeInto(id, v);
  await key('Tab'); // into the State drop-down,
  await key('M'); // and Massachusetts chosen from the keyboard
  for (const [id, v] of [['zip', '01101'], ['tel', '555-0100']]) await typeInto(id, v);
  await key('Escape'); // the list, if one opened
  await send();
}

test('sending a form with an address offers to save it; Save keeps it encrypted; what was typed is remembered', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await type('Louisa');
  await fillAddress();
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  const o = await offer();
  assert.equal(o.kind, 'address');
  assert.equal(o.update, false);
  assert.equal(o.title, 'Ana Silva, 12 Vine Street, Springfield');
  await answer('save');
  const s = await store();
  assert.equal(s.addresses.length, 1);
  assert.deepEqual(
    { ...s.addresses[0], id: undefined },
    { id: undefined, name: 'Ana Silva', organization: '', street: '12 Vine Street\nApt 3', city: 'Springfield', state: 'Massachusetts', postal: '01101', country: '', email: 'ana@example.org', tel: '555-0100' },
  );
  assert.deepEqual(s.entries.map((e) => [e.key, e.value]).sort(),
    [['address1', '12 Vine Street'], ['address2', 'Apt 3'], ['city', 'Springfield'], ['email', 'ana@example.org'],
      ['fullname', 'Ana Silva'], ['giftnote', 'Louisa'], ['phone', '555-0100'], ['zip', '01101']],
    'form history has what was typed, and only that');
  const raw = fs.readFileSync(path.join(b.home, 'autofill.json'), 'utf8');
  assert.match(JSON.parse(raw).data, /^t1:/);
  for (const x of secrets) assert.ok(!raw.includes(x), x);

  // The same address sent again offers nothing.
  await visit(`${b.base}/address.html`, 'Shipping');
  await fillAddress();
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  await noOffer();
  // The next tests start from the gift note alone.
  await b.ui('settings:act', { what: 'autofill:clear-history' });
  await visit(`${b.base}/address.html`, 'Shipping');
  await typeInto('note', 'Louisa');
  await send();
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
});

test('clicking into a field shows the list under it; a click on a row fills the form, and nothing hidden', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await js('scrollTo(0, 150)'); // the hit tests are in the scrolled page's terms
  await press('name');
  const s = await listOpen();
  assert.deepEqual(s.rows.map((r) => r.title), ['Ana Silva', 'Manage addresses and cards']);
  assert.equal(s.rows[0].note, 'Ana Silva, 12 Vine Street, Springfield');
  assert.equal(s.inFront, true);
  // Under the field, in window coordinates.
  const field = await js(`(() => { const r = document.getElementById('name').getBoundingClientRect(); return { x: r.left, bottom: r.bottom }; })()`);
  const { view } = await b.ui('tab:place', (await onScreen()).id);
  assert.ok(Math.abs(s.bounds.y - (view.y + field.bottom)) <= 4, JSON.stringify({ list: s.bounds, view, field }));
  assert.ok(Math.abs(s.bounds.x + 10 - (view.x + field.x)) <= 2, JSON.stringify({ list: s.bounds, view, field }));
  // A press the moment the list appears is not taken: a page could have put it under the pointer.
  await b.ui('autofill:click', 0);
  await sleep(300);
  assert.equal(await value('city'), '', 'too soon');
  await clickRow(0);
  await until(async () => (await value('city')) === 'Springfield', 'the form to fill');
  assert.deepEqual(
    await js(`['name', 'email', 'line1', 'line2', 'city', 'state', 'zip', 'tel', 'note', 'hidden-email', 'offscreen-tel', 'covered-city', 'filtered-tel', 'far-zip', 'tiny-email', 'ghost-tel', 'clickthrough-org', 'float-zip', 'solid-label-tel'].map((id) => document.getElementById(id).value)`),
    ['Ana Silva', 'ana@example.org', '12 Vine Street', 'Apt 3', 'Springfield', 'MA', '01101', '555-0100', '', '', '', '', '', '', '', '', '', '01101', ''],
    'nothing goes into a field that is hidden, off the page, covered, filtered away, far off or boxed in',
  );
  await listShut();
});

test('the keyboard picks a row: ↓ then Enter; a drop-down already chosen is kept; a screen reader is told', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await js(`document.getElementById('state').value = 'NY'`);
  await press('email');
  await listOpen();
  const said = () => b.ui('chrome:eval', "document.getElementById('af-say').textContent");
  await until(async () => (await said()) === '1 suggestion. Down arrow to choose.', 'the list said');
  await key('Down');
  await until(async () => (await shown()).rows[0]?.chosen, 'the first row to be chosen');
  await until(async () => (await said()) === 'ana@example.org, Ana Silva, 12 Vine Street, Springfield. 1 of 2.', 'the row said');
  await key('Enter');
  await until(async () => (await value('zip')) === '01101', 'the form to fill');
  assert.equal(await value('email'), 'ana@example.org');
  assert.equal(await value('state'), 'NY', 'the state the user chose stays');
  assert.equal((await onScreen()).title, 'Shipping', 'Enter picked the row and did not send the form');
});

test('Tab into a field opens no list; ↓ there does, and Esc closes it', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('name');
  await listOpen();
  await key('Escape');
  await listShut();
  await key('Tab');
  await until(async () => (await js('document.activeElement.id')) === 'email', 'the keyboard in the email field');
  await listShut();
  await key('Down');
  const s = await listOpen();
  assert.equal(s.rows[0].title, 'ana@example.org');
  await key('Escape');
});

test('a page that focuses a field by script opens no list, and a page cannot fill', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await sleep(1100); // past the second in which the user's last key counts as just now
  await js(`document.getElementById('name').focus()`);
  await listShut();
  // What the page script answers to is not the page's to call.
  assert.equal(await js('typeof __louiAf + " " + typeof __louiAutofill'), 'undefined undefined');
  assert.equal(await value('name'), '');
});

test('form history: what was typed into a field is suggested there again, and Shift+Delete forgets it', async () => {
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await key('L');
  const s = await listOpen();
  assert.deepEqual(s.rows.map((r) => r.title), ['Louisa']);
  await key('Down');
  await until(async () => (await shown()).rows[0]?.chosen, 'the row to be chosen');
  await key('Delete', ['shift']);
  await until(async () => !(await store()).entries.some((e) => e.key === 'giftnote'), 'the entry to be forgotten');
  await listShut();
});

test('form history keeps nothing a page put in a field, nor a password shown as text', async () => {
  await visit(`${b.base}/login.html`, 'Sign in');
  // (The username as text too: "ana" is not an email address, and the form would refuse to send.)
  await js(`document.getElementById('pass').type = 'text'; document.getElementById('user').type = 'text'`);
  await press('pass');
  await type('shown-pw');
  await press('user');
  await type('ana');
  await jsByUser(`document.getElementById('form').requestSubmit()`);
  await until(async () => (await onScreen()).title === 'Welcome', 'the welcome page');
  assert.deepEqual((await store()).entries.map((e) => [e.key, e.value]), [['email', 'ana']]);
  // A page sending a form by script, with values of its own: nothing kept.
  await visit(`${b.base}/address.html`, 'Shipping');
  await sleep(1100);
  await js(`(() => { document.getElementById('note').value = 'planted'; document.getElementById('form').requestSubmit(); })()`);
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  assert.ok(!(await store()).entries.some((e) => e.value === 'planted'));
  // Nor when the page renames a field the user just typed in, or changes what is in it, and sends it.
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await type('abc');
  await js(`(() => { const n = document.getElementById('note'); n.name = 'iban'; n.value = 'XX00 PLANTED'; document.getElementById('form').requestSubmit(); })()`);
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  assert.ok(!(await store()).entries.some((e) => e.key === 'iban' || e.value.includes('PLANTED')), JSON.stringify((await store()).entries));
  // Nor when the page types into it by script (execCommand), which the browser marks as trusted input.
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await type('x');
  await js(`(() => { const n = document.getElementById('note'); n.select(); document.execCommand('insertText', false, 'EXEC PLANTED'); document.getElementById('form').requestSubmit(); })()`);
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  assert.ok(!(await store()).entries.some((e) => e.value.includes('PLANTED')), JSON.stringify((await store()).entries));
  await b.ui('settings:act', { what: 'autofill:clear-history' });
});

test('a checkout of scripts: a click on its button counts once the fields go, not before', async () => {
  await visit(`${b.base}/spa.html`, 'Checkout');
  const fillIn = async () => { for (const [id, v] of [['name', 'Cy Park'], ['line1', '3 Script Lane'], ['city', 'Austin'], ['zip', '73301']]) await typeInto(id, v); };
  await fillIn();
  await key('Escape');
  await press('coupon'); // the fields stay: nothing was sent
  await noOffer();
  await press('cancel'); // the fields go, but Cancel sends nothing
  await noOffer();
  await visit(`${b.base}/spa.html`, 'Checkout');
  await fillIn();
  await key('Escape');
  await press('place'); // sends by script, then the fields go
  const o = await offer();
  assert.equal(o.title, 'Cy Park, 3 Script Lane, Austin');
  await answer('later');
  // A page's own address, put in the fields by script, is never offered.
  await visit(`${b.base}/spa.html`, 'Checkout');
  await js(`(() => { const set = (id, v) => { document.getElementById(id).value = v; };
    set('name', 'Page Person'); set('line1', '9 Page Rd'); set('city', 'Planted'); set('zip', '00000'); })()`);
  await press('place');
  await noOffer();
});

test('a card is offered for saving, its security code never kept, and filled from the list', async () => {
  await visit(`${b.base}/card.html`, 'Pay');
  for (const [id, v] of [['cc-name', 'Ana Silva'], ['cc-number', '4111 1111 1111 1111'], ['cc-exp', '04/29'], ['cc-csc', '737']]) await typeInto(id, v);
  await send();
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  const o = await offer();
  assert.equal(o.kind, 'card');
  assert.equal(o.title, 'Visa •••• 1111');
  assert.equal(o.note, 'Ana Silva · Expires 04/29');
  await answer('save');
  const s = await store();
  assert.deepEqual(s.cards.map(({ brand, last4, name, month, year }) => ({ brand, last4, name, month, year })),
    [{ brand: 'Visa', last4: '1111', name: 'Ana Silva', month: 4, year: 2029 }]);
  assert.ok(!JSON.stringify(s).includes('4111111111111111'), 'the window is never sent the number');
  assert.equal(await b.ui('autofill:number', s.cards[0].id), '4111111111111111');
  assert.ok(!(s.entries || []).some((e) => /4111|737/.test(e.value)), 'no card details in form history');
  const raw = fs.readFileSync(path.join(b.home, 'autofill.json'), 'utf8');
  for (const x of secrets) assert.ok(!raw.includes(x), x);

  await visit(`${b.base}/card.html`, 'Pay');
  await press('cc-number');
  const list = await listOpen();
  assert.deepEqual(list.rows.map((r) => r.title), ['Visa •••• 1111', 'Manage addresses and cards']);
  await clickRow(0);
  await until(async () => (await value('cc-number')) === '4111111111111111', 'the card to fill');
  assert.deepEqual(await js(`['cc-name', 'cc-exp', 'cc-csc'].map((id) => document.getElementById(id).value)`), ['Ana Silva', '04/29', '']);

  // A page that changes the field picked from as the list takes the focus from it (on its blur,
  // which the test's click on the list does not cause, so the page's change is made here) gets nothing.
  await visit(`${b.base}/card.html`, 'Pay');
  await press('cc-name');
  await listOpen();
  await js(`(() => { const f = document.getElementById('cc-name'); f.setAttribute('autocomplete', 'cc-number'); f.style.cssText = 'position:absolute; left:-9999px'; })()`);
  await clickRow(0);
  await sleep(800);
  assert.deepEqual(await js(`['cc-name', 'cc-number', 'plain-cc'].map((id) => document.getElementById(id).value)`), ['', '', '']);
});

test('the panel adds, edits and deletes; a wrong card number is refused', async () => {
  await b.ui('autofill:panel');
  await until(() => b.ui('chrome:eval', "!document.getElementById('autofill').hidden"), 'the panel');
  const rows = () => b.ui('chrome:eval', "[...document.querySelectorAll('#autofill-list .af-item .title')].map((n) => n.textContent)");
  await until(async () => (await rows()).length === 2, 'the address and the card');
  assert.deepEqual(await rows(), ['Ana Silva', 'Visa •••• 1111']);
  await b.ui('autofill', { do: 'address', value: { name: 'Bo Chen', street: '9 Hill Rd', city: 'Mendoza', country: 'Argentina' } });
  await until(async () => (await rows()).includes('Bo Chen'), 'the new address');
  await b.ui('autofill', { do: 'address', value: { name: ' ', street: '' } });
  await sleep(300);
  assert.equal((await store()).addresses.length, 2, 'an empty address is not saved');
  const bo = (await store()).addresses.find((a) => a.name === 'Bo Chen');
  await b.ui('autofill', { do: 'address', id: bo.id, value: { ...bo, name: 'Bo Chen-Li' } });
  await until(async () => (await rows()).includes('Bo Chen-Li'), 'the edit');
  await b.ui('autofill', { do: 'card', value: { number: '4111 1111 1111 1112', name: 'X', month: 1, year: 2030 } });
  await until(() => b.ui('chrome:eval', "document.querySelector('#autofill-list .af-wrong')?.textContent || ''"), 'the refusal');
  assert.equal((await store()).cards.length, 1);
  assert.equal(await b.ui('chrome:eval', "document.querySelector('#autofill-list .af-wrong').getAttribute('role')"), 'alert');
  await b.ui('chrome:eval', "document.querySelector('#autofill-list .af-edit button:not([type=submit])').click()"); // Cancel
  // A two-digit year is this century's; a month that is no month is refused.
  await b.ui('autofill', { do: 'card', value: { number: '5555 5555 5555 4444', name: 'Y', month: '7', year: '31' } });
  await until(async () => (await store()).cards.length === 2, 'the second card');
  const mc = (await store()).cards.find((c) => c.last4 === '4444');
  assert.deepEqual([mc.brand, mc.month, mc.year], ['Mastercard', 7, 2031]);
  await b.ui('autofill', { do: 'card', id: mc.id, value: { name: 'Y', month: '13', year: '2031' } });
  await until(async () => /expiry/.test(await b.ui('chrome:eval', "document.querySelector('#autofill-list .af-wrong')?.textContent || ''")), 'the expiry refusal');
  assert.equal((await store()).cards.find((c) => c.id === mc.id).month, 7);
  await b.ui('autofill', { do: 'remove', id: mc.id });
  await b.ui('autofill', { do: 'remove', id: bo.id });
  await until(async () => !(await rows()).includes('Bo Chen-Li'), 'the delete');
  await b.ui('chrome:eval', "document.getElementById('autofill-close').click()");
});

test("Claude sessions' tabs get no list, no offer and no fill, and no tool reaches autofill", async () => {
  assert.deepEqual(TOOLS.map((t) => t.name).filter((n) => /autofill|address|card|form.?hist/i.test(n)), []);
  const s = b.as('af-session', 'Claude Code');
  await s.call('navigate', { url: `${b.base}/address.html` });
  const tab = (await b.state()).tabs.find((t) => t.group === 'af-session');
  await b.ui('tab:select', tab.id);
  await s.call('evaluate', { code: "document.getElementById('name').focus(); document.getElementById('name').click()" });
  await listShut();
  assert.equal(await s.text('evaluate', { code: 'typeof __louiAf + " " + typeof __louiAutofill' }).then((t) => t.replace(/"/g, '')), 'undefined undefined');
  await s.call('evaluate', { code: `(() => {
    const set = (id, v) => { document.getElementById(id).value = v; };
    set('name', 'Claude Person'); set('line1', '1 Session Way'); set('city', 'Nowhere'); set('zip', '99999'); set('note', 'from a session');
    document.getElementById('form').requestSubmit();
  })()` });
  await until(async () => (await b.state()).tabs.find((t) => t.id === tab.id).title === 'Done', 'the session to send it');
  await noOffer();
  const st = await store();
  assert.ok(!st.addresses.some((a) => a.name === 'Claude Person'));
  assert.ok(!st.entries.some((e) => e.value === 'from a session'));
  // Snapshots never show a card's number, whoever put it there.
  await s.call('navigate', { url: `${b.base}/card.html` });
  await s.call('evaluate', { code: "document.getElementById('plain-cc').value = '4111 1111 1111 1111'" });
  const outline = await until(async () => { const o = await s.text('snapshot'); return /f17|Card number/.test(o) && o; }, 'the form in the snapshot');
  assert.ok(!/4111.?1111/.test(outline) && outline.includes('••••'), outline); // (the fixture server's port may hold 4111)
  s.end();
  await until(async () => !(await b.state()).groups.some((g) => g.id === 'af-session'), 'the session to end');
});

test('in a private window saved addresses fill, and nothing is saved or remembered', async () => {
  const priv = await b.ui('window:new', { private: true });
  const inPriv = (ui, arg) => b.ui('in-window', { window: priv, ui, arg });
  const here = async () => (await inPriv('state')).tabs.find((t) => t.active);
  const page = (code) => here().then((t) => b.ui('tab:js', { id: t.id, code, acted: true }));
  await inPriv('go', `${b.base}/address.html`);
  await until(async () => { const t = await here(); return t.title === 'Shipping' && !t.loading; }, 'the page');
  await sleep(200);
  const r = await page(`(() => { const r = document.getElementById('city').getBoundingClientRect(); return { x: r.left + 8, y: r.top + r.height / 2 }; })()`);
  await b.ui('tab:press', { id: (await here()).id, x: Math.round(r.x), y: Math.round(r.y) });
  await listOpen();
  await clickRow(0);
  await until(async () => (await page(`document.getElementById('name').value`)) === 'Ana Silva', 'the fill');
  const before = JSON.stringify(await store());
  await page(`(() => {
    document.getElementById('line1').value = '77 Private Lane'; document.getElementById('note').value = 'private note';
    document.getElementById('form').requestSubmit();
  })()`);
  await until(async () => (await here()).title === 'Done', 'the next page');
  await sleep(1200);
  assert.notEqual((await inPriv('state')).autofill.offer?.kind === 'address', true, 'no offer to save');
  assert.equal(JSON.stringify(await store()), before);
  await b.ui('window:close', priv);
  await until(async () => (await b.ui('windows')).length === 1, 'the private window to close');
});

test('Settings: the offers and form history turn off, and form entries clear', async () => {
  await b.ui('settings:act', { what: 'autofill:set', arg: { which: 'addresses', on: false } });
  await b.ui('settings:act', { what: 'autofill:set', arg: { which: 'history', on: false } });
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await type('not kept');
  await fillAddress({ street: '5 Other Road' });
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  await noOffer();
  assert.ok(!(await store()).entries.some((e) => e.value === 'not kept'));
  const prefs = (await b.ui('settings:state')).state.autofill;
  assert.equal(prefs.addresses, false);
  assert.equal(prefs.history, false);
  assert.equal(prefs.saved.addresses, 1);
  await b.ui('settings:act', { what: 'autofill:set', arg: { which: 'addresses', on: true } });
  await b.ui('settings:act', { what: 'autofill:set', arg: { which: 'history', on: true } });
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('note');
  await type('kept');
  const typedIn = await js(`document.getElementById('note').value + ' | ' + document.activeElement.id`);
  await jsByUser(`document.getElementById('form').requestSubmit()`);
  await until(async () => (await onScreen()).title === 'Done', 'the next page');
  await until(async () => (await store()).entries.some((e) => e.value === 'kept'), `the entry (typed: ${typedIn})`);
  await b.ui('settings:act', { what: 'autofill:clear-history' });
  assert.equal((await store()).entries.length, 0);
});

// Last but one: the panel's work leaves the tab out of bounds for the user's own submits for ten seconds.
test('the Claude panel at work in a tab cannot pick from the list with keys', async () => {
  await b.ui('tab:select', (await b.state()).tabs.find((t) => t.group === 'you').id);
  await visit(`${b.base}/address.html`, 'Shipping');
  await press('email');
  await listOpen();
  // As a tool of the panel's would: input that Loui sends, not the user's own.
  await b.ui('panel', { tool: 'press_key', args: { key: 'ArrowDown' } }).catch(() => {});
  await b.ui('panel', { tool: 'press_key', args: { key: 'Enter' } }).catch(() => {});
  await sleep(800);
  assert.equal(await value('zip'), '', 'nothing filled');
});

test('without encryption, autofill stays off and nothing is written', async () => {
  const off = await launch({ LOUI_TEST_SAFESTORAGE: 'off' });
  try {
    assert.equal((await off.state()).autofill.available, false);
    await off.ui('go', `${off.base}/address.html`);
    await until(async () => (await off.state()).tabs.find((t) => t.active)?.title === 'Shipping', 'the page');
    const id = (await off.state()).tabs.find((t) => t.active).id;
    await off.ui('tab:js', { id, code: `(() => {
      document.getElementById('line1').value = '1 Plain St'; document.getElementById('city').value = 'X'; document.getElementById('note').value = 'plain';
      document.getElementById('form').requestSubmit();
    })()` });
    await until(async () => (await off.state()).tabs.find((t) => t.active)?.title === 'Done', 'the next page');
    await sleep(1200);
    assert.equal((await off.state()).autofill.offer, null);
    const l = await off.ui('autofill:list');
    assert.equal(l.available, false);
    assert.match(l.why, /turned off/);
    assert.equal(fs.existsSync(path.join(off.home, 'autofill.json')), false);
  } finally {
    await off.close();
  }
});
