// Words typed in the address bar go to the search engine the user chose:
// Brave Search unless they pick another, or an address of their own with %s.
// The choice is kept in settings.json and survives a restart.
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
  await b.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));

test('Brave Search is the default', async () => {
  assert.equal((await b.state()).search.engine, 'brave');
  assert.equal(await b.ui('to-url', 'hello world'), 'https://search.brave.com/search?q=hello%20world');
  assert.equal(await b.ui('to-url', 'example.com'), 'https://example.com', 'addresses are still addresses');
});

test('an IP address, or a machine name with a port, goes to http', async () => {
  for (const [typed, url] of [
    ['192.168.1.1', 'http://192.168.1.1'],
    ['10.0.0.5:8080/x', 'http://10.0.0.5:8080/x'],
    ['[fd00::5]:8080', 'http://[fd00::5]:8080'],
    ['nas:7332', 'http://nas:7332'],
    ['my-nas:7332/a.b', 'http://my-nas:7332/a.b'],
    ['localhost:5173', 'http://localhost:5173'],
    // Port 443 is https; a name with a dot is as before.
    ['10.0.0.5:443/x', 'https://10.0.0.5:443/x'],
    ['example.com:8080', 'https://example.com:8080'],
    ['192.168.1.1.example.com', 'https://192.168.1.1.example.com'],
  ]) assert.equal(await b.ui('to-url', typed), url);
  // Words and times are still searched for.
  for (const words of ['nas', '2:30', 'note: 5', 'nas:port']) assert.match(await b.ui('to-url', words), /^https:\/\/search\.brave\.com/, words);
});

test('another engine can be chosen, and is kept', async () => {
  for (const [engine, url] of [
    ['duckduckgo', 'https://duckduckgo.com/?q=a%26b'],
    ['kagi', 'https://kagi.com/search?q=a%26b'],
    ['google', 'https://www.google.com/search?q=a%26b'],
  ]) {
    await b.ui('search:set', { engine });
    assert.equal(await b.ui('to-url', 'a&b'), url);
  }
  assert.equal((await b.state()).search.engine, 'google');
  assert.equal(saved().search, 'google');
});

test('a custom address searches with the words in place of %s', async () => {
  await b.ui('search:set', { engine: 'custom', url: 'ftp://example.com/?q=%s' });
  await b.ui('search:set', { engine: 'custom', url: 'https://example.com/search' });
  assert.equal((await b.state()).search.engine, 'google', 'addresses that are not web pages or lack %s are ignored');

  const custom = `${b.base}/second.html?q=%s`;
  await b.ui('search:set', { engine: 'custom', url: custom });
  assert.equal((await b.state()).search.engine, 'custom');
  assert.equal(saved().searchUrl, custom);
  await b.ui('go', 'find me');
  let tab;
  for (let i = 0; i < 50 && tab?.url !== `${b.base}/second.html?q=find%20me`; i++) {
    await sleep(100);
    tab = (await b.state()).tabs.find((t) => t.active);
  }
  assert.equal(tab.url, `${b.base}/second.html?q=find%20me`);
});

test('the Settings window shows the engines, the choice, and the sites that open in Brave', async () => {
  await b.ui('settings:open');
  const js = (code) => b.ui('settings:js', code);
  for (let i = 0; i < 80 && !(await js("document.querySelectorAll('#set-search-engine option').length").catch(() => 0)); i++) await sleep(100);
  const sheet = await js(`({
    engines: [...document.querySelectorAll('#set-search-engine option')].map((o) => o.textContent),
    chosen: document.getElementById('set-search-engine').value,
    custom: document.getElementById('set-search-url').value,
    customShown: !document.querySelector('[data-setting="search-url"]').hidden,
    sites: [...document.querySelectorAll('[data-setting="elsewhere"] .st-item')].map((s) => s.textContent),
  })`);
  assert.deepEqual(sheet, {
    engines: ['Brave Search', 'DuckDuckGo', 'Google', 'Kagi', 'Custom address'],
    chosen: 'custom',
    custom: `${b.base}/second.html?q=%s`,
    customShown: true,
    sites: [],
  });
  await b.ui('settings:close');
});

test('the choice survives a restart', async () => {
  await b.close();
  b = await launch({}, { home });
  const { search } = await b.state();
  assert.equal(search.engine, 'custom');
  assert.equal(await b.ui('to-url', 'x y'), search.custom.replace('%s', 'x%20y'));
});
