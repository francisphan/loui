// Autofill: the user's addresses and cards, and what they typed into forms
// before, suggested in a list under the field and filled when they pick a
// row. As Chrome does it, with the password manager's rules (passwords.js):
// the user's alone. No tool reaches any of it (src/shared/tools.js has
// none), Claude sessions' tabs never get the page script, a list, an offer or
// a fill, and nothing is filled until the user picks.
//
// Storage: autofill.json in the profile, encrypted whole with the cipher the
// passwords use (safeStorage: DPAPI, the Keychain, or the keyring on Linux).
// Without real encryption the feature stays off and nothing is written. A
// card's security code is never kept, and a card's number never goes to the
// window chrome: the panel and the list show its last four digits.
//
// The list: a view of Loui's own laid over the page under the field, as the
// address bar's suggestions are (suggest.js). No page and no Claude tool can
// reach it: tools send input to tab pages. A click on it fills. So does
// Enter after ↓ in the field (src/page/autofill.js reports the keys), but
// only if the keys were the user's own: input reached the tab within the
// last second (tab.userAt, which a tool's input never sets), and the Claude
// panel has not worked in the tab in the last ten seconds (tab.panelAt), as
// for "Open anyway" on a certificate error (certs.js).
//
// Saving: when a form is sent in the user's own tab, an address in it or a
// card in it is offered for saving in a strip above the page (Save, Not
// now); what was typed in its ordinary text fields is remembered at once,
// for the same field on any site (form history). A private window can be
// filled from what is saved, and saves nothing.
const fs = require('fs');
const path = require('path');
const { WebContentsView, ipcMain } = require('electron');
const { YOU } = require('./tabs');
const { createCipher } = require('./passwords');
const { requestRules } = require('./requests');

const SCRIPT = fs.readFileSync(path.join(__dirname, '../page/autofill.js'), 'utf8');
const WORLD = 4832; // passwords 4831; tab-preload.js names it too
const MAX = 200;
const SHOWN = 6;
const ENTRIES = 2000; // form history kept, the least lately used going first
const PRESSED_MS = 1000;
const PANEL_MS = 10000;
const SETTLE_MS = 500; // a press on the list this soon after it appeared or moved is not taken (a page could put it under the pointer)
// Must match .af-row's height and #af-list's padding and border in autofill-list.css.
const ROW = 42;
const PAD = 5;
const BORDER = 1;
const MARGIN = 10; // room for the list's shadow
const GAP = 2; // between the field and the list

const ADDRESS = ['name', 'organization', 'street', 'city', 'state', 'postal', 'country', 'email', 'tel'];
const WHY = {
  keyring: "Loui can't reach a keyring on this system (GNOME Keyring or KWallet), so it can't encrypt addresses and cards, and it doesn't save them unencrypted.",
  none: "This system gives Loui no way to encrypt addresses and cards, so it doesn't save them.",
  test: 'Encryption is turned off for this test run.',
  locked: "Your saved addresses and cards can't be decrypted on this computer right now (the keyring may be locked, or the file came from another computer). They are left as they are, and nothing new is saved.",
};

