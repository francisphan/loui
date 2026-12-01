// The calculator in the address bar: a sum typed is answered under it, and
// choosing the answer copies it. The parser never runs what is typed as code.
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculate } = require('../src/main/calc');
const { launch } = require('./drive');

test('sums are worked out, and anything else is left alone', () => {
  for (const [text, answer] of [
    ['2+2', '4'], ['0.1+0.2', '0.3'], ['= (1+2)*3', '9'], ['2^3^2', '512'], ['-2^2', '-4'],
    ['3x4', '12'], ['3 × 4 ÷ 2', '6'], ['10 mod 3', '1'], ['15% of 80', '12'], ['50%', '0.5'],
    ['sqrt 16', '4'], ['sqrt(2)*pi', '4.44288293816'], ['sin(pi/2)', '1'], ['log(1000)', '3'], ['10/3', '3.33333333333'],
    ['1e20*1e5', '1e25'],
  ]) assert.equal(calculate(text), answer, text);
  for (const text of ['42', 'pi', '127.0.0.1', 'example.com', 'hello world', '2+', 'x+1', '1/0', '2(3)', '5!',
    'alert(1)+1', 'constructor+1', '__proto__+1', 'what is 2+2']) {
    assert.equal(calculate(text), null, text);
  }
});

test('the answer shows under the address bar, and choosing it copies it', async () => {
  const b = await launch();
  try {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let s;
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
      if (!s) await b.ui('address:type', '12*(3+4)');
      s = await b.ui('suggestions');
      if (s.open && s.rows.length > 1) break;
    }
    assert.equal(s.rows[0].kind, 'enter', 'Enter still does what it did');
    assert.deepEqual([s.rows[1].kind, s.rows[1].title, s.rows[1].note], ['calc', '= 84', 'Copy the answer']);

    await b.ui('address:key', 'Down');
    await b.ui('address:key', 'Enter');
    for (const end = Date.now() + 5000; Date.now() < end && (await b.ui('clipboard')) !== '84'; await sleep(100));
    assert.equal(await b.ui('clipboard'), '84');
    assert.equal(await b.ui('chrome:eval', "document.getElementById('address').value"), '84');
    assert.equal((await b.ui('suggestions')).open, false);
    assert.equal((await b.state()).tabs.find((t) => t.active).url.startsWith('http'), false, 'nothing was opened');
  } finally {
    await b.close();
  }
});
