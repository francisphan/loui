// Sites that ask for a name and password over HTTP itself (a 401 answer with
// WWW-Authenticate: routers, printers, NAS boxes, dev servers). Chromium
// leaves the question to the app, and an app that does not answer has the
// request cancelled: the site then shows its "401" page, which on some
// routers goes straight on to "reset your password".
//
// The question is a strip in the window chrome, as for site permissions
// (permissions.js): no page can draw over it or read what is typed there. It
// names the site by its address only; the realm, which the site words itself,
// is not shown. Nothing is asked for a request to another site than the page's
// own (a picture on a forum could otherwise ask for a password in its name),
// nor in a Claude session's tab, including one the user handed over: there the
// request is cancelled, as before.
//
// What the user types goes to Chromium and is kept nowhere else. Chromium
// remembers it in memory for that site until Loui quits (or the last private
// window closes), and sends it from every tab that shares the user's session,
// a Claude session's included. Nothing here can take it out of one tab's
// requests, so a site the user signed in to this way is closed to sessions'
// tabs altogether (attach()), however they get there: these are mostly routers
// and other boxes whose settings a session has no business in unasked. The
// Claude panel works in the user's own tabs, and is not kept out.
const { app } = require('electron');
const { YOU } = require('./tabs');
const { requestRules } = require('./requests');

const originOf = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
};

// Whether what is typed could be read on the way: http, unless it stays on this machine.
function exposed(origin) {
  const { protocol, hostname } = new URL(origin);
  return protocol === 'http:' && !/^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(hostname);
}

// focus(tab): gives the keyboard to the chrome of the tab's window.
function createHttpAuth({ tabs, changed, focus }) {
  const pending = []; // { id, tabId, key, origin, again, keys, waiters }
  const going = new WeakMap(); // page -> the address its main frame is on its way to
  const signedIn = new WeakMap(); // session -> Set(origin): where the user gave a name and password
  let seq = 0;

  const yours = (tab) => !!tab?.wc && tab.group === YOU && !tab.wc.isDestroyed();

  const of = (ses) => signedIn.get(ses) || signedIn.set(ses, new Set()).get(ses);

  function settle(p, answer) {
    const i = pending.indexOf(p);
    if (i < 0) return;
    pending.splice(i, 1);
    for (const done of p.waiters) done(answer);
    changed();
  }

  tabs.on('created', (tab) => {
    const wc = tab.wc;
    wc.on('did-start-navigation', (e) => {
      if (!e.isMainFrame || e.isSameDocument) return;
      going.set(wc, e.url);
      // An address with the name and password in it (http://me:secret@box/)
      // signs in without a question.
      if (yours(tab) && originOf(e.url) && new URL(e.url).username) of(tab.ses).add(originOf(e.url));
    });
    wc.on('did-redirect-navigation', (e) => { if (e.isMainFrame) going.set(wc, e.url); });
    // Only for the address it was on its way to: the page before can still
    // report that it arrived after the user has gone on to the next one.
    wc.on('did-navigate', (_e, to) => { if (going.get(wc) === to) going.delete(wc); });
    wc.on('did-stop-loading', () => { if (!wc.isDestroyed() && !wc.isLoadingMainFrame()) going.delete(wc); });
  });

  app.on('login', (event, wc, details, authInfo, callback) => {
    const tab = wc && tabs.list.find((t) => t.wc === wc);
    const origin = originOf(details.url);
    if (!yours(tab) || !origin || authInfo.isProxy) return; // cancelled, as Electron does by default
    const arriving = details.isRequestForNavigation && originOf(going.get(wc)) === origin;
    if (!arriving && originOf(wc.getURL()) !== origin) return;
    event.preventDefault();
    const done = (a) => { try { if (a) callback(a.username, a.password); else callback(); } catch {} }; // the request may be gone by now
    const key = `${origin} ${authInfo.scheme} ${authInfo.realm}`;
    // A page's own requests can ask several times at once: answered together.
    const same = pending.find((p) => p.tabId === tab.id && p.key === key);
    if (same) return void same.waiters.push(done);
    pending.push({ id: ++seq, tabId: tab.id, key, origin, again: details.firstAuthAttempt === false, keys: arriving, waiters: [done] });
    // The user is on their way to the site, so the keyboard goes to the
    // question. Not for one that turns up while they use a page.
    if (arriving && tabs.onScreen(tab)) focus(tab);
    changed();
  });

  // From the strip. id: the question the user saw, so an answer never goes to
  // the next one. Without a username and password it is "Cancel".
  function answer({ id, username, password } = {}) {
    const p = pending.find((q) => q.id === id);
    if (!p) return;
    const tab = tabs.get(p.tabId);
    const given = typeof username === 'string' && typeof password === 'string' && yours(tab);
    if (given) of(tab.ses).add(p.origin); // before it is sent, so no session's request can come between
    settle(p, given ? { username, password } : null);
  }

  // A tab that goes elsewhere or closes drops its questions, and so does one
  // handed to a session.
  tabs.on('leaving', (tab) => { for (const p of pending.filter((q) => q.tabId === tab.id)) settle(p, null); });
  tabs.on('change', () => { for (const p of pending.filter((q) => !yours(tabs.get(q.tabId)))) settle(p, null); });

  // For the window chrome: the question for the tab on screen.
  function state() {
    const p = pending.find((q) => q.tabId === tabs.activeId);
    return {
      httpAuth: p ? { id: p.id, site: new URL(p.origin).host, exposed: exposed(p.origin), again: p.again, keys: p.keys } : null,
    };
  }

  // Whether a tab has a question waiting (such a tab is not put to sleep).
  const asking = (tabId) => pending.some((p) => p.tabId === tabId);

  // Each session: the user's, and each private one (main.js attaches those).
  const attach = (ses) => requestRules(ses).add((d) => {
    const origin = of(ses).size && originOf(d.url.replace(/^ws/i, 'http'));
    if (!origin || !of(ses).has(origin)) return null;
    const tab = tabs.list.find((t) => t.wc && !t.wc.isDestroyed() && t.wc.id === d.webContentsId);
    return tab && tab.group !== YOU ? { cancel: true } : null;
  });

  // For the navigate tool: why a session may not open this address, or null.
  function refuse(url, session, ses) {
    if (session.group === YOU || !of(ses).has(originOf(url))) return null;
    return `The user signed in to ${new URL(url).host} with a name and password in their own tab, ` +
      "so Loui keeps Claude's tabs out of it. Ask the user to do this step themselves.";
  }

  // The user cleared their sign-ins (Settings): nobody is signed in any more.
  const forget = (ses) => signedIn.delete(ses);

  return { state, answer, asking, attach, refuse, forget };
}

module.exports = { createHttpAuth, exposed };
