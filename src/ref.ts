// 收件人代號（recipient ref）：每一期、每一位收件人一張簽章券，給信裡連到「別的服務」的連結用（例如每期回饋問卷）。
// 不含信箱明文；別的服務拿到券後，帶自己的查詢口令問郵務室「這張券是哪一期、哪一位」（GET /v1/ref）。
// 不 import cloudflare:*，測試用 Node 內建 SQLite 跑同一份 SQL。簽章鑰匙由呼叫端注入，這裡不放任何值。
//
// 規則：
// - 券＝「這一期寄給這個人」的證明：轉寄出去的信，點的人會被算成原收件人（呼叫端要知道這個限制）。
// - 測試信的收件人編號是 0：券照簽，查詢時回 test: true、contact: null，不對到任何真人。
// - 不設期限；換鑰匙時舊鑰匙放 REF_TOKEN_SECRET_PREVIOUS，過渡期後拿掉。

import { type Db } from './core.ts';

export interface RefClaims {
  campaign: string;
  /** 0＝測試信。 */
  contactId: number;
}

const CAMPAIGN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const ID36 = /^[0-9a-z]{1,13}$/;
const SIG = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_FORMAT = 'r1';
const MIN_SECRET = 16;
/** 查詢口的速度上限（每期回饋最多幾百人點，留餘裕；口令外洩時的上限）。 */
export const REF_LIMITS = { perMinute: 60, perDay: 2000 };

export type RefSecrets = readonly string[];

/** 鑰匙字串整理成清單（現用一把；舊鑰匙逗號分隔）。 */
export function refSecrets(current: string | undefined, previous?: string | undefined): RefSecrets {
  const prev = (previous ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return [current ?? '', ...prev].map((s) => s.trim()).filter(Boolean);
}

const b64url = (bytes: ArrayBuffer): string => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const hmacKey = (secret: string, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

/** 簽一張收件人代號。沒有鑰匙或鑰匙太短＝丟錯。 */
export async function signRef(secrets: RefSecrets, claims: RefClaims): Promise<string> {
  const secret = secrets[0];
  if (!secret || secret.length < MIN_SECRET) throw new Error('ref_secret_missing_or_short');
  if (typeof claims.campaign !== 'string' || !CAMPAIGN_ID.test(claims.campaign)) throw new Error('bad_campaign');
  if (!Number.isSafeInteger(claims.contactId) || claims.contactId < 0) throw new Error('bad_contact');
  const payload = [TOKEN_FORMAT, claims.campaign, claims.contactId.toString(36)].join('.');
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), new TextEncoder().encode(payload));
  return `${payload}.${b64url(sig)}`;
}

/** 驗收件人代號；格式、簽章任一不對都回 null，不說哪裡錯。 */
export async function verifyRef(secrets: RefSecrets, token: unknown): Promise<RefClaims | null> {
  if (typeof token !== 'string' || token.length > 120) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [fmt, campaign, id36, sig] = parts;
  if (fmt !== TOKEN_FORMAT || !CAMPAIGN_ID.test(campaign) || !ID36.test(id36) || !SIG.test(sig)) return null;
  const contactId = parseInt(id36, 36);
  if (!Number.isSafeInteger(contactId) || contactId < 0 || contactId.toString(36) !== id36) return null;
  const sigBytes = fromB64url(sig);
  if (b64url(sigBytes.buffer) !== sig) return null;
  const payload = parts.slice(0, 3).join('.');
  for (const secret of secrets) {
    if (!secret || secret.length < MIN_SECRET) continue;
    if (await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), sigBytes, new TextEncoder().encode(payload))) return { campaign, contactId };
  }
  return null;
}

export interface RefLookup {
  campaign: { id: string; subject: string; list: string };
  /** 測試信（編號 0）＝null。 */
  contact: { id: number; email: string; name: string | null; status: 'subscribed' | 'unsubscribed' | null } | null;
  test: boolean;
}

/** 查券對應的期別與收件人。券不對、期別不存在、收件人不存在都回 null。 */
export async function lookupRef(db: Db, secrets: RefSecrets, token: unknown): Promise<RefLookup | null> {
  const claims = await verifyRef(secrets, token);
  if (!claims) return null;
  const c = await db.prepare('SELECT id, subject, list_id FROM campaigns WHERE id = ?').bind(claims.campaign).first<{ id: string; subject: string; list_id: string }>();
  if (!c) return null;
  const campaign = { id: c.id, subject: c.subject, list: c.list_id };
  if (claims.contactId === 0) return { campaign, contact: null, test: true };
  const p = await db
    .prepare('SELECT c.id, c.email, c.name, m.status FROM contacts c LEFT JOIN list_members m ON m.contact_id = c.id AND m.list_id = ? WHERE c.id = ?')
    .bind(c.list_id, claims.contactId)
    .first<{ id: number; email: string; name: string | null; status: 'subscribed' | 'unsubscribed' | null }>();
  if (!p) return null;
  return { campaign, contact: { id: p.id, email: p.email, name: p.name ?? null, status: p.status ?? null }, test: false };
}
