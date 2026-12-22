// Downloads: files land in the downloads folder without a dialog, never over
// an existing file, and show in the window's downloads list with their
// progress. The folder is a throwaway one (LOUI_DOWNLOADS), never ~/Downloads.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { launch } = require('./drive');

const SLOW_SIZE = 256 * 1024;
let b, server, files, home, url;
let served = 0;
const held = []; // responses of slow downloads, waiting for release()

// /file/<name>: a small attachment whose body says which request it was.
// /late/<name>: the same, answered after a moment.
// /slow/<name>: sends its first part, then waits until release() is called.
function serveFiles() {
  server = http.createServer((req, res) => {
    const [, kind, name] = req.url.split('/');
    const headers = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` };
    if (kind === 'file') {
      const body = `request ${++served}`;
      res.writeHead(200, { ...headers, 'content-length': body.length }).end(body);
    } else if (kind === 'late') {
      setTimeout(() => res.writeHead(200, { ...headers, 'content-length': 4 }).end('late'), 700);
    } else if (kind === 'slow') {
      res.writeHead(200, { ...headers, 'content-length': SLOW_SIZE });
      res.write(Buffer.alloc(64 * 1024, 1));
      held.push(res);
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
}
const release = () => { for (const res of held.splice(0)) res.end(Buffer.alloc(SLOW_SIZE - 64 * 1024, 2)); };

const listed = async () => (await b.state()).downloads.items;
// The newest download with this name, once it matches the check.
async function waitFor(name, check, what) {
  for (let i = 0; i < 100; i++) {
    const d = (await listed()).find((x) => x.name === name);
    if (d && check(d)) return d;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`${name} never ${what}: ${JSON.stringify(await listed())}`);
}
const finished = (name) => waitFor(name, (d) => d.state === 'completed', 'finished');

test.before(async () => {
  url = await serveFiles();
  files = fs.mkdtempSync(path.join(os.tmpdir(), 'loui-downloads-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'loui-test-'));
  b = await launch({ LOUI_DOWNLOADS: files }, { home });
});
test.after(async () => {
  release();
  await b?.close();
  server.close();
  try { fs.rmSync(files, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} // helper processes may still be closing files
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} // helper processes may still be closing files
});

test('a download is saved to the downloads folder without asking, and listed', async () => {
  await b.ui('go', `${url}/file/report.pdf`);
  const d = await finished('report.pdf');
  assert.equal(fs.readFileSync(path.join(files, 'report.pdf'), 'utf8'), 'request 1');
  assert.equal(d.by, null, 'started in the user\'s own tab');
  assert.equal(d.received, 'request 1'.length);
});

test('a second file with the same name gets a number instead of replacing the first', async () => {
  await b.ui('go', `${url}/file/report.pdf`);
  await finished('report (1).pdf');
  assert.equal(fs.readFileSync(path.join(files, 'report.pdf'), 'utf8'), 'request 1');
  assert.equal(fs.readFileSync(path.join(files, 'report (1).pdf'), 'utf8'), 'request 2');
});

test('a running download shows its progress, pauses, resumes and finishes', async () => {
  await b.ui('go', `${url}/slow/big.bin`);
  const running = await waitFor('big.bin', (d) => d.received > 0, 'made progress');
  assert.equal(running.state, 'progressing');
  assert.equal(running.total, SLOW_SIZE);
  assert.ok(running.received < SLOW_SIZE);
  assert.ok(running.live);

  await b.ui('download:act', { id: running.id, action: 'pause' });
  await waitFor('big.bin', (d) => d.state === 'paused', 'paused');
  await b.ui('download:act', { id: running.id, action: 'resume' });
  await waitFor('big.bin', (d) => d.state === 'progressing', 'resumed');
  release();
  await finished('big.bin');
  assert.equal(fs.statSync(path.join(files, 'big.bin')).size, SLOW_SIZE);
});

test('cancelling a download stops it and leaves no file', async () => {
  await b.ui('go', `${url}/slow/stopped.bin`);
  const d = await waitFor('stopped.bin', (x) => x.received > 0, 'made progress');
  await b.ui('download:act', { id: d.id, action: 'cancel' });
  await waitFor('stopped.bin', (x) => x.state === 'cancelled', 'was cancelled');
  // The partial file is deleted just after the download reports it was cancelled.
  for (let i = 0; i < 30 && fs.existsSync(path.join(files, 'stopped.bin')); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(files, 'stopped.bin')));
  release();
});

test('a stalled download says so on the toolbar button too, and Retry starts it again', async () => {
  await b.ui('go', `${url}/slow/stuck.bin`);
  const d = await waitFor('stuck.bin', (x) => x.received > 0, 'made progress');
  const chrome = (code) => b.ui('chrome:eval', code);
  for (let i = 0; i < 50 && !(await chrome(`rows.has(${d.id})`)); i++) await new Promise((r) => setTimeout(r, 100));
  const read = `({ button: document.getElementById('downloads-progress').textContent, tip: document.getElementById('downloads-toggle').title,
    detail: rows.get(${d.id}).node.querySelector('.detail').textContent,
    acts: [...rows.get(${d.id}).node.querySelectorAll('.acts button')].map((n) => n.textContent) })`;
  const going = await chrome(`(drawDownloads(lastDownloads), ${read})`);
  assert.deepEqual([going.button, going.acts], ['25%', ['Pause', 'Cancel']]);
  // Nothing has arrived for ten seconds: the test moves the clock rather than wait.
  const stalled = await chrome(`(rows.get(${d.id}).pace.since = Date.now() - 11000, drawDownloads(lastDownloads), ${read})`);
  assert.equal(stalled.button, 'Stalled', 'not a percentage, which would say it is going');
  assert.match(stalled.tip, /^Stalled: stuck\.bin/);
  assert.match(stalled.detail, /^Stalled, /);
  assert.deepEqual(stalled.acts, ['Retry', 'Pause', 'Cancel']);
  // Retry stops it and starts it again from its address.
  await b.ui('download:act', { id: d.id, action: 'retry' });
  let again;
  for (let i = 0; i < 100 && !again; i++) {
    again = (await listed()).find((x) => /^stuck/.test(x.name) && x.id !== d.id && x.received > 0);
    if (!again) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(again, `it started again: ${JSON.stringify(await listed())}`);
  assert.ok(!(await listed()).some((x) => x.id === d.id), 'in place of the stalled one');
  release();
  await finished(again.name);
  assert.equal(fs.statSync(path.join(files, again.name)).size, SLOW_SIZE);
});

test('a download from a Claude session\'s tab is saved too, marked with the session', async () => {
  const s = b.as('dl', 'Claude Code · demo');
  await s.call('navigate', { url: `${url}/file/data.csv` }).catch(() => {});
  const d = await finished('data.csv');
  assert.equal(d.by, 'Claude Code · demo');
  assert.ok(fs.existsSync(path.join(files, 'data.csv')));
  s.end();
});

test('a link that opens a new tab only to download a file leaves no empty tab, and the page it was on comes back', async () => {
  const tabs = async () => (await b.state()).tabs;
  await b.ui('go', b.base + '/second.html');
  await new Promise((r) => setTimeout(r, 500));
  const page = (await tabs()).find((t) => t.active);
  // Another tab to the right, which would take the empty one's place on screen.
  await b.ui('tab:new', b.base + '/index.html');
  const other = (await tabs()).find((t) => t.active);
  await b.ui('tab:select', page.id);
  const click = (id, name, blank = false) => b.ui('tab:js', {
    id, acted: true,
    code: blank ? `window.open('').location = ${JSON.stringify(`${url}/file/${name}`)}; 1`
      : `{ const a = document.createElement('a'); a.target = '_blank'; a.href = ${JSON.stringify(`${url}/file/${name}`)}; document.body.append(a); a.click(); a.remove(); }`,
  });
  for (const [name, blank] of [['invoice.pdf', false], ['export.pdf', true]]) {
    await click(page.id, name, blank);
    await finished(name);
    assert.ok(fs.existsSync(path.join(files, name)));
    let now;
    for (let i = 0; i < 30 && (!now || now.length > 2); i++) { await new Promise((r) => setTimeout(r, 100)); now = await tabs(); }
    assert.deepEqual(now.map((t) => t.id), [page.id, other.id], `${name}: the empty tab is gone`);
    assert.equal(now.find((t) => t.active).id, page.id);
  }

  // A session's: it is back at work in the page the link was on.
  const s = b.as('dl-blank', 'Claude Code · demo');
  await s.call('navigate', { url: b.base + '/second.html' });
  const own = (await tabs()).find((t) => t.group === 'dl-blank');
  await s.call('tabs', { action: 'new' });
  await s.call('tabs', { action: 'select', id: own.id });
  await click(own.id, 'session.pdf');
  await finished('session.pdf');
  await new Promise((r) => setTimeout(r, 300));
  const mine = (await tabs()).filter((t) => t.group === 'dl-blank');
  assert.equal(mine.length, 2);
  assert.equal(mine.find((t) => t.current).id, own.id);
  // Clicked by the session itself, with a file that takes a moment to come: the click is answered from that page.
  await b.ui('tab:js', { id: own.id, code: `document.body.innerHTML = '<a target="_blank" href="${url}/late/late.pdf">Statement</a>'; 1` });
  const [, link] = /link "Statement" \[(e\d+)\]/.exec(await s.text('snapshot'));
  const began = Date.now();
  assert.match(await s.text('click', { ref: link }), /closed again[^]*link "Statement"/);
  assert.ok(Date.now() - began < 8000, 'without waiting for the tab that is gone');
  await finished('late.pdf');
  s.end();

  // A pop-up that shows a page and then downloads stays.
  const opener = page.id;
  await b.ui('tab:js', { id: opener, acted: true, code: `window.pop = window.open(${JSON.stringify(b.base + '/second.html?pop')}); 1` });
  let pop;
  for (let i = 0; i < 50 && !(pop && !pop.loading); i++) { await new Promise((r) => setTimeout(r, 100)); pop = (await tabs()).find((t) => t.url.endsWith('?pop')); }
  await b.ui('tab:js', { id: opener, code: `window.pop.location = ${JSON.stringify(`${url}/file/kept.pdf`)}; 1` });
  await finished('kept.pdf');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok((await tabs()).some((t) => t.id === pop.id), 'its page is still there to read');
  await b.ui('tab:close', pop.id);

  // So does one its opener wrote, which has no address of its own.
  for (const [name, fill] of [
    ['written.csv', 'p.document.write(html); p.document.close()'],
    ['built.csv', 'p.document.body.innerHTML = html'],
  ]) {
    const before = (await tabs()).map((t) => t.id);
    const html = `<textarea>notes</textarea><a href="${url}/file/${name}">Download CSV</a>`;
    await b.ui('tab:js', { id: opener, acted: true, code: `{ const html = ${JSON.stringify(html)}; const p = window.open(''); ${fill}; } 1` });
    let report;
    for (let i = 0; i < 50 && !report; i++) { await new Promise((r) => setTimeout(r, 100)); report = (await tabs()).find((t) => !before.includes(t.id)); }
    await b.ui('tab:js', { id: report.id, acted: true, code: `document.querySelector('textarea').value = 'typed'; document.querySelector('a').click(); 1` });
    await finished(name);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok((await tabs()).some((t) => t.id === report.id), `${name}: the page is still there`);
    assert.equal(await b.ui('tab:js', { id: report.id, code: `document.querySelector('textarea').value` }), 'typed');
    await b.ui('tab:close', report.id);
  }
  await b.ui('tab:close', other.id);
});

test('an address a session had the tab load is not the user\'s doing: its page gets one download, not several', async () => {
  const s = b.as('dl-own', 'Claude Code · demo');
  await s.call('navigate', { url: b.base + '/second.html' });
  const tab = (await b.state()).tabs.find((t) => t.group === 'dl-own');
  const start = (name) => b.ui('tab:js', {
    id: tab.id,
    code: `{ const a = document.createElement('a'); a.href = ${JSON.stringify(`${url}/file/`)} + ${JSON.stringify(name)}; document.body.append(a); a.click(); a.remove(); }`,
  });
  // Right after the session's navigate, with nobody at the keys.
  await start('own-1.txt');
  await finished('own-1.txt');
  await start('own-2.txt');
  const blocked = await waitFor('own-2.txt', (d) => d.state === 'blocked', 'was listed as blocked');
  assert.ok(!fs.existsSync(path.join(files, 'own-2.txt')));
  await b.ui('download:act', { id: blocked.id, action: 'remove' });
  s.end();
});

test('a page that starts downloads by itself gets one; the rest are blocked until the user says so', async () => {
  await b.ui('go', b.base + '/second.html');
  const tab = await (async () => {
    for (let i = 0; i < 100; i++) {
      const t = (await b.state()).tabs.find((x) => x.active);
      if (t.url === b.base + '/second.html' && !t.loading) return t;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail('the page never loaded');
  })();
  const start = (name, acted = false) => b.ui('tab:js', {
    id: tab.id, acted,
    code: `{ const a = document.createElement('a'); a.href = ${JSON.stringify(`${url}/file/${name}`)}; document.body.append(a); a.click(); a.remove(); }`,
  });
  // Well after the address was entered, with nobody at the keys: the page's first goes through.
  await new Promise((r) => setTimeout(r, 5200));
  await start('first.txt');
  await finished('first.txt');
  await start('pushed-1.bin');
  await start('pushed-2.bin');
  const blocked = await waitFor('pushed-1.bin', (d) => d.state === 'blocked', 'was listed as blocked');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!(await listed()).some((d) => d.name === 'pushed-2.bin'), 'one row for the page, however often it tries');
  assert.ok(!fs.existsSync(path.join(files, 'pushed-1.bin')) && !fs.existsSync(path.join(files, 'pushed-2.bin')));

  // A click in the page counts.
  await start('clicked.txt', true);
  await finished('clicked.txt');

  // "Download anyway" fetches the blocked one.
  await b.ui('download:act', { id: blocked.id, action: 'allow' });
  await finished('pushed-1.bin');
  assert.ok(fs.existsSync(path.join(files, 'pushed-1.bin')));
  assert.ok(!(await listed()).some((d) => d.state === 'blocked'));
});

test('"Download anyway" fetches a file the page made itself while its page is open; after, the row says to ask again', async () => {
  const tab = (await b.state()).tabs.find((x) => x.active);
  const make = (name) => b.ui('tab:js', {
    id: tab.id,
    code: `{ const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['made here'])); a.download = ${JSON.stringify(name)}; document.body.append(a); a.click(); a.remove(); }`,
  });
  await new Promise((r) => setTimeout(r, 5200)); // well after the click in the test before
  await make('made.txt');
  const blocked = await waitFor('made.txt', (d) => d.state === 'blocked', 'was listed as blocked');
  await b.ui('download:act', { id: blocked.id, action: 'allow' });
  await finished('made.txt');
  assert.equal(fs.readFileSync(path.join(files, 'made.txt'), 'utf8'), 'made here');

  // Once the page has gone, so has the file it made.
  await make('made-later.txt');
  const later = await waitFor('made-later.txt', (d) => d.state === 'blocked', 'was listed as blocked');
  await b.ui('go', b.base + '/plain.html');
  for (let i = 0; i < 100 && (await b.state()).tabs.find((x) => x.active).url !== b.base + '/plain.html'; i++) await new Promise((r) => setTimeout(r, 100));
  await b.ui('download:act', { id: later.id, action: 'allow' });
  const row = await waitFor('made-later.txt', (d) => d.lost, 'said its page is gone');
  assert.equal(row.state, 'blocked');
  const shown = () => b.ui('chrome:eval', `(() => { const n = [...document.querySelectorAll('#downloads-list .download')].find((x) => x.querySelector('.name').textContent === 'made-later.txt');
    return n ? { detail: n.querySelector('.detail').textContent, acts: [...n.querySelectorAll('.acts button')].map((x) => x.textContent) } : null; })()`);
  for (let i = 0; i < 50 && !/ask the page/.test((await shown())?.detail || ''); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(await shown(), { detail: 'Blocked, and its page is gone: ask the page for the file again', acts: ['Remove'] });
  await b.ui('download:act', { id: later.id, action: 'remove' });
  assert.ok(!fs.existsSync(path.join(files, 'made-later.txt')));
});

test('when the chosen folder cannot be used, a download goes to the usual one and its row says so', async (t) => {
  const chosen = (dir) => b.ui('settings:folder', dir); // as Change… in Settings does
  t.after(() => chosen(files));
  const detail = (name) => b.ui('chrome:eval', `[...document.querySelectorAll('#downloads-list .download')].find((x) => x.querySelector('.name').textContent === '${name}')?.querySelector('.detail').textContent || ''`);
  const says = async (name, words) => {
    let now;
    for (let i = 0; i < 50; i++) {
      now = await detail(name);
      if (now.includes(words)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`the row says "${now}"`);
  };
  // It cannot be made: what should be a folder on the way is a file.
  fs.writeFileSync(path.join(home, 'not-a-folder'), '');
  const gone = path.join(home, 'not-a-folder', 'usb');
  await chosen(gone);
  await b.ui('go', `${url}/file/moved.txt`);
  await finished('moved.txt');
  assert.ok(fs.existsSync(path.join(files, 'moved.txt')));
  await says('moved.txt', `The folder ${gone} can't be used`);
  // It is there, but nothing may be written in it. (Windows has no such folders, and root may write anywhere.)
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    const locked = path.join(home, 'locked');
    fs.mkdirSync(locked, { mode: 0o500 });
    await chosen(locked);
    await b.ui('go', `${url}/file/locked.txt`);
    await finished('locked.txt');
    await says('locked.txt', `The folder ${locked} can't be used`);
  }
  await chosen(files);
  await b.ui('go', `${url}/file/back.txt`);
  await finished('back.txt');
  assert.doesNotMatch(await detail('back.txt'), /can't be used/);
});

test('finished downloads can be cleared from the list, and the files stay', async () => {
  const before = await listed();
  assert.ok(before.length >= 4);
  await b.ui('download:clear');
  assert.deepEqual(await listed(), []);
  assert.ok(fs.existsSync(path.join(files, 'report.pdf')));
});

test('the list and the "ask where to save" choice survive a restart', async () => {
  await b.ui('go', `${url}/file/kept.txt`);
  await finished('kept.txt');
  await b.ui('download:ask', true);
  await b.close();
  fs.rmSync(path.join(home, 'loui.sock'), { force: true }); // left by the app it stopped
  b = await launch({ LOUI_DOWNLOADS: files }, { home });
  const { downloads } = await b.state();
  assert.equal(downloads.ask, true);
  assert.deepEqual(downloads.items.map((d) => [d.name, d.state]), [['kept.txt', 'completed']]);
});
