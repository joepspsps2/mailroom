import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compose, createTemplate, preflight } from '../src/compose/index.ts';
import { parseScale } from '../src/compose/markdown.ts';

const template = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [] });
const src = (body: string) => `---\ntitle: Feedback\ndescription: One question\n---\n\nHow likely are you to recommend us?\n\n\`\`\`scale\n${body}\n\`\`\`\n\nThanks.\n`;
const BODY = 'url: https://forms.example.com/s/fb?score={n}&ref={{recipient_ref}}\nrange: 0-10\nlow: Not at all likely\nhigh: Extremely likely';

test('scale: renders one row of 11 buttons, light to full colour, labels under it; links keep the per-recipient placeholder and are not tracked', () => {
  const c = compose({ source: src(BODY), template, issue: 'i-1', trackBase: 'https://t.example.com', siteBase: 'https://example.com' });
  assert.deepEqual(c.problems.filter((p) => p.severity === 'error'), []);
  const buttons = [...c.html.matchAll(/class="mr-scale" href="([^"]+)" style="[^"]*background:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/g)];
  assert.equal(buttons.length, 11);
  assert.equal(buttons[0][1], 'https://forms.example.com/s/fb?score=0&amp;ref={{recipient_ref}}');
  assert.equal(buttons[10][1], 'https://forms.example.com/s/fb?score=10&amp;ref={{recipient_ref}}');
  assert.notEqual(buttons[0][2], buttons[10][2], 'low and high cells differ in shade');
  assert.equal(buttons[10][3], '#ffffff');
  assert.ok(c.html.includes('Not at all likely') && c.html.includes('Extremely likely'));
  assert.ok(!c.html.includes('t.example.com/c/'), 'placeholder links are not rewritten to tracking redirects');
  assert.ok(!c.html.includes('<pre'), 'not rendered as code');
  assert.match(c.text, /^0 \(https:\/\/forms\.example\.com\/s\/fb\?score=0&ref=\{\{recipient_ref\}\}\)$/m);
  assert.match(c.text, /\(0 = Not at all likely, 10 = Extremely likely\)/);
});

test('scale: links without a placeholder go through tracking like any other body link', () => {
  const c = compose({ source: src('url: https://example.com/vote?n={n}\nrange: 1-5'), template, issue: 'i-2', trackBase: 'https://t.example.com', siteBase: 'https://example.com' });
  assert.equal([...c.html.matchAll(/class="mr-scale" href="https:\/\/t\.example\.com\/c\//g)].length, 5);
  assert.equal(c.links.length, 5);
  assert.match(c.links[0].url, /^https:\/\/example\.com\/vote\?n=1&utm_source=/);
});

test('scale: the pre-send check passes and does not request placeholder URLs', async () => {
  const c = compose({ source: src(BODY), template, issue: 'i-3', siteBase: 'https://example.com' });
  const hit: string[] = [];
  const r = await preflight(c, { template, webUrl: 'https://example.com/p/1', fetch: async (u) => (hit.push(u), { status: 200 }) });
  assert.deepEqual(r.issues.filter((i) => i.severity === 'error').map((i) => i.code), []);
  assert.ok(!hit.some((u) => u.includes('forms.example.com')));
});

test('scale: invalid bodies are errors and fall back to a code block', () => {
  for (const [body, why] of [
    ['url: http://example.com/?n={n}', /https/],
    ['url: https://example.com/?n=1', /\{n\}/],
    ['url: https://example.com/?n={n}\nrange: 0-11', /11 points/],
    ['url: https://example.com/?n={n}\nrange: 5-5', /2 to 11/],
    ['url: https://example.com/?n={n}\nlow: {{name}}', /plain text/],
    ['url: https://example.com/c/{{c:{n}}}\nrange: 1-2', /tracking placeholder/],
    ['url: https://example.com/?ref={{recipient_ref}}&x={{n}}', /\{n\}/],
    ['url: https://[invalid]/?score={n}', /valid https/],
    ['url: https://example.com/?n={n}\ncolour: red', /cannot read/],
    ['url: https://example.com/?n={n}\nurl: https://example.com/?m={n}', /twice/],
  ] as const) {
    const r = parseScale(body);
    assert.equal(typeof r, 'string', body);
    assert.match(r as string, why, body);
    const c = compose({ source: src(body), template, issue: 'x', siteBase: 'https://example.com' });
    assert.ok(c.problems.some((p) => p.code === 'bad_scale' && p.severity === 'error'), body);
  }
  const ok = parseScale('url: https://example.com/?n={n}');
  assert.ok(typeof ok !== 'string' && ok.cells.length === 11 && ok.low === undefined);
});

test('scale: every number is readable, the cell carries the colour (Outlook), short hex colours shade, labels may hold _ and <, three digits stay on one line, an unclosed fence never becomes buttons', () => {
  const lum = (h: string) => {
    const v = parseInt(h.slice(1), 16);
    const f = (x: number) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f((v >> 16) & 255) + 0.7152 * f((v >> 8) & 255) + 0.0722 * f(v & 255);
  };
  const ratio = (a: string, b: string) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  for (const link of [undefined, '#3A4A9D', '#36c', '#e07a00']) {
    const t = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [], ...(link ? { theme: { link } } : {}) });
    const c = compose({ source: src(BODY), template: t, issue: 'z', siteBase: 'https://example.com' });
    const cells = [...c.html.matchAll(/<td align="center" bgcolor="(#[0-9a-f]{6})"[^>]*><a class="mr-scale"[^>]*background:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/g)];
    assert.equal(cells.length, 11, String(link));
    for (const [, td, bg, fg] of cells) {
      assert.equal(td, bg, 'the cell carries the same colour as the link');
      assert.ok(ratio(bg, fg) >= 4.5, `${link}: ${fg} on ${bg} = ${ratio(bg, fg).toFixed(2)}`);
    }
    assert.ok(new Set(cells.map((x) => x[2])).size > 3, `${link}: shades differ`);
  }
  const ok = parseScale('url: https://example.com/?n={n}&ref={{recipient_ref}}\nlow: Below_average\nhigh: < 1 hour');
  assert.ok(typeof ok !== 'string' && ok.cells[3].href === 'https://example.com/?n=3&ref={{recipient_ref}}');
  const three = compose({ source: src('url: https://example.com/?n={n}\nrange: 90-100'), template, issue: 'q', siteBase: 'https://example.com' });
  assert.match(three.html, /font-size:12px[^"]*white-space:nowrap[^>]*>100</);
  const unclosed = compose({ source: src(BODY).replace(/```\n\nThanks\.\n$/, ''), template, issue: 'u', siteBase: 'https://example.com' });
  assert.ok(unclosed.problems.some((p) => p.code === 'unclosed_fence'));
  assert.ok(!unclosed.html.includes('mr-scale'), 'an unclosed fence never becomes buttons');
});

test('scale: a plain code fence with another info string is unchanged', () => {
  const c = compose({ source: src(BODY).replace('```scale', '```text'), template, issue: 'y', siteBase: 'https://example.com' });
  assert.ok(c.html.includes('<pre'));
  assert.ok(!c.html.includes('mr-scale'));
});

test('scale rows: 2 — first half on the first row, the rest underneath in the same columns, end labels name their numbers', () => {
  const c = compose({ source: src(`${BODY}\nrows: 2`), template, issue: 'r2', siteBase: 'https://example.com' });
  assert.deepEqual(c.problems.filter((p) => p.severity === 'error'), []);
  const rows = c.html.split('<table role="presentation" width="100%" cellpadding="0" cellspacing="4" border="0" style="table-layout:fixed')[1].split('</table>')[0].split('<tr>').slice(1);
  assert.equal(rows.length, 2, 'both rows in one table (shared columns)');
  const nums = (h: string) => [...h.matchAll(/class="mr-scale"[^>]*>(\d+)</g)].map((m) => m[1]);
  assert.deepEqual(nums(rows[0]), ['0', '1', '2', '3', '4', '5']);
  assert.deepEqual(nums(rows[1]), ['6', '7', '8', '9', '10']);
  assert.equal((rows[1].match(/<td /g) ?? []).length, 6, 'same column count, padded with an empty cell');
  const four = compose({ source: src('url: https://example.com/?n={n}\nrange: 1-4\nrows: 2\nhigh: A < B & C'), template, issue: 'r4', siteBase: 'https://example.com' });
  const fourRows = four.html.split('cellspacing="4"')[1].split('</table>')[0].split('<tr>').slice(1);
  assert.deepEqual(fourRows.map((r) => (r.match(/<td /g) ?? []).length), [2, 2], 'four points = 2 + 2, no padding');
  assert.ok(!fourRows.join('').includes('&nbsp;'));
  assert.ok(four.html.includes('>4 = A &lt; B &amp; C</p>'), 'one label only, escaped, no separator');
  assert.ok(c.html.includes('0 = Not at all likely　·　10 = Extremely likely'));
  assert.equal([...c.html.matchAll(/class="mr-scale"/g)].length, 11);
  assert.match(c.text, /\(0 = Not at all likely, 10 = Extremely likely\)/);
  for (const [body, why] of [['url: https://example.com/?n={n}\nrows: 3', /1 or 2/], ['url: https://example.com/?n={n}\nrange: 1-3\nrows: 2', /at least 4/]] as const) {
    const r = parseScale(body);
    assert.equal(typeof r, 'string');
    assert.match(r as string, why);
  }
  const one = parseScale('url: https://example.com/?n={n}\nrows: 1');
  assert.ok(typeof one !== 'string' && one.rows === undefined);
});
