// Runs inside every page Claude touches, in an isolated world: it shares the
// DOM with the page but not its JavaScript, so the page can neither see nor
// break it. Installed lazily (the main process prepends this file to each
// call), so it must be safe to evaluate more than once.
//
// No innerHTML and no <style> tags here: both can be blocked by a page's
// Content Security Policy or Trusted Types. Styles go through the CSSOM.
(() => {
  if (globalThis.__loui) return;

  const MAGENTA = '#C2338F';

  // ── refs ────────────────────────────────────────────────────────────────
  const byRef = new Map();
  const refs = new WeakMap();
  let seq = 0;
  const refOf = (el) => {
    let id = refs.get(el);
    if (!id) {
      id = 'e' + ++seq;
      refs.set(el, id);
      byRef.set(id, new WeakRef(el));
    }
    return id;
  };
  const elOf = (ref) => {
    const el = byRef.get(ref)?.deref();
    return el && el.isConnected ? el : null;
  };

  const clean = (s, max = 120) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };
  const q = (s) => JSON.stringify(s);

  // ── what an element is ──────────────────────────────────────────────────
  const ACTION_ROLES = new Set([
    'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'checkbox', 'radio', 'switch', 'combobox', 'textbox', 'searchbox', 'slider',
    'spinbutton', 'treeitem',
  ]);
  const REGION_TAGS = {
    NAV: 'navigation', MAIN: 'main', HEADER: 'header', FOOTER: 'footer', ASIDE: 'aside',
    FORM: 'form', DIALOG: 'dialog', TABLE: 'table',
  };
  const REGION_ROLES = new Set([
    'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'search',
    'dialog', 'alertdialog', 'menu', 'menubar', 'tablist', 'toolbar', 'listbox', 'region',
    'alert', 'status',
  ]);
  const GROUP_TAGS = { LI: 'item', TR: 'row', ARTICLE: 'article' };
  const SKIP = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BR', 'HR', 'WBR',
  ]);
  // An element with none of these inside is read as one run of text.
  const NOT_PLAIN =
    'a[href],button,input,select,textarea,summary,iframe,img[alt],[role],[onclick],' +
    '[tabindex],[contenteditable],h1,h2,h3,h4,h5,h6,p,div,li,tr,ul,ol,dl,table,section,' +
    'article,form,nav,main,header,footer,aside,dialog,details,pre,blockquote';

  function roleOf(el) {
    const role = el.getAttribute('role');
    if (role && ACTION_ROLES.has(role)) return role;
    switch (el.tagName) {
      case 'A': return el.hasAttribute('href') ? 'link' : null;
      case 'BUTTON': case 'SUMMARY': return 'button';
      case 'SELECT': return 'select';
      case 'TEXTAREA': return 'textbox';
      case 'INPUT': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return null;
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
        if (t === 'checkbox' || t === 'radio') return t;
        if (t === 'range') return 'slider';
        if (t === 'file') return 'file-input';
        return 'textbox';
      }
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    return null;
  }

  // Things that take clicks without saying so: onclick, tabindex, or the
  // topmost element of a cursor:pointer region.
  function looksClickable(el, style) {
    if (el.hasAttribute('onclick') || el.hasAttribute('tabindex') && el.tabIndex >= 0) return true;
    if (style.cursor !== 'pointer') return false;
    const p = el.parentElement;
    return !p || getComputedStyle(p).cursor !== 'pointer';
  }

  function regionOf(el) {
    const role = el.getAttribute('role');
    if (role && REGION_ROLES.has(role)) return role;
    if (el.tagName === 'SECTION') return el.hasAttribute('aria-label') ? 'region' : null;
    return REGION_TAGS[el.tagName] || null;
  }

  // A label's own words, without the text of a control nested inside it.
  function labelText(label) {
    let s = '';
    const texts = label.ownerDocument.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    for (let n = texts.nextNode(); n; n = texts.nextNode()) {
      if (!n.parentElement.closest('select,textarea,button')) s += n.nodeValue + ' ';
    }
    return s;
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent || '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.labels?.length) return clean([...el.labels].map(labelText).join(' '));
    const tag = el.tagName;
    if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value || el.type);
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    }
    if (tag === 'IMG') return clean(el.getAttribute('alt') || el.getAttribute('title'));
    const text = clean(el.innerText ?? el.textContent);
    if (text) return text;
    const inner = el.querySelector('img[alt],[aria-label],[title]');
    return clean(
      inner?.getAttribute('alt') || inner?.getAttribute('aria-label') ||
      inner?.getAttribute('title') || el.getAttribute('title') || '',
    );
  }

  function brief(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) s += '.' + el.className.trim().split(/\s+/)[0];
    return s;
  }

  function describe(el, role) {
    let s = `${role} ${q(nameOf(el))} [${refOf(el)}]`;
    if (role === 'link') {
      let href = el.getAttribute('href') || '';
      try {
        const u = new URL(href, el.baseURI);
        href = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
      } catch {}
      if (href) s += ` -> ${clean(href, 90)}`;
    } else if (role === 'select') {
      s += ` value=${q(clean(el.selectedOptions?.[0]?.textContent))}`;
      const opts = [...el.options].slice(0, 12).map((o) => clean(o.textContent, 30));
      s += ` options=${q(opts)}${el.options.length > 12 ? '…' : ''}`;
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const t = el.getAttribute('type');
      if (t && t !== 'text' && role === 'textbox') s += ` type=${t}`;
      if (role === 'checkbox' || role === 'radio') s += el.checked ? ' (checked)' : '';
      // Never a password's characters, nor a card's or a one-time code's (autofill may have put a saved
      // card there), nor anything that is a card number, whatever its field is called.
      else if (el.value) s += ` value=${q(el.type === 'password' || fieldKind(el) || cardLike(el.value) ? '••••' : clean(el.value, 80))}`;
    } else if (role === 'textbox') {
      const v = clean(el.innerText, 80);
      if (v && v !== nameOf(el)) s += ` value=${q(v)}`;
    }
    const checked = el.getAttribute('aria-checked');
    if (checked === 'true') s += ' (checked)';
    if (el.getAttribute('aria-expanded') === 'true') s += ' (expanded)';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) s += ' (current)';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' (disabled)';
    return s;
  }

  // ── snapshot ────────────────────────────────────────────────────────────
  const indent = (lines) => lines.map((l) => '  ' + l);

  function childrenOf(el) {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.tagName === 'SLOT') {
      const assigned = el.assignedNodes();
      if (assigned.length) return assigned;
    }
    return el.childNodes;
  }

  function walkChildren(el, quiet, st) {
    const out = [];
    for (const k of childrenOf(el)) {
      if (st.cut) break;
      walk(k, quiet, st, out);
    }
    return out;
  }

  // quiet: the text of this subtree has already been reported by an ancestor,
  // so only report the things in it that can be acted on.
  function walk(node, quiet, st, out) {
    const push = (line) => {
      st.chars += line.length + 8;
      if (st.chars > st.max) st.cut = true;
      else out.push(line);
    };
    if (node.nodeType === 3) {
      if (quiet) return;
      const t = clean(node.nodeValue, 240);
      if (t) push(`text ${q(t)}`);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.tagName;
    if (SKIP.has(tag) || el === host) return;
    const style = getComputedStyle(el);
    // display:contents has no box of its own, which checkVisibility reads as hidden.
    if (style.display !== 'contents' && !el.checkVisibility({ visibilityProperty: true })) return;

    if (tag === 'svg') {
      const label = el.getAttribute('aria-label') || el.querySelector('title')?.textContent;
      if (label && !quiet) push(`img ${q(clean(label))}`);
      return;
    }
    const role = roleOf(el);
    if (role) return push(describe(el, role));
    // A label's text is already the name of its control.
    if (tag === 'LABEL' && el.control) return out.push(...walkChildren(el, true, st));

    if (/^H[1-6]$/.test(tag)) {
      if (!quiet) push(`heading${tag[1]} ${q(clean(el.innerText, 200))}`);
      out.push(...indent(walkChildren(el, true, st)));
      return;
    }
    if (tag === 'IMG') {
      const alt = clean(el.getAttribute('alt'));
      if (alt && !quiet) push(`img ${q(alt)}`);
      return;
    }
    if (tag === 'IFRAME' || tag === 'FRAME') {
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      const label = q(clean(el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('src'), 80));
      push(`iframe ${label} [${refOf(el)}]${doc?.body ? '' : ' (another site: contents not readable)'}`);
      if (doc?.body) out.push(...indent(walkChildren(doc.body, quiet, st)));
      return;
    }
    const region = regionOf(el);
    if (region) {
      const inner = walkChildren(el, quiet, st);
      if (!inner.length) return;
      const label = el.getAttribute('aria-label');
      push(`${region}${label ? ' ' + q(clean(label, 60)) : ''} [${refOf(el)}]`);
      out.push(...indent(inner));
      return;
    }
    if (looksClickable(el, style)) {
      push(`clickable ${q(nameOf(el))} [${refOf(el)}]`);
      out.push(...indent(walkChildren(el, true, st)));
      return;
    }
    if (GROUP_TAGS[tag]) {
      const inner = walkChildren(el, quiet, st);
      if (inner.length > 1) {
        out.push(GROUP_TAGS[tag]);
        out.push(...indent(inner));
      } else out.push(...inner);
      return;
    }
    if (!quiet && !el.shadowRoot && el.childElementCount && !el.querySelector(NOT_PLAIN)) {
      const t = clean(el.innerText, 400);
      if (t) push(`text ${q(t)}`);
      return;
    }
    out.push(...walkChildren(el, quiet, st));
  }

  function snapshot({ ref, max = 24000 } = {}) {
    const st = { chars: 0, max, cut: false };
    let lines = [];
    if (ref) {
      const el = elOf(ref);
      if (!el) return { error: 'stale' };
      walk(el, false, st, lines);
    } else {
      lines = walkChildren(document.body || document.documentElement, false, st);
    }
    const root = document.scrollingElement || document.documentElement;
    return {
      title: document.title,
      url: location.href,
      viewport: { w: innerWidth, h: innerHeight },
      scroll: { y: Math.round(root.scrollTop), max: Math.max(0, root.scrollHeight - innerHeight) },
      text: lines.join('\n'),
      cut: st.cut,
    };
  }

  // ── finding things on screen ────────────────────────────────────────────
  // Rect in top-window viewport coordinates, through same-origin iframes.
  function rectOf(el) {
    const rs = el.getClientRects();
    const r = rs.length > 1 ? rs[0] : el.getBoundingClientRect();
    let x = r.left, y = r.top;
    for (let w = el.ownerDocument.defaultView; w && w !== window; w = w.parent) {
      const f = w.frameElement;
      if (!f) break;
      const fr = f.getBoundingClientRect();
      x += fr.left + f.clientLeft;
      y += fr.top + f.clientTop;
    }
    return { x, y, w: r.width, h: r.height };
  }

  function deepElementFromPoint(x, y) {
    let doc = document, el = null;
    for (;;) {
      let hit = doc.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (!hit) return el;
      el = hit;
      if (el.tagName !== 'IFRAME') return el;
      let inner = null;
      try { inner = el.contentDocument; } catch {}
      if (!inner) return el;
      const fr = el.getBoundingClientRect();
      x -= fr.left + el.clientLeft;
      y -= fr.top + el.clientTop;
      doc = inner;
    }
  }

  // contains() that crosses shadow roots.
  function holds(outer, inner) {
    for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
    return false;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ── what an action would set off (for guardrails, src/main/guardrails.js) ─
  // Facts only; the main process decides what counts as consequential.
  // Kinds of field that make submitting a form consequential.
  // A card number: 12 to 19 digits (spaces and dashes aside) that pass the Luhn check.
  function cardLike(value) {
    const d = String(value).replace(/[\s-]/g, '');
    if (!/^\d{12,19}$/.test(d)) return false;
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    return sum % 10 === 0;
  }
  function fieldKind(f) {
    const ac = (f.getAttribute('autocomplete') || '').toLowerCase();
    const type = (f.getAttribute('type') || '').toLowerCase();
    const id = `${f.getAttribute('name') || ''} ${f.id || ''}`.toLowerCase();
    if (type === 'password' || /\b(current|new)-password\b/.test(ac)) return 'password';
    if (/\bcc-(number|csc|exp)/.test(ac) || /card.?(number|num|no)\b|cc.?num|\bcvv|\bcvc|\bcsc\b/.test(id)) return 'card';
    if (/\bone-time-code\b/.test(ac)) return 'otp';
    return null;
  }
  // The open shadow roots under a root (a web component's insides), and
  // querySelectorAll that looks inside them too.
  function shadowsIn(root, out = []) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { out.push(el.shadowRoot); shadowsIn(el.shadowRoot, out); }
    }
    return out;
  }
  const deepAll = (root, sel) => [root, ...shadowsIn(root)].flatMap((r) => [...r.querySelectorAll(sel)]);
  function fieldsIn(root) {
    const has = {};
    for (const f of deepAll(root, 'input')) {
      const k = fieldKind(f);
      if (k) has[k] = true;
    }
    return has;
  }
  const TEXT_INPUT = /^(|text|email|password|search|tel|url|number|date|datetime-local|month|week|time)$/;
  // how: 'click' (a click, or Space on a focused control) or 'enter' (Enter in it).
  const pointer = (el) => getComputedStyle(el).cursor === 'pointer';
  function guardOf(el, how = 'click') {
    let t = el.closest('button,a[href],input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[onclick]');
    // Not a button or a link, but it takes clicks: it has an onclick, or it
    // is the top of a cursor:pointer region (a page that is all pointer says nothing).
    let clickable = false;
    if (t) clickable = !roleOf(t) && t.hasAttribute('onclick');
    else {
      t = el;
      if (pointer(el)) {
        let top = el;
        while (top.parentElement && pointer(top.parentElement)) top = top.parentElement;
        if (top.parentElement && top !== top.ownerDocument.body) { t = top; clickable = true; }
      }
    }
    const role = roleOf(t) || t.tagName.toLowerCase();
    const type = (t.getAttribute('type') || '').toLowerCase();
    const form = t.form || t.closest('form');
    let submits = false;
    if (form) {
      if (t.tagName === 'BUTTON') submits = type === '' || type === 'submit';
      else if (t.tagName === 'INPUT') {
        submits = type === 'submit' || type === 'image' || (how === 'enter' && TEXT_INPUT.test(type));
      }
    }
    // Enter in a field of a form (not in a text area) presses the form's first
    // submit button, so that is judged too. One that is disabled counts:
    // typing in the field may enable it.
    let presses = null;
    if (how === 'enter' && form && t.tagName === 'INPUT' && !/^(submit|image|button|reset|file)$/.test(type)) {
      const by = [...t.getRootNode().querySelectorAll('button,input')]
        .find((b) => b.form === form && /^(submit|image)$/.test(b.type));
      if (by) presses = guardOf(by);
    }
    // Enter in any other text box does what the page's script says,
    // which is often what the button next to it does (a chat's Send).
    let beside = null;
    const box = t.tagName === 'TEXTAREA' || t.isContentEditable || (t.tagName === 'INPUT' && TEXT_INPUT.test(type));
    if (how === 'enter' && !presses && box) {
      beside = [];
      const body = t.ownerDocument.body;
      for (let n = t.parentElement, up = 0; n && n !== body && up < 4; n = n === form ? null : n.parentElement, up++) {
        for (const b of n.querySelectorAll('button,[role=button],input[type=submit],input[type=button]')) {
          const name = holds(t, b) ? '' : nameOf(b);
          if (name && !beside.includes(name) && beside.length < 12) beside.push(name);
        }
      }
    }
    // A frame from another site: what is in it under the pointer cannot be
    // read from here, so the press itself is what gets judged (guardrails.js).
    let frame = null;
    if (/^I?FRAME$/.test(el.tagName)) {
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (!doc) { try { frame = new URL(el.src, location.href).hostname; } catch { frame = ''; } frame = frame || 'another site'; }
    }
    return {
      frame,
      role, name: nameOf(t), submits, clickable, form: form ? fieldsIn(form) : {},
      href: t.closest('a[href]')?.href || null,
      near: clean(t.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')?.innerText, 300) || null,
      beside, presses,
    };
  }
  function guardAt({ x, y }) {
    const el = deepElementFromPoint(x, y);
    return el ? guardOf(el) : null;
  }
  // typed: whether it is still the field with that ref.
  function guardFocus({ how, ref }) {
    let a = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    while (a?.tagName === 'IFRAME') {
      let doc = null;
      try { doc = a.contentDocument; } catch {}
      if (!doc) break; // it cannot be read from here: the frame itself is judged (guardOf)
      a = doc.activeElement;
    }
    return a && a !== document.body ? { ...guardOf(a, how), typed: !!ref && a === elOf(ref) } : null;
  }
  const guardPage = () => fieldsIn(document);

  function locate({ ref, scroll = true, how = 'click' }) {
    let el = elOf(ref);
    if (!el) return { error: 'stale' };
    const role = roleOf(el) || el.tagName.toLowerCase();
    const name = nameOf(el);
    const guard = guardOf(el, how);
    const press = guardOf(el); // the click that `type` puts the caret with
    const secret = el.tagName === 'INPUT' && !!fieldKind(el); // what is typed here is never kept (activity.js)
    if (scroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    let r = rectOf(el);
    // Restyled checkboxes and radios hide the real input; aim at its label.
    if (r.w < 1 && r.h < 1 && el.labels?.[0]) {
      el = el.labels[0];
      r = rectOf(el);
    }
    if (r.w < 1 && r.h < 1) return { error: 'hidden', name };
    const x = clamp(r.x + r.w / 2, 1, innerWidth - 2);
    const y = clamp(r.y + r.h / 2, 1, innerHeight - 2);
    const hit = deepElementFromPoint(x, y);
    const covered = hit && !holds(el, hit) && !holds(hit, el) ? brief(hit) : null;
    // A click goes to whatever is at the point, so that is judged as well
    // (guardrails): something laid over the element, or a control inside it.
    const over = hit && hit !== el ? guardOf(hit) : null;
    return { x, y, rect: r, role, name, covered, guard, press, over, secret };
  }

  // ── what a script of Claude's sets off (evaluate, select_option) ────────
  // From the first such script until the page is left, a click, a press of
  // the mouse, a submit or an Enter that a script (not real input) sends to a
  // control that may pay, send or delete is stopped before the page's handlers
  // see it, and kept for the main process to judge. It asks the user, then
  // lets it through (release) or leaves it stopped. Everything else passes
  // untouched. So does what the page does by itself right after real input
  // (a click of the user's or of a tool's) to the control that input went to
  // or to its form or dialog (follows), and after an action the user has
  // just allowed (pass): a Send button whose handler finishes the job by
  // clicking a hidden submit button is the page's doing, not the script's.
  // Real input anywhere else says nothing: a key pressed with nothing in
  // focus must not let a timer's click on Delete through.
  //
  // What cannot be seen from here: a script calling a handler directly
  // (button.onclick()) sends no event. guardrails.js asks before a script
  // that reads like one that does (judgeScript).
  const plain = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const REAL_MS = 1000;
  let watch = null; // { words }
  const caught = []; // { el, type, e, submitter, info }
  let taken = 0;
  let real = null; // { at, el }: real input a moment ago; what the page does about it, where it landed, is its own
  let passUntil = 0; // the user has just allowed an action in this page
  let passing = false;
  const listening = new WeakSet();

  // A superset of what guardrails.js asks about; it decides.
  const matters = (words, info) => words.test(plain(info.name)) ||
    (info.submits && (info.form.card || info.form.password || info.form.otp)) ||
    (info.beside || []).some((n) => words.test(plain(n))) || (!!info.presses && matters(words, info.presses));

  // Whether an event a script sends to el follows from the real input just
  // before: it goes to what that input went to (or to something around it),
  // to something inside the control it went to, or to its form or dialog.
  const CONTROL = 'button,a[href],label,summary,[role=button],[role=link],[role=menuitem],[onclick]';
  const DIALOG = 'dialog,[role=dialog],[role=alertdialog],[aria-modal=true]';
  const formOf = (n) => n.form || n.closest('form');
  function follows(el) {
    if (!real || Date.now() - real.at >= REAL_MS) return false;
    const t = real.el;
    if (holds(el, t)) return true;
    const control = t.closest(CONTROL);
    if (control && holds(control, el)) return true;
    const form = formOf(t), dialog = t.closest(DIALOG);
    return (!!form && form === formOf(el)) || (!!dialog && dialog === el.closest(DIALOG));
  }

  const MODIFIER = /^(Shift|Control|Alt|AltGraph|Meta|CapsLock)$/;
  function onScriptEvent(e) {
    if (passing) return;
    let el = e.composedPath()[0];
    if (el?.nodeType !== 1) el = el?.parentElement;
    if (e.isTrusted && e.type !== 'submit') {
      // A modifier key by itself asks nothing of a page.
      if (el && !(e.type.startsWith('key') && MODIFIER.test(e.key))) real = { at: Date.now(), el };
      return;
    }
    if (!watch || Date.now() < passUntil || e.type === 'keypress') return;
    const key = e.type === 'keydown' || e.type === 'keyup';
    if (key && e.key !== 'Enter') return;
    if (!el || follows(el)) return;
    let info;
    if (e.type === 'submit') {
      const by = e.submitter || el.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
      info = by ? guardOf(by) : { role: 'button', name: '', submits: true, form: fieldsIn(el) };
    } else info = guardOf(el, key ? 'enter' : 'click');
    if (!matters(watch.words, info)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // Kept for the next look, up to a point: a timer that keeps trying is stopped each time all the same.
    if (taken > 50) { caught.splice(0, taken); taken = 0; }
    if (caught.length - taken < 100) caught.push({ el, type: e.type, e, submitter: e.submitter || null, info });
  }

  // This window and the frames of the same site inside it, and the open
  // shadow roots in each: an event a script sends inside one need not leave
  // it (composed: false), so the window never hears of it.
  const WATCHED = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'keypress', 'keyup', 'submit'];
  function listen(win) {
    if (!listening.has(win.document)) {
      listening.add(win.document);
      for (const type of WATCHED) win.addEventListener(type, onScriptEvent, true);
    }
    for (const root of shadowsIn(win.document)) {
      if (listening.has(root)) continue;
      listening.add(root);
      for (const type of WATCHED) root.addEventListener(type, onScriptEvent, true);
    }
    for (const f of deepAll(win.document, 'iframe,frame')) {
      try { if (f.contentDocument) listen(f.contentWindow); } catch {}
    }
  }

  // A script is about to run. What it sends is its own, whatever real input
  // or allowed action came just before.
  function watchScript({ words }) {
    watch = { words: new RegExp(words) };
    real = null;
    passUntil = 0;
    listen(window);
    return true;
  }

  // The watch ends: the tab has changed hands, the user has taken over, or
  // (in the user's own tab) the panel's script is a while past. From here on
  // what the page does is the page's.
  function unwatchScript() {
    watch = null;
    caught.length = 0;
    taken = 0;
    return true;
  }

  // The user has just allowed an action in this page: what the page does
  // about it in the next moments is not stopped.
  function pass({ ms }) {
    passUntil = Date.now() + ms;
    return true;
  }

  // What has been stopped since the last call.
  function caughtByScript() {
    if (watch) listen(window); // shadow roots and frames added since
    const list = [];
    for (; taken < caught.length; taken++) {
      const c = caught[taken];
      list.push({ i: taken, info: c.info, rect: c.el.isConnected ? rectOf(c.el) : null });
    }
    return { list, on: !!watch };
  }

  function release({ i }) {
    const c = caught[i];
    if (!c?.el.isConnected) return false;
    caught[i] = null;
    passing = true;
    try {
      if (c.type === 'click') c.el.click();
      else if (c.type === 'submit') c.el.requestSubmit(c.submitter || undefined);
      else if (c.type === 'keydown') {
        c.el.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true,
        }));
      } else c.el.dispatchEvent(new c.e.constructor(c.type, c.e)); // the same event again
    } finally {
      passing = false;
    }
    return true;
  }

  // The controls on the page that may pay, send or delete (a superset; see
  // matters), for a script that reads like one that clicks or submits.
  function guardControls({ words }) {
    const re = new RegExp(words);
    const list = [];
    const all = deepAll(document,
      'button,a[href],input[type=submit],input[type=button],input[type=image],summary,[role=button],[role=link],[role=menuitem],[onclick]');
    for (const el of all) {
      const info = guardOf(el);
      if (matters(re, info)) list.push(info);
      if (list.length >= 40) break;
    }
    return list;
  }

  // Whether the form a <select> is in holds anything else the user (or
  // Claude) filled in: posting it then sends more than the choice. A select
  // outside any form: not known, so yes.
  function filledBeside({ ref }) {
    const el = elOf(ref);
    if (!el?.form) return true;
    return [...el.form.elements].some((f) => f !== el && !!f.value && (f.tagName === 'TEXTAREA' ||
      (f.tagName === 'INPUT' && TEXT_INPUT.test((f.getAttribute('type') || '').toLowerCase()))));
  }

  // ── Claude's pointer ────────────────────────────────────────────────────
  let host = null, cursor = null, ring = null, tagEl = null;
  let at = null, idleTimer = 0, ringTimer = 0;

  const css = (el, props) => Object.assign(el.style, props);
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function ensureOverlay() {
    if (host?.isConnected) {
      // Re-enter the top layer so a newly opened modal doesn't sit over us.
      try { host.hidePopover(); host.showPopover(); } catch {}
      return;
    }
    host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.popover = 'manual';
    css(host, {
      position: 'fixed', inset: '0', width: '100vw', height: '100vh', maxWidth: 'none',
      maxHeight: 'none', margin: '0', padding: '0', border: '0', background: 'transparent',
      overflow: 'hidden', pointerEvents: 'none', zIndex: '2147483647', color: 'inherit',
    });

    ring = document.createElement('div');
    css(ring, {
      position: 'absolute', left: '0', top: '0', boxSizing: 'border-box',
      border: `2px solid ${MAGENTA}`, borderRadius: '5px',
      boxShadow: '0 0 0 1px rgba(255,255,255,.9), 0 0 0 5px rgba(194,51,143,.18)',
      opacity: '0', pointerEvents: 'none',
    });
    tagEl = document.createElement('div');
    css(tagEl, {
      position: 'absolute', left: '-2px', bottom: '100%', marginBottom: '4px',
      padding: '1px 7px 2px', borderRadius: '4px', background: MAGENTA, color: '#fff',
      font: 'italic 600 12px/1.4 system-ui, sans-serif', whiteSpace: 'nowrap',
      maxWidth: '60vw', overflow: 'hidden', textOverflow: 'ellipsis',
    });
    ring.appendChild(tagEl);

    const NS = 'http://www.w3.org/2000/svg';
    cursor = document.createElementNS(NS, 'svg');
    cursor.setAttribute('width', '26');
    cursor.setAttribute('height', '30');
    cursor.setAttribute('viewBox', '0 0 26 30');
    css(cursor, {
      position: 'absolute', left: '0', top: '0', opacity: '0', pointerEvents: 'none',
      filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.35))', willChange: 'transform',
    });
    const arrow = document.createElementNS(NS, 'path');
    arrow.setAttribute('d', 'M2 2 L2 23 L8 17.5 L12 27 L16 25.3 L12 16 L20 16 Z');
    arrow.setAttribute('fill', MAGENTA);
    arrow.setAttribute('stroke', '#fff');
    arrow.setAttribute('stroke-width', '1.8');
    arrow.setAttribute('stroke-linejoin', 'round');
    cursor.appendChild(arrow);

    host.append(ring, cursor);
    document.documentElement.appendChild(host);
    try { host.showPopover(); } catch {}
  }

  function showRing(r, label, sticky) {
    css(ring, {
      transform: `translate(${Math.round(r.x - 3)}px,${Math.round(r.y - 3)}px)`,
      width: Math.round(r.w + 6) + 'px', height: Math.round(r.h + 6) + 'px', opacity: '1',
      transition: 'none',
    });
    tagEl.textContent = label || '';
    tagEl.style.display = label ? '' : 'none';
    // Keep the label on screen when the element touches the top edge.
    css(tagEl, r.y < 26
      ? { bottom: 'auto', top: '100%', marginTop: '4px', marginBottom: '0' }
      : { bottom: '100%', top: 'auto', marginBottom: '4px', marginTop: '0' });
    clearTimeout(ringTimer);
    if (!sticky) {
      ringTimer = setTimeout(() => css(ring, { transition: 'opacity .4s', opacity: '0' }), 1100);
    }
  }

  // Glide the pointer to a point, optionally outlining what it is aimed at.
  // Resolves when the pointer has arrived.
  function pointAt({ x, y, rect, label, from, press }) {
    ensureOverlay();
    const start = at || from || { x: innerWidth / 2, y: innerHeight / 2 };
    const dist = Math.hypot(x - start.x, y - start.y);
    const ms = still() ? 0 : Math.min(420, 120 + dist * 0.4);
    at = { x, y };
    cursor.style.opacity = '1';
    const end = `translate(${x - 2}px,${y - 2}px)`;
    const glide = cursor.animate(
      [{ transform: `translate(${start.x - 2}px,${start.y - 2}px)` }, { transform: end }],
      { duration: ms, easing: 'cubic-bezier(.3,.7,.2,1)' },
    );
    cursor.style.transform = end;
    if (rect) showRing(rect, label);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => css(cursor, { transition: 'opacity .5s', opacity: '0' }), 4000);
    cursor.style.transition = 'none';
    // A page that isn't being painted never finishes animations; don't wait on it.
    const arrived = Promise.race([glide.finished, new Promise((r) => setTimeout(r, ms + 60))]);
    return arrived.then(() => {
      if (press && !still()) {
        cursor.animate(
          [{ scale: '1' }, { scale: '.82' }, { scale: '1' }],
          { duration: 180, easing: 'ease-out' },
        );
      }
      return at;
    }, () => at);
  }

  function overlay({ show }) {
    if (host) host.style.visibility = show ? '' : 'hidden';
    return true;
  }

  // ── the user pointing at something ──────────────────────────────────────
  function selectorOf(el) {
    const doc = el.ownerDocument;
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== doc.documentElement; n = n.parentElement) {
      if (n.id && doc.querySelectorAll('#' + CSS.escape(n.id)).length === 1) {
        parts.unshift('#' + CSS.escape(n.id));
        break;
      }
      let s = n.tagName.toLowerCase();
      const p = n.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === n.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(s);
    }
    return parts.join(' > ');
  }

  function picked(el) {
    const html = el.outerHTML || '';
    return {
      ref: refOf(el),
      selector: selectorOf(el),
      tag: el.tagName.toLowerCase(),
      name: nameOf(el),
      text: clean(el.innerText ?? el.textContent, 600),
      html: html.length > 1500 ? html.slice(0, 1500) + '…' : html,
      rect: rectOf(el),
    };
  }

  let endPick = null;

  // Turns the next click into "this one". Resolves with the element's
  // description, or null if the user pressed Escape or the pick was cancelled.
  // The overlay takes the mouse while this is on, so the page never sees the click.
  function pick() {
    cancelPick();
    ensureOverlay();
    return new Promise((resolve) => {
      css(host, { pointerEvents: 'auto', cursor: 'crosshair' });
      const under = (e) => {
        host.style.pointerEvents = 'none';
        const el = deepElementFromPoint(e.clientX, e.clientY);
        host.style.pointerEvents = 'auto';
        return el;
      };
      const move = (e) => {
        const el = under(e);
        if (el) showRing(rectOf(el), brief(el), true);
      };
      const finish = (value) => {
        host.removeEventListener('mousemove', move);
        host.removeEventListener('click', click);
        window.removeEventListener('keydown', key, true);
        css(host, { pointerEvents: 'none', cursor: '' });
        ring.style.opacity = '0';
        endPick = null;
        resolve(value);
      };
      const click = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = under(e);
        finish(el ? picked(el) : null);
      };
      const key = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      };
      host.addEventListener('mousemove', move);
      host.addEventListener('click', click);
      window.addEventListener('keydown', key, true);
      endPick = finish;
    });
  }

  function cancelPick() {
    endPick?.(null);
    return true;
  }

  function pickAt({ x, y }) {
    const el = deepElementFromPoint(x, y);
    return el ? picked(el) : null;
  }

  // ── small actions that are steadier in script than as input events ──────
  function focus({ ref, selectAll }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    let inside = false;
    for (let a = el.ownerDocument.activeElement; a; a = a.shadowRoot?.activeElement) {
      if (holds(el, a)) inside = true;
    }
    if (!inside) el.focus();
    if (selectAll) {
      if (typeof el.select === 'function') el.select();
      else {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        const sel = el.ownerDocument.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    return { ok: true };
  }

  function choose({ ref, value }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    if (el.tagName !== 'SELECT') return { error: 'not-select' };
    const want = value.trim().toLowerCase();
    const opt = [...el.options].find((o) => o.value === value) ||
      [...el.options].find((o) => o.textContent.trim().toLowerCase() === want);
    if (!opt) return { error: 'no-option', options: [...el.options].map((o) => clean(o.textContent, 40)) };
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, chosen: clean(opt.textContent, 60) };
  }

  function scroll({ ref, direction, amount }) {
    let box = document.scrollingElement || document.documentElement;
    if (ref) {
      const el = elOf(ref);
      if (!el) return { error: 'stale' };
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const oy = getComputedStyle(n).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) {
          box = n;
          break;
        }
      }
    }
    const page = box === document.scrollingElement ? innerHeight : box.clientHeight;
    const step = amount || Math.round(page * 0.85);
    const top = { up: box.scrollTop - step, down: box.scrollTop + step, top: 0, bottom: box.scrollHeight }[direction];
    box.scrollTo({ top, behavior: 'instant' });
    return { y: Math.round(box.scrollTop), max: Math.max(0, box.scrollHeight - page) };
  }

  // Resolves once the DOM has gone `quiet` ms without changing, or after `max` ms.
  // This is how Claude waits for a page to finish reacting before reading it.
  function calm({ quiet = 250, max = 1500 } = {}) {
    return new Promise((resolve) => {
      let timer = 0;
      const done = () => {
        watcher.disconnect();
        clearTimeout(timer);
        clearTimeout(limit);
        resolve(true);
      };
      const watcher = new MutationObserver((changes) => {
        if (host && changes.every((c) => host.contains(c.target))) return; // our own pointer
        clearTimeout(timer);
        timer = setTimeout(done, quiet);
      });
      watcher.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true,
      });
      timer = setTimeout(done, quiet);
      const limit = setTimeout(done, max);
    });
  }

  function hasText({ text }) {
    return (document.body?.innerText || '').includes(text);
  }

  globalThis.__loui = {
    snapshot, locate, pointAt, overlay, pick, cancelPick, pickAt, focus, choose, scroll, calm,
    hasText, guardAt, guardFocus, guardPage, guardControls, filledBeside, watchScript, unwatchScript, pass, caughtByScript, release,
  };
})();
