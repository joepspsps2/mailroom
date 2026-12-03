import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compose, createTemplate } from '../src/compose/index.ts';

const template = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [], theme: { link: '#3A4A9D' } });
const src = (body: string, info = 'note') => `---\ntitle: Weekly\ndescription: One issue\n---\n\nHello, this is the editor.\n\n\`\`\`${info}\n${body}\n\`\`\`\n\nThe article starts here.\n`;
const opts = { template, issue: 'n-1', trackBase: 'https://t.example.com', siteBase: 'https://example.com' };

test('note: a shaded box with smaller muted text; links inside are tracked; not code', () => {
  const c = compose({ ...opts, source: src('Reading in Gmail? Drag this mail to **Primary**. [Why](https://example.com/why)') });
  assert.deepEqual(c.problems.filter((p) => p.severity === 'error'), []);
  assert.ok(!c.html.includes('<pre'), 'not rendered as code');
  assert.match(c.html, /<td class="mr-code" bgcolor="#[0-9a-f]{6}" style="background:#[0-9a-f]{6};border-radius:8px/);
  assert.match(c.html, /<p class="mr-muted" style="margin:0 0 0;font-size:14px[^"]*">Reading in Gmail\? Drag this mail to <strong>Primary<\/strong>\. <a class="mr-link" href="https:\/\/t\.example\.com\/c\//);
  assert.equal(c.links.length, 1);
  assert.ok(c.html.indexOf('Hello, this is the editor.') < c.html.indexOf('Reading in Gmail'));
  assert.ok(c.html.indexOf('Reading in Gmail') < c.html.indexOf('The article starts here.'));
  assert.match(c.text, /Reading in Gmail\? Drag this mail to Primary\. Why \(https:\/\/t\.example\.com\/c\//);
});

test('note: a paragraph that is only a link becomes a button; per-recipient links stay untracked', () => {
  const c = compose({ ...opts, source: src('The yearly survey is open.\n\n[Take the survey](https://forms.example.com/s/y?ref={{recipient_ref}})') });
  assert.deepEqual(c.problems.filter((p) => p.severity === 'error'), []);
  const btn = c.html.match(/<a href="([^"]+)" style="display:inline-block;border:8px solid (#[0-9a-f]{6})[^"]*color:(#[0-9a-f]{6})[^"]*">Take the survey<\/a>/);
  assert.ok(btn, 'button rendered');
  assert.equal(btn![1], 'https://forms.example.com/s/y?ref={{recipient_ref}}');
  assert.equal(btn![2], '#3a4a9d');
  assert.equal(btn![3], '#ffffff');
  assert.match(c.text, /The yearly survey is open\.\nTake the survey \(https:\/\/forms\.example\.com\/s\/y\?ref=\{\{recipient_ref\}\}\)/);
});

test('note: only paragraphs are allowed; anything else is bad_note and shown as code', () => {
  for (const body of ['# Title', '- a\n- b', '> quoted', '![x](https://example.com/a.png)', '', 'a\n\nb\n\nc\n\nd\n\ne\n\nf\n\ng']) {
    const c = compose({ ...opts, source: src(body) });
    assert.ok(c.problems.some((p) => p.code === 'bad_note'), `bad_note for ${JSON.stringify(body)}`);
    assert.ok(c.html.includes('<pre'), 'falls back to code');
  }
});

test('note: an unclosed fence is never a note', () => {
  const c = compose({ ...opts, source: '---\ntitle: W\ndescription: d\n---\n\n```note\nhello\n' });
  assert.ok(c.problems.some((p) => p.code === 'unclosed_fence'));
  assert.ok(!c.problems.some((p) => p.code === 'bad_note'));
  assert.ok(c.html.includes('<pre'));
});

test('note: an HTML comment inside is hidden like in a paragraph, not leaked', () => {
  const c = compose({ ...opts, source: src('Visible <!-- hidden --> text') });
  assert.deepEqual(c.problems.filter((p) => p.severity === 'error'), []);
  assert.ok(c.html.includes('Visible') && !c.html.includes(' hidden ') && !c.html.includes('&lt;!--'));
});
