// Site permissions: camera, microphone, location, notifications, screen
// sharing and opening other apps. A site in one of the user's tabs asks, and the user answers in the
// window chrome (a strip above the page, which no page can draw in or cover).
// The prompt names the site by its origin only; nothing the page supplies is
// shown, but for the kind of link ("claude") that would open another app.
//
// Tabs in a Claude session's group are refused without a prompt, including
// tabs the user lent to a session: a session must not get the user's camera,
// nor start programs on their computer.
//
// An answer lasts until the tab leaves the page, unless the user ticks
// "Remember for this site"; remembered answers are kept per origin in
// permissions.json in the profile and can be forgotten from the panel.
const fs = require('fs');
const path = require('path');
const { app, webContents: contents, desktopCapturer } = require('electron');
const { YOU } = require('./tabs');

// Granted to any tab without asking.
const ALWAYS = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);
// Screen sharing is asked every time, as in other browsers. So is opening
// another app: what the link tells the app differs each time.
const REMEMBERED = new Set(['camera', 'microphone', 'geolocation', 'notifications']);
const NAMES = { camera: 'Camera', microphone: 'Microphone', geolocation: 'Location', notifications: 'Notifications' };

// The test suite has no camera or microphone; Chromium's fake ones stand in.
if (process.env.LOUI_TEST) app.commandLine.appendSwitch('use-fake-device-for-media-stream');

// A link that is not a web address belongs to another app (claude://,
// zoommtg:, mailto:): the kind is "open claude". These are never asked about:
// addresses that are not another app's, and ones whose Windows programs have
// been used to attack people from a web page.
const NEVER_OPEN = new Set([
  'http', 'https', 'ws', 'wss', 'file', 'data', 'blob', 'about', 'javascript', 'vbscript', 'filesystem', 'view-source',
  'chrome', 'chrome-extension', 'devtools', 'afp', 'smb', 'disk', 'disks', 'hcp', 'ie.http', 'mk', 'ms-help', 'nntp',
  'res', 'shell', 'vnd.ms.radio', 'search', 'search-ms', 'ms-search', 'ms-msdt', 'ms-officecmd', 'ms-appinstaller',
  'ms-cxh', 'ms-cxh-full',
]);
const OPEN = 'open ';
const opens = (kind) => kind.startsWith(OPEN);
function openKind(url) {
  let scheme;
  try { scheme = new URL(url).protocol.slice(0, -1).toLowerCase(); } catch { return null; }
  if (NEVER_OPEN.has(scheme) || scheme.startsWith('loui') || !/^[a-z][a-z0-9+.-]{0,39}$/.test(scheme)) return null;
  return OPEN + scheme;
}
// Kinds asked about again each time the user has said yes.
const askedAgain = (kind) => kind === 'screen' || opens(kind);

// What a request asks for, as kinds the user answers for.
function kindsOf(permission, details) {
  if (permission === 'media') {
    const types = details?.mediaTypes || [];
    return [types.includes('video') && 'camera', types.includes('audio') && 'microphone'].filter(Boolean);
  }
  if (permission === 'display-capture') return ['screen'];
  if (permission === 'openExternal') return [openKind(details?.externalURL)].filter(Boolean);
  if (permission === 'geolocation' || permission === 'notifications') return [permission];
  return [];
}

// "meet.google.com wants to …"
function wants(kinds) {
  if (kinds.includes('screen')) return 'see your whole screen';
  if (opens(kinds[0])) {
    const scheme = kinds[0].slice(OPEN.length);
    // The app's name as this computer knows it, when it does.
    let name = '';
    try { name = app.getApplicationNameForProtocol(`${scheme}://`); } catch {}
    return name ? `open ${name} (a \u201c${scheme}\u201d link)` : `open another app (a \u201c${scheme}\u201d link)`;
  }
  if (kinds.includes('camera') && kinds.includes('microphone')) return 'use your camera and microphone';
  return {
    camera: 'use your camera', microphone: 'use your microphone',
    geolocation: 'know your location', notifications: 'show notifications',
  }[kinds[0]];
}

// Only web origins can be asked about and remembered; file:, data: and the
// like are refused.
function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}
const siteOf = (origin) => new URL(origin).host;

