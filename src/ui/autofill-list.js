// The autofill list under a field, drawn in a view of its own in front of
// the page (see src/main/autofill.js). The main process decides what it
// shows; this page draws it and reports a click. Everything is set with
// textContent, never as HTML: an entry may be anything a page had in a field.
const list = document.getElementById('af-list');

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

loui.on('autofill', ({ items, chosen, seq }) => {
  list.replaceChildren(...items.map((s, i) => {
    const row = el('div', `af-row af-${s.type}${i === chosen ? ' chosen' : ''}`, '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', i === chosen);
    row.append(el('span', 'title', s.title), el('span', 'note', s.note || ''));
    // On press, not on click, as the address bar's list does.
    row.onmousedown = (e) => { if (e.button === 0) { e.preventDefault(); loui.send('autofill:pick', { n: i, seq }); } };
    return row;
  }));
});
