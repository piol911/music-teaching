/**
 * 画布云同步中转函数
 *
 * GET  /sync?key=<空间码>                       读取云端画布
 * GET  /sync?img=<空间码>:<hash>                读取图片（服务端代读，桶保持私有）
 * POST /sync        (JSON)  { key, data }       写入画布
 * POST /sync?put=<空间码>&ct=<mime>  (二进制)    上传图片，返回 { id, url }
 *
 * ⚠️ 上传图片为什么必须走二进制请求体：
 *    云函数对「文本类型」请求体（application/json 等）只允许 100KB，
 *    对「其他类型」（application/octet-stream 等）允许 6MB。
 *    图片塞进 JSON 会直接 413 EXCEED_MAX_PAYLOAD_SIZE。
 *    二进制还有个附带好处：比 base64 少 33% 的体积。
 *
 * 其余设计要点：
 * - 前端只跟这一个接口打交道，不需要 SDK / 登录 / 任何密钥
 * - 图片存进云存储但桶保持私有：由本函数读出来再吐给浏览器，
 *   既不用「公共读」（会暴露整个桶），也不用临时链接（会过期）
 * - 图片内容按 sha1 命名，同图重复上传会复用，天然去重
 */
const tcb = require('@cloudbase/node-sdk');
const crypto = require('crypto');

const app = tcb.init({ env: tcb.SYMBOL_CURRENT_ENV });
const db = app.database();
const COLL = 'wb_canvas';
const IMG_DOC = 'img:';                 // 图片元数据文档 _id 前缀（空间码不含冒号，不会冲突）
const MAX_IMG = 3 * 1024 * 1024;        // 单张图片上限 3MB（平台侧约 2~4MB，留点余量）
/* 云存储的 CDN 域名。图片优先直连它（走 CDN 缓存，快且不占函数调用）；
   由本函数返回给前端，前端就不用自己拼路径。万一它不可达，前端会回落到 ?img= 代读。 */
const CDN = 'https://6172-art-d9giyyspp3921f818-1312774719.tcb.qcloud.la';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function reply(code, obj) {
  return { statusCode: code, headers: CORS, body: JSON.stringify(obj) };
}

/* ============================================================
   门禁：读写画布必须带 site-gate 签发的令牌。
   与 site-gate 共用环境变量 SITE_GATE_SECRET，验签算法一致。
   令牌可从 Authorization 头或 ?t= 传入（后者给 <img src> 用）。
   ============================================================ */
const b64url = s => Buffer.from(s).toString('base64url');
function verifyGate(token) {
  if (!token || !process.env.SITE_GATE_SECRET) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  const data = parts[0] + '.' + parts[1];
  let expected, actual;
  try {
    expected = crypto.createHmac('sha256', process.env.SITE_GATE_SECRET).update(data).digest();
    actual = Buffer.from(parts[2], 'base64url');
  } catch (e) { return false; }
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return p.iss === 'xy6300-gate' && p.sub === 'owner' && Number(p.exp) > Math.floor(Date.now() / 1000);
  } catch (e) { return false; }
}
function gateToken(event) {
  const h = event.headers || {};
  let t = h.authorization || h.Authorization || '';
  if (/^Bearer\s+/i.test(t)) t = t.replace(/^Bearer\s+/i, '');
  else t = '';
  const q = event.queryStringParameters || {};
  return t || String(q.t || '');
}

function validKey(k) {
  return typeof k === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(k);
}

function imgDocId(room, hash) {
  return IMG_DOC + room + ':' + hash;
}

/** "空间码:hash" → { room, hash } */
function parseImgRef(v) {
  const s = String(v || '');
  const i = s.lastIndexOf(':');
  if (i <= 0) return null;
  const room = s.slice(0, i);
  const hash = s.slice(i + 1);
  if (!validKey(room) || !/^[0-9a-f]{16,40}$/.test(hash)) return null;
  return { room, hash };
}

/** 取单条文档，不存在时返回 null（不同 SDK 版本行为不一致，统一兜住） */
async function getDoc(id) {
  try {
    const res = await db.collection(COLL).doc(id).get();
    return (res && res.data && res.data[0]) || null;
  } catch (e) {
    return null;
  }
}

