/* ============================================
   云存储访问配置（2026-12-28 起：服务端签名网关）
   ------------------------------------------------------------
   - 桶 music-teaching-media 已设为「私有」，页面里不再放任何阿里云密钥
   - 所有读写都经过 CloudBase 云函数 site-gate 里的签名网关：
       POST  {action: signGet | signPut | list | delete}   （Authorization: Bearer <站点门禁令牌>）
       GET   /gate?t=<令牌>&key=<对象键>  → 302 跳转到临时签名链接（给 <img>/<video> 用）
   - 令牌来自 ../assets/gate.js（localStorage: xy6300.gate.token，12 小时有效）
   ============================================ */
(function () {
    'use strict';

    var GATEWAY = 'https://art-d9giyyspp3921f818-1312774719.ap-shanghai.app.tcloudbase.com/gate';
    var TOKEN_LS = 'xy6300.gate.token';
    /* 旧数据里存的绝对地址（https://<bucket>.<region>.aliyuncs.com/<key>） */
    var ABS_RE = /^https?:\/\/music-teaching-media\.oss-cn-chengdu\.aliyuncs\.com\/(.+)$/;
    /* 存在 OSS 桶里的目录前缀（仓库里自带的 media/… 是站点同源文件，不在此列） */
    var OSS_PREFIX_RE = /^(images|videos|audios|audio|covers|notes)\//;

    function token() {
        try { return localStorage.getItem(TOKEN_LS) || ''; } catch (e) { return ''; }
    }

    function encodeKey(key) {
        return String(key).split('/').map(encodeURIComponent).join('/');
    }

    /* 对象键 → 网关媒体地址（带门禁令牌；令牌放前面，键放最后，方便 <video> 识别扩展名） */
    function mediaUrl(key) {
        return GATEWAY + '?t=' + encodeURIComponent(token()) + '&key=' + encodeKey(key);
    }

    /* 任意存储值 → 可直接放进 src 的地址；外链 / 仓库内相对路径（media/…）原样返回 */
    function displayUrl(value) {
        if (!value || typeof value !== 'string') return value;
        var m = ABS_RE.exec(value);
        if (m) return mediaUrl(m[1]);
        if (OSS_PREFIX_RE.test(value)) return mediaUrl(value);
        return value;
    }

    /* 网关地址 → 对象键（保存回 OSS 时用） */
    function keyOfUrl(value) {
        if (typeof value !== 'string') return value;
        if (value.indexOf(GATEWAY) !== 0) return value;
        var m = /[?&]key=(.+)$/.exec(value);
        if (!m) return value;
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }

    window.OSS_GATE = { GATEWAY: GATEWAY, token: token, mediaUrl: mediaUrl, displayUrl: displayUrl, keyOfUrl: keyOfUrl };
})();
