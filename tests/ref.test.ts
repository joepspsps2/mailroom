import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupRef, refSecrets, signRef, verifyRef } from '../src/ref.ts';
import { personalize } from '../src/compose/personalize.ts';
import { compose, createTemplate, preflight } from '../src/compose/index.ts';
import { readFileSync } from 'node:fs';
import { DOMAIN, makeWorld } from './broadcast-helpers.ts';

const SECRET = 'ref-secret-aaaaaaaaaaaaaaaaaaaaaaaa';
const OLD = 'old-ref-secret-bbbbbbbbbbbbbbbbbbbbbb';
const secrets = refSecrets(SECRET);

test('代號：簽了能驗、不含信箱、只用網址安全字元；測試信編號 0 也能簽', async () => {
  const t = await signRef(secrets, { campaign: 'issue-2027-03-01', contactId: 123456 });
  assert.deepEqual(await verifyRef(secrets, t), { campaign: 'issue-2027-03-01', contactId: 123456 });
  assert.match(t, /^[A-Za-z0-9._-]+$/);
  assert.ok(!t.includes('@'));
  assert.deepEqual(await verifyRef(secrets, await signRef(secrets, { campaign: 'x', contactId: 0 })), { campaign: 'x', contactId: 0 });
});

test('代號：竄改（換人、換期、改簽章、缺段、前導零、亂字串、鑰匙不同）一律驗不過；舊鑰匙過渡期可驗', async () => {
  const t = await signRef(secrets, { campaign: 'weekly-1', contactId: 42 });
  const [fmt, camp, id, sig] = t.split('.');
  for (const bad of [
    [fmt, camp, (43).toString(36), sig].join('.'),
    [fmt, 'weekly-2', id, sig].join('.'),
    [fmt, camp, id, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')].join('.'),
    [fmt, camp, id].join('.'),
    [fmt, camp, '0' + id, sig].join('.'),
    ['r2', camp, id, sig].join('.'),
    'nonsense', '', null, 42,
  ]) assert.equal(await verifyRef(secrets, bad), null, String(bad));
  assert.equal(await verifyRef(refSecrets('another-secret-cccccccccccccccc'), t), null);
  const old = await signRef(refSecrets(OLD), { campaign: 'weekly-1', contactId: 42 });
  assert.deepEqual(await verifyRef(refSecrets(SECRET, OLD), old), { campaign: 'weekly-1', contactId: 42 });
  await assert.rejects(signRef(refSecrets('short'), { campaign: 'a', contactId: 1 }), /ref_secret_missing_or_short/);
  await assert.rejects(signRef(secrets, { campaign: 'bad id', contactId: 1 }), /bad_campaign/);
  await assert.rejects(signRef(secrets, { campaign: 'a', contactId: -1 }), /bad_contact/);
});

test('個人化：{{recipient_ref}} 放進網址；用到卻沒給＝丟例外；值不准有要編碼的字元', () => {
  const base = { email: 'a@example.com', unsubscribe_url: 'https://u.example.com/u/x', web_url: 'https://www.example.com/w' };
  const html = '<a href="https://forms.example.com/s/fb?ref={{recipient_ref}}&amp;answer=yes">yes</a>';
  assert.equal(personalize({ html, text: 'x' }, { ...base, recipient_ref: 'r1.c.1.sig' }).html, '<a href="https://forms.example.com/s/fb?ref=r1.c.1.sig&amp;answer=yes">yes</a>');
  assert.throws(() => personalize({ html, text: 'x' }, base), /recipient_ref/);
  assert.throws(() => personalize({ html, text: 'x' }, { ...base, recipient_ref: 'a&b=c' }), /recipient_ref/);
  // 沒用到就不必給
  assert.equal(personalize({ html: '<p>hi</p>', text: 'x' }, base).html, '<p>hi</p>');
});

test('寄前檢查：含每人佔位的網址不打（寄出前沒有真值），也不算不認得的佔位', async () => {
  const template = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [] });
  const c = compose({ source: readFileSync(new URL('./fixtures/sample-issue.md', import.meta.url), 'utf8'), template, issue: '2026-01-05', siteBase: 'https://example.com' });
  const fb = 'https://forms.example.com/s/fb?ref={{recipient_ref}}&amp;answer=yes';
  const withFb = { ...c, html: c.html.replace('</body>', `<a href="${fb}">yes</a></body>`), text: `${c.text}\nhttps://forms.example.com/s/fb?ref={{recipient_ref}}&answer=yes` };
  assert.ok(withFb.html.includes(fb));
  const hit: string[] = [];
  const r = await preflight(withFb, { template, webUrl: 'https://example.com/p/100', fetch: async (u) => (hit.push(u), { status: 200 }) });
  assert.deepEqual(r.issues.filter((i) => i.severity === 'error').map((i) => i.code), []);
  assert.ok(!hit.some((u) => u.includes('forms.example.com')), hit.join(' '));
});

