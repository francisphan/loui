// Autofill in the window chrome: the offer to save an address or a card (a
// strip above the page, which no page can draw in or cover), and the
// Addresses and cards panel. The store is in the main process
// (src/main/autofill.js); a card's number never comes here, only its last
// four digits. Loaded after passwords.js; uses $, el, setIcon, ICON and
// sidePanel from ui.js. Everything from the store is set as text.
(() => {
  const ask = (request) => loui.send('autofill', request);

  // ── the offer ───────────────────────────────────────────────────────────
  let offerId = null;
  const buttons = [$('af-offer-save'), $('af-offer-later')];
  function drawOffer(o) {
    $('af-offer').hidden = !o;
    if (!o) { offerId = null; return; }
    if (o.id === offerId) return;
    offerId = o.id;
    // A note (a partial fill): its words and OK.
    $('af-offer-save').hidden = o.kind === 'note';
    $('af-offer-later').textContent = o.kind === 'note' ? 'OK' : 'Not now';
    if (o.kind === 'note') {
      $('af-offer-text').replaceChildren(o.title);
      return;
    }
    const what = o.kind === 'card' ? 'card' : 'address';
    $('af-offer-text').replaceChildren(`${o.update ? 'Update' : 'Save'} ${what}? `, el('strong', '', o.title));
    if (o.note) $('af-offer-text').append(el('span', 'who', o.note));
    $('af-offer-save').textContent = o.update ? 'Update' : 'Save';
    // As the password strip: a click meant for the page as the strip appears cannot answer it.
    for (const b of buttons) b.disabled = true;
    setTimeout(() => { if (offerId === o.id) for (const b of buttons) b.disabled = false; }, 600);
  }
  const answer = (choice) => { if (offerId != null) ask({ do: 'answer', id: offerId, choice }); };
  $('af-offer-save').onclick = () => answer('save');
  $('af-offer-later').onclick = () => answer('later');
  loui.on('state', (next) => drawOffer(next.autofill?.offer || null));

  // ── the panel ───────────────────────────────────────────────────────────
  const panel = $('autofill');
  const listNode = $('autofill-list');
  let data = { available: true, addresses: [], cards: [] };
  let editing = null; // an id, or 'new-address' / 'new-card'
  let deleting = null;
  let wrong = '';
  let tried = null; // the card editor last saved, to open again if what was in it was refused
  let draft = null; // and what was typed in it, put back with the refusal (the number only if it was not what was wrong)
  let wrongField = ''; // 'number' or 'expiry'
  const isOpen = () => document.body.classList.contains('autofill-open');
  const show = sidePanel('autofill', panel, () => { ask({ do: 'list' }); $('autofill-close').focus(); });
  // Esc on "Delete …?" backs out of the question, not out of the panel (as in Passwords).
  listNode.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || deleting == null) return;
    e.stopPropagation();
    const id = deleting;
    deleting = null;
    draw();
    listNode.querySelector(`[data-id="${CSS.escape(id)}"] button.remove`)?.focus(); // back to the × it came from
  });
  // Closing it forgets an edit in progress.
  new MutationObserver(() => { if (!isOpen()) { editing = deleting = null; wrong = ''; } })
    .observe(document.body, { attributes: true, attributeFilter: ['class'] });

  const small = (className, icon, label, onclick) => {
    const b = el('button', className);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    setIcon(b, icon);
    b.onclick = onclick;
    return b;
  };
  const textButton = (label, onclick, className = 'quiet') => {
    const b = el('button', className, label);
    b.type = 'button';
    b.onclick = onclick;
    return b;
  };
  function input(label, value, { type = 'text', area = false, autocomplete = 'off', placeholder = '' } = {}) {
    const box = el('label', 'af-field');
    const field = el(area ? 'textarea' : 'input');
    if (!area) field.type = type;
    if (area) field.rows = 2;
    field.value = value ?? '';
    field.autocomplete = autocomplete;
    field.spellcheck = false;
    field.placeholder = placeholder;
    box.append(el('span', '', label), field);
    return { box, field };
  }
  function form(id, parts, submit) {
    const f = el('form', 'af-edit');
    f.dataset.id = id;
    const row = el('div', 'row');
    const save = textButton('Save', null, 'quiet strong');
    save.type = 'submit';
    row.append(textButton('Cancel', () => { editing = null; wrong = ''; draw(); }), save);
    f.append(...parts.map((p) => p.box || p));
    if (wrong) {
      const said = el('p', 'af-wrong', wrong);
      said.setAttribute('role', 'alert');
      f.append(said);
    }
    f.append(row);
    f.onsubmit = (e) => { e.preventDefault(); submit(); };
    f.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); editing = null; wrong = ''; draw(); } };
    if (!wrong) setTimeout(() => f.querySelector('input, textarea')?.focus(), 0);
    return f;
  }

  const ADDRESS = [
    ['name', 'Name'], ['organization', 'Organisation'], ['street', 'Street address', { area: true }],
    ['city', 'City or town'], ['state', 'State, province or county'], ['postal', 'Postcode or ZIP'], ['country', 'Country'],
    ['email', 'Email', { type: 'email' }], ['tel', 'Phone', { type: 'tel' }],
  ];
  function addressEditor(a) {
    const fields = ADDRESS.map(([k, label, opts]) => [k, input(label, a?.[k], opts)]);
    return form(a?.id || 'new-address', fields.map(([, f]) => f), () => {
      ask({ do: 'address', id: a?.id, value: Object.fromEntries(fields.map(([k, f]) => [k, f.field.value])) });
      editing = null;
    });
  }
  function cardEditor(c) {
    const was = wrong && draft && tried === (c?.id || 'new-card') ? draft : null;
    const number = input(c ? `Card number (leave empty to keep •••• ${c.last4})` : 'Card number', was && wrongField === 'expiry' ? was.number : '', { autocomplete: 'off' });
    number.field.inputMode = 'numeric';
    const name = input('Name on card', was ? was.name : c?.name);
    const month = input('Expiry month', was ? was.month : c?.month ? String(c.month).padStart(2, '0') : '', { placeholder: 'MM' });
    const year = input('Expiry year', was ? was.year : c?.year || '', { placeholder: 'YYYY' });
    for (const f of [month, year]) f.field.inputMode = 'numeric';
    const exp = el('div', 'af-pair');
    exp.append(month.box, year.box);
    if (was) setTimeout(() => (wrongField === 'expiry' ? month : number).field.focus(), 0); // to what was wrong
    return form(c?.id || 'new-card', [number, name, exp], () => {
      wrong = '';
      tried = c?.id || 'new-card';
      draft = { number: number.field.value, name: name.field.value, month: month.field.value, year: year.field.value };
      ask({ do: 'card', id: c?.id, value: { number: number.field.value, name: name.field.value, month: month.field.value, year: year.field.value } });
      number.field.value = '';
      editing = null;
    });
  }

  function row(id, title, note, label) {
    const node = el('div', 'af-item');
    node.dataset.id = id;
    if (deleting === id) {
      node.classList.add('confirm');
      node.append(el('span', 'ask', `Delete ${label}?`),
        textButton('Cancel', () => { deleting = null; draw(); }),
        textButton('Delete', () => { deleting = null; ask({ do: 'remove', id }); }, 'quiet danger'));
      return node;
    }
    const words = el('div', 'words');
    words.append(el('span', 'title', title));
    if (note) words.append(el('span', 'note', note));
    node.append(words,
      small('edit', 'edit', `Edit ${label}`, () => { editing = id; deleting = null; wrong = ''; draw(); }),
      small('remove', 'close', `Delete ${label}`, () => { deleting = id; editing = null; draw(); }));
    return node;
  }
  const head = (title, add, label) => {
    const h = el('div', 'af-head');
    h.append(el('h2', '', title));
    if (!data.available) return h;
    const b = textButton('Add', () => { editing = add; deleting = null; wrong = ''; draw(); }, 'quiet add');
    b.setAttribute('aria-label', label);
    b.dataset.section = add;
    h.append(b);
    return h;
  };

  function draw() {
    $('autofill-off').hidden = data.available;
    $('autofill-off').textContent = data.available ? '' : `Autofill is off. ${data.why}`;
    const nodes = [head('Addresses', 'new-address', 'Add an address')];
    if (editing === 'new-address') nodes.push(addressEditor(null));
    for (const a of data.addresses) {
      const title = a.name || a.street.split('\n')[0] || a.email || 'Address';
      const note = [a.street.split('\n')[0], a.city, a.postal].filter(Boolean).filter((x) => x !== title).join(', ');
      nodes.push(editing === a.id ? addressEditor(a) : row(a.id, title, note, `the address for ${title}`));
    }
    if (!data.addresses.length && editing !== 'new-address' && data.available) {
      nodes.push(el('p', 'none', 'Addresses you save when you fill in a form show up here.'));
    }
    nodes.push(head('Cards', 'new-card', 'Add a card'));
    if (editing === 'new-card') nodes.push(cardEditor(null));
    for (const c of data.cards) {
      const title = `${c.brand} •••• ${c.last4}`;
      const note = [c.name, c.month && c.year ? `Expires ${String(c.month).padStart(2, '0')}/${String(c.year).slice(-2)}` : ''].filter(Boolean).join(' · ');
      nodes.push(editing === c.id ? cardEditor(c) : row(c.id, title, note, title));
    }
    if (!data.cards.length && editing !== 'new-card' && data.available) {
      nodes.push(el('p', 'none', 'Cards you save at a checkout show up here. Only secure (https) pages are filled with them.'));
    }
    // Redrawing must not drop the keyboard: back to the same row's button, if it is still there.
    const at = listNode.contains(document.activeElement) ? document.activeElement : null;
    const held = at?.closest('[data-id]');
    listNode.replaceChildren(...nodes);
    if (!held || editing != null) return;
    const now = [...listNode.querySelectorAll('[data-id]')].find((n) => n.dataset.id === held.dataset.id);
    // Gone (deleted, or a new one cancelled): to its section's Add.
    const section = /^(a|new-address)/.test(held.dataset.id) ? 'new-address' : 'new-card';
    (now?.querySelector(`button.${at.classList[0]}`) || now?.querySelector('button') ||
      listNode.querySelector(`button.add[data-section="${section}"]`) || $('autofill-close')).focus();
  }

  loui.on('autofill', (m) => {
    if (m.type === 'list') {
      data = m;
      if (isOpen()) draw();
    } else if (m.type === 'wrong') {
      wrong = m.what;
      wrongField = m.field || 'number';
      editing = tried || 'new-card';
      if (isOpen()) draw();
      if (draft) draft.number = ''; // not kept here a moment longer than needed
    } else if (m.type === 'panel') {
      show(true);
    } else if (m.type === 'say') {
      // Said again even when the words are the same (the same row chosen twice).
      $('af-say').textContent = '';
      requestAnimationFrame(() => { $('af-say').textContent = m.text; });
    }
  });
})();
