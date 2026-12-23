'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openPlatform } = require('../src/platform');
const { createApp } = require('../src/app');

/** Starter appen på tilfeldig port med tom database og simulert e-post. */
async function startApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-test-'));
  const platform = openPlatform(dir, { masterKey: require('node:crypto').randomBytes(32) });
  const sent = [];
  const mailer = {
    configured: true,
    from: 'test@example.com',
    async send(msg) { sent.push(msg); return { status: 'sendt' }; },
  };
  const app = createApp({ platform, mailer, sessionSecret: 'test' });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    platform, sent, base, dir,
    /** Databasen til organisasjon nr. 1 (laget som settes opp i testene) */
    get db() { return platform.orgDb(1); },
    close: () => new Promise((r) => server.close(() => { platform.close(); fs.rmSync(dir, { recursive: true, force: true }); r(); })),
  };
}

/** Minimal nettleser: holder på cookie og CSRF-token. */
class Client {
  constructor(base) { this.base = base; this.jar = new Map(); this.csrf = null; this.headers = {}; }
  /** Alle informasjonskapsler som én Cookie-header (økt og enhet). */
  get cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  set cookie(v) { this.jar = new Map(); if (v) for (const p of v.split(';')) { const i = p.indexOf('='); if (i > 0) this.jar.set(p.slice(0, i).trim(), p.slice(i + 1).trim()); } }
  async req(method, url, body, { multipart, json, accept } = {}) {
    const headers = { cookie: this.cookie, ...this.headers };
    if (accept) headers.accept = accept;
    let payload;
    if (body && json) {
      headers['content-type'] = 'application/json';
      headers['x-csrf-token'] = this.csrf;
      payload = JSON.stringify(body);
    } else if (body && multipart) {
      payload = new FormData();
      for (const [k, v] of Object.entries({ _csrf: this.csrf, ...body })) {
        if (v && v.blob) payload.append(k, v.blob, v.name);
        else if (Array.isArray(v)) v.forEach((x) => (x && x.blob ? payload.append(k, x.blob, x.name) : payload.append(k, String(x))));
        else if (v != null) payload.append(k, String(v));
      }
    } else if (body) {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries({ _csrf: this.csrf, ...body })) {
        if (Array.isArray(v)) v.forEach((x) => p.append(k, String(x)));
        else if (v != null) p.append(k, String(v));
      }
      payload = p;
    }
    const res = await fetch(this.base + url, { method, headers, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    const m = /(?:name="_csrf" value|data-csrf)="([^"]+)"/.exec(text);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text, buf, headers: res.headers };
  }
  get(url, opts) { return this.req('GET', url, null, opts); }
  /** GET som ber om JSON (som passkey-skriptet gjør) */
  async getJson(url) { const r = await this.get(url, { accept: 'application/json' }); return { ...r, json: JSON.parse(r.text) }; }
  postJson(url, body) { return this.post(url, body, { json: true }); }
  post(url, body, opts) { return this.req('POST', url, body, opts); }
  /** POST og følg redirect med GET. */
  async submit(url, body, opts) {
    const r = await this.post(url, body, opts);
    if (r.status === 302) return { ...(await this.get(r.location)), redirectedTo: r.location };
    return r;
  }
}

module.exports = { startApp, Client };
