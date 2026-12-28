'use strict';
/* ============================================================
   oss-gateway — 阿里云 OSS 私有桶的「签名网关」
   由 site-gate 云函数加载（同一个 /gate 路由）。

   背景（2026-12-28）：music-teaching-media 桶改为私有，页面里不再放任何 AK。
   页面先通过门禁拿令牌，再来这里换「临时访问权」。

   POST { action: ... }（Authorization: Bearer <令牌>）
     signGet { keys:[...] }        → { ok, urls:{key:签名GET地址} }  1 小时有效
     signPut { key, contentType }  → { ok, url, expires }            10 分钟有效
     list    { prefix }            → { ok, objects:[{name,size,lastModified}] }
     delete  { keys:[...] }        → { ok, done, failed }
   GET  ?t=<令牌>&key=<对象键>       → 302 到签名 GET 地址（给 <img>/<video> 用）

   令牌两种都认：站点门禁令牌（iss=xy6300-gate，全键可用）；
   笔记令牌（iss=xy6300-notes，只能 notes/attachments/ 前缀）。
   环境变量：OSS_AK / OSS_SK / NOTES_JWT_SECRET（三者在 site-gate 上）
   ============================================================ */
const crypto = require('node:crypto');

const BUCKET = 'music-teaching-media';
const REGION = 'oss-cn-chengdu';
const HOST = 'https://' + BUCKET + '.' + REGION + '.aliyuncs.com';
const GET_TTL = 3600;
const PUT_TTL = 600;
const MAX_KEYS = 200;
const NOTES_PREFIX = 'notes/attachments/';

function queryOf(event) { return event.queryStringParameters || event.query || {}; }
function bad(message, statusCode) { const e = new Error(message); e.statusCode = statusCode || 400; return e; }

