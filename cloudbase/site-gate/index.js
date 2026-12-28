'use strict';
/*
 * 站点统一门禁（服务端验密码）
 * ------------------------------------------------------------------
 * 解决的核心问题：静态站点的"前端锁"只是帘子——源码公开、接口裸奔。
 * 本函数把三件事放到服务端：
 *   1. 密码校验：只存 scrypt 哈希，绝不存明文；带 IP 限流防爆破
 *   2. 令牌签发/校验：登录成功发短期 JWT（HS256），数据接口认令牌
 *   3. 私密入口下发：外人 curl 不到任何私密页面的名字和地址
 *
 * 动作（POST JSON { action, ... }）：
 *   login    { password }            → 校验通过发 { token, expiresAt }
 *   verify   { }  + Authorization    → 令牌是否有效（前端每次进私密页先问）
 *   change   { oldPassword, newPassword } → 改密码（使旧令牌立即失效）
 *   menu     { }  + Authorization    → 返回私密入口列表（源码里没有这些名字）
 *
 * 密码哈希来源优先级：数据库 site_gate.__account__ > 环境变量 SITE_GATE_HASH。
 * 首次部署把初始哈希放环境变量；改密码后写数据库，之后以数据库为准。
 * 令牌里带 pwd 指纹（哈希前 16 位），改密码后旧令牌全部失效。
 *
 * 环境变量（都不进公开仓库）：
 *   SITE_GATE_SECRET   JWT 签名密钥（>=32 字符）
 *   SITE_GATE_HASH     初始密码的 scrypt 哈希
 */
const crypto = require('node:crypto');
const cloudbase = require('@cloudbase/node-sdk');
const oss = require('./oss-gateway');   // 私有桶签名网关（/gate 同一路由，见 oss-gateway.js）

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });
const db = app.database();
const TOKEN_TTL = 12 * 60 * 60;                 // 12 小时
const ACCOUNT_DOC = '__account__';
const SEC_COLLECTION = 'site_gate';
const MAX_BODY = 40000;
const ALLOWED_ORIGINS = new Set([
  'https://www.xy6300.cc',
  'https://xy6300.cc',
  'http://www.xy6300.cc',
  'http://xy6300.cc',
  'https://piol911.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:8785',
  'http://127.0.0.1:8781',
  'file://',                                    // 本地双击打开
  'null'                                        // 浏览器 file:// 下 fetch 发的 Origin 就是 null
]);

function headers(event) {
  const source = event.headers || (event.requestContext && event.requestContext.http && event.requestContext.http.headers) || {};
  return Object.fromEntries(Object.entries(source).map(([k, v]) => [k.toLowerCase(), v]));
}
function methodOf(event) {
  return String(event.httpMethod || (event.requestContext && event.requestContext.http && event.requestContext.http.method) || 'POST').toUpperCase();
}
function bodyOf(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (typeof raw === 'object') return raw;
  return JSON.parse(raw);
}
function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff'
  };
}
function reply(status, payload, origin) {
  return { statusCode: status, headers: cors(origin), body: JSON.stringify(payload) };
}
function b64url(input) { return Buffer.from(input).toString('base64url'); }

function secretOf() {
  const s = process.env.SITE_GATE_SECRET;
  if (!s || s.length < 32) throw new Error('SITE_GATE_SECRET 未配置或长度不足 32');
  return s;
}

function signToken(fingerprint) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: 'xy6300-gate', sub: 'owner', fp: fingerprint,
    iat: now, exp: now + TOKEN_TTL, jti: crypto.randomBytes(12).toString('hex')
  }));
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secretOf()).update(data).digest('base64url');
  return { token: `${data}.${sig}`, expiresAt: (now + TOKEN_TTL) * 1000 };
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const data = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac('sha256', secretOf()).update(data).digest();
  let actual;
  try { actual = Buffer.from(parts[2], 'base64url'); } catch (e) { return null; }
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (p.iss !== 'xy6300-gate' || p.sub !== 'owner') return null;
    if (Number(p.exp) <= Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch (e) { return null; }
}

