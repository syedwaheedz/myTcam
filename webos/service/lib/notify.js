'use strict';
// Sending alerts off the device: Telegram (free, with the clip) and WhatsApp Cloud API
// (the owner's own Meta app). Plain Node http/https, no dependencies (webOS ships old Node).

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var urlMod = require('url');

// POST a body (Buffer) and resolve { status, json, text }.
function post(url, body, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u = urlMod.parse(url);
    var mod = u.protocol === 'http:' ? http : https;
    var req = mod.request({
      method: 'POST', hostname: u.hostname, port: u.port, path: u.path,
      headers: Object.assign({ 'Content-Length': body.length }, headers || {})
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8'), json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, json: json, text: text });
      });
    });
    req.setTimeout(timeoutMs || 60000, function () { req.destroy(new Error('no answer from ' + u.hostname)); });
    req.on('error', reject);
    req.end(body);
  });
}

function postJson(url, obj, headers) {
  return post(url, Buffer.from(JSON.stringify(obj), 'utf8'), Object.assign({ 'Content-Type': 'application/json' }, headers || {}), 20000);
}

// multipart/form-data with text fields and at most one file { field, file, name, type }
function multipart(fields, file) {
  var boundary = '----myTcam' + crypto.randomBytes(8).toString('hex');
  var parts = [];
  Object.keys(fields).forEach(function (k) {
    if (fields[k] === undefined || fields[k] === null) return;
    parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + fields[k] + '\r\n', 'utf8'));
  });
  if (file) {
    parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + file.field + '"; filename="' + file.name +
      '"\r\nContent-Type: ' + file.type + '\r\n\r\n', 'utf8'));
    parts.push(fs.readFileSync(file.file));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from('--' + boundary + '--\r\n', 'utf8'));
  return { body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + boundary };
}

// ---------------- Telegram ----------------
// cfg: { token, chatId }. msg: { text, clip (path to .mp4), snapshot (path to .jpg) }
function telegram(cfg, msg, base) {
  if (!cfg || !cfg.token || !cfg.chatId) return Promise.reject(new Error('Telegram bot token and chat ID are needed'));
  var api = (base || 'https://api.telegram.org') + '/bot' + cfg.token + '/';
  function check(r, what) {
    if (r.json && r.json.ok) return r.json;
    throw new Error('Telegram ' + what + ': ' + ((r.json && r.json.description) || ('HTTP ' + r.status)));
  }
  var text = String(msg.text || '').slice(0, 1000);
  if (msg.clip && fs.existsSync(msg.clip)) {
    var mp = multipart({ chat_id: cfg.chatId, caption: text, supports_streaming: 'true' },
      { field: 'video', file: msg.clip, name: path.basename(msg.clip), type: 'video/mp4' });
    return post(api + 'sendVideo', mp.body, { 'Content-Type': mp.type }).then(function (r) { return check(r, 'video'); })
      .catch(function (e) {
        // The clip could be refused (too big, odd format): fall back to the picture or text.
        return telegram(cfg, { text: text + '\n(video not sent: ' + e.message + ')', snapshot: msg.snapshot }, base);
      });
  }
  if (msg.snapshot && fs.existsSync(msg.snapshot)) {
    var mp2 = multipart({ chat_id: cfg.chatId, caption: text },
      { field: 'photo', file: msg.snapshot, name: path.basename(msg.snapshot), type: 'image/jpeg' });
    return post(api + 'sendPhoto', mp2.body, { 'Content-Type': mp2.type }).then(function (r) { return check(r, 'photo'); });
  }
  return postJson(api + 'sendMessage', { chat_id: cfg.chatId, text: text }).then(function (r) { return check(r, 'message'); });
}

// ---------------- WhatsApp Cloud API ----------------
// cfg: { token, phoneId, to: '919800000000, 9198...', template, lang }
// A message that starts a conversation must be an approved template; its body takes
// three values: {{1}} camera, {{2}} what happened, {{3}} time. Without a template,
// a plain text is sent, which WhatsApp only delivers within 24 h of the person's last message.
// The clip is sent separately (msg.clipOnly) once it is saved; WhatsApp delivers it once the
// person has replied to an alert at least once in the last 24 h.
function whatsapp(cfg, msg, base) {
  if (!cfg || !cfg.token || !cfg.phoneId || !cfg.to) return Promise.reject(new Error('WhatsApp token, phone number ID and recipients are needed'));
  var api = (base || 'https://graph.facebook.com/v21.0') + '/' + cfg.phoneId;
  var auth = { Authorization: 'Bearer ' + cfg.token };
  // Numbers are separated by commas, semicolons or new lines; spaces inside a number are fine.
  var to = String(cfg.to).split(/[,;\n]+/).map(function (s) { return s.replace(/[^0-9]/g, ''); }).filter(Boolean);
  if (!to.length) return Promise.reject(new Error('No WhatsApp recipients'));
  function check(r, what) {
    if (r.status >= 200 && r.status < 300 && r.json && !r.json.error) return r.json;
    throw new Error('WhatsApp ' + what + ': ' + ((r.json && r.json.error && r.json.error.message) || ('HTTP ' + r.status)));
  }
  var p = msg.params || [];
  var media = null;
  function uploadClip() {
    if (media || !msg.clip || !fs.existsSync(msg.clip)) return Promise.resolve(media);
    var mp = multipart({ messaging_product: 'whatsapp', type: 'video/mp4' },
      { field: 'file', file: msg.clip, name: path.basename(msg.clip), type: 'video/mp4' });
    return post(api + '/media', mp.body, Object.assign({ 'Content-Type': mp.type }, auth)).then(function (r) {
      media = check(r, 'clip upload').id; return media;
    }).catch(function () { media = null; return null; });
  }
  var results = [];
  return to.reduce(function (chain, number) {
    return chain.then(function () {
      // msg.clipOnly: the alert already went out; now only the clip follows.
      if (msg.clipOnly) {
        return uploadClip().then(function (id) {
          if (!id) return;
          return postJson(api + '/messages', { messaging_product: 'whatsapp', to: number, type: 'video', video: { id: id, caption: String(msg.text || p[0] || '').slice(0, 1000) } }, auth)
            .then(function (r) { results.push(check(r, 'clip to ' + number)); }, function () {});
        });
      }
      var body = cfg.template
        ? { messaging_product: 'whatsapp', to: number, type: 'template', template: { name: cfg.template, language: { code: cfg.lang || 'en' },
          components: [{ type: 'body', parameters: [p[0] || '-', p[1] || '-', p[2] || '-'].map(function (t) { return { type: 'text', text: String(t).slice(0, 200) }; }) }] } }
        : { messaging_product: 'whatsapp', to: number, type: 'text', text: { body: String(msg.text || '').slice(0, 1000) } };
      return postJson(api + '/messages', body, auth).then(function (r) { results.push(check(r, 'message to ' + number)); });
    });
  }, Promise.resolve()).then(function () { return results; });
}

module.exports = { telegram: telegram, whatsapp: whatsapp, multipart: multipart, post: post };
