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
    ['url: https://example.com/?n={n}\nlow: <b>x</b>', /plain text/],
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

test('scale: a plain code fence with another info string is unchanged', () => {
  const c = compose({ source: src(BODY).replace('```scale', '```text'), template, issue: 'y', siteBase: 'https://example.com' });
  assert.ok(c.html.includes('<pre'));
  assert.ok(!c.html.includes('mr-scale'));
});