function parseHash(value) {
  const parts = String(value || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  return { n: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]), salt: Buffer.from(parts[4], 'hex'), hash: Buffer.from(parts[5], 'hex') };
}
function hashSecret(auth, salt, length) {
  return crypto.scryptSync(String(auth || ''), salt, length, { N: 16384, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
}
function fingerprint(hash) { return crypto.createHash('sha256').update(String(hash)).digest('hex').slice(0, 16); }

async function loadHash() {
  try {
    const r = await db.collection(SEC_COLLECTION).doc(ACCOUNT_DOC).get();
    const doc = r.data && r.data[0];
    if (doc && doc.hash) return doc.hash;
  } catch (e) { /* 集合可能还没有 */ }
  return String(process.env.SITE_GATE_HASH || '').trim();
}
function checkPassword(auth, hash) {
  const c = parseHash(hash);
  if (!c || !c.salt.length || !c.hash.length) return false;
  const actual = hashSecret(auth, c.salt, c.hash.length);
  return actual.length === c.hash.length && crypto.timingSafeEqual(actual, c.hash);
}

function clientIp(event) {
  const h = headers(event);
  const ip = String(h['x-forwarded-for'] || h['x-real-ip'] || 'unknown').split(',')[0].trim();
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0, 32);
}
async function getAttempt(ipHash) {
  try { const r = await db.collection(SEC_COLLECTION).doc(ipHash).get(); return (r.data && r.data[0]) || null; }
  catch (e) { return null; }
}
async function setAttempt(ipHash, data) {
  /* 限流是"加分项"：写库失败（集合未建、权限不足）不能影响登录判断本身 */
  try { await db.collection(SEC_COLLECTION).doc(ipHash).set(data); }
  catch (e) { console.warn('限流记录写入失败（已忽略）', e && e.message); }
}
async function enforceRate(event) {
  const rec = await getAttempt(clientIp(event));
  if (rec && Number(rec.lockedUntil) > Date.now()) {
    const e = new Error('尝试次数过多，请 10 分钟后再试'); e.statusCode = 429; throw e;
  }
}
async function recordResult(event, ok) {
  const key = clientIp(event);
  const cur = await getAttempt(key);
  if (ok) { if (cur) await setAttempt(key, { failures: 0, lockedUntil: 0, updatedAt: Date.now() }); return; }
  const failures = Number(cur && cur.failures || 0) + 1;
  await setAttempt(key, { failures, lockedUntil: failures >= 5 ? Date.now() + 10 * 60 * 1000 : 0, updatedAt: Date.now() });
}

function tokenFrom(event, body) {
  const h = headers(event);
  let t = h.authorization || '';
  if (/^Bearer\s+/i.test(t)) t = t.replace(/^Bearer\s+/i, '');
  else t = '';
  return t || String((body && body.token) || '');
}
function requireValid(event, body) {
  const p = verifyToken(tokenFrom(event, body));
  if (!p) { const e = new Error('登录已过期，请重新解锁'); e.statusCode = 401; throw e; }
  return p;
}

/* 私密入口：从数据库读，外人无令牌拿不到；源码与公开仓库里都没有这些名字 */
const DEFAULT_MENU = [
  { name: '无边画布', href: 'canvas/', desc: '私人创作空间' },
  { name: '音乐工作台', href: 'music/', desc: '教学演示台' },
  { name: '加密笔记', href: 'notes/', desc: '离线优先笔记' }
];
async function getMenu() {
  try {
    const r = await db.collection(SEC_COLLECTION).doc('menu').get();
    const doc = r.data && r.data[0];
    if (doc && Array.isArray(doc.items)) return doc.items;
  } catch (e) { /* 忽略 */ }
  return DEFAULT_MENU;
}

exports.main = async function main(event) {
  const origin = headers(event).origin || '';
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return { statusCode: 403, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ok: false, error: 'Origin not allowed' }) };
  }
  if (methodOf(event) === 'OPTIONS') return reply(204, {}, origin);

  /* 媒体读取（<img>/<video> 或 fetch）：GET /gate?t=<令牌>&key=<对象键> → 302 到临时签名链接 */
  if (methodOf(event) === 'GET' || methodOf(event) === 'HEAD') {
    const q = oss.queryOf(event);
    const tk = String(q.t || '');
    const auth = verifyToken(tk) ? { kind: 'gate' } : (oss.verifyNotesToken(tk) ? { kind: 'notes' } : null);
    if (!auth) return { statusCode: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': origin || '*' }, body: JSON.stringify({ ok: false, error: 'forbidden' }) };
    return oss.mediaRedirect(q.key, auth, origin, methodOf(event) === 'HEAD');
  }

  if (methodOf(event) !== 'POST') return reply(405, { ok: false, error: 'Method not allowed' }, origin);
  if (typeof event.body === 'string' && event.body.length > MAX_BODY) return reply(413, { ok: false, error: '请求过大' }, origin);

  try {
    const body = bodyOf(event);
    const action = String(body.action || '');

    /* 私有桶签名网关：signGet / signPut / list / delete（认门禁令牌，也认笔记令牌） */
    if (action === 'signGet' || action === 'signPut' || action === 'list' || action === 'delete') {
      const tk = tokenFrom(event, body);
      const auth = verifyToken(tk) ? { kind: 'gate' } : (oss.verifyNotesToken(tk) ? { kind: 'notes' } : null);
      if (!auth) return reply(401, { ok: false, error: '需要有效的令牌' }, origin);
      try {
        return reply(200, await oss.run(action, body, auth), origin);
      } catch (e) {
        console.error(e);
        return reply(e.statusCode || 500, { ok: false, error: e.statusCode ? e.message : '云存储网关错误' }, origin);
      }
    }

    if (action === 'login') {
      await enforceRate(event);
      const hash = await loadHash();
      if (!checkPassword(body.password, hash)) {
        await recordResult(event, false);
        return reply(401, { ok: false, error: '密码不对' }, origin);
      }
      await recordResult(event, true);
      return reply(200, { ok: true, ...signToken(fingerprint(hash)) }, origin);
    }

    if (action === 'verify') {
      const p = verifyToken(tokenFrom(event, body));
      return reply(200, { ok: !!p, expiresAt: p ? p.exp * 1000 : 0 }, origin);
    }

    if (action === 'menu') {
      requireValid(event, body);
      return reply(200, { ok: true, items: await getMenu() }, origin);
    }

    if (action === 'change') {
      requireValid(event, body);
      const hash = await loadHash();
      if (!checkPassword(body.oldPassword, hash)) return reply(401, { ok: false, error: '旧密码不对' }, origin);
      const np = String(body.newPassword || '');
      if (np.length < 8) return reply(400, { ok: false, error: '新密码至少 8 位' }, origin);
      const salt = crypto.randomBytes(24);
      const nh = `scrypt$16384$8$1$${salt.toString('hex')}$${hashSecret(np, salt, 32).toString('hex')}`;
      await db.collection(SEC_COLLECTION).doc(ACCOUNT_DOC).set({ hash: nh, updatedAt: Date.now() });
      return reply(200, { ok: true, ...signToken(fingerprint(nh)) }, origin);
    }

    return reply(400, { ok: false, error: '未知操作' }, origin);
  } catch (error) {
    console.error(error);
    return reply(error.statusCode || 500, { ok: false, error: error.statusCode ? error.message : '服务器内部错误' }, origin);
  }
};
