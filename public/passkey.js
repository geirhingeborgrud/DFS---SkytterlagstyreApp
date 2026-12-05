'use strict';
// Passkeys (WebAuthn) i nettleseren: henter valg fra serveren, spør enheten, og sender svaret tilbake.
(function () {
  const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

  async function run(box) {
    const err = box.querySelector('[data-passkey-error]');
    const btn = box.querySelector('[data-passkey-start]');
    err.hidden = true;
    btn.disabled = true;
    try {
      const r = await fetch(box.dataset.options, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
      const o = await r.json();
      if (r.status === 401 && o.reauth) { location.href = o.reauth; return; }
      if (!r.ok) throw new Error(o.error || 'Kunne ikke starte.');
      o.challenge = dec(o.challenge);
      let payload;
      if (box.dataset.passkey === 'registrer') {
        o.user.id = dec(o.user.id);
        o.excludeCredentials = (o.excludeCredentials || []).map((c) => ({ ...c, id: dec(c.id) }));
        const cred = await navigator.credentials.create({ publicKey: o });
        const nameInput = box.querySelector('[data-passkey-name]');
        payload = {
          id: cred.id,
          name: nameInput ? nameInput.value : '',
          response: { clientDataJSON: enc(cred.response.clientDataJSON), attestationObject: enc(cred.response.attestationObject) },
        };
      } else {
        o.allowCredentials = (o.allowCredentials || []).map((c) => ({ ...c, id: dec(c.id) }));
        const cred = await navigator.credentials.get({ publicKey: o });
        payload = {
          id: cred.id,
          response: {
            clientDataJSON: enc(cred.response.clientDataJSON),
            authenticatorData: enc(cred.response.authenticatorData),
            signature: enc(cred.response.signature),
            userHandle: cred.response.userHandle ? enc(cred.response.userHandle) : null,
          },
        };
      }
      const done = await fetch(box.dataset.submit, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': box.dataset.csrf },
        body: JSON.stringify(payload),
      });
      if (done.status === 401) {
        const j = await done.json().catch(() => ({}));
        if (j.reauth) { location.href = j.reauth; return; }
      }
      location.href = done.url;
    } catch (e) {
      err.textContent = e && e.name === 'NotAllowedError' ? 'Avbrutt eller tidsavbrudd. Prøv igjen.' : (e.message || 'Noe gikk galt.');
      err.hidden = false;
      btn.disabled = false;
    }
  }

  if (!window.PublicKeyCredential || !navigator.credentials) return;
  for (const box of document.querySelectorAll('[data-passkey]')) {
    box.hidden = false;
    box.querySelector('[data-passkey-start]').addEventListener('click', () => run(box));
  }
}());
