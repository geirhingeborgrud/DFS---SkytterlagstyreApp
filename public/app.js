// Små forbedringer uten inline-skript (CSP tillater kun skript fra /static).
document.addEventListener('submit', (e) => {
  const msg = e.target.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
});
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-print]');
  if (el) { e.preventDefault(); window.print(); }
  const all = e.target.closest('[data-check-all]');
  if (all) {
    e.preventDefault();
    const box = document.querySelectorAll(`input[name="${all.dataset.checkAll}"]${all.dataset.filter ? `[data-group="${all.dataset.filter}"]` : ''}`);
    const anyOff = [...box].some((b) => !b.checked);
    box.forEach((b) => { b.checked = anyOff; });
  }
});
// Auto-send skjema når et felt med data-autosubmit endres
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-autosubmit]')) e.target.form.submit();
});

// Skjema i steg: <form data-steps [data-start="last"]> med <fieldset class="step" data-title="…">.
// Ett steg vises om gangen, med Neste/Tilbake. Uten JavaScript vises alle feltene som vanlig.
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('form[data-steps]').forEach((form) => {
    const steps = [...form.querySelectorAll('fieldset.step')];
    if (steps.length < 2) return;
    const progress = document.createElement('p');
    progress.className = 'step-progress small';
    progress.setAttribute('aria-live', 'polite');
    form.prepend(progress);
    let current = form.dataset.start === 'last' ? steps.length - 1 : 0;
    const submit = form.querySelector('[data-steps-submit]');
    steps.forEach((fs, i) => {
      const nav = document.createElement('div');
      nav.className = 'step-nav';
      if (i > 0) {
        const back = document.createElement('button');
        back.type = 'button'; back.className = 'secondary'; back.textContent = 'Tilbake';
        back.addEventListener('click', () => show(i - 1));
        nav.append(back);
      }
      if (i < steps.length - 1) {
        const next = document.createElement('button');
        next.type = 'button'; next.textContent = 'Neste';
        next.addEventListener('click', () => {
          const bad = [...fs.querySelectorAll('input, select, textarea')].find((el) => !el.checkValidity());
          if (bad) { bad.reportValidity(); return; }
          show(i + 1);
        });
        nav.append(next);
      } else if (submit) nav.append(submit);
      fs.append(nav);
    });
    // Enter i et felt går til neste steg i stedet for å sende skjemaet for tidlig
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || current === steps.length - 1) return;
      e.preventDefault();
      steps[current].querySelector('.step-nav button:last-child').click();
    });
    function show(i) {
      current = i;
      steps.forEach((fs, j) => { fs.hidden = j !== i; });
      progress.textContent = `Steg ${i + 1} av ${steps.length}${steps[i].dataset.title ? ` – ${steps[i].dataset.title}` : ''}`;
      const first = steps[i].querySelector('input:not([type=hidden]):not([readonly]), select, textarea');
      if (first) first.focus();
    }
    show(current);
  });
});

// Marker hele teksten i skrivebeskyttede lenkefelt ved klikk (lett å kopiere)
document.addEventListener('focusin', (e) => {
  if (e.target.matches && e.target.matches('[data-select-all]')) e.target.select();
});

// Forsiden på mobil: seksjoner med lavere prioritet starter lukket (de kan åpnes med ett trykk)
if (window.matchMedia && window.matchMedia('(max-width: 700px)').matches) {
  document.querySelectorAll('details[data-mobile-collapse]').forEach((d) => { d.open = false; });
}

// Antall uleste varsler som merke på appikonet.
// - iOS-appen (StyreAppen) får antallet via en meldingskanal og setter merket selv.
// - Nettleser-app lagt til på hjemskjermen bruker Badging API der det finnes.
document.addEventListener('DOMContentLoaded', () => {
  const raw = document.body.dataset.unread;
  const loggedIn = raw !== undefined && raw !== '';
  const unread = loggedIn ? Number(raw) || 0 : 0;
  const ios = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.styreapp;
  if (ios) ios.postMessage({ unread, loggedIn });
  if (loggedIn && 'setAppBadge' in navigator) {
    (unread ? navigator.setAppBadge(unread) : navigator.clearAppBadge()).catch(() => {});
  }
});