function encKey(key) { return String(key).split('/').map(encodeURIComponent).join('/'); }
function creds() {
  const id = process.env.OSS_AK; const sk = process.env.OSS_SK;
  if (!id || !sk) throw new Error('OSS_AK / OSS_SK 未配置');
  return { id, sk };
}
/* V1 查询串签名（GET / PUT / DELETE 都能用） */
function signedUrl(method, key, expires, contentType) {
  const { id, sk } = creds();
  const resource = '/' + BUCKET + '/' + encKey(key);
  const sts = [method, '', contentType || '', String(expires), resource].join('\n');
  const sig = crypto.createHmac('sha1', sk).update(sts).digest('base64');
  return HOST + '/' + encKey(key)
    + '?OSSAccessKeyId=' + encodeURIComponent(id)
    + '&Expires=' + expires
    + '&Signature=' + encodeURIComponent(sig);
}
function headerAuth(method, resourcePath) {
  const { id, sk } = creds();
  const date = new Date().toUTCString();
  const sts = [method, '', '', date, resourcePath].join('\n');
  const sig = crypto.createHmac('sha1', sk).update(sts).digest('base64');
  return { Date: date, Authorization: 'OSS ' + id + ':' + sig };
}
function xmlGet(block, tag) {
  const m = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(block);
  return m ? m[1] : '';
}
function xmlUnescape(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function verifyNotesToken(token) {
  const secret = process.env.NOTES_JWT_SECRET;
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest();
  let actual;
  try { actual = Buffer.from(parts[2], 'base64url'); } catch (e) { return null; }
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (p.iss !== 'xy6300-notes' || p.sub !== 'owner') return null;
    if (Number(p.exp) <= Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch (e) { return null; }
}

function badKey(key) {
  if (typeof key !== 'string' || !key || key.length > 512) return true;
  if (key.charAt(0) === '/') return true;
  if (key.indexOf('..') >= 0) return true;
  if (/[\u0000-\u001f\\?#]/.test(key)) return true;
  return false;
}
function allowed(auth, key) {
  if (badKey(key)) return false;
  if (auth.kind === 'notes') return key.indexOf(NOTES_PREFIX) === 0;
  return true;
}

async function listObjects(prefix) {
  const out = [];
  let marker = '';
  for (let page = 0; page < 5; page++) {
    const params = ['delimiter=' + encodeURIComponent('/'), 'max-keys=1000'];
    if (prefix) params.push('prefix=' + encodeURIComponent(prefix));
    if (marker) params.push('marker=' + encodeURIComponent(marker));
    const res = await fetch(HOST + '/?' + params.join('&'), { headers: headerAuth('GET', '/' + BUCKET + '/') });
    if (!res.ok) throw new Error('OSS list HTTP ' + res.status);
    const xml = await res.text();
    for (const part of xml.split('<Contents>').slice(1)) {
      const block = part.split('</Contents>')[0];
      const name = xmlUnescape(xmlGet(block, 'Key'));
      if (!name || name.endsWith('/')) continue;
      out.push({ name: name, size: Number(xmlGet(block, 'Size')) || 0, lastModified: xmlGet(block, 'LastModified') });
    }
    if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml)) break;
    const next = xmlUnescape(xmlGet(xml, 'NextMarker'));
    if (!next) break;
    marker = next;
  }
  return out;
}

async function deleteKeys(keys) {
  let done = 0; let failed = 0;
  for (const key of keys) {
    try {
      const url = signedUrl('DELETE', key, Math.floor(Date.now() / 1000) + 120, '');
      const res = await fetch(url, { method: 'DELETE' });
      if (res.status >= 200 && res.status < 300) done++; else failed++;
    } catch (e) { failed++; }
  }
  return { done: done, failed: failed };
}

/* POST 动作分发；成功返回对象，失败抛带 statusCode 的 Error */
async function run(action, body, auth) {
  if (action === 'signGet') {
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, MAX_KEYS) : [];
    const urls = {};
    const exp = Math.floor(Date.now() / 1000) + GET_TTL;
    for (const key of keys) {
      if (!allowed(auth, String(key))) continue;
      urls[key] = signedUrl('GET', key, exp, '');
    }
    return { ok: true, urls: urls, expires: exp };
  }
  if (action === 'signPut') {
    const key = String(body.key || '');
    if (!allowed(auth, key)) throw bad('对象键不合法或无权访问');
    const type = String(body.contentType || 'application/octet-stream').replace(/[\r\n]/g, '').slice(0, 120) || 'application/octet-stream';
    const exp = Math.floor(Date.now() / 1000) + PUT_TTL;
    return { ok: true, url: signedUrl('PUT', key, exp, type), expires: exp, contentType: type };
  }
  if (action === 'list') {
    if (auth.kind !== 'gate') throw bad('无列目录权限', 403);
    const prefix = String(body.prefix || '');
    if (prefix && badKey(prefix.replace(/\/$/, ''))) throw bad('prefix 不合法');
    return { ok: true, objects: await listObjects(prefix) };
  }
  if (action === 'delete') {
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, MAX_KEYS).map(String) : [];
    for (const key of keys) if (!allowed(auth, key)) throw bad('对象键不合法或无权访问');
    const r = await deleteKeys(keys);
    return { ok: true, done: r.done, failed: r.failed };
  }
  throw bad('未知操作');
}

/* GET / HEAD：?t=<令牌>&key=<键> → 302 到签名 GET 地址 */
function mediaRedirect(key, auth, origin, isHead) {
  key = String(key || '');
  if (!allowed(auth, key)) {
    return { statusCode: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, body: 'bad key' };
  }
  if (isHead) return { statusCode: 200, headers: { 'Cache-Control': 'no-store' }, body: '' };
  const url = signedUrl('GET', key, Math.floor(Date.now() / 1000) + GET_TTL, '');
  return {
    statusCode: 302,
    headers: { Location: url, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': origin || '*', Vary: 'Origin' },
    body: ''
  };
}

module.exports = { verifyNotesToken, run, mediaRedirect, queryOf };
