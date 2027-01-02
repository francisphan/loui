// A site asking for a name and password over HTTP itself (see
// src/main/httpauth.js): a strip above its page. Uses $, el and focusPage from
// ui.js. The site is named by its address, set as text; nothing the site says
// is shown. What is typed is cleared as soon as it is sent or the strip goes.
let authId = null;

const clearAuth = () => { $('auth-user').value = $('auth-pass').value = ''; };

function drawHttpAuth(p) {
  $('auth-ask').hidden = !p;
  if (!p) {
    if (authId != null) clearAuth();
    authId = null;
    return;
  }
  if (p.id === authId) return;
  authId = p.id;
  clearAuth();
  $('auth-text').replaceChildren(el('strong', '', p.site), ' asks you to sign in');
  const notes = [
    p.again && 'That name or password was not accepted.',
    p.exposed && 'Not encrypted: others on the network could read what you type.',
  ].filter(Boolean);
  $('auth-note').textContent = notes.join(' ');
  $('auth-note').hidden = !notes.length;
  if (p.keys) $('auth-user').focus();
  // As with site permissions: a new question takes a moment to become
  // answerable, so a click or Enter meant for the page cannot answer it.
  for (const b of [$('auth-go'), $('auth-cancel')]) b.disabled = true;
  setTimeout(() => {
    if (authId === p.id) for (const b of [$('auth-go'), $('auth-cancel')]) b.disabled = false;
  }, 600);
}

function answerAuth(given) {
  if (authId == null || $('auth-go').disabled) return;
  loui.send('http-auth:answer', { id: authId, ...given });
  clearAuth();
  focusPage(); // the strip goes: the page has the keyboard again
}
$('auth-ask').onsubmit = (e) => {
  e.preventDefault();
  answerAuth({ username: $('auth-user').value, password: $('auth-pass').value });
};
$('auth-cancel').onclick = () => answerAuth();
$('auth-ask').onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); answerAuth(); } };

loui.on('state', (next) => drawHttpAuth(next.httpAuth));
