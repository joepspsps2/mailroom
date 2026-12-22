// 群發：測試信不影響對帳、連續不確定就暫停、暫停與煞車送告警 webhook。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN, makeWorld, type World } from './broadcast-helpers.ts';
import { broadcastAlert, broadcastDeps } from '../src/broadcast/worker.ts';
import { ingestEvent, pauseCampaign, reconcileCampaign, resolveConfig, resolveUncertain, resumeCampaign, sendTest, type Alert } from '../src/broadcast/index.ts';

const HOOK = 'https://hooks.example.com/alerts';
const resume = (w: World, id: string) => resumeCampaign(w.db, id, 'provider is back', { marketingDomain: DOMAIN, now: w.now });

/** 收下告警 webhook 的假接收端。 */
function receiver(statuses: number[] = []) {
  const got: { url: string; body: Record<string, any>; auth: string | null }[] = [];
  const fetchFn = (async (url: unknown, init: RequestInit) => {
    got.push({ url: String(url), body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') });
    return new Response(null, { status: statuses.shift() ?? 204 });
  }) as unknown as typeof fetch;
  return { got, fetchFn };
}
const wire = (w: World, fetchFn: typeof fetch, env: Record<string, unknown> = { UNSUB_ALERT_WEBHOOK: HOOK }) => {
  w.deps.alert = broadcastAlert(env as never, fetchFn, async () => {});
};
/** 讓郵差對指定的第幾次呼叫丟例外；每封之間時鐘走 1 秒（跟真的一樣有先後）。 */
function breakPostman(w: World, broken: (call: number) => boolean) {
  const real = w.postman.send.bind(w.postman);
  let calls = 0;
  w.postman.send = async (m) => {
    w.clock.t += 1000;
    if (broken(++calls)) throw new Error('connection lost');
    return real(m);
  };
  return () => calls;
}

for (const tests of [0, 1, 2, 5]) {
  test(`先寄 ${tests} 封測試信：這期照樣對帳通過、正常結案`, async () => {
    const w = await makeWorld({ members: 4, config: { paceMinutes: 1 } });
    await w.campaign('t-1');
    const allowed = Array.from({ length: 5 }, (_, i) => `staff${i}@example.com`);
    for (let i = 0; i < tests; i++) {
      const r = await sendTest(w.db, 't-1', { to: [allowed[i]] }, { postman: w.postman, render: w.deps.render, allowed, domain: DOMAIN, now: w.now });
      assert.ok(r.ok && r.results.every((x) => x.ok));
      w.clock.t += 1000;
    }
    await w.run(10, { until: async () => (await w.status('t-1')).status !== 'sending' && (await w.status('t-1')).status !== 'scheduled' });
    await w.run(3);
    assert.equal(await w.count('events', "contact_id IS NULL AND type = 'send'"), tests);
    assert.deepEqual({ ...(await w.status('t-1')) }, { status: 'done', pause_reason: null });
    assert.equal((await reconcileCampaign(w.db, 't-1', resolveConfig())).ok, true);
  });
}

test('寄過測試信之後，真的有讀者收到兩封 → 照樣擋下', async () => {
  const w = await makeWorld({ members: 4, config: { paceMinutes: 1 } });
  await w.campaign('t-2');
  const allowed = ['a@example.com', 'b@example.com'];
  await sendTest(w.db, 't-2', { to: allowed }, { postman: w.postman, render: w.deps.render, allowed, domain: DOMAIN, now: w.now });
  await ingestEvent(w.db, { provider: 'fake', providerEventId: 'second-copy', providerMessageId: 'fake-second', type: 'send', at: w.now().toISOString(), campaign: 't-2', contact: '1' });
  await w.run(1);
  await w.run(5);
  // 事件有可能在結案之後才到齊：重跑對帳一定要看得到。
  const rec = await reconcileCampaign(w.db, 't-2', resolveConfig());
  assert.ok(rec.problems.includes('duplicate_send_events:1'), rec.problems.join(','));
  assert.match((await w.status('t-2')).pause_reason ?? '', /^reconcile_mismatch:.*duplicate_send_events:1/);
});

test('郵差整個故障：連續 3 封不確定就暫停，其他人都沒動；告警只有一則；修好續寄後每人最多一封', async () => {
  const w = await makeWorld({ members: 60, config: { paceMinutes: 1 }, postman: { limits: { perSecond: 14, perDay: 1000 } } });
  const { got, fetchFn } = receiver();
  wire(w, fetchFn, { UNSUB_ALERT_WEBHOOK: HOOK, UNSUB_ALERT_TOKEN: 'fake-token' });
  let down = true;
  const calls = breakPostman(w, () => down);
  await w.campaign('u-1');
  await w.run(30);
  assert.deepEqual({ ...(await w.status('u-1')) }, { status: 'paused', pause_reason: 'brake:uncertain_streak:3' });
  assert.deepEqual(await w.states('u-1'), { planned: 57, uncertain: 3 });
  assert.equal(calls(), 3);
  assert.equal(got.length, 1);
  assert.equal(got[0].url, HOOK);
  assert.equal(got[0].auth, 'Bearer fake-token');
  assert.equal(got[0].body.event, 'broadcast_uncertain_streak');
  assert.equal(got[0].body.level, 'red');
  assert.match(got[0].body.content, /u-1 paused: brake:uncertain_streak:3 — Sending stopped after 3 mails in a row with an unknown outcome/);

  down = false;
  for (const id of (await w.db.prepare("SELECT contact_id AS id FROM campaign_recipients WHERE state = 'uncertain'").all<{ id: number }>()).results) await resolveUncertain(w.db, 'u-1', id.id, 'sent', 'checked', w.now());
  assert.ok((await resume(w, 'u-1')).ok);
  await w.run(30, { until: async () => (await w.status('u-1')).status !== 'sending' });
  assert.equal((await w.status('u-1')).status, 'done');
  assert.equal(w.postman.accepted.length, 57);
  assert.equal(w.maxPerAddress(), 1);
});

test('不是連續的不確定（中間有寄成功）→ 不因此提早停', async () => {
  const w = await makeWorld({ members: 12, config: { paceMinutes: 1 }, events: false, postman: { limits: { perSecond: 14, perDay: 1000 } } });
  const calls = breakPostman(w, (n) => n % 3 !== 0); // 兩封不確定、一封成功，一直重複
  await w.campaign('u-2');
  await w.run(5);
  assert.equal(calls(), 12);
  assert.match((await w.status('u-2')).pause_reason ?? '', /^reconcile_mismatch:.*uncertain:8/);
});

test('uncertainStreak 可以改；設太大或寫錯＝用預設 3（不能等於關掉）', () => {
  assert.equal(resolveConfig({ uncertainStreak: 5 }).uncertainStreak, 5);
  for (const v of [0, -1, 21, 9999, 'x']) assert.equal(resolveConfig({ uncertainStreak: v as number }).uncertainStreak, 3);
});

test('告警 webhook：紅黃級才送；一位收件人一則的 uncertain 不送；內容不含信箱', async () => {
  const { got, fetchFn } = receiver();
  const send = broadcastAlert({ UNSUB_ALERT_WEBHOOK: HOOK } as never, fetchFn, async () => {});
  await send({ level: 'info', code: 'started', campaign: 'a', message: 'campaign a started' });
  await send({ level: 'yellow', code: 'uncertain', campaign: 'a', message: 'one recipient' });
  assert.equal(got.length, 0);
  await send({ level: 'red', code: 'domain_hold', message: 'all newsletters stopped' });
  await send({ level: 'red', code: 'render_error', campaign: 'a', message: 'campaign a paused: render_error:bad value for reader@example.com' });
  assert.equal(got.length, 2);
  assert.ok(!JSON.stringify(got).includes('reader@example.com'));
});

test('產信出錯而暫停：webhook 整包都不含信箱，event 只有代碼', async () => {
  for (const pad of [0, 100]) {
    const w = await makeWorld({ members: 2, config: { paceMinutes: 1 } });
    const { got, fetchFn } = receiver();
    wire(w, fetchFn);
    w.deps.render = () => { throw new Error(`${'x'.repeat(pad)} bad value for reader@mail.example.com`); };
    await w.campaign('p-1');
    await w.run(2);
    assert.equal(got.length, 1);
    assert.equal(got[0].body.event, 'broadcast_render_error');
    assert.ok(!JSON.stringify(got).includes('reader@'));
    assert.ok(!((await w.status('p-1')).pause_reason ?? '').includes('reader@'));
  }
});

test('告警 webhook 出錯：再試到送成，最多 3 次；一直失敗或沒設也不影響寄送', async () => {
  const a: Alert = { level: 'red', code: 'queue_stalled', campaign: 'a', message: 'campaign a paused: brake:queue_stalled' };
  const flaky = receiver([500, 429]);
  await broadcastAlert({ UNSUB_ALERT_WEBHOOK: HOOK } as never, flaky.fetchFn, async () => {})(a);
  assert.equal(flaky.got.length, 3);
  const dead = receiver([500, 500, 500, 500]);
  await broadcastAlert({ UNSUB_ALERT_WEBHOOK: HOOK } as never, dead.fetchFn, async () => {})(a);
  assert.equal(dead.got.length, 3);
  for (const url of [undefined, 'http://hooks.example.com/x']) {
    const none = receiver();
    await broadcastAlert({ UNSUB_ALERT_WEBHOOK: url } as never, none.fetchFn, async () => {})(a);
    assert.equal(none.got.length, 0);
  }
});

test('每分鐘都出錯的期：只通知一次；跑成功過、之後又壞才再通知', async () => {
  const w = await makeWorld({ members: 20, config: { paceMinutes: 20 } });
  const { got, fetchFn } = receiver();
  wire(w, fetchFn);
  await w.campaign('e-1');
  const queue = w.deps.queue;
  w.deps.queue = undefined;
  await w.run(5);
  assert.deepEqual(got.map((g) => g.body.event), ['broadcast_tick_error']);
  w.deps.queue = queue;
  await w.db.prepare("UPDATE campaign_recipients SET state = 'planned', enqueued_at = NULL WHERE state = 'enqueued'").run();
  await w.run(2);
  w.deps.queue = undefined;
  await w.run(3);
  assert.deepEqual(got.map((g) => g.body.event), ['broadcast_tick_error', 'broadcast_tick_error']);
  // 人工暫停、續寄（以為修好了）卻還在錯：再通知一次
  assert.ok((await pauseCampaign(w.db, 'e-1', 'look into it', w.now)).ok);
  assert.ok((await resume(w, 'e-1')).ok);
  await w.run(3);
  assert.equal(got.length, 3);
});

test('Worker 預設接線：排程與 Queue 兩條路都用同一個告警出口', async () => {
  const w = await makeWorld({ members: 1 });
  const { got, fetchFn } = receiver();
  const deps = broadcastDeps({ DB: w.db, MARKETING_DOMAIN: DOMAIN, BROADCAST: {}, NEWSLETTER_POSTMAN: 'fake', UNSUB_ALERT_WEBHOOK: HOOK } as never)!;
  const original = globalThis.fetch;
  globalThis.fetch = fetchFn;
  try {
    await deps.alert!({ level: 'red', code: 'queue_stalled', campaign: 'a', message: 'campaign a paused: brake:queue_stalled' });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(got.length, 1);
});
