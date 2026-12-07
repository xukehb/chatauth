// Pure-JS SHA-1 + HMAC + TOTP (RFC 4226 / 6238). No dependencies, works in
// service worker, content script and Node (tests). Secrets never leave the device.
(function (global) {
  'use strict';

  function sha1(bytes) {
    // bytes: Uint8Array -> Uint8Array(20)
    const ml = bytes.length;
    const withPad = new Uint8Array((((ml + 9 + 63) >> 6) << 6));
    withPad.set(bytes);
    withPad[ml] = 0x80;
    const dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, ml * 8, false);
    let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    const w = new Int32Array(80);
    const rol = (x, n) => (x << n) | (x >>> (32 - n));
    for (let off = 0; off < withPad.length; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4, false);
      for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const tmp = (rol(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rol(b, 30); b = a; a = tmp;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    const out = new Uint8Array(20);
    const odv = new DataView(out.buffer);
    [h0, h1, h2, h3, h4].forEach((h, i) => odv.setInt32(i * 4, h, false));
    return out;
  }

  function hmacSha1(key, msg) {
    let k = key;
    if (k.length > 64) k = sha1(k);
    const block = new Uint8Array(64);
    block.set(k);
    const ipad = block.map((b) => b ^ 0x36);
    const opad = block.map((b) => b ^ 0x5c);
    const inner = new Uint8Array(64 + msg.length);
    inner.set(ipad); inner.set(msg, 64);
    const outer = new Uint8Array(64 + 20);
    outer.set(opad); outer.set(sha1(inner), 64);
    return sha1(outer);
  }

  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function base32Decode(str) {
    const clean = String(str || '').toUpperCase().replace(/[\s=-]+/g, '');
    let bits = 0, value = 0;
    const out = [];
    for (const ch of clean) {
      const idx = B32.indexOf(ch);
      if (idx < 0) throw new Error('2FA 密钥不是有效的 Base32');
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
    }
    return new Uint8Array(out);
  }

  function hotp(secretBytes, counter, digits = 6) {
    const msg = new Uint8Array(8);
    const dv = new DataView(msg.buffer);
    dv.setUint32(4, counter >>> 0, false);
    dv.setUint32(0, Math.floor(counter / 4294967296), false);
    const hash = hmacSha1(secretBytes, msg);
    const offset = hash[hash.length - 1] & 0x0f;
    const binary = ((hash[offset] & 0x7f) << 24) | ((hash[offset + 1] & 0xff) << 16) |
      ((hash[offset + 2] & 0xff) << 8) | (hash[offset + 3] & 0xff);
    return String(binary % (10 ** digits)).padStart(digits, '0');
  }

  function totp(secret, timeMs = Date.now(), digits = 6, period = 30) {
    const key = typeof secret === 'string' ? base32Decode(secret) : secret;
    return hotp(key, Math.floor(timeMs / 1000 / period), digits);
  }

  function totpWithRemaining(secret, timeMs = Date.now()) {
    const period = 30;
    const remain = period - (Math.floor(timeMs / 1000) % period);
    // If the code is about to roll over, hand out the next window's code.
    const useMs = remain <= 3 ? timeMs + remain * 1000 : timeMs;
    return { code: totp(secret, useMs), remain };
  }

  const api = { sha1, hmacSha1, base32Decode, hotp, totp, totpWithRemaining };
  global.ChatAuthTotp = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