/** 把图片字节存进云存储，返回给前端的引用信息 */
async function storeImage(room, ct, ext, buf) {
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 24);
  const id = room + ':' + hash;
  const cloudPath = `canvas/${room}/${hash}.${ext}`;
  const old = await getDoc(imgDocId(room, hash));
  if (!old || !old.fileID) {
    const up = await app.uploadFile({ cloudPath, fileContent: buf });
    await db.collection(COLL).doc(imgDocId(room, hash)).set({
      fileID: up.fileID, ct, size: buf.length, room, cloudPath, updatedAt: Date.now(),
    });
  }
  return { ok: true, id, path: cloudPath, url: CDN + '/' + cloudPath, size: buf.length };
}

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

exports.main = async event => {
  const method = (event.httpMethod || (event.requestContext && event.requestContext.httpMethod) || 'GET').toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  /* 门禁：所有数据读写都要有效令牌，挡住"知道接口地址就能 curl 画布" */
  if (!verifyGate(gateToken(event))) {
    return reply(401, { error: '需要解锁后访问', needUnlock: true });
  }

  const q = event.queryStringParameters || {};

  try {
    /* ---------- 读图片：服务端代读，二进制返回 ---------- */
    if (method === 'GET' && q.img) {
      const ref = parseImgRef(q.img);
      if (!ref) return reply(400, { error: 'bad img' });
      const row = await getDoc(imgDocId(ref.room, ref.hash));
      if (!row || !row.fileID) return reply(404, { error: 'not found' });
      const dl = await app.downloadFile({ fileID: row.fileID });
      const buf = dl && dl.fileContent;
      if (!buf || !buf.length) return reply(500, { error: 'empty' });
      return {
        statusCode: 200,
        headers: {
          'Content-Type': row.ct || 'image/jpeg',
          // 内容按哈希寻址、永不变更 → 声明长缓存（默认域名会被 CDN 改写成 no-store，
          // 但换成自有域名后这行才真正生效）
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
        },
        isBase64Encoded: true,
        body: Buffer.from(buf).toString('base64'),
      };
    }

    /* ---------- 读画布 ---------- */
    if (method === 'GET') {
      const key = String(q.key || '').trim();
      if (!validKey(key)) return reply(400, { error: 'bad key' });
      const row = await getDoc(key);
      if (!row) return reply(200, { data: null, updatedAt: 0 });
      return reply(200, { data: row.data || null, updatedAt: row.updatedAt || 0 });
    }

    if (method === 'POST') {
      /* ---------- 上传图片（二进制请求体） ---------- */
      if (q.put) {
        const room = String(q.put).trim();
        if (!validKey(room)) return reply(400, { error: 'bad room' });
        const ct = String(q.ct || 'image/jpeg').toLowerCase();
        const ext = MIME_EXT[ct];
        if (!ext) return reply(400, { error: 'bad type' });

        let buf = null;
        if (event.isBase64Encoded && event.body) buf = Buffer.from(String(event.body), 'base64');
        else if (event.body) buf = Buffer.from(String(event.body), 'binary');

        if (!buf || !buf.length) return reply(400, { error: 'empty image' });
        if (buf.length > MAX_IMG) return reply(413, { error: 'image too large' });
        return reply(200, await storeImage(room, ct, ext, buf));
      }

      /* ---------- 写画布 ---------- */
      let body = event.body || '{}';
      if (event.isBase64Encoded) body = Buffer.from(body, 'base64').toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (e) {
        return reply(400, { error: 'bad json' });
      }
      const key = String((parsed && parsed.key) || '').trim();
      if (!validKey(key)) return reply(400, { error: 'bad key' });
      const payload = { data: (parsed && parsed.data) || null, updatedAt: Date.now() };
      await db.collection(COLL).doc(key).set(payload);
      return reply(200, { ok: true, updatedAt: payload.updatedAt });
    }

    return reply(405, { error: 'method not allowed' });
  } catch (e) {
    return reply(500, { error: String((e && e.message) || e) });
  }
};
