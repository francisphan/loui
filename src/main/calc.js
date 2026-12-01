// The calculator in the address bar: "2+2", "15% of 80", "sqrt(2)*pi" are
// answered in the suggestions as they are typed. A small parser of its own,
// never eval(): what is typed in the address bar is not code.
//
// Numbers (with . for decimals, and 1e3), + - * / ^ (also × ÷ x between
// numbers, ** for ^), "%" as a percentage ("50%" = 0.5, "15% of 80" = 12),
// mod, parentheses, pi, e, and sqrt cbrt abs round floor ceil ln log
// (base 10) log2 exp sin cos tan asin acos atan (in radians). A leading "="
// is allowed. Text with no operator or function in it is not a sum ("42",
// "pi"), so nothing is offered for it.

const FUNCTIONS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
  ln: Math.log, log: Math.log10, log2: Math.log2, exp: Math.exp,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
};
const CONSTANTS = { pi: Math.PI, 'π': Math.PI, e: Math.E };

function tokens(text) {
  const out = [];
  const re = /\s*(?:(\d+(?:\.\d*)?(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|(\*\*|[-+*/^%()×÷−])|(log2|[a-zπ]+))/giy;
  let m;
  while (re.lastIndex < text.length) {
    const at = re.lastIndex;
    if (!(m = re.exec(text))) return /^\s*$/.test(text.slice(at)) ? out : null;
    if (m[1]) out.push({ num: Number(m[1]) });
    else if (m[2]) out.push({ op: { '**': '^', '×': '*', '÷': '/', '−': '-' }[m[2]] || m[2] });
    else out.push({ word: m[3].toLowerCase() });
  }
  return out;
}

// Returns the answer as text, or null when the text is not a sum.
function calculate(input) {
  const text = String(input || '').trim().replace(/^=\s*/, '');
  if (!text || text.length > 200) return null;
  const list = tokens(text);
  if (!list?.length) return null;
  // "x" between two numbers is a times sign (3x4, 3 x 4).
  for (let i = 1; i < list.length - 1; i++) {
    if (list[i].word === 'x' && list[i - 1].num !== undefined && list[i + 1].num !== undefined) list[i] = { op: '*' };
  }
  if (!list.some((t) => t.op || Object.hasOwn(FUNCTIONS, t.word ?? '') || t.word === 'mod' || t.word === 'of')) return null;

  let i = 0;
  const peek = () => list[i];
  const isOp = (op) => peek()?.op === op;
  const isWord = (w) => peek()?.word === w;
  const fail = () => { throw new Error('not a sum'); };

  // sum := product (("+" | "-") product)*
  function sum() {
    let v = product();
    while (isOp('+') || isOp('-')) v = list[i++].op === '+' ? v + product() : v - product();
    return v;
  }
  // product := unary (("*" | "/" | "mod") unary)*
  function product() {
    let v = unary();
    for (;;) {
      if (isOp('*')) { i++; v *= unary(); } else if (isOp('/')) { i++; v /= unary(); } else if (isWord('mod')) { i++; v %= unary(); } else return v;
    }
  }
  // unary := ("-" | "+") unary | power
  function unary() {
    if (isOp('-')) { i++; return -unary(); }
    if (isOp('+')) { i++; return unary(); }
    return power();
  }
  // power := percent ("^" unary)?   (right to left: 2^3^2 = 2^9)
  function power() {
    const v = percent();
    if (isOp('^')) { i++; return v ** unary(); }
    return v;
  }
  // percent := atom ("%" ("of" unary)?)?
  function percent() {
    const v = atom();
    if (!isOp('%')) return v;
    i++;
    if (isWord('of')) { i++; return (v / 100) * unary(); }
    return v / 100;
  }
  function atom() {
    const t = list[i++];
    if (!t) fail();
    if (t.num !== undefined) return t.num;
    if (t.op === '(') {
      const v = sum();
      if (!isOp(')')) fail();
      i++;
      return v;
    }
    if (Object.hasOwn(CONSTANTS, t.word)) return CONSTANTS[t.word];
    if (Object.hasOwn(FUNCTIONS, t.word)) {
      if (!isOp('(')) return FUNCTIONS[t.word](power()); // sqrt 2
      return FUNCTIONS[t.word](atom());
    }
    return fail();
  }

  let v;
  try {
    v = sum();
  } catch {
    return null;
  }
  if (i !== list.length || !Number.isFinite(v)) return null;
  return format(v);
}

// Twelve significant digits, as a pocket calculator shows: 0.1+0.2 is 0.3.
function format(v) {
  if (Object.is(v, -0) || Math.abs(v) < 1e-12) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e15 || abs < 1e-6) return v.toExponential(11).replace(/\.?0+e/, 'e').replace('e+', 'e');
  return String(Number(v.toPrecision(12)));
}

module.exports = { calculate };
