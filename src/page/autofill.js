// Autofill (addresses, cards, and what was typed into forms before), inside
// one of the user's own pages (never a Claude session's). Runs in an isolated
// world of its own (src/main/autofill.js): it shares the DOM with the page but
// not its JavaScript, so the page can neither see nor call it. Only the top
// frame gets it.
//
// Three jobs:
// - Asking for suggestions. When the user clicks into, or types in, a field
//   it says what kind of field it is, what is in it and where it is on
//   screen. The main process decides what to suggest, and draws the list in
//   a view of its own, over the page, where no page can reach it.
// - The keyboard, while that list is open: ↓ and ↑ move through it, Enter
//   picks, Esc closes. Only keys from the keyboard count (isTrusted), and the
//   main process checks again that they were the user's own.
// - Noticing a form being sent, to offer to save an address or a card, and
//   to remember what was typed into ordinary text fields.
// Filling happens only when the main process says the user picked a row.
//
// Reports go to the main process through a function that exists only in this
// world (src/main/tab-preload.js): no page, console or tool sees them.
//
// Evaluated more than once (each call carries the file), so it defines itself once.
(() => {
  if (globalThis.__louiAf) return;

  const MAX = 200; // longer than anything worth suggesting again
  const TEXT = ['text', 'email', 'tel', 'search', 'number', 'url', ''];
  let installed = false;
  let field = null; // the field the list is for
  let open = 0; // rows in the list, while it is open
  let chosen = -1;
  let filling = false; // the fill's own focus moves ask for nothing
  let asked = null; // where the field was when the list was asked for
  // What the user typed into a field themselves, under the name it had then:
  // only that goes into form history, and only if both are still so when the
  // form is sent (a page cannot rename the field or change what is in it).
  const typed = new WeakMap();
  const autofilled = new WeakMap(); // field -> the value Loui filled in
  // Typing is what a key, a paste or a drop in the field does: each one lets
  // one input event through, and a key puts in one character at most. Script
  // typing (execCommand) makes input events the browser marks as trusted, but
  // with no key, paste or drop of its own. Text from an input method
  // (isComposing) comes from the system, never from execCommand.
  let struck = null; // { el, type, at }
  const strike = (e) => { if (e.isTrusted) struck = { el: targetOf(e), type: e.type, at: performance.now() }; };
  function byUser(e, el) {
    if (e.isComposing) return true;
    const s = struck;
    // (The strike is used up by the next input, whenever it comes: a busy page may take a while.)
    if (!s || s.el !== el || performance.now() - s.at > 5000) return false;
    struck = null; // one input per key, paste or drop
    if (s.type === 'keydown' && e.inputType === 'insertText' && (e.data || '').length > 1) return false;
    return true;
  }

  const isInput = (el) => el instanceof HTMLInputElement;
  const isSelect = (el) => el instanceof HTMLSelectElement;
  const textLike = (el) => isInput(el) && TEXT.includes(el.type);
  const visible = (el) => {
    if (!el?.isConnected || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  };
  const usable = (el) => visible(el) && !el.disabled && !el.readOnly;
  // Visible as a person would say it, for what a fill may go into: not only
  // drawn, but within the page, not clipped away by a box around it, not
  // (nearly) transparent, and not under something else. A page cannot hide
  // a field and have a saved address or card poured into it.
  // filters: whether a filter on the way up counts (not for the field picked
  // from, which is filled even in a form drawn with a shadow).
  function seen(el, { filters = true } = {}) {
    if (!usable(el)) return false;
    const r = el.getBoundingClientRect();
    const doc = document.documentElement;
    const page = { width: Math.max(doc.scrollWidth, innerWidth), height: Math.max(doc.scrollHeight, innerHeight) };
    if (r.bottom + scrollY <= 0 || r.right + scrollX <= 0 || r.left + scrollX >= page.width || r.top + scrollY >= page.height) return false;
    const inView = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    // Its text must show: drawn in a colour that can be seen, at a size that
    // can be read, where the field is.
    const own = getComputedStyle(el);
    if (alphaOf(own.color) < 0.1 || alphaOf(own.webkitTextFillColor || own.color) < 0.1) return false;
    if (parseFloat(own.fontSize) < 6 || Math.abs(parseFloat(own.textIndent) || 0) > r.width) return false;
    let opacity = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || n.getRootNode()?.host) {
      const style = getComputedStyle(n);
      opacity *= Number(style.opacity) * (filters ? filterOpacity(style.filter) : 1);
      if (opacity < 0.1) return false;
      // Drawn through a mask or clipped to a shape, which can make it invisible however opaque it is.
      if ((style.maskImage && style.maskImage !== 'none') || (style.clipPath && style.clipPath !== 'none' && n !== el)) return false;
      // Fixed in place off the screen: never scrolled into sight.
      if (style.position === 'fixed' && !inView) return false;
      if (n !== el && n !== document.body && n !== document.documentElement && style.overflow !== 'visible') {
        const box = n.getBoundingClientRect();
        // A box too small to read anything in, scrolling or not.
        if (box.width < 20 || box.height < 12) return false;
        const outside = r.right <= box.left || r.left >= box.right || r.bottom <= box.top || r.top >= box.bottom;
        // One that cuts off what is outside it: a field out there is never seen.
        if (/hidden|clip/.test(style.overflow) && outside) return false;
        // One that scrolls: a field out of sight in it must at least be where scrolling it can bring it
        // (as a field below the fold of the page is).
        if (outside) {
          const top = r.top - box.top + n.scrollTop, left = r.left - box.left + n.scrollLeft;
          if (top < 0 || left < 0 || top >= n.scrollHeight || left >= n.scrollWidth) return false;
        }
      }
    }
    // In sight: the point at its middle must be the field (or inside it).
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y);
      // (Its own label lying over it, as floating labels do, if one can see through it.)
      if (hit !== el && !el.contains(hit) && !(hit?.control === el && seeThrough(hit))) return false;
    }
    return true;
  }
  // A label one can see the field through: no background of its own.
  const seeThrough = (label) => {
    const style = getComputedStyle(label);
    return alphaOf(style.backgroundColor) < 0.1 && style.backgroundImage === 'none';
  };
  // How much of a colour shows (0 to 1), whatever syntax it is written in:
  // painted on a pixel and read back.
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function alphaOf(color) {
    if (!color || color === 'transparent') return 0;
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = '#000';
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
    return pixel.getImageData(0, 0, 1, 1).data[3] / 255;
  }
  // How much a CSS filter leaves visible: opacity() and brightness() dim, and
  // contrast(0) leaves a flat grey; others (blur, drop-shadow…) are left be.
  function filterOpacity(filter) {
    if (!filter || filter === 'none') return 1;
    if (filter.includes('url(')) return 0; // an SVG filter can do anything, invisibility included
    let left = 1;
    for (const [, fn, arg, pct] of filter.matchAll(/(opacity|brightness|contrast)\(\s*([\d.]+)(%?)\s*\)/g)) {
      const v = Number(arg) / (pct ? 100 : 1);
      if (fn === 'contrast') { if (v < 0.1) return 0; } else left *= v;
    }
    return left;
  }
  // On screen now: what a card's details may go into.
  const inSight = (el, how) => {
    if (!seen(el, how)) return false;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const targetOf = (e) => e.composedPath()[0];
  // The focused element, inside web components too.
  function focused() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }
  const scopeOf = (el) => el.form || el.closest?.('form') || el.getRootNode();
  const fieldsIn = (scope) => [...scope.querySelectorAll('input, select, textarea')];

  // ── what a field is for ─────────────────────────────────────────────────
  // By its autocomplete attribute first, as sites mark them; then by what it
  // is called (name, id, placeholder, label). The kinds are the attribute's
  // own words.
  const KNOWN = new Set([
    'name', 'given-name', 'family-name', 'organization', 'email', 'tel',
    'street-address', 'address-line1', 'address-line2', 'address-level2', 'address-level1',
    'postal-code', 'country', 'country-name',
    'cc-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc',
  ]);
  // In order: the first that matches wins, so the narrow ones come first.
  const GUESS = [
    ['cc-csc', /cvc|cvv|csc|security.?code|card.?code|\bcvn\b/],
    ['cc-number', /card.?(num|no\b|#)|cc.?num|cardnumber|ccnum|credit.?card(?!.?name)|\bpan\b/],
    ['cc-name', /name.?on.?card|card.?holder|cardholder|cc.?name|nameoncard|card.?name/],
    ['cc-exp-month', /(exp|card|cc).*month|\bmm\b(?!.?yy)/],
    ['cc-exp-year', /(exp|card|cc).*year|\byy(yy)?\b/],
    ['cc-exp', /expir|exp.?date|mm.?\/?.?yy|\bexp\b/],
    ['email', /e.?mail/],
    ['tel', /phone|mobile|\btel\b|telephone|\bcell\b/],
    ['given-name', /first.?name|given.?name|\bfname\b|forename/],
    ['family-name', /last.?name|family.?name|surname|\blname\b/],
    ['organization', /company|organi[sz]ation|business.?name|\borg\b/],
    ['address-line2', /address.?(line)?.?2|addr2|\bapt\b|apartment|suite|\bunit\b/],
    ['address-line1', /address.?(line)?.?1|addr1|street|^address$|\baddress\b|\baddr\b/],
    ['address-level2', /\bcity\b|town|locality|suburb/],
    ['address-level1', /\bstate\b|province|region|county|prefecture/],
    ['postal-code', /\bzip|postal|post.?code|postcode/],
    ['country', /country/],
    ['name', /^name$|full.?name|your.?name|^(?!.*user).*\bname\b/],
  ];
  function labelOf(el) {
    const parts = [];
    for (const l of el.labels || []) parts.push(l.textContent);
    parts.push(el.getAttribute('aria-label') || '');
    return parts.join(' ');
  }
  function kindOf(el) {
    if (!(isInput(el) && (textLike(el) || el.type === 'month')) && !isSelect(el) && !(el instanceof HTMLTextAreaElement)) return null;
    const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    const marked = tokens.find((t) => KNOWN.has(t));
    if (marked) return marked === 'country-name' ? 'country' : marked;
    // (autocomplete="off" only stops form history: sites say it to stop the
    // browser's own, and a field called what an address field is called is still that.)
    if (tokens.some((t) => ['username', 'current-password', 'new-password', 'one-time-code'].includes(t))) return null;
    const words = `${el.name} ${el.id} ${el.getAttribute('placeholder') || ''} ${labelOf(el)}`
      .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_\-[\]]/g, ' ');
    if (/user.?name|login|password|search|coupon|promo|captcha/.test(words)) return null;
    if (el.type === 'email') return 'email';
    if (el.type === 'tel') return 'tel';
    for (const [kind, re] of GUESS) if (re.test(words)) return kind;
    return null;
  }
  const isCard = (kind) => !!kind && kind.startsWith('cc-');
  // The name form history keeps a field's entries under.
  const keyOf = (el) => (el.name || el.id || '').toLowerCase().slice(0, 100);
  // Form history: ordinary text fields only. Never one a site asks browsers
  // not to remember, nor one that holds a secret: a password (also one shown
  // as text by "show password"), a code, a card's details.
  const SECRET = /pass|pwd|\bpin\b|otp|one.?time|verif|\bcode\b|captcha|cvv|cvc|\bssn\b|social.?sec|secret|token|security/;
  const historyOk = (el) => textLike(el) && el.type !== 'number' && !!keyOf(el) && !isCard(kindOf(el)) &&
    !/\b(off|current-password|new-password|one-time-code)\b/i.test(el.getAttribute('autocomplete') || '') &&
    !SECRET.test(`${el.name} ${el.id} ${el.getAttribute('placeholder') || ''} ${labelOf(el)}`.toLowerCase()) &&
    (getComputedStyle(el).webkitTextSecurity || 'none') === 'none';

  function send(kind, data = {}) {
    globalThis.__louiAutofill?.(JSON.stringify({ kind, ...data }));
  }

  // ── asking, and the keyboard ────────────────────────────────────────────
  function ask(el) {
    if (filling) return;
    const kind = kindOf(el);
    if (!kind && !historyOk(el)) return close();
    if (kind === 'cc-csc') return close(); // never kept, so nothing to suggest
    field = el;
    chosen = -1;
    const r = el.getBoundingClientRect();
    asked = { x: r.left, y: r.top };
    send('ask', {
      field: kind, key: keyOf(el), history: historyOk(el),
      value: isSelect(el) ? '' : String(el.value || '').slice(0, MAX),
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      view: { width: innerWidth, height: innerHeight },
      secure: isSecureContext,
    });
  }
  // The field is kept: a click on the list takes the focus from it before
  // the main process asks for the fill.
  function close() {
    if (open) send('close');
    open = 0;
    chosen = -1;
  }

  function onKey(e) {
    if (!e.isTrusted) return;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    // ↓ in a field asks for the list (again, after Esc), as in Chrome.
    if (!open && e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey) {
      const el = targetOf(e);
      if (el === focused() && (kindOf(el) || historyOk(el)) && !isSelect(el)) { stop(); ask(el); }
      return;
    }
    if (!open || targetOf(e) !== field) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      stop();
      chosen = e.key === 'ArrowDown' ? (chosen + 1) % open : (chosen <= 0 ? open - 1 : chosen - 1);
      send('chosen', { chosen });
    } else if ((e.key === 'Enter' || e.key === 'Tab') && chosen >= 0) {
      stop();
      send('pick', { chosen });
    } else if (e.key === 'Escape') {
      stop();
      close();
    } else if (e.key === 'Delete' && e.shiftKey && chosen >= 0) {
      stop();
      send('forget', { chosen });
    }
  }

  // ── noticing a form being sent ──────────────────────────────────────────
  // What is filled in, in a form (or on the page): the fields of known kinds,
  // and what the user typed into ordinary text fields.
  // Only what is the user's goes into an offer or form history: what they
  // typed or chose themselves, or what Loui filled in for them, and only if
  // it is still that. A page cannot have its own address offered for saving.
  const shownValue = (el) => (isSelect(el) ? (el.selectedOptions[0]?.text || '') : String(el.value || '')).trim();
  const theirs = (el, value) => typed.get(el)?.value === value || autofilled.get(el) === value;
  function collect(scope) {
    const fields = [], history = [], els = [];
    for (const el of fieldsIn(scope)) {
      if (!visible(el) || el.disabled) continue;
      const value = shownValue(el);
      if (!value || value.length > MAX || !theirs(el, value)) continue;
      const kind = kindOf(el);
      if (kind && kind !== 'cc-csc') fields.push({ kind, value: isSelect(el) && kind.startsWith('cc-exp') ? el.value : value });
      const t = typed.get(el);
      if (historyOk(el) && t && t.key === keyOf(el) && t.value === value) history.push({ key: t.key, value });
      els.push(el);
    }
    return fields.length || history.length ? { fields, history, els } : null;
  }

  let lastSent = '';
  let watching = 0;
  function sent(scope) {
    clearInterval(watching);
    const found = collect(scope);
    if (!found) return;
    const { fields, history } = found;
    const text = JSON.stringify({ fields, history });
    if (text === lastSent) return; // a click and the submit it causes are one sending
    lastSent = text;
    setTimeout(() => { if (lastSent === text) lastSent = ''; }, 3000);
    send('sent', { fields, history, secure: isSecureContext });
  }

  // A click on a button that is not a submit button (a checkout's "Place
  // order" that sends by script): what is filled in counts as sent only if
  // the fields then go away, or the page moves on (main process), within a
  // few seconds, as Chrome does it.
  // The part of the page a button belongs to: the nearest box around it that
  // holds fields (never the whole page).
  function partOf(button) {
    for (let n = button.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (n.querySelector('input, select, textarea')) return n;
    }
    return null;
  }
  const BACKS = /^(×|✕|x)$|\b(cancel|close|dismiss|back|previous|remove|delete|discard|clear|reset|collapse|hide|less|edit|change)\b/i;
  function maybe(scope) {
    const found = collect(scope);
    if (!found) return;
    send('maybe', { fields: found.fields, history: found.history, secure: isSecureContext });
    clearInterval(watching);
    let n = 0;
    watching = setInterval(() => {
      if (found.els.every((el) => !visible(el))) { clearInterval(watching); send('gone'); } else if (++n >= 20) clearInterval(watching);
    }, 250);
  }

  function install() {
    if (installed) return true;
    installed = true;
    // The list opens on a click in a field, on typing in it, or on ↓ (onKey):
    // not on moving into a field with Tab, nor on a page focusing one.
    document.addEventListener('click', (e) => {
      const el = targetOf(e);
      if (!e.isTrusted) return;
      if (el === focused() && !open && !isSelect(el)) ask(el); // a drop-down has a list of its own
      // A submit button: what it sends may go by script rather than by a submit event.
      const button = el?.closest?.('button, input[type=submit], input[type=image], input[type=button], [role=button]');
      const submits = button instanceof HTMLButtonElement ? button.type === 'submit' : !!button?.matches('input[type=submit], input[type=image]');
      const form = button && (button.form || button.closest('form'));
      if (submits && form) sent(form);
      // Any other button, but one that closes or takes back (Cancel, ×, Back…),
      // in a form or a part of the page of its own: see maybe().
      else if (button && BACKS.test(`${button.textContent} ${button.getAttribute('aria-label') || ''} ${button.title || ''}`.trim())) {
        clearInterval(watching);
        send('cancel');
      } else if (button) {
        const part = form || partOf(button);
        if (part) maybe(part);
      }
    }, true);
    // A drop-down the user chose from themselves.
    document.addEventListener('change', (e) => {
      const el = targetOf(e);
      if (e.isTrusted && isSelect(el)) typed.set(el, { key: keyOf(el), value: shownValue(el) });
    }, true);
    document.addEventListener('input', (e) => {
      const el = targetOf(e);
      if (!e.isTrusted || !(isInput(el) || el instanceof HTMLTextAreaElement)) return;
      if (byUser(e, el)) typed.set(el, { key: keyOf(el), value: String(el.value || '').trim() });
      else typed.delete(el); // what is in it now is not what the user typed
      if (el === focused()) ask(el);
    }, true);
    for (const type of ['keydown', 'paste', 'drop']) document.addEventListener(type, strike, true);
    document.addEventListener('focusout', (e) => { if (targetOf(e) === field) close(); }, true);
    document.addEventListener('keydown', (e) => {
      onKey(e);
      const el = targetOf(e);
      if (e.isTrusted && !e.defaultPrevented && e.key === 'Enter' && isInput(el)) sent(scopeOf(el));
    }, true);
    document.addEventListener('submit', (e) => { if (e.target instanceof HTMLFormElement) sent(e.target); }, true);
    // Scrolling closes the list only if it moved the field (a carousel elsewhere does not).
    addEventListener('scroll', () => {
      if (!open || !field) return;
      const r = field.getBoundingClientRect();
      if (!asked || Math.abs(r.left - asked.x) > 1 || Math.abs(r.top - asked.y) > 1) close();
    }, true);
    addEventListener('resize', () => { if (open) close(); });
    addEventListener('pagehide', () => close());
    return true;
  }

  // The main process showed the list (n rows), or took it away (0).
  function opened(n) {
    open = n;
    chosen = Math.min(chosen, n - 1);
    return true;
  }

  // ── filling ─────────────────────────────────────────────────────────────
  function set(el, value) {
    if (isSelect(el)) {
      if (!pick(el, value)) return false;
    } else {
      el.focus();
      el.value = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  // A drop-down: the option whose value or text is the value, or (for a
  // state or a country) starts with it, or (for a month or year) is the same number.
  function pick(el, value) {
    const want = String(value).trim().toLowerCase();
    if (!want) return false;
    const opts = [...el.options];
    const norm = (s) => String(s).trim().toLowerCase();
    const num = (s) => (/^\d+$/.test(norm(s)) ? Number(norm(s)) : NaN);
    const found = opts.find((o) => norm(o.value) === want || norm(o.text) === want) ||
      (/^\d+$/.test(want) && opts.find((o) => num(o.value) === Number(want) || num(o.text) === Number(want) ||
        (want.length === 4 && (num(o.value) === Number(want) % 100 || num(o.text) === Number(want) % 100)))) ||
      (want.length >= 3 && opts.find((o) => norm(o.text).startsWith(want)));
    if (!found) return false;
    el.value = found.value;
    return true;
  }

  // values: a value per kind of field. Fills the field the list was for and
  // the fields of those kinds in its form that are empty; on a page with no
  // form, the fields around it on the page. Nothing hidden, disabled or
  // read-only, and nothing in another frame. card: a card's values only go in
  // on a secure page, and never into a field a card does not belong in.
  // A fill is two steps. plan() picks the fields and says where on screen
  // each one is; the main process then asks Chromium what is at those
  // points, with pointer-events and without (a cover that lets clicks
  // through is invisible to elementFromPoint, and so to seen()); fill()
  // fills the planned fields but the ones found covered.
  //
  // kind, key: what the field picked from was when the list was asked for. A
  // page gets the field's blur before the fill arrives: if by then the field
  // is gone, or is another kind of field, or is out of sight, nothing is filled.
  let planned = null; // { request, els } (els[0]: the field picked from)
  function plan(request) {
    planned = null;
    const { origin, card, kind, key } = request;
    const text = request.text ? '' : null; // a form entry (its words come with fill())
    if (location.origin !== origin || window !== window.top) return { ok: false };
    const at = field?.isConnected ? field : null;
    if (!at || !(card ? inSight(at, { filters: false }) : seen(at, { filters: false }))) return { ok: false };
    if (text != null ? !(historyOk(at) && keyOf(at) === key) : kindOf(at) !== kind) return { ok: false };
    if (card && !isSecureContext) return { ok: false };
    const els = [at];
    if (text == null) {
      // An address goes no further than a screenful from the field picked from.
      const near = (el) => Math.abs(el.getBoundingClientRect().top - at.getBoundingClientRect().top) <= innerHeight;
      for (const el of fieldsIn(scopeOf(at))) {
        const k = kindOf(el);
        if (el === at || !k || isCard(k) !== !!card || !(card ? inSight(el) : seen(el) && near(el))) continue;
        // Only empty fields, besides the one picked from; a drop-down only while it is still on its first choice.
        if (isSelect(el) ? el.selectedIndex > 0 && el.value : el.value) continue;
        els.push(el);
      }
    }
    planned = { request, els, kinds: els.map((el) => kindOf(el)), key: keyOf(at) };
    // Two points of each field in sight: its middle, and where its text starts,
    // in the page's terms (scrolled), as Chromium's hit test takes them.
    const points = [];
    els.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const y = Math.floor(r.top + r.height / 2);
      for (const x of [Math.floor(r.left + r.width / 2), Math.floor(r.left + Math.min(8, r.width / 4))]) {
        if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) points.push({ i, x: x + Math.round(scrollX), y: y + Math.round(scrollY) });
      }
    });
    return { ok: true, points, count: els.length };
  }
  // skip: the planned fields not to fill (found covered, or not checked).
  // labelled: those whose only cover was their own label (to see through, or skip).
  // values, text: what goes in, sent only now, once the fields are checked.
  function fill({ skip = [], labelled = [], values = {}, text = null } = {}) {
    const p = planned;
    planned = null;
    const at = p?.els[0];
    if (!at || skip.includes(0) || !at.isConnected || (text != null) !== (p.request.text != null)) return { filled: 0 };
    const { card } = p.request;
    // The page has had its turn since plan(): every field is looked at again,
    // and must still be the kind it was (the field picked from too).
    const still = (el, i) => kindOf(el) === p.kinds[i];
    if (!still(at, 0) || !(card ? inSight(at, { filters: false }) : seen(at, { filters: false }))) return { filled: 0 };
    if (text != null && !(historyOk(at) && keyOf(at) === p.key)) return { filled: 0 };
    filling = true;
    try {
      if (text != null) {
        if (!set(at, text)) return { filled: 0, left: 0 };
        autofilled.set(at, shownValue(at));
        return { filled: 1, left: 0 };
      }
      let filled = 0;
      let left = 0;
      p.els.forEach((el, i) => {
        const hidden = i > 0 && labelled.includes(i) && [...(el.labels || [])].some((l) => !seeThrough(l));
        if (skip.includes(i) || hidden || !still(el, i) || (i > 0 && !(card ? inSight(el) : seen(el)))) { left++; return; }
        const value = valueFor(p.kinds[i], values, el);
        if (value && set(el, value)) { filled++; autofilled.set(el, shownValue(el)); }
      });
      return { filled, left };
    } finally {
      if (at.isConnected) at.focus();
      filling = false;
    }
  }
  function valueFor(kind, v, el) {
    const lines = String(v.street || '').split('\n');
    switch (kind) {
      case 'street-address': return el instanceof HTMLTextAreaElement ? v.street : lines.join(', ');
      case 'address-line1': return lines[0];
      case 'address-line2': return lines.slice(1).join(', ');
      case 'given-name': return String(v.name || '').trim().split(/\s+/).slice(0, -1).join(' ') || v.name;
      case 'family-name': { const p = String(v.name || '').trim().split(/\s+/); return p.length > 1 ? p[p.length - 1] : ''; }
      case 'cc-exp': {
        if (!v.month || !v.year) return '';
        const mm = String(v.month).padStart(2, '0');
        if (el.type === 'month') return `${v.year}-${mm}`;
        const long = /yyyy/i.test(el.getAttribute('placeholder') || '') || el.maxLength === 7;
        return `${mm}/${long ? v.year : String(v.year).slice(-2)}`;
      }
      case 'cc-exp-month': return isSelect(el) ? String(Number(v.month)) : String(v.month || '').padStart(2, '0');
      case 'cc-exp-year':
        return isSelect(el) ? String(v.year) : (el.maxLength === 2 ? String(v.year).slice(-2) : String(v.year || ''));
      case 'cc-number': return v.number;
      case 'cc-name': return v.name;
      case 'name': return v.name;
      case 'organization': return v.organization;
      case 'email': return v.email;
      case 'tel': return v.tel;
      case 'address-level2': return v.city;
      case 'address-level1': return v.state;
      case 'postal-code': return v.postal;
      case 'country': return v.country;
    }
    return '';
  }

  globalThis.__louiAf = { install, opened, plan, fill, close };
})();