function createPermissions({ ses, tabs, home, changed }) {
  const file = path.join(home, 'permissions.json');
  // origin -> { kind: 'allow' | 'block' }
  const saved = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } })();
  const save = () => fs.writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
  // tab id -> Map(`${origin} ${kind}` -> boolean): answers for the page now open in the tab.
  const visit = new Map();
  // tab id -> expiry: the user just allowed screen sharing in this tab.
  const screen = new Map();
  const pending = []; // { id, tabId, origin, top, kinds, waiters }
  let seq = 0;

  const tabOf = (wc) => (wc ? tabs.list.find((t) => t.wc === wc) : null);
  const yours = (tab) => !!tab?.wc && tab.group === YOU && !tab.wc.isDestroyed();

  // true, false, or undefined if the user has not answered for this kind.
  function answered(tab, origin, kind) {
    const now = visit.get(tab.id)?.get(`${origin} ${kind}`);
    if (now !== undefined) return now;
    const kept = saved[origin]?.[kind];
    return kept === undefined ? undefined : kept === 'allow';
  }

  function settle(p, ok) {
    const i = pending.indexOf(p);
    if (i < 0) return;
    pending.splice(i, 1);
    for (const done of p.waiters) done(ok);
    changed();
  }

  function onRequest(wc, permission, callback, details) {
    if (ALWAYS.has(permission)) return callback(true);
    const tab = tabOf(wc);
    const kinds = kindsOf(permission, details);
    const origin = originOf(details?.securityOrigin || details?.requestingUrl);
    if (!kinds.length || !origin || !yours(tab)) return callback(false);
    const allow = (ok) => {
      if (ok && kinds.includes('screen')) screen.set(tab.id, Date.now() + 10000);
      callback(ok);
    };
    const answers = kinds.map((k) => answered(tab, origin, k));
    if (answers.includes(false)) return allow(false);
    const ask = kinds.filter((k, i) => answers[i] !== true);
    if (!ask.length) return allow(true);
    // The same question already waiting is answered once, for every caller.
    const same = pending.find((p) => p.tabId === tab.id && p.origin === origin && p.kinds.join() === ask.join());
    // One yes opens one link, though: a second to the same app is dropped.
    if (same) return void (opens(ask[0]) ? callback(false) : same.waiters.push(allow));
    pending.push({ id: ++seq, tabId: tab.id, origin, top: originOf(tab.wc.getURL()), kinds: ask, waiters: [allow] });
    changed();
  }

  // Checks are how pages read a permission without asking (Notification.permission,
  // navigator.permissions.query), and how Chromium confirms one before use.
  function onCheck(wc, permission, requestingOrigin, details) {
    if (ALWAYS.has(permission)) return true;
    const tab = tabOf(wc);
    const origin = originOf(details?.securityOrigin || requestingOrigin);
    if (!origin || !yours(tab)) return false;
    if (permission === 'media') {
      const kinds = { video: ['camera'], audio: ['microphone'] }[details?.mediaType] || ['camera', 'microphone'];
      return kinds.some((k) => answered(tab, origin, k) === true);
    }
    if (permission === 'geolocation' || permission === 'notifications') return answered(tab, origin, permission) === true;
    return false;
  }

  // getDisplayMedia: the 'display-capture' request above has already asked the
  // user; this hands over the screen only if they just allowed it in this tab.
  function onDisplayMedia(request, callback) {
    let tab = null;
    try { tab = tabOf(request.frame && contents.fromFrame(request.frame)); } catch {}
    const until = tab && screen.get(tab.id);
    if (tab) screen.delete(tab.id);
    if (!yours(tab) || !until || until < Date.now()) return callback(null);
    desktopCapturer.getSources({ types: ['screen'] })
      .then((sources) => callback(sources[0] ? { video: sources[0] } : null), () => callback(null));
  }

  // The user's answer, from the strip. id: the prompt they saw, so a click
  // meant for one prompt never answers the next.
  function answer({ id, allow, remember } = {}) {
    const p = pending.find((q) => q.id === id);
    if (!p) return;
    const tab = tabs.get(p.tabId);
    const ok = !!allow && yours(tab);
    if (tab) {
      if (!visit.has(tab.id)) visit.set(tab.id, new Map());
      // Screen sharing and other apps are asked again next time, unless the user said no.
      for (const k of p.kinds) if (!askedAgain(k) || !ok) visit.get(tab.id).set(`${p.origin} ${k}`, ok);
    }
    // A private window's answers last only while its page is open: nothing is written down.
    if (remember && !tab?.private && p.kinds.every((k) => REMEMBERED.has(k))) {
      saved[p.origin] = { ...saved[p.origin] };
      for (const k of p.kinds) saved[p.origin][k] = ok ? 'allow' : 'block';
      save();
    }
    settle(p, ok);
  }

  function forget({ origin, kind } = {}) {
    if (!saved[origin]) return;
    delete saved[origin][kind];
    if (!Object.keys(saved[origin]).length) delete saved[origin];
    save();
    changed();
  }

  // A tab that navigates or closes drops its questions and this page's answers.
  // A link to another app starts like a navigation but leaves the page where it is.
  tabs.on('leaving', (tab, to) => {
    if (to && openKind(to)) return;
    visit.delete(tab.id);
    screen.delete(tab.id);
    for (const p of pending.filter((q) => q.tabId === tab.id)) settle(p, false);
  });
  // A tab handed to a session can no longer be asked for anything.
  tabs.on('change', () => {
    for (const p of pending.filter((q) => !yours(tabs.get(q.tabId)))) settle(p, false);
  });

  // Each session: the user's, and each private one (main.js attaches those).
  function attach(s) {
    s.setPermissionRequestHandler(onRequest);
    s.setPermissionCheckHandler(onCheck);
    s.setDisplayMediaRequestHandler(onDisplayMedia);
  }
  attach(ses);

  // For the window chrome: the question for the tab on screen, and the
  // remembered answers for review.
  function state() {
    const p = pending.find((q) => q.tabId === tabs.activeId);
    return {
      permission: p ? {
        id: p.id,
        site: siteOf(p.origin),
        within: p.top && p.top !== p.origin ? siteOf(p.top) : null,
        wants: wants(p.kinds),
        canRemember: !tabs.get(p.tabId)?.private && p.kinds.every((k) => REMEMBERED.has(k)),
      } : null,
      sitePermissions: Object.entries(saved).filter(([origin]) => originOf(origin) === origin).flatMap(([origin, kinds]) =>
        Object.entries(kinds || {}).map(([kind, choice]) => ({
          origin, kind, site: siteOf(origin), name: NAMES[kind] || kind, allowed: choice === 'allow',
        }))),
    };
  }

  // Whether a tab has a question waiting (such a tab is not put to sleep).
  const asking = (tabId) => pending.some((p) => p.tabId === tabId);

  return { state, answer, forget, asking, attach };
}

module.exports = { createPermissions };
