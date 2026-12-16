/* Clean Bins 360 — account login (magic link + password error display) */
(function () {
  'use strict';
  // show password-login failure / rate-limit (redirected back with ?error=...)
  var err = document.getElementById('account-error');
  if (err && /[?&]error=rate/.test(location.search)) {
    err.textContent = 'Too many attempts. Please wait a few minutes and try again.';
    err.style.display = 'block';
  } else if (err && /[?&]error=1/.test(location.search)) {
    err.style.display = 'block';
  }
  var f = document.getElementById('account-login-form');
  if (!f) return;
  var msg = document.getElementById('account-login-msg');
  var backend = (f.getAttribute('data-backend') || '').replace(/\/$/, '');
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    var email = (f.querySelector('[name=email]').value || '').trim();
    if (!email) return;
    if (!backend) { msg.className = 'form-error'; msg.textContent = 'Login isn’t configured yet.'; return; }
    var btn = f.querySelector('button');
    btn.disabled = true; btn.textContent = 'Sending…';
    fetch(backend + '/api/auth-request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email })
    }).then(function () {
      f.style.display = 'none';
      msg.className = 'form-success';
      msg.textContent = 'If you have an account, we’ve emailed you a secure login link. Check your inbox (and spam).';
    }).catch(function () {
      btn.disabled = false; btn.textContent = 'Email me a login link';
      msg.className = 'form-error'; msg.textContent = 'Something went wrong — please try again.';
    });
  });
})();