test('Worker 預設個人化：內容用到 {{recipient_ref}} 時每人一張代號，查得回期別與收件人；沒用到就不簽', async () => {
  const { personalizeRender, unsubLinksFromEnv, refFromEnv } = await import('../src/broadcast/worker.ts');
  const { saveDraft, recordPreflight, approveCampaign, scheduleCampaign } = await import('../src/broadcast/index.ts');
  const env = { DB: null as never, UNSUB_TOKEN_SECRET: 'test-secret-0123456789abcdef', UNSUB_BASE_URL: 'https://u.example.com', REF_TOKEN_SECRET: SECRET };
  const w = await makeWorld({ members: 2, config: { paceMinutes: 1 } });
  w.db.raw.prepare("UPDATE contacts SET name = 'Reader One' WHERE email = 'r0@example.com'").run();
  w.deps.render = personalizeRender(unsubLinksFromEnv(env), undefined, refFromEnv(env));
  const opts = { marketingDomain: DOMAIN, now: w.now };
  await saveDraft(w.db, {
    id: 'fb-1', list: 'weekly', subject: 'Issue one', from: `news@${DOMAIN}`, webUrl: 'https://www.example.com/i/fb-1',
    html: '<p><a href="https://forms.example.com/s/fb?ref={{recipient_ref}}">fb</a> <a href="{{unsubscribe_url}}">u</a></p>', text: 'u {{unsubscribe_url}}',
    headers: {}, audience: { waves: [['*']] },
  }, opts);
  await recordPreflight(w.db, 'fb-1', { ok: true }, w.now);
  await approveCampaign(w.db, 'fb-1', 'ok', w.now);
  await scheduleCampaign(w.db, 'fb-1', w.now().toISOString(), w.now);
  await w.run(5);
  assert.equal((await w.status('fb-1')).status, 'done');
  const refs = w.postman.accepted.map((m) => /ref=([^"&]+)/.exec(m.html)![1]);
  assert.equal(new Set(refs).size, 2);
  const found = await Promise.all(refs.map((t) => lookupRef(w.db, secrets, t)));
  const byEmail = Object.fromEntries(found.map((f) => [f!.contact!.email, f]));
  assert.deepEqual(byEmail['r0@example.com'], {
    campaign: { id: 'fb-1', subject: 'Issue one', list: 'weekly' },
    contact: { id: byEmail['r0@example.com']!.contact!.id, email: 'r0@example.com', name: 'Reader One', status: 'subscribed' },
    test: false,
  });
  assert.equal(byEmail['r1@example.com']!.contact!.name, null);
  // 測試信編號 0：對不到真人
  assert.deepEqual(await lookupRef(w.db, secrets, await signRef(secrets, { campaign: 'fb-1', contactId: 0 })), { campaign: { id: 'fb-1', subject: 'Issue one', list: 'weekly' }, contact: null, test: true });
  // 不存在的期、不存在的人、別把鑰匙
  assert.equal(await lookupRef(w.db, secrets, await signRef(secrets, { campaign: 'nope', contactId: 1 })), null);
  assert.equal(await lookupRef(w.db, secrets, await signRef(secrets, { campaign: 'fb-1', contactId: 999 })), null);
  assert.equal(await lookupRef(w.db, refSecrets('another-secret-cccccccccccccccc'), refs[0]), null);

  // 用到 {{recipient_ref}} 卻沒設鑰匙＝這期暫停、一封都不寄
  const w2 = await makeWorld({ members: 1, config: { paceMinutes: 1 } });
  w2.deps.render = personalizeRender(unsubLinksFromEnv(env), undefined, refFromEnv({ DB: null as never }));
  await saveDraft(w2.db, {
    id: 'fb-2', list: 'weekly', subject: 'S', from: `news@${DOMAIN}`, webUrl: 'https://www.example.com/i/fb-2',
    html: '<p><a href="https://forms.example.com/s/fb?ref={{recipient_ref}}">fb</a> <a href="{{unsubscribe_url}}">u</a></p>', text: 'u {{unsubscribe_url}}',
    headers: {}, audience: { waves: [['*']] },
  }, { marketingDomain: DOMAIN, now: w2.now });
  await recordPreflight(w2.db, 'fb-2', { ok: true }, w2.now);
  await approveCampaign(w2.db, 'fb-2', 'ok', w2.now);
  await scheduleCampaign(w2.db, 'fb-2', w2.now().toISOString(), w2.now);
  await w2.run(3);
  assert.match((await w2.status('fb-2')).pause_reason ?? '', /^render_error:.*recipient_ref/);
  assert.equal(w2.postman.accepted.length, 0);
});

test('審查修正：正文連結含代號不改追蹤轉址；只剩舊鑰匙不簽；歡迎信拒收；只在標頭用也會簽；預覽有範例值', async () => {
  const { buildPreview, compose, createTemplate, preflight } = await import('../src/compose/index.ts');
  const { refFromEnv, personalizeRender } = await import('../src/broadcast/worker.ts');
  const template = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [] });
  const src = '---\ntitle: T\ndescription: D\n---\n\n[回饋](https://forms.example.com/s/fb?ref={{recipient_ref}}&answer=yes) [文章](https://example.com/a)\n';
  const c = compose({ source: src, template, issue: 'i-1', trackBase: 'https://t.example.com', siteBase: 'https://example.com' });
  assert.deepEqual(c.links.map((l) => l.original), ['https://example.com/a']);
  assert.ok(c.html.includes('href="https://forms.example.com/s/fb?ref={{recipient_ref}}&amp;answer=yes"'), c.html.slice(0, 2000));
  const hit: string[] = [];
  const r = await preflight(c, { template, webUrl: 'https://example.com/w', fetch: async (u) => (hit.push(u), { status: 200 }) });
  assert.ok(!hit.some((u) => u.includes('forms.example.com')));
  assert.ok(!r.issues.some((i) => i.code === 'unknown_placeholder'));
  // 預覽
  assert.ok(buildPreview(c, r).files['email.html'].includes('ref=preview'));
  // 只剩舊鑰匙＝不簽
  assert.equal(refFromEnv({ DB: null as never, REF_TOKEN_SECRET_PREVIOUS: OLD }), undefined);
  assert.equal(refFromEnv({ DB: null as never, REF_TOKEN_SECRET: '  ', REF_TOKEN_SECRET_PREVIOUS: OLD }), undefined);
  // 只在標頭用
  const render = personalizeRender(() => ({ unsubscribe_url: 'https://u.example.com/u/x' }), undefined, refFromEnv({ DB: null as never, REF_TOKEN_SECRET: SECRET }));
  const out = await render({ id: 'h-1', html: '<p>x</p>', text: 'x', headers: JSON.stringify({ 'X-Ref': '{{recipient_ref}}' }), web_url: 'https://example.com/w' } as never, { contact_id: 5, email: 'a@example.com', name: null } as never);
  assert.deepEqual(await verifyRef(secrets, out.headers['X-Ref']), { campaign: 'h-1', contactId: 5 });
});

test('審查修正：佔位只在 # 後面的網址照打 # 前面；圖片網址含佔位只檢查格式；內網主機照擋', async () => {
  const { compose, createTemplate, preflight } = await import('../src/compose/index.ts');
  const template = createTemplate({ brandName: 'Example Weekly', postalAddress: '1 Example Street', footerLines: [] });
  const c = compose({ source: readFileSync(new URL('./fixtures/sample-issue.md', import.meta.url), 'utf8'), template, issue: '2026-01-05', siteBase: 'https://example.com' });
  const extra = '<a href="https://example.com/missing#{{name}}">m</a><img src="https://img.example.com/{{recipient_ref}}.png" alt="x"><a href="https://127.0.0.1/s?ref={{recipient_ref}}">p</a>';
  const hit: string[] = [];
  const r = await preflight({ ...c, html: c.html.replace('</body>', `${extra}</body>`) }, { template, webUrl: 'https://example.com/p/100', fetch: async (u) => (hit.push(u), { status: u.endsWith('/missing') ? 404 : 200 }) });
  const errs = r.issues.filter((i) => i.severity === 'error').map((i) => i.code);
  assert.ok(errs.includes('link_broken'), JSON.stringify(errs));
  assert.ok(errs.includes('link_private_host'), JSON.stringify(errs));
  assert.ok(!hit.some((u) => u.includes('{{') || u.includes('127.0.0.1')), hit.join(' '));
  assert.ok(hit.includes('https://example.com/missing'));
});

test('測試信走真的個人化（退訂券＋收件人代號）：編號 0 寄得出去，退訂連結不認、代號查得到 test', async () => {
  const { personalizeRender, unsubLinksFromEnv, refFromEnv } = await import('../src/broadcast/worker.ts');
  const { saveDraft, sendTest } = await import('../src/broadcast/index.ts');
  const { verifyUnsubToken, unsubSecrets } = await import('../src/unsub.ts');
  const env = { DB: null as never, UNSUB_TOKEN_SECRET: 'test-secret-0123456789abcdef', UNSUB_BASE_URL: 'https://u.example.com', REF_TOKEN_SECRET: SECRET };
  const w = await makeWorld({ members: 1 });
  await saveDraft(w.db, {
    id: 'fb-t', list: 'weekly', subject: 'Issue test', from: `news@${DOMAIN}`, webUrl: 'https://www.example.com/i/fb-t',
    html: '<p><a href="https://forms.example.com/s/fb?ref={{recipient_ref}}">fb</a> <a href="{{unsubscribe_url}}">u</a></p>', text: 'u {{unsubscribe_url}}',
    headers: {}, audience: { waves: [['*']] },
  }, { marketingDomain: DOMAIN, now: w.now });
  const r = await sendTest(w.db, 'fb-t', { to: ['me@example.com'] }, { postman: w.postman, render: personalizeRender(unsubLinksFromEnv(env), undefined, refFromEnv(env)), allowed: ['me@example.com'], domain: DOMAIN, now: w.now });
  assert.ok(r.ok);
  assert.deepEqual(r.results, [{ to: 'me@example.com', ok: true }]);
  const html = w.postman.accepted.at(-1)!.html;
  const ref = decodeURIComponent(html.match(/ref=([^"&]+)/)![1]);
  assert.deepEqual(await lookupRef(w.db, secrets, ref), { campaign: { id: 'fb-t', subject: 'Issue test', list: 'weekly' }, contact: null, test: true });
  const unsub = html.match(/href="https:\/\/u\.example\.com\/[^"]*?([A-Za-z0-9._-]+)"/)!;
  assert.equal(await verifyUnsubToken(unsubSecrets(env.UNSUB_TOKEN_SECRET), unsub[1]), null);
});