const originOf = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
};
const str = (v) => (typeof v === 'string' ? v.trim().slice(0, MAX) : '');
const digits = (s) => String(s || '').replace(/[\s-]/g, '');
function luhn(number) {
  if (!/^\d{12,19}$/.test(number)) return false;
  let sum = 0;
  for (let i = 0; i < number.length; i++) {
    let d = Number(number[number.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
function brandOf(number) {
  if (/^4/.test(number)) return 'Visa';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(number)) return 'Mastercard';
  if (/^3[47]/.test(number)) return 'Amex';
  if (/^(6011|65|64[4-9]|622(12[6-9]|1[3-9]\d|[2-8]\d\d|9[01]\d|92[0-5]))/.test(number)) return 'Discover';
  return 'Card';
}
// What a form history entry must not be: a card number, or something shaped
// like a US social security number.
const secretLike = (v) => luhn(digits(v)) || /^\d{3}-?\d{2}-?\d{4}$/.test(v.trim());

// A month and a year, from what a card form had: "04/29", "4 / 2029",
// "2029-04", or a month and a year field of their own.
function expiry(fields) {
  const get = (k) => fields.find((f) => f.kind === k)?.value || '';
  let month = get('cc-exp-month'), year = get('cc-exp-year');
  const both = get('cc-exp');
  let m;
  if (both && (m = both.match(/^(\d{4})-(\d{1,2})$/))) [year, month] = [m[1], m[2]];
  else if (both && (m = both.match(/^(\d{1,2})\s*[/\-. ]\s*(\d{2}|\d{4})$/))) [month, year] = [m[1], m[2]];
  month = Number(String(month).replace(/\D/g, '')) || 0;
  year = Number(String(year).replace(/\D/g, '')) || 0;
  if (year && year < 100) year += 2000;
  return month >= 1 && month <= 12 && year >= 2000 && year < 2100 ? { month, year } : { month: 0, year: 0 };
}

// An address from what a form had, by kind of field (src/page/autofill.js).
function addressFrom(fields) {
  const get = (k) => str(fields.find((f) => f.kind === k)?.value);
  const given = get('given-name'), family = get('family-name');
  const lines = [get('address-line1'), get('address-line2')].filter(Boolean);
  return {
    name: get('name') || [given, family].filter(Boolean).join(' '),
    organization: get('organization'),
    street: get('street-address') || lines.join('\n'),
    city: get('address-level2'), state: get('address-level1'), postal: get('postal-code'),
    country: get('country'), email: get('email'), tel: get('tel'),
  };
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// What an address puts in a field of a kind (for the list's rows).
function valueOf(a, kind) {
  const lines = String(a.street || '').split('\n');
  const words = String(a.name || '').trim().split(/\s+/);
  switch (kind) {
    case 'name': return a.name;
    case 'given-name': return words.length > 1 ? words.slice(0, -1).join(' ') : a.name;
    case 'family-name': return words.length > 1 ? words[words.length - 1] : '';
    case 'organization': return a.organization;
    case 'street-address': return lines.join(', ');
    case 'address-line1': return lines[0];
    case 'address-line2': return lines.slice(1).join(', ');
    case 'address-level2': return a.city;
    case 'address-level1': return a.state;
    case 'postal-code': return a.postal;
    case 'country': return a.country;
    case 'email': return a.email;
    case 'tel': return a.tel;
  }
  return '';
}
const summary = (a) => [a.name, String(a.street || '').split('\n')[0], a.city].filter(Boolean).join(', ');
const cardTitle = (c) => `${brandOf(c.number)} •••• ${c.number.slice(-4)}`;
const cardNote = (c) => [c.name, c.month && c.year ? `Expires ${String(c.month).padStart(2, '0')}/${String(c.year).slice(-2)}` : '']
  .filter(Boolean).join(' · ');

// settings, saveSettings: settings.json. "offerAddresses", "offerCards" and
// "formHistory" (false: nothing typed is remembered or suggested).
// lockToApp: main.js's, for the list's page.
// ses: the user's session, whose requests tell a script's sending (private ones save nothing).
function createAutofill({ tabs, home, send, changed, lockToApp, ses, settings = {}, saveSettings = () => {} }) {
  const file = path.join(home, 'autofill.json');
  const cipher = createCipher();
  let data = { next: 1, addresses: [], cards: [], entries: [] };
  // A file that will not decrypt (a keyring still locked, or a file from
  // another computer or account) is left alone: nothing is filled from it or
  // written over it, and the panel and Settings say why.
  let locked = false;
  if (cipher.available) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const open = JSON.parse(cipher.decrypt(saved.data));
      data = {
        next: Number.isInteger(open.next) ? open.next : 1,
        addresses: Array.isArray(open.addresses) ? open.addresses : [],
        cards: Array.isArray(open.cards) ? open.cards.filter((c) => luhn(c.number)) : [],
        entries: Array.isArray(open.entries) ? open.entries : [],
      };
    } catch (e) {
      if (e.code !== 'ENOENT') locked = true;
    }
  }
  const ready = () => cipher.available && !locked;
  const why = () => (locked ? WHY.locked : WHY[cipher.why] || '');

  function save() {
    if (!ready()) return;
    const text = JSON.stringify({ version: 1, data: cipher.encrypt(JSON.stringify(data)) });
    fs.writeFileSync(file + '.tmp', text, { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }

  // The user's own tab, awake (a private one too: it can be filled, and saves nothing).
  const mine = (tab) => !!tab && tab.group === YOU && !!tab.wc && !tab.wc.isDestroyed();
  // Keys or a press that were the user's own, just now, and not the panel's.
  function pressed(tab) {
    const now = Date.now();
    const you = tabs.group(YOU);
    return now - (tab.userAt || 0) <= PRESSED_MS && now - (tab.panelAt || 0) > PANEL_MS &&
      !(you?.busy > 0 && you.current === tab.id);
  }

  function install(tab) {
    if (!ready() || !mine(tab) || !originOf(tab.wc.getURL())) return;
    tab.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `${SCRIPT}\n;__louiAf.install()` }]).catch(() => {});
  }
  // The script is in the page already (install, at DOM ready); a page that has
  // since been replaced answers nothing.
  const inPage = (tab, call) => tab.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `globalThis.__louiAf?.${call}` }]);

  // ── the list ────────────────────────────────────────────────────────────
  // Its view (and the renderer it costs) is made the first time a list is
  // wanted, not at start: autofill may never be used.
  let view = null;
  let loaded = false;
  let waiting = null; // { tab, report }: the list asked for while the view loads
  let host = null;
  const left = new WeakSet();
  function moveTo(target) {
    if (host === target) return;
    if (host && !host.isDestroyed()) host.contentView.removeChildView(view);
    host = target;
    target.contentView.addChildView(view);
    if (left.has(target)) return;
    left.add(target);
    target.once('close', () => { if (host === target) { target.contentView.removeChildView(view); host = null; } });
  }
  let shownNow = false;
  function makeView(win) {
    view = new WebContentsView({
      webPreferences: { preload: path.join(__dirname, 'autofill-preload.js'), sandbox: true, contextIsolation: true },
    });
    view.setBackgroundColor('#00000000');
    lockToApp(view.webContents);
    // As the suggestion list: it loads in sight, as one transparent pixel, then hides.
    moveTo(win);
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
    view.webContents.once('did-finish-load', () => {
      loaded = true;
      view.setVisible(false);
      const w = waiting;
      waiting = null;
      if (w && mine(w.tab) && tabs.onScreen(w.tab) && w.tab.view) show(w.tab, w.report);
    });
    view.webContents.loadFile(path.join(__dirname, '../ui/autofill.html'));
  }

  // current: what the list shows, for which tab and field. Kept a moment
  // after the list goes, since a click on it takes the field's focus first.
  let current = null; // { tabId, origin, secure, kind, key, items, rows, chosen, seq, settled }
  let drawn = 0; // each list the view is sent is numbered, and a click names the one it was made on
  const draw = () => view.webContents.send('autofill', {
    items: current.items.map(({ type, title, note }) => ({ type, title, note })), chosen: current.chosen, seq: current.seq,
  });

  function rowsFor(report) {
    const typed = str(report.value).toLowerCase();
    const kind = report.field;
    const items = [];
    if (kind && kind.startsWith('cc-')) {
      if (!report.secure) return [];
      const typedDigits = digits(typed);
      for (const c of data.cards) {
        if (kind === 'cc-number' && typedDigits && !c.number.startsWith(typedDigits)) continue;
        items.push({ type: 'card', id: c.id, title: cardTitle(c), note: cardNote(c) });
      }
    } else if (kind) {
      const seen = new Set();
      for (const a of data.addresses) {
        const v = valueOf(a, kind);
        if (!v || (typed && !v.toLowerCase().startsWith(typed)) || v.toLowerCase() === typed) continue;
        if (seen.has(`${v}\n${summary(a)}`)) continue;
        seen.add(`${v}\n${summary(a)}`);
        items.push({ type: 'address', id: a.id, title: v, note: summary(a) });
      }
    }
    if (items.length) {
      items.splice(SHOWN);
      items.push({ type: 'manage', title: 'Manage addresses and cards', note: '' });
      return items;
    }
    if (!report.history || settings.formHistory === false || !report.key) return [];
    return data.entries.filter((e) => e.key === report.key && e.value.toLowerCase().startsWith(typed) && e.value.toLowerCase() !== typed)
      .sort((a, b) => b.count - a.count || b.used - a.used).slice(0, SHOWN)
      .map((e) => ({ type: 'text', title: e.value, note: '', value: e.value }));
  }

  function show(tab, report) {
    const items = rowsFor(report);
    if (!items.length) return hide(tab);
    if (!loaded) {
      waiting = { tab, report };
      if (!view) makeView(tab.window.win);
      return;
    }
    const r = report.rect;
    if (![r?.x, r?.y, r?.width, r?.height].every(Number.isFinite)) return hide(tab);
    const w = tab.window;
    const vb = tab.view.getBounds();
    const zoom = tab.wc.getZoomFactor();
    // The field, in window coordinates; it must be within the page's view.
    const f = { x: vb.x + r.x * zoom, y: vb.y + r.y * zoom, right: vb.x + (r.x + r.width) * zoom, bottom: vb.y + (r.y + r.height) * zoom };
    if (f.bottom < vb.y || f.y > vb.y + vb.height || f.right < vb.x || f.x > vb.x + vb.width) return hide(tab);
    // Within the page's view too, so as not to lie over the Claude panel beside it.
    const width = Math.round(Math.min(Math.max(r.width * zoom, 280), 440, vb.width - 2 * MARGIN)) + 2 * MARGIN;
    const height = items.length * ROW + 2 * (PAD + BORDER) + MARGIN;
    const x = Math.round(Math.max(vb.x, Math.min(f.x - MARGIN, vb.x + vb.width - width)));
    let y = Math.round(f.bottom) + GAP;
    if (y + height > vb.y + vb.height && f.y - height - GAP + MARGIN >= vb.y) {
      y = Math.round(f.y) - height - GAP + MARGIN; // above the field, when there is no room below
    }
    const bounds = { x, y, width, height };
    const wasShown = shownNow && current?.tabId === tab.id;
    // New rows count as a move: a page must not swap card rows in under a pointer that waited over others.
    const rows = JSON.stringify(items.map(({ type, id, title }) => [type, id, title]));
    const moved = !shownNow || JSON.stringify(view.getBounds()) !== JSON.stringify(bounds) || current?.tabId !== tab.id || current?.rows !== rows;
    current = {
      tabId: tab.id, origin: originOf(tab.wc.getURL()), secure: !!report.secure, kind: report.field,
      key: report.key, items, rows, chosen: -1, seq: ++drawn, settled: moved ? Date.now() + SETTLE_MS : current.settled,
    };
    moveTo(w.win);
    draw();
    announce(tab, items, !wasShown);
    view.setBounds(bounds);
    shownNow = true;
    raise();
    view.setVisible(true);
    inPage(tab, `opened(${items.length})`).catch(() => {});
  }

  function hide(tab) {
    if (waiting && (!tab || waiting.tab === tab)) waiting = null;
    if (shownNow) {
      shownNow = false;
      view.setVisible(false);
      clearTimeout(saying);
      const t = tab || (current && tabs.get(current.tabId));
      if (t?.window) say(t, ''); // nothing left behind for a reader to find later
    }
    const t = tab || (current && tabs.get(current.tabId));
    if (t?.wc && !t.wc.isDestroyed()) inPage(t, 'opened(0)').catch(() => {});
    if (current) {
      const was = current;
      setTimeout(() => { if (current === was && !shownNow) current = null; }, 1000);
    }
  }

  function raise() {
    if (!shownNow || !host || host.isDestroyed()) return;
    const children = host.contentView.children;
    if (children[children.length - 1] !== view) host.contentView.addChildView(view);
  }
  // A tab selected, or handed to a session, or another one loading: the list
  // goes back in front, or goes if its tab is no longer the one on screen and the user's.
  tabs.on('change', () => {
    const tab = current && tabs.get(current.tabId);
    if (shownNow && (!tab || !mine(tab) || !tabs.onScreen(tab))) hide(tab);
    else raise();
  });

  // For screen readers: the list is a view of its own, which the field's
  // reader knows nothing of, so what it shows is said by a live region in
  // the window chrome (src/ui/autofill.js), never in the page.
  const say = (tab, text) => tabs.as(tab.window, () => send('autofill', { type: 'say', text }));
  // A list: in full when it opens; afterwards, as typing narrows it, only how
  // many, when that changes, once typing pauses. The Manage row is not counted.
  let saidCount = -1, saying = 0;
  function announce(tab, items, opening) {
    const n = items.filter((i) => i.type !== 'manage').length;
    const words = `${n === 1 ? '1 suggestion' : `${n} suggestions`}`;
    clearTimeout(saying);
    if (opening) { saidCount = n; return say(tab, `${words}. Down arrow to choose.`); }
    if (n === saidCount) return;
    saying = setTimeout(() => { saidCount = n; say(tab, `${words}.`); }, 400);
  }

  // ── filling ─────────────────────────────────────────────────────────────
  async function pick(n) {
    const c = current;
    const item = c?.items[n];
    const tab = c && tabs.get(c.tabId);
    hide(tab);
    current = null;
    if (!item || !mine(tab) || !tabs.onScreen(tab) || originOf(tab.wc.getURL()) !== c.origin) return { filled: 0 };
    if (item.type === 'manage') { showPanel(tab.window); return { filled: 0 }; }
    // What the fields are to be (plan), and what goes in them (fill), which
    // the page script is sent only once the fields have been checked.
    let request, values, used;
    if (item.type === 'text') {
      request = { origin: c.origin, text: true, key: c.key };
      values = { text: item.value };
    } else if (item.type === 'address') {
      used = data.addresses.find((a) => a.id === item.id);
      if (!used) return { filled: 0 };
      request = { origin: c.origin, kind: c.kind };
      values = { values: Object.fromEntries(ADDRESS.map((k) => [k, used[k] || ''])) };
    } else if (item.type === 'card') {
      used = data.cards.find((x) => x.id === item.id);
      if (!used || !c.secure) return { filled: 0 };
      request = { origin: c.origin, card: true, kind: c.kind };
      values = { values: { number: used.number, name: used.name, month: used.month, year: used.year } };
    }
    tab.wc.focus();
    const planned = await inPage(tab, `plan(${JSON.stringify(request)})`).catch(() => null);
    if (!planned?.ok || !mine(tab)) return { filled: 0 };
    // Fields with something over them that lets clicks through are left out.
    // If that can't be asked, only the field picked from is filled.
    const found = await covered(tab, planned.points);
    const unchecked = found === null;
    // The field picked from is the user's own click: a cover over it is not a reason to leave it empty.
    const skip = unchecked ? Array.from({ length: planned.count - 1 }, (_, i) => i + 1) : found.skip.filter((i) => i !== 0);
    const labelled = unchecked ? [] : found.labelled;
    if (!mine(tab) || originOf(tab.wc.getURL()) !== c.origin) return { filled: 0 };
    const result = await inPage(tab, `fill(${JSON.stringify({ skip, labelled, ...values })})`).catch(() => ({ filled: 0 }));
    // Said, and for a partial fill shown a moment above the page: why fields were left empty.
    const filled = result?.filled || 0, left = result?.left || 0;
    if (filled) {
      const what = filled === 1 ? 'Filled 1 field.' : `Filled ${filled} fields.`;
      const why = !left ? '' : unchecked
        ? ` ${left === 1 ? '1 other was' : `${left} others were`} left empty: Loui couldn't check that nothing on the page covers ${left === 1 ? 'it' : 'them'}.`
        : ` ${left === 1 ? '1 was' : `${left} were`} left empty: something on the page covers ${left === 1 ? 'it' : 'them'}.`;
      say(tab, what + why);
      if (why) note(tab, what + why);
    }
    if (result?.filled && !tab.private) {
      if (used) used.used = Date.now();
      else {
        const e = data.entries.find((x) => x.key === c.key && x.value === item.value);
        if (e) e.used = Date.now();
      }
      save();
    }
    return result || { filled: 0 };
  }

  // Which of the planned fields have something over them at their points
  // ({ i, x, y }, in the page's CSS pixels, scrolled: DOM.getNodeForLocation
  // takes the page's, not the view's) that a click would go through:
  // Chromium's own hit test, asked once as a click sees the page and once
  // ignoring pointer-events: none. A field is covered if the two differ.
  // The debugger is attached only for this, as for a press into a frame
  // (actions.js). null: it could not be asked.
  async function covered(tab, points) {
    if (!points.length) return { skip: [], labelled: [] };
    const d = tab.wc.debugger;
    let attached = false;
    try {
      if (!d.isAttached()) { d.attach('1.3'); attached = true; }
    } catch { return null; }
    try {
      await d.sendCommand('DOM.getDocument', { depth: 0 });
      const out = new Set(), labelled = new Set();
      for (const { i, x, y } of points) {
        const a = await d.sendCommand('DOM.getNodeForLocation', { x, y, includeUserAgentShadowDOM: false });
        const b = await d.sendCommand('DOM.getNodeForLocation', { x, y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: true });
        if (a.backendNodeId === b.backendNodeId || out.has(i)) continue;
        // A floating label (Bootstrap's, Material's) lies over its own field and lets clicks
        // through to it: the label of the very field at that point is no cover.
        const attrs = async (id) => {
          const { node } = await d.sendCommand('DOM.describeNode', { backendNodeId: id });
          const list = node.attributes || [];
          const get = (name) => { const k = list.indexOf(name); return k >= 0 && k % 2 === 0 ? list[k + 1] : null; };
          return { name: node.nodeName, id: get('id'), for: get('for') };
        };
        const [field, top] = [await attrs(a.backendNodeId), await attrs(b.backendNodeId)];
        // (Whether one can see through it is for the page script to tell: fill()'s labelled.)
        if (top.name === 'LABEL' && field.id && top.for === field.id) labelled.add(i);
        else out.add(i);
      }
      return { skip: [...out], labelled: [...labelled].filter((i) => !out.has(i)) };
    } catch {
      return null;
    } finally {
      if (attached) try { d.detach(); } catch {}
    }
  }

  // Shift+Delete on a row of form history forgets that entry (as in Chrome).
  function forget(tab, n) {
    const c = current;
    const item = c?.items[n];
    if (item?.type !== 'text' || c.tabId !== tab.id) return;
    data.entries = data.entries.filter((e) => !(e.key === c.key && e.value === item.value));
    save();
  }

  // ── saving ──────────────────────────────────────────────────────────────
  const offers = []; // { id, tabId, kind: 'address' | 'card', value, update }
  let seq = 0;

  function remember(history) {
    if (settings.formHistory === false) return;
    const now = Date.now();
    let did = false;
    for (const h of history) {
      const key = str(h?.key).toLowerCase().slice(0, 100), value = str(h?.value);
      if (!key || !value || secretLike(value)) continue;
      const e = data.entries.find((x) => x.key === key && x.value === value);
      if (e) { e.count++; e.used = now; } else data.entries.push({ key, value, count: 1, used: now });
      did = true;
    }
    if (data.entries.length > ENTRIES) data.entries = data.entries.sort((a, b) => b.used - a.used).slice(0, ENTRIES);
    if (did) save();
  }

  function offerAddress(tab, fields) {
    if (settings.offerAddresses === false) return;
    const a = addressFrom(fields);
    if (!a.street || !(a.city || a.postal || a.state)) return;
    // The same place: the same street, and the same postcode (or, without
    // one on either side, the same city).
    const same = data.addresses.find((x) => norm(x.street) === norm(a.street) &&
      (a.postal && x.postal ? norm(x.postal) === norm(a.postal) : norm(x.city) === norm(a.city)));
    if (same) {
      const adds = ADDRESS.filter((k) => a[k] && norm(a[k]) !== norm(same[k]));
      if (!adds.length) return;
      const merged = { ...Object.fromEntries(ADDRESS.map((k) => [k, same[k] || ''])) };
      for (const k of adds) merged[k] = a[k];
      return push(tab, 'address', merged, same.id);
    }
    push(tab, 'address', a, null);
  }

  function offerCard(tab, fields, secure) {
    if (settings.offerCards === false || !secure) return;
    const number = digits(fields.find((f) => f.kind === 'cc-number')?.value);
    if (!luhn(number)) return;
    const { month, year } = expiry(fields);
    const name = str(fields.find((f) => f.kind === 'cc-name')?.value);
    const same = data.cards.find((c) => c.number === number);
    if (same) {
      if ((!name || name === same.name) && (!month || (month === same.month && year === same.year))) return;
      return push(tab, 'card', { number, name: name || same.name, month: month || same.month, year: year || same.year }, same.id);
    }
    push(tab, 'card', { number, name, month, year }, null);
  }

  function push(tab, kind, value, update) {
    if (offers.some((o) => o.tabId === tab.id && o.kind === kind && JSON.stringify(o.value) === JSON.stringify(value))) return;
    for (let i = offers.length - 1; i >= 0; i--) if (offers[i].tabId === tab.id && offers[i].kind === kind) offers.splice(i, 1);
    offers.push({ id: ++seq, tabId: tab.id, kind, value, update });
    changed();
  }

  // Only a form the user sent themselves (their click or key, just now): a
  // page submitting forms by script cannot plant entries or offers.
  // checked: pressed() was asked when the user clicked (a form that went away later, see 'maybe').
  function sentForm(tab, report, checked = false) {
    if (tab.private || !(checked || pressed(tab))) return; // a private window leaves nothing behind
    const fields = (Array.isArray(report.fields) ? report.fields : [])
      .filter((f) => f && typeof f.kind === 'string' && typeof f.value === 'string' && f.value.length <= MAX && f.kind !== 'cc-csc');
    if (Array.isArray(report.history)) remember(report.history.slice(0, 50));
    offerCard(tab, fields, !!report.secure);
    offerAddress(tab, fields);
  }

  function answer({ id, choice } = {}) {
    for (const [tabId, n] of notes) if (n.id === id) { clearTimeout(n.timer); notes.delete(tabId); changed(); return; }
    const o = offers.find((x) => x.id === id);
    if (!o) return;
    offers.splice(offers.indexOf(o), 1);
    if (choice === 'save') {
      if (o.kind === 'address') putAddress(o.value, o.update);
      else putCard(o.value, o.update);
      save();
      publish();
    }
    changed();
  }

  function putAddress(value, id) {
    const now = Date.now();
    const clean = Object.fromEntries(ADDRESS.map((k) => [k, k === 'street'
      ? String(value?.[k] || '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n').slice(0, MAX) : str(value?.[k])]));
    if (!Object.values(clean).some(Boolean)) return; // nothing in it
    const had = id && data.addresses.find((a) => a.id === id);
    if (had) Object.assign(had, clean, { updated: now });
    else data.addresses.push({ id: `a${data.next++}`, ...clean, created: now, updated: now, used: 0 });
  }
  // Returns what was wrong, if anything: 'number' or 'expiry'.
  function putCard(value, id) {
    const now = Date.now();
    const had = id && data.cards.find((c) => c.id === id);
    const number = digits(value.number) || had?.number;
    if (!luhn(number || '')) return 'number';
    const given = (v) => String(v ?? '').trim() !== '' && String(v) !== '0';
    const month = Number(value.month) || 0;
    let year = Number(value.year) || 0;
    if (year > 0 && year < 100) year += 2000;
    if ((given(value.month) || given(value.year)) && !(month >= 1 && month <= 12 && year >= 2000 && year < 2100)) return 'expiry';
    const card = { number, name: str(value.name), month, year };
    if (had) Object.assign(had, card, { updated: now });
    else data.cards.push({ id: `c${data.next++}`, ...card, created: now, updated: now, used: 0 });
    return null;
  }

  // ── reports from the page script ────────────────────────────────────────
  function heard(tab, message, frame) {
    if (frame?.parent || !mine(tab) || !ready()) return;
    if (!originOf(tab.wc.getURL())) return;
    let report;
    try { report = JSON.parse(message); } catch { return; }
    if (!report || typeof report !== 'object') return;
    const n = Number(report.chosen);
    switch (report.kind) {
      case 'ask':
        // Only for the tab on screen, right after the user's own click or key:
        // a page focusing a field by script opens nothing.
        if (tabs.onScreen(tab) && tab.view && pressed(tab)) show(tab, report);
        else if (current?.tabId === tab.id) hide(tab);
        return;
      case 'close':
        if (current?.tabId === tab.id) hide(tab);
        return;
      case 'chosen':
        if (current?.tabId !== tab.id || !shownNow || !Number.isInteger(n)) return;
        current.chosen = n;
        draw();
        { const it = current.items[n]; if (it) say(tab, `${it.title}${it.note ? `, ${it.note}` : ''}. ${n + 1} of ${current.items.length}.`); }
        return;
      case 'pick':
        if (current?.tabId === tab.id && shownNow && Number.isInteger(n) && pressed(tab)) pick(n);
        return;
      case 'forget':
        if (shownNow && Number.isInteger(n) && pressed(tab)) {
          forget(tab, n);
          hide(tab);
        }
        return;
      case 'sent':
        maybes.delete(tab.id);
        sentForm(tab, report);
        return;
      // A click on a button that is not a submit button: kept a few seconds,
      // and counted as sent if the fields go away ('gone') or the page moves on.
      case 'maybe':
        if (pressed(tab) && !tab.private) maybes.set(tab.id, { report, at: Date.now(), wcId: tab.wc.id, posted: false });
        return;
      case 'gone':
        settle(tab, false);
        return;
      case 'cancel': // Cancel, ×, Back… pressed: whatever was pending is not being sent
        maybes.delete(tab.id);
    }
  }
  // Counted as sent if, within five seconds of the click, the page loads
  // another, or its fields go away after it sent something (a request other
  // than a GET from the tab, as Chrome asks): so Cancel, a "Show more" or a
  // tab of the page sends nothing, nor does a page of scripts that only
  // changes its address.
  const MAYBE_MS = 5000;
  const maybes = new Map(); // tab id -> { report, at, wcId, posted }
  // The request can reach here before the click's report does (they come by
  // different ways), so the time of each tab's last one is kept too.
  const posted = new Map(); // webContents id -> when it last sent something
  function settle(tab, navigated) {
    const m = maybes.get(tab.id);
    if (!m || (!navigated && !m.posted && !((posted.get(m.wcId) || 0) >= m.at - 1000))) return;
    maybes.delete(tab.id);
    if (Date.now() - m.at <= MAYBE_MS && mine(tab)) sentForm(tab, m.report, true);
  }
  if (ses) requestRules(ses).add((d) => {
    if (!/^(GET|HEAD|OPTIONS)$/i.test(d.method || 'GET') && d.webContentsId) {
      posted.set(d.webContentsId, Date.now());
      for (const m of maybes.values()) if (m.wcId === d.webContentsId && Date.now() - m.at <= MAYBE_MS) m.posted = true;
    }
    return null;
  });

  tabs.on('created', (tab) => {
    const wc = tab.wc;
    wc.on('dom-ready', () => install(tab));
    wc.on('did-start-navigation', (_e, _url, inPlace, isMainFrame) => {
      if (isMainFrame && !inPlace && current?.tabId === tab.id) hide(tab);
    });
    // The page moved on by itself after a click (a link, a script, a form):
    // not the user going elsewhere from the address bar, which this event never reports.
    wc.on('will-navigate', () => settle(tab, true));
  });
  ipcMain.on('autofill:report', (e, message) => {
    const tab = tabs.list.find((t) => t.wc === e.sender);
    if (tab && typeof message === 'string') heard(tab, message, e.senderFrame);
  });
  // A click on a row of the list: only from the list's own page.
  ipcMain.on('autofill:pick', (e, arg) => {
    const { n, seq } = arg || {};
    if (!view || e.sender !== view.webContents || !Number.isInteger(n) || !current || seq !== current.seq || Date.now() < current.settled) return;
    pick(n);
  });
  tabs.on('closing', (tab) => {
    maybes.delete(tab.id);
    if (tab.wc) posted.delete(tab.wc.id);
    if (current?.tabId === tab.id) { hide(); current = null; }
    const had = offers.length;
    for (let i = offers.length - 1; i >= 0; i--) if (offers[i].tabId === tab.id) offers.splice(i, 1);
    if (offers.length !== had) changed();
  });
  // A tab handed to a session loses its offers.
  tabs.on('change', () => {
    const had = offers.length;
    for (let i = offers.length - 1; i >= 0; i--) if (tabs.get(offers[i].tabId)?.group !== YOU) offers.splice(i, 1);
    if (offers.length !== had) changed();
  });

  // ── the panel (Addresses and cards, in the main window) ─────────────────
  const showPanel = (w) => {
    const target = w || tabs.window();
    if (!target) return;
    tabs.as(target, () => { tabs.win.webContents.focus(); send('autofill', { type: 'panel' }); });
  };
  function list() {
    return {
      type: 'list', available: ready(), why: why(),
      addresses: data.addresses.map((a) => ({ id: a.id, ...Object.fromEntries(ADDRESS.map((k) => [k, a[k] || ''])) })),
      // The number stays here: the window gets its last four digits.
      cards: data.cards.map((c) => ({ id: c.id, brand: brandOf(c.number), last4: c.number.slice(-4), name: c.name, month: c.month, year: c.year })),
    };
  }
  const publish = () => send('autofill', list());

  function handle(r = {}) {
    if (!ready() && r.do !== 'list') return;
    switch (r.do) {
      case 'list': return publish();
      case 'answer': return answer(r);
      case 'address': putAddress(r.value || {}, typeof r.id === 'string' ? r.id : null); save(); return publish();
      case 'card': {
        const wrong = putCard(r.value || {}, typeof r.id === 'string' ? r.id : null);
        // Refused: nothing changed, so the editor stays as it is and only says why.
        if (wrong) return send('autofill', { type: 'wrong', what: wrong === 'number' ? "That card number isn't right." : "That expiry date isn't right.", field: wrong });
        save();
        return publish();
      }
      case 'remove':
        data.addresses = data.addresses.filter((a) => a.id !== r.id);
        data.cards = data.cards.filter((c) => c.id !== r.id);
        save();
        return publish();
    }
  }

  // For the window chrome: the offer for the tab on screen.
  // A word above the page for a few seconds, for the tab on screen (a partial fill).
  const notes = new Map(); // tab id -> { id, text, timer }
  function note(tab, text) {
    clearTimeout(notes.get(tab.id)?.timer);
    const n = { id: ++seq, text, timer: setTimeout(() => { if (notes.get(tab.id) === n) { notes.delete(tab.id); changed(); } }, 8000) };
    notes.set(tab.id, n);
    changed();
  }

  function state() {
    const o = offers.find((x) => x.tabId === tabs.activeId);
    const n = notes.get(tabs.activeId);
    if (!o && n) return { autofill: { available: ready(), offer: { id: n.id, kind: 'note', title: n.text } } };
    let offer = null;
    if (o?.kind === 'card') offer = { id: o.id, kind: 'card', update: !!o.update, title: cardTitle(o.value), note: cardNote(o.value) };
    else if (o) offer = { id: o.id, kind: 'address', update: !!o.update, title: summary(o.value) || o.value.street.split('\n')[0] };
    return { autofill: { available: ready(), offer } };
  }

  // The Settings window. No address, card or entry goes there: only how many.
  const prefs = () => ({
    available: ready(), why: why(),
    addresses: settings.offerAddresses !== false, cards: settings.offerCards !== false, history: settings.formHistory !== false,
    saved: { addresses: data.addresses.length, cards: data.cards.length, entries: data.entries.length },
  });
  function set(which, on) {
    const key = { addresses: 'offerAddresses', cards: 'offerCards', history: 'formHistory' }[which];
    if (!key) return;
    settings[key] = !!on;
    saveSettings();
    const kind = { addresses: 'address', cards: 'card' }[which];
    if (!on && kind) for (let i = offers.length - 1; i >= 0; i--) if (offers[i].kind === kind) offers.splice(i, 1);
    changed();
  }
  function clearHistory() {
    data.entries = [];
    save();
    changed();
  }

  const fileMenu = () => [{ label: 'Addresses and cards', click: () => showPanel() }];

  // For the tests (LOUI_TEST only).
  const probes = {
    'autofill:list': () => ({ ...list(), entries: data.entries.map(({ key, value, count }) => ({ key, value, count })) }),
    'autofill:shown': async () => {
      const children = host?.contentView.children || [];
      return {
        open: shownNow && !!view?.getVisible(),
        inFront: !!view && children[children.length - 1] === view,
        bounds: view?.getBounds() || null,
        rows: shownNow ? await view.webContents.executeJavaScript(
          "[...document.querySelectorAll('.af-row')].map((r) => ({ title: r.querySelector('.title').textContent, note: r.querySelector('.note').textContent, chosen: r.classList.contains('chosen') }))",
        ) : [],
      };
    },
    // As the user's click on the nth row.
    'autofill:click': (n) => view?.webContents.executeJavaScript(
      `document.querySelectorAll('.af-row')[${Number(n)}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`,
    ),
    'autofill:number': (id) => data.cards.find((c) => c.id === id)?.number || null,
    'autofill:panel': () => showPanel(),
  };

  return {
    state, handle, probes, prefs, set, clearHistory, showPanel, fileMenu,
    get webContents() { return view?.webContents; }, // for the task manager; none until a list is first wanted
  };
}

module.exports = { createAutofill, luhn, expiry, addressFrom, brandOf, WORLD };
