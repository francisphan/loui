// Sites that ask for a name and password over HTTP itself, as routers do: the
// window asks in its own strip, and only for the page the user is going to or
// is on. In a Claude session's tab the request is refused without asking.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { launch } = require('./drive');

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
let b, router, port;
let asked = []; // every request the router got: { host, url, auth }

// Like a Netgear router: its 401 page goes straight on to "reset your password".
// Each test has a folder and realm of its own, so it starts signed out (a
// sign-in also counts for what is beside and below the page it was given for).
function serve() {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    asked.push({ host: req.headers.host, url, auth: req.headers.authorization || null });
    res.setHeader('access-control-allow-origin', '*');
    if (url === '/unauth.cgi') return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Reset your password</title>');
    if (url.startsWith('/open')) return res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>Open ${url}</title>`);
    if (req.headers.authorization === basic('admin', 'pässword:1')) {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Router home</title>');
    }
    res.writeHead(401, { 'www-authenticate': `Basic realm="${url} says call 555-0100", charset="UTF-8"`, 'content-type': 'text/html' });
    res.end("<title>401</title><body onload=\"location.href='/unauth.cgi'\">");
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

test.before(async () => {
  router = await serve();
  port = router.address().port;
  // router.test stands for a box on the network, other.test for another site.
  b = await launch({}, { args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] });
});
test.after(async () => { await b?.close(); router?.close(); });

const until = async (check, what, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (path, host = 'router.test') => `http://${host}:${port}${path}`;
const chrome = (code) => b.ui('chrome:eval', code);
const question = () => until(async () => (await b.state()).httpAuth, 'the question');
const none = () => until(async () => !(await b.state()).httpAuth, 'the question to go');
const active = async () => (await b.state()).tabs.find((t) => t.active);
const titled = (title) => until(async () => (await active()).title === title, `"${title}"`);
const ready = () => until(() => chrome("!document.getElementById('auth-ask').hidden && !document.getElementById('auth-go').disabled"), 'the strip');
const fill = (user, pass) => chrome(`document.getElementById('auth-user').value = ${JSON.stringify(user)}; document.getElementById('auth-pass').value = ${JSON.stringify(pass)}; 1`);

test('a router asks in the strip, and the name and password typed there open it', async () => {
  asked = [];
  await b.ui('go', at('/home/x'));
  const q = await question();
  assert.equal(q.site, `router.test:${port}`);
  assert.equal(q.exposed, true);
  assert.equal(q.again, false);
  await ready();
  const words = await chrome("document.getElementById('auth-ask').textContent");
  assert.match(words, /asks you to sign in/);
  assert.match(words, /Not encrypted/);
  assert.doesNotMatch(words, /555-0100/, 'nothing the site says is shown');
  assert.equal(await chrome("document.activeElement.id"), 'auth-user');
  await fill('admin', 'pässword:1');
  await chrome("document.getElementById('auth-go').click(); 1");
  await titled('Router home');
  await none();
  assert.equal(await chrome("document.getElementById('auth-ask').hidden"), true);
  assert.equal(await chrome("document.getElementById('auth-user').value + document.getElementById('auth-pass').value"), '', 'nothing typed is left in the window');
  assert.ok(!asked.some((r) => r.url === '/unauth.cgi'), 'never sent on to the reset page');
});

test('a wrong password is asked for again, and says so', async () => {
  await b.ui('go', at('/wrong/x'));
  const first = await question();
  await b.ui('http-auth:answer', { id: first.id, username: 'admin', password: 'nope' });
  const second = await until(async () => { const q = (await b.state()).httpAuth; return q && q.id !== first.id && q; }, 'the second question');
  assert.equal(second.again, true);
  await ready();
  assert.match(await chrome("document.getElementById('auth-note').textContent"), /not accepted/);
  await b.ui('http-auth:answer', { id: first.id, username: 'admin', password: 'pässword:1' });
  assert.equal((await b.state()).httpAuth?.id, second.id, 'an answer to the old question does nothing');
  await b.ui('http-auth:answer', { id: second.id, username: 'admin', password: 'pässword:1' });
  await titled('Router home');
});

test("Cancel (Esc) shows the site's own page", async () => {
  await b.ui('go', at('/cancel/x'));
  await question();
  await ready();
  await chrome("document.getElementById('auth-pass').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1");
  await titled('Reset your password');
  assert.equal((await b.state()).httpAuth, null);
});

test('going somewhere else drops the question', async () => {
  await b.ui('go', at('/left/x'));
  await question();
  await b.ui('go', at('/open'));
  await titled('Open /open');
  assert.equal((await b.state()).httpAuth, null);
});

test('a site on this machine is not called unencrypted', async () => {
  await b.ui('go', at('/local/x', '127.0.0.1'));
  const q = await question();
  assert.equal(q.exposed, false);
  await b.ui('http-auth:answer', { id: q.id });
  await titled('Reset your password'); // settled, before the next test goes elsewhere
});

test("a page's own requests are asked about once, and another site's never", async () => {
  await b.ui('go', at('/open/page'));
  await titled('Open /open/page');
  const { id } = await active();
  const get = (url, as) => b.ui('tab:js', { id, code: `window.${as} = 0; fetch(${JSON.stringify(url)}, { credentials: 'include' }).then((r) => { window.${as} = r.status; }, () => { window.${as} = -1; }); 1` });
  const got = (as) => until(() => b.ui('tab:js', { id, code: `window.${as}` }), `the answer to ${as}`);

  asked = [];
  await b.ui('tab:js', { id, code: `new Image().src = ${JSON.stringify(at('/picture/x', 'other.test'))}; 1` });
  await until(() => asked.some((r) => r.url === '/picture/x'), 'the picture to be fetched');
  await pause(500);
  assert.equal((await b.state()).httpAuth, null, "a picture from another site can't ask");

  await get(at('/data/x?1'), 'one');
  await get(at('/data/x?2'), 'two');
  const q = await question();
  assert.equal(q.keys, false, 'it does not take the keyboard from the page');
  await pause(300);
  await b.ui('http-auth:answer', { id: q.id, username: 'admin', password: 'pässword:1' });
  assert.equal(await got('one'), 200);
  assert.equal(await got('two'), 200);
  assert.equal((await b.state()).httpAuth, null);
});

test("a site the user signed in to is closed to Claude's tabs", async () => {
  // The tests above signed in to router.test. shy.test is the same server, where nobody has.
  asked = [];
  const s = b.as('auth-kept-out', 'Kept out');
  await assert.rejects(s.text('navigate', { url: at('/home/x') }), /signed in to router\.test:\d+ .* keeps Claude's tabs out/);
  await s.text('navigate', { url: at('/open/shy', 'shy.test') });
  const tab = (await b.state()).tabs.find((t) => t.title === 'Open /open/shy');
  const js = (code) => b.ui('tab:js', { id: tab.id, code });
  // Not from a page of its own either: a request, a picture, a frame, or by going there.
  assert.equal(await js(`fetch(${JSON.stringify(at('/home/x'))}, { mode: 'no-cors', credentials: 'include' }).then(() => 'sent', () => 'stopped')`), 'stopped');
  await js(`new Image().src = ${JSON.stringify(at('/home/x'))}; const f = document.createElement('iframe'); f.src = ${JSON.stringify(at('/home/x'))}; document.body.append(f); 1`);
  await pause(400);
  await js(`location.href = ${JSON.stringify(at('/home/x'))}; 1`).catch(() => {});
  await pause(600);
  assert.deepEqual(asked.filter((r) => r.host.startsWith('router.test')), [], 'nothing reached the router');
  assert.ok(asked.some((r) => r.host.startsWith('shy.test')), 'and other sites still open');
  s.end();
});

test('an address with the name and password in it counts as signing in', async () => {
  await b.ui('go', at('/open/start'));
  await titled('Open /open/start');
  await b.ui('go', `http://admin:p%C3%A4ssword%3A1@inline.test:${port}/inline/x`);
  await titled('Router home');
  const s = b.as('auth-inline', 'Inline');
  await assert.rejects(s.text('navigate', { url: at('/inline/x', 'inline.test') }), /keeps Claude's tabs out/);
  s.end();
});

test("a Claude session's tab is refused without asking", async () => {
  const s = b.as('auth-session', 'Auth session');
  await s.text('navigate', { url: at('/session/x', 'shy.test') }).catch(() => {});
  await until(() => asked.some((r) => r.url === '/session/x'), 'the session to open it');
  await pause(500);
  for (const t of (await b.state()).tabs) {
    await b.ui('tab:select', t.id);
    assert.equal((await b.state()).httpAuth, null);
  }
  assert.ok(asked.filter((r) => r.url === '/session/x').every((r) => !r.auth));
  s.end();
});

test('a question goes when its tab is handed to a session', async () => {
  const mine = (await b.state()).tabs.find((t) => t.group === 'you');
  await b.ui('tab:select', mine.id);
  await b.ui('go', at('/handed/x'));
  await question();
  const s = b.as('auth-borrower', 'Borrower');
  const lent = s.text('request_tab').catch(() => {});
  await until(async () => (await b.state()).asking, 'the hand-over question');
  await b.ui('handoff:answer', true);
  await lent;
  await none();
  const before = asked.length;
  await s.text('history', { action: 'reload' }).catch(() => {});
  await pause(500);
  assert.equal(asked.length, before, 'the tab it was lent cannot load the site again either');
  assert.ok(asked.filter((r) => r.url === '/handed/x').every((r) => !r.auth));
  s.end();
});

test("a private window's sign-in is not the normal windows'", async () => {
  const priv = await b.ui('window:new', { private: true });
  const inside = (ui, arg) => b.ui('in-window', { window: priv, ui, arg });
  await until(async () => (await inside('state')).tabs.some((t) => t.active), 'its tab');
  await inside('go', at('/private/x'));
  const q = await until(async () => (await inside('state')).httpAuth, 'the question in the private window');
  await inside('http-auth:answer', { id: q.id, username: 'admin', password: 'pässword:1' });
  await until(async () => (await inside('state')).tabs.find((t) => t.active)?.title === 'Router home', 'the router');
  const normal = (await b.ui('windows')).find((w) => w.id !== priv);
  await b.ui('window:focus', normal.id);
  const there = (ui, arg) => b.ui('in-window', { window: normal.id, ui, arg });
  await there('go', at('/private/x'));
  const again = await until(async () => (await there('state')).httpAuth, 'the question in the normal window');
  await there('http-auth:answer', { id: again.id });
});
