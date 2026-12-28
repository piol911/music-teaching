/* ============================================================
   笔记附件的云端存放：阿里云 OSS（桶 music-teaching-media，前缀 notes/attachments/）
   —— 2026-12-28 起桶为私有，页面里不再放 AK：一律经 CloudBase /gate 的签名网关
      · 上传：POST signPut 拿 10 分钟临时链接 → PUT 密文
      · 读取：GET /gate?t=<令牌>&key=<键>（302 到临时签名链接）→ arrayBuffer
      · 删除：POST delete
   用「笔记登录令牌」鉴权 —— 网关只放行 notes/attachments/ 前缀。
   ============================================================ */
(function (root) {
  'use strict';

  const GATEWAY = 'https://art-d9giyyspp3921f818-1312774719.ap-shanghai.app.tcloudbase.com/gate';
  const PREFIX = 'notes/attachments/';
  const TOKEN_KEY = 'xy6300.notes.session';

  function token() {
    try {
      const s = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
      return (s && s.token) || '';
    } catch (e) { return ''; }
  }
  function attachmentKey(id) { return PREFIX + id; }
  function encKey(key) { return String(key).split('/').map(encodeURIComponent).join('/'); }
  function objectUrl(key) {
    return GATEWAY + '?t=' + encodeURIComponent(token()) + '&key=' + encKey(key);
  }

  async function api(action, payload) {
    const res = await fetch(GATEWAY, {
      method: 'POST', cache: 'no-store',
      headers: Object.assign({ 'Content-Type': 'application/json' }, token() ? { Authorization: 'Bearer ' + token() } : {}),
      body: JSON.stringify(Object.assign({ action }, payload || {}))
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* 忽略非 JSON */ }
    if (!res.ok || !data || data.ok === false) throw new Error((data && data.error) || ('签名网关返回 ' + res.status));
    return data;
  }

  async function putAttachment(id, bytes, contentType) {
    const key = attachmentKey(id);
    const type = contentType || 'application/octet-stream';
    const signed = await api('signPut', { key, contentType: type });
    const res = await fetch(signed.url, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
    if (!res.ok) throw new Error('OSS 上传失败：HTTP ' + res.status);
    return { key, url: objectUrl(key) };
  }

  async function getAttachment(id) {
    const res = await fetch(objectUrl(attachmentKey(id)), { cache: 'no-store' });
    if (!res.ok) return null;
    return await res.arrayBuffer();
  }

  async function deleteAttachment(id) {
    try { await api('delete', { keys: [attachmentKey(id)] }); } catch (e) { /* 尽力而为 */ }
  }

  root.NotesOSS = { putAttachment, getAttachment, deleteAttachment, attachmentKey, objectUrl };
})(typeof globalThis !== 'undefined' ? globalThis : this);
