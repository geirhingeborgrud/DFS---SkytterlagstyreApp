'use strict';
// Kort intro (under 2 sekunder) på innloggingssiden. Vises én gang per nettleserøkt,
// kan hoppes over, og vises ikke når brukeren har bedt om redusert bevegelse.
(function () {
  var root = document.documentElement;
  var seen = false;
  try { seen = sessionStorage.getItem('styreappen-intro') === '1'; sessionStorage.setItem('styreappen-intro', '1'); } catch (e) { seen = true; }
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (seen || reduce) return;
  root.classList.add('sa-intro');
  var end = function () { root.classList.remove('sa-intro'); };
  var timer = setTimeout(end, 2000);
  document.addEventListener('DOMContentLoaded', function () {
    var skip = document.querySelector('[data-intro-skip]');
    if (skip) skip.addEventListener('click', function () { clearTimeout(timer); end(); var f = document.getElementById('email'); if (f) f.focus(); });
  });
})();
