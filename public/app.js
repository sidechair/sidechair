(function () {
  'use strict';
  var DEFAULT_TZ = 'America/New_York';
  var INSURANCE_URL = 'https://www.hiscox.com/small-business-insurance/professional-business-insurance/health-and-wellbeing/beauty/hairdresser';
  var TERMS_VERSION = 'v1';
  var FLAGSHIP_SLUG = 'side-chair';
  var KIND_LABEL = { shift: 'Full day', block: 'Block' };

  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(n % 1 ? 2 : 0); }
  function cents(c) { return money(c / 100); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  // ---- State ----
  var state = {
    me: null, suites: [], suite: null, mine: [], booked: [], date: null, optIdx: 0, chair: null, slot: null,
    agree: false, insure: false, calMonth: null, paying: false, pendingCancel: null, codeSent: false, needsProfile: false,
    owned: [], ownSuiteId: null, owner: null, editingId: null, admin: [], q: '', near: null, nearNote: ''
  };

  function tz() { return state.suite ? state.suite.timezone : DEFAULT_TZ; }
  function hr(h) { var x = h % 24; return (x % 12 || 12) + (x < 12 ? ' am' : ' pm'); }

  // ---- Time, always in the suite's own zone ----
  function tzOffsetMs(utcMs, zone) {
    var parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcMs));
    var g = function (t) { return Number(parts.filter(function (p) { return p.type === t; })[0].value); };
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - utcMs;
  }
  function zonedToUtc(dateStr, hour, zone) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    var naive = Date.UTC(+m[1], +m[2] - 1, +m[3], hour, 0, 0), utc = naive;
    for (var i = 0; i < 3; i++) utc = naive - tzOffsetMs(utc, zone || tz());
    return new Date(utc);
  }
  function fmtTime(d, zone) { return new Intl.DateTimeFormat('en-US', { timeZone: zone || tz(), hour: 'numeric', minute: '2-digit' }).format(new Date(d)); }
  function fmtDay(d, zone) { return new Intl.DateTimeFormat('en-US', { timeZone: zone || tz(), weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(d)); }
  function fmtDayShort(dateStr) { return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(dateStr + 'T12:00:00Z')); }
  function todayStr() { return new Intl.DateTimeFormat('en-CA', { timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  function overlaps(aS, aE, bS, bE) { return aS < bE && bS < aE; }
  function resetDate() { state.date = todayStr(); state.calMonth = state.date.slice(0, 7); }

  // ---- Talking to the server ----
  function api(method, url, body, raw, extraHeaders) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      if (raw) { opts.body = body; opts.headers['Content-Type'] = 'application/octet-stream'; opts.headers['X-Filename'] = raw; }
      else { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
    }
    if (extraHeaders) Object.keys(extraHeaders).forEach(function (k) { opts.headers[k] = extraHeaders[k]; });
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'Something went wrong. Try again.'); e.status = r.status; e.data = j; throw e; }
        return j;
      });
    });
  }
  var toastTimer;
  function toast(msg) { var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 6000); }
  function fail(err) { if (err && err.status === 401) { state.me = null; renderAll(); return; } toast((err && err.message) || 'Something went wrong. Try again.'); }

  // ---- The suite being booked ----
  function option() { return state.suite ? state.suite.options[state.optIdx] || null : null; }
  function policy() { return state.suite ? state.suite.policy : null; }
  function needDocs() {
    var p = policy() || { requireInsurance: true, requireLicense: true };
    var m = state.me, out = [];
    if (!m) return out;
    if (p.requireInsurance && m.docKinds.indexOf('insurance') < 0) out.push('insurance');
    if (p.requireLicense && !m.braidingOnly && m.docKinds.indexOf('license') < 0) out.push('license');
    return out;
  }
  function standingHere() {
    if (!state.me || !state.suite) return null;
    var s = (state.me.standing || []).filter(function (x) { return x.id === state.suite.id; })[0];
    return s || null;
  }
  function gate() {
    var m = state.me;
    if (!state.suite) return { ok: false, msg: 'Pick a suite first.' };
    if (!m) return { ok: false, msg: 'Sign in to book.' };
    if (m.status === 'banned') return { ok: false, msg: 'Your Side Chair account is on hold. Email the suite for help.' };
    var st = standingHere(), mail = state.suite.contactEmail;
    if (st && st.status === 'banned') return { ok: false, msg: 'You can no longer book at this suite. Email ' + mail + ' with questions.' };
    if (st && st.status === 'payment_due') return { ok: false, msg: 'Your last overtime charge here did not go through. Email ' + mail + ' to clear it before booking.' };
    if (!m.termsAccepted) return { ok: false, msg: 'Save your account details first (agree to the rental terms).' };
    var miss = needDocs();
    if (miss.length) return { ok: false, msg: 'Upload your ' + miss.map(function (k) { return k === 'license' ? 'cosmetology license' : 'proof of insurance'; }).join(' and ') + ' first.' };
    return { ok: true, msg: '' };
  }

  function slotTimes(date, idx) { var s = option().slots[idx]; return { start: zonedToUtc(date, s.start), end: zonedToUtc(date, s.end) }; }
  function bookedFor(chair, s, e) {
    var hit = null;
    state.booked.forEach(function (b) { if (b.chair === chair && overlaps(s, e, new Date(b.startsAt), new Date(b.endsAt))) hit = hit && !b.mine ? hit : b; });
    return hit;
  }
  function allChairs() { var a = []; for (var i = 1; i <= state.suite.chairCount; i++) a.push(i); return a; }
  // Which chairs are free for a slot, and the state of the cell ('open', 'booked', 'mine', 'past').
  function slotChairs(date, idx) {
    var t = slotTimes(date, idx), free = [], mineAny = false;
    allChairs().forEach(function (c) { var b = bookedFor(c, t.start, t.end); if (!b) free.push(c); else if (b.mine) mineAny = true; });
    return { t: t, free: free, mine: mineAny };
  }
  function cellState(date, idx, col) {
    var o = option(), sc = slotChairs(date, idx);
    if (sc.t.end <= new Date()) return { st: 'past' };
    if (o.chairs === 1) {
      var c = Number(col), b = bookedFor(c, sc.t.start, sc.t.end);
      return { st: b ? (b.mine ? 'mine' : 'booked') : 'open', chairs: [c] };
    }
    return sc.free.length >= o.chairs ? { st: 'open', chairs: sc.free.slice(0, o.chairs) } : { st: sc.mine ? 'mine' : 'booked' };
  }
  function selection() {
    var o = option();
    if (!o || state.slot == null || !state.chair) return null;
    var cs = cellState(state.date, state.slot, state.chair);
    if (cs.st !== 'open') return null;
    var t = slotTimes(state.date, state.slot);
    return { option: o, chairs: cs.chairs, start: t.start, end: t.end };
  }

  // ---- Browsing suites ----
  function coverUrl(s) { return s.photos && s.photos.length ? '/api/marketplace/photos/' + s.photos[0] : null; }
  function renderMarket() {
    var browsing = !state.suite;
    $('market').hidden = !browsing; $('suiteHead').hidden = browsing;
    $('bookingLayout').hidden = browsing || !state.me;
    $('gallery').hidden = browsing || !(state.suite.photos && state.suite.photos.length);
    if (!browsing) return;
    if (!state.suites.length) { $('suiteGrid').innerHTML = '<div class="empty">' + (state.near || state.q || $('mkType').value ? 'No salons or suites match that search. Try a wider distance.' : 'No salons or suites are listed yet.') + '</div>'; return; }
    $('suiteGrid').innerHTML = state.suites.map(function (s) {
      var img = coverUrl(s), dist = s.distanceMiles == null ? '' : (s.distanceMiles < 1 ? 'Less than 1 mile away' : Math.round(s.distanceMiles) + ' miles away');
      return '<button type="button" class="suitecard" data-suite="' + esc(s.id) + '">' + (img ? '<img class="cover" alt="" loading="lazy" src="' + esc(img) + '">' : '<span class="cover"></span>') +
        '<span class="body"><h3>' + esc(s.name) + '</h3><span class="meta">' + (s.venueType === 'salon' ? 'Salon' : 'Private suite') + ' &middot; ' + esc(s.city + ', ' + s.state) + ' &middot; ' + s.chairCount + (s.chairCount === 1 ? ' chair' : ' chairs') + '</span>' + (dist ? '<span class="dist">' + dist + '</span>' : '') + '<span class="from">From ' + cents(s.fromCents) + '</span></span></button>';
    }).join('');
  }
  function marketQuery() {
    var p = [];
    if (state.q) p.push('q=' + encodeURIComponent(state.q));
    var type = $('mkType').value; if (type) p.push('type=' + type);
    if (state.near) {
      if (state.near.zip) p.push('zip=' + encodeURIComponent(state.near.zip)); else p.push('lat=' + state.near.lat, 'lng=' + state.near.lng);
      p.push('radius=' + encodeURIComponent($('mkRadius').value));
    }
    return p.length ? '?' + p.join('&') : '';
  }
  function loadMarket() {
    $('mkNote').textContent = '';
    return api('GET', '/api/marketplace/suites' + marketQuery()).then(function (j) {
      state.suites = j.suites; renderMarket();
      if (j.searchedNear) $('mkNote').textContent = j.suites.length ? 'Closest first.' : '';
    }).catch(function (e) { $('mkNote').textContent = e.message; });
  }
  function selectSuite(id) {
    return api('GET', '/api/marketplace/suites/' + encodeURIComponent(id)).then(function (j) {
      state.suite = j.suite; state.optIdx = 0; state.slot = null; state.chair = null; state.agree = false; state.insure = false; state.booked = [];
      resetDate();
      history.replaceState(null, '', location.pathname + '?suite=' + encodeURIComponent(j.suite.slug));
      renderAll(); window.scrollTo({ top: 0 });
      return state.me ? loadAvailability() : null;
    }).catch(function (e) { toast(e.message); history.replaceState(null, '', location.pathname); state.suite = null; renderAll(); });
  }
  function leaveSuite() { state.suite = null; history.replaceState(null, '', location.pathname); renderAll(); }

  function renderSuiteInfo() {
    var s = state.suite; if (!s) return;
    var addr = null;
    state.mine.forEach(function (p) { if (p.suite_id === s.id && p.address) addr = p.address; });
    $('suiteInfo').innerHTML = '<div class="suiteinfo"><h2>' + esc(s.name) + '</h2><span class="meta">' + esc(s.city + ', ' + s.state + ' ' + s.zip) + ' &middot; ' + s.chairCount + (s.chairCount === 1 ? ' chair' : ' chairs') + '</span>' +
      (addr ? '<span class="note">Address: ' + esc(addr) + '</span>' : '<span class="note">The street address is shown once you have booked.</span>') +
      (s.description ? '<p>' + esc(s.description) + '</p>' : '') + '</div>';
    $('suiteLink').textContent = 'Share this suite: ' + location.origin + '/?suite=' + s.slug;
    var p = s.policy, rules = ['Leave your space clean for the next professional.'];
    if (p.overtimeCents > 0) rules.push('Go over your time and you get a ' + p.graceMinutes + '-minute grace period. After that, a ' + cents(p.overtimeCents) + ' overtime charge is applied to your card.');
    else rules.push('Please leave on time. The next professional has clients waiting.');
    rules.push('Overtime number ' + p.strikesToBan + ' means you are banned from this suite for poor teamwork.');
    rules.push(p.lateRefundPercent > 0 ? 'Cancel at least ' + p.fullRefundHours + ' hours before your booking for a full refund. Cancel later and you get a ' + p.lateRefundPercent + '% refund.' : 'Cancel at least ' + p.fullRefundHours + ' hours before your booking for a full refund. Later than that, there is no refund.');
    (s.houseRules || '').split('\n').forEach(function (line) { if (line.trim()) rules.push(line.trim()); });
    $('rulesList').innerHTML = rules.map(function (r) { return '<li>' + esc(r) + '</li>'; }).join('') + '<li>You cancel your own booking. If you cannot work out how, email <a href="mailto:' + esc(s.contactEmail) + '" class="help-mail">' + esc(s.contactEmail) + '</a> and the owner will help you cancel. The same refund rules apply.</li>';
    // photos beside the board, and the gallery
    var photos = (s.photos || []).map(function (id) { return '/api/marketplace/photos/' + id; });
    $('suitePhotos').innerHTML = photos.slice(0, 2).map(function (u, i) { return '<figure class="chairphoto"><img alt="Photo ' + (i + 1) + ' of ' + esc(s.name) + '" loading="lazy" src="' + esc(u) + '"></figure>'; }).join('');
    $('galGrid').innerHTML = photos.map(function (u, i) { return '<figure class="gal-item"><img alt="Photo ' + (i + 1) + ' of ' + esc(s.name) + '" loading="lazy" src="' + esc(u) + '"></figure>'; }).join('');
    $('galLinkNote').hidden = photos.length < 1;
    $('eatBox').hidden = s.slug !== FLAGSHIP_SLUG;
    $('gallery').hidden = !((s.photos && s.photos.length) || s.slug === FLAGSHIP_SLUG);
  }

  // ---- Sign-in ----
  function renderAuth() {
    $('signin').hidden = !!state.me;
    $('codeBox').hidden = !state.codeSent;
    $('newBox').hidden = !state.needsProfile;
    $('sendCode').textContent = state.codeSent ? 'Send a new code' : 'Text me a code';
  }
  function wireAuth() {
    $('sendCode').addEventListener('click', function () {
      var btn = this; btn.disabled = true; $('authNote').textContent = '';
      api('POST', '/api/auth/request-code', { phone: $('aPhone').value }).then(function () {
        state.codeSent = true; renderAuth(); $('authNote').textContent = 'Code sent. It can take a few seconds to arrive.'; $('aCode').focus();
      }).catch(function (e) { $('authNote').textContent = e.message; }).then(function () { btn.disabled = false; });
    });
    $('verify').addEventListener('click', function () {
      var btn = this; btn.disabled = true; $('authNote').textContent = '';
      api('POST', '/api/auth/verify', { phone: $('aPhone').value, code: $('aCode').value.trim(), name: $('aName').value, email: $('aEmail').value, accountType: (document.querySelector('input[name=aType]:checked') || {}).value }).then(function () { return loadAll(); })
        .catch(function (e) { if (e.data && e.data.needsProfile) { state.needsProfile = true; renderAuth(); } $('authNote').textContent = e.message; })
        .then(function () { btn.disabled = false; });
    });
    $('signOut').addEventListener('click', function () { api('POST', '/api/auth/logout', {}).catch(function () {}).then(function () { state.me = null; state.codeSent = false; state.needsProfile = false; state.owned = []; state.owner = null; state.mine = []; renderAll(); }); });
  }

  // ---- Account and documents ----
  function renderAccount() {
    var m = state.me, a = $('account'); a.hidden = !m; if (!m) return;
    function fill(id, v) { var el = $(id); if (el !== document.activeElement && !el.dataset.touched) el.value = v || ''; }
    fill('fFull', m.name); fill('fEmail', m.email); $('fPhone').value = m.phone;
    if (!$('fBraid').dataset.touched) $('fBraid').checked = !!m.braidingOnly;
    if (!$('fTerms').dataset.touched) $('fTerms').checked = !!m.termsAccepted;
    if (!$('fSms').dataset.touched) $('fSms').checked = !!m.smsConsent;
    $('acctStatus').textContent = m.termsAccepted ? 'Saved' : 'Not saved yet';
    $('signedAs').textContent = m.name;
    var p = policy() || { requireInsurance: true, requireLicense: true }, braid = $('fBraid').checked;
    $('licStep').hidden = !(p.requireLicense && !braid); $('insStep').hidden = !p.requireInsurance;
    $('licSkip').hidden = true;
    ['license', 'insurance'].forEach(function (k) {
      var have = m.docKinds.indexOf(k) > -1, id = k === 'license' ? 'lic' : 'ins';
      $(id + 'State').textContent = have ? 'Uploaded. Choose a file to replace it.' : 'Not uploaded yet.';
      $(id + 'State').className = 'upstate' + (have ? ' ok' : '');
      $(id + 'Status').textContent = have ? 'Done' : 'Required';
    });
  }
  function wireAccount() {
    ['fFull', 'fEmail', 'fBraid', 'fTerms', 'fSms'].forEach(function (id) { $(id).addEventListener('input', function () { this.dataset.touched = '1'; if (id === 'fBraid') renderAccount(); }); });
    $('acctSave').addEventListener('click', function () {
      var btn = this;
      if (!$('fTerms').checked) { $('acctNote').textContent = 'Agree to the rental terms to continue.'; return; }
      btn.disabled = true; $('acctNote').textContent = '';
      api('PUT', '/api/me/profile', { name: $('fFull').value, email: $('fEmail').value, braidingOnly: $('fBraid').checked })
        .then(function () { return api('POST', '/api/accept-terms', { version: TERMS_VERSION, smsConsent: $('fSms').checked }); })
        .then(function () { ['fFull', 'fEmail', 'fBraid', 'fTerms', 'fSms'].forEach(function (id) { delete $(id).dataset.touched; }); return loadMe(); })
        .then(function () { $('acctNote').textContent = 'Saved.'; renderAll(); })
        .catch(function (e) { $('acctNote').textContent = e.message; fail(e); })
        .then(function () { btn.disabled = false; });
    });
    [['fLic', 'license', 'licNote'], ['fIns', 'insurance', 'insNote']].forEach(function (x) {
      $(x[0]).addEventListener('change', function () {
        var f = this.files && this.files[0], note = $(x[2]); note.textContent = '';
        if (!f) return;
        if (f.size > 6 * 1024 * 1024) { note.textContent = 'That file is over 6 MB. Choose a smaller one.'; this.value = ''; return; }
        note.textContent = 'Uploading...';
        var input = this;
        api('PUT', '/api/me/documents/' + x[1], f, f.name).then(function () { note.textContent = 'Uploaded.'; input.value = ''; return loadMe(); }).then(renderAll)
          .catch(function (e) { note.textContent = e.message; fail(e); });
      });
    });
  }

  // ---- Calendar ----
  function monthRange(ym) {
    var y = +ym.slice(0, 4), m = +ym.slice(5, 7), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: ym + '-01', to: ym + '-' + pad(last), y: y, m: m, last: last, firstDow: new Date(Date.UTC(y, m - 1, 1)).getUTCDay() };
  }
  function dayInfo(dateStr) {
    var o = option(), free = 0, mine = false, total = o.slots.length * state.suite.chairCount, now = new Date();
    o.slots.forEach(function (sl, idx) {
      var t = { start: zonedToUtc(dateStr, sl.start), end: zonedToUtc(dateStr, sl.end) };
      if (t.end <= now) return;
      allChairs().forEach(function (c) { var b = bookedFor(c, t.start, t.end); if (!b) free++; else if (b.mine) mine = true; });
    });
    var last = o.slots[o.slots.length - 1], past = zonedToUtc(dateStr, last.end) <= now;
    return { free: free, mine: mine, past: past, total: total };
  }
  function renderCal() {
    if (!state.suite || !option()) return;
    var r = monthRange(state.calMonth);
    $('calTitle').textContent = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(r.from + 'T12:00:00Z'));
    var h = '', i;
    for (i = 0; i < r.firstDow; i++) h += '<span class="cal-day blank" aria-hidden="true"></span>';
    for (i = 1; i <= r.last; i++) {
      var ds = state.calMonth + '-' + pad(i), info = dayInfo(ds);
      var cls = 'cal-day ' + (info.past ? 'past' : info.free === 0 ? 'full' : info.free === info.total ? 'open' : 'ltd') + (info.mine ? ' mine' : '');
      var label = info.past ? '' : info.free === 0 ? 'Full' : info.free === info.total ? 'Open' : 'Some open';
      h += '<button type="button" class="' + cls + '" data-day="' + ds + '" aria-pressed="' + (ds === state.date) + '"' + (info.past ? ' disabled' : '') + ' aria-label="' + esc(fmtDayShort(ds) + (label ? ', ' + label : '')) + '"><b>' + i + '</b><small>' + label + '</small></button>';
    }
    $('calGrid').innerHTML = h;
    $('dateLabel').textContent = fmtDay(zonedToUtc(state.date, 12));
    $('calPrev').disabled = state.calMonth <= todayStr().slice(0, 7);
  }
  function loadAvailability() {
    if (!state.suite || !state.me) return Promise.resolve();
    var r = monthRange(state.calMonth), d = new Date(r.from + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    var from = d.toISOString().slice(0, 10), key = state.calMonth + state.suite.id;
    return api('GET', '/api/suites/' + state.suite.id + '/availability?from=' + from + '&to=' + r.to).then(function (j) {
      if (key === state.calMonth + state.suite.id) { state.booked = j.booked; renderCal(); renderBoard(); renderReceipt(); }
    }).catch(function (e) { if (e.status === 401) fail(e); });
  }

  // ---- Rental options ----
  function optionLabel(o) { return KIND_LABEL[o.kind] + ', ' + o.chairs + (o.chairs === 1 ? ' chair' : ' chairs'); }
  function renderOptions() {
    if (!state.suite) return;
    $('optList').innerHTML = state.suite.options.map(function (o, i) {
      var times = o.slots.map(function (s) { return hr(s.start) + ' to ' + hr(s.end); }).join(', ');
      return '<label class="opt"><input type="radio" name="opt" value="' + i + '"' + (i === state.optIdx ? ' checked' : '') + '><span class="card"><span class="label">Option ' + (i + 1) + '</span><h3>' + esc(optionLabel(o)) + '</h3>' +
        '<span class="price">' + cents(o.priceCents) + ' <span>/ ' + (o.kind === 'shift' ? 'day' : 'block') + '</span></span><span class="detail">' + esc(times) + (o.chairs > 1 ? '. All ' + o.chairs + ' chairs together.' : '. One chair of your choice.') + '</span></span></label>';
    }).join('');
  }

  // ---- Board ----
  function renderBoard() {
    if (!state.suite || !option()) return;
    var o = option(), multi = o.chairs > 1, cols = multi ? ['all'] : allChairs();
    var h = '<span></span>';
    cols.forEach(function (c) { h += '<div class="colhead"><b>' + (multi ? o.chairs + ' chairs together' : 'Chair ' + c) + '</b></div>'; });
    o.slots.forEach(function (sl, idx) {
      h += '<div class="rowhead">' + esc(hr(sl.start) + ' to ' + hr(sl.end)) + '<small>' + (o.kind === 'shift' ? 'Full day' : 'Block') + '</small></div>';
      cols.forEach(function (c) {
        var cs = cellState(state.date, idx, c), sel = String(state.chair) === String(c) && state.slot === idx && cs.st === 'open';
        var text = cs.st === 'open' ? (sel ? 'Your pick' : 'Open') : cs.st === 'mine' ? 'Booked by you' : cs.st === 'past' ? 'Past' : 'Booked';
        if (cs.st === 'open') h += '<button type="button" class="cell open' + (sel ? ' sel' : '') + '" data-chair="' + c + '" data-slot="' + idx + '" aria-pressed="' + sel + '">' + text + '</button>';
        else h += '<div class="cell ' + cs.st + '">' + text + '</div>';
      });
    });
    var b = $('board'); b.style.setProperty('--cols', cols.length); b.innerHTML = h;
    $('boardHint').textContent = multi ? 'Chairs are assigned for you' : 'Pick one chair';
  }

  // ---- Receipt ----
  function renderReceipt() {
    if (!state.suite || !option()) { $('receipt').innerHTML = ''; return; }
    var o = option(), sel = selection(), g = gate(), p = policy(), h = '';
    h += '<div class="head">Your booking</div>';
    h += '<div class="row"><span>Suite</span><span>' + esc(state.suite.name) + '</span></div>';
    h += '<div class="row"><span>Date</span><span>' + esc(fmtDayShort(state.date)) + '</span></div>';
    h += '<div class="row"><span>Rental</span><span>' + esc(optionLabel(o)) + '</span></div>';
    h += '<div class="row"><span>Chair</span><span>' + (sel ? (sel.chairs.length > 1 ? 'Chairs ' + sel.chairs.join(', ') : 'Chair ' + sel.chairs[0]) : 'Not picked yet') + '</span></div>';
    h += '<div class="row"><span>Time</span><span>' + (sel ? esc(fmtTime(sel.start) + ' to ' + fmtTime(sel.end)) : 'Not picked yet') + '</span></div>';
    h += '<hr><div class="row total"><span>Total</span><span>' + cents(o.priceCents) + '</span></div><hr>';
    var pay = p.overtimeCents > 0
      ? 'I will leave the space clean, and I booked enough time to clean up. I understand a ' + cents(p.overtimeCents) + ' overtime charge applies after the ' + p.graceMinutes + '-minute grace period, and overtime number ' + p.strikesToBan + ' means a ban from this suite. I authorize ' + state.suite.name + ' to charge ' + cents(p.overtimeCents) + ' to the card I pay with if I go over my booked time. This is only charged at the end of my rental, never before.'
      : 'I will leave the space clean, and I booked enough time to clean up. I will leave on time for the next professional.';
    h += '<label class="agree" for="agree"><input type="checkbox" id="agree"' + (state.agree ? ' checked' : '') + '><span>' + esc(pay) + '</span></label>';
    h += '<label class="agree" for="insure"><input type="checkbox" id="insure"' + (state.insure ? ' checked' : '') + '><span>By continuing, I acknowledge that I am responsible for my own insurance coverage.</span></label>';
    h += '<button type="button" class="btn" id="payBtn"' + (sel && state.agree && state.insure && g.ok && !state.paying ? '' : ' disabled') + '>' + (state.paying ? 'Opening payment...' : 'Continue to payment') + '</button>';
    h += '<p class="hint-small">' + (g.ok ? 'You pay on Stripe\'s secure page, and ' + esc(state.suite.name) + ' is paid through Side Chair. Your card is saved there for any overtime charge. Your chair is held for 15 minutes. It is confirmed the moment your payment goes through. If you leave the payment page, start the booking again.' : esc(g.msg)) + '</p>';
    $('receipt').innerHTML = h;
  }
  function startPayment() {
    var sel = selection(); if (!sel || !state.agree || !state.insure || !gate().ok || state.paying) return;
    state.paying = true; renderReceipt();
    api('POST', '/api/reservations', { suiteId: state.suite.id, date: state.date, kind: sel.option.kind, slot: state.slot, chairs: sel.chairs, payWith: 'new' }).then(function (j) {
      if (j.status === 'checkout_required' && j.checkoutUrl) { window.location.href = j.checkoutUrl; return; }
      toast('Something unexpected happened. Please try again.'); state.paying = false; renderReceipt();
    }).catch(function (e) { state.paying = false; if (e.status === 409) loadAvailability(); fail(e); renderReceipt(); });
  }

  // ---- Confirmation after Stripe ----
  function showConfirm(part) {
    var zone = part.timezone, p = part.terms || {};
    var h = '<h3>YOU\'RE BOOKED! YOUR CHAIR IS CONFIRMED!</h3><p>Welcome to ' + esc(part.suite_name) + ', ' + esc(state.me.name) + '. Your payment was received.</p>';
    h += '<div class="head">YOUR RESERVATION</div>';
    h += '<div class="row"><span>Suite</span><span>' + esc(part.suite_name) + '</span></div>';
    h += '<div class="row"><span>Date</span><span>' + esc(fmtDay(part.starts_at, zone)) + '</span></div>';
    h += '<div class="row"><span>Time</span><span>' + esc(fmtTime(part.starts_at, zone) + ' to ' + fmtTime(part.ends_at, zone)) + '</span></div>';
    h += '<div class="row"><span>Chair</span><span>' + esc((part.chairs || []).length > 1 ? 'Chairs ' + part.chairs.join(', ') : 'Chair ' + (part.chairs || ['?'])[0]) + '</span></div>';
    h += '<div class="row"><span>Paid</span><span>' + cents(part.price_cents) + '</span></div>';
    h += '<div class="row"><span>Location</span><span>' + esc(part.address || '') + '</span></div>';
    h += '<div class="head">BEFORE YOU ARRIVE</div><ul><li>Leave your space clean for the next professional.</li>' + (p.overtimeCents > 0 ? '<li>You have a ' + p.graceMinutes + '-minute grace period after your time ends. After that a ' + cents(p.overtimeCents) + ' overtime charge is applied.</li>' : '') + '</ul>';
    h += '<div class="confirmbtns"><button type="button" class="btn" id="cView">View My Reservation</button><button type="button" class="btn ghost" id="cCal">Add to Calendar</button><button type="button" class="btn ghost" id="cAgain">Book Another Chair</button></div>';
    h += '<p class="tag note">Your Chair. Your Clients. Your Business. Your Schedule.</p>';
    var c = $('confirm'); c.innerHTML = '<div class="confirmcard">' + h + '</div>'; c.hidden = false; c.scrollIntoView({ block: 'start' });
    $('cView').onclick = function () { $('mine').scrollIntoView({ behavior: 'smooth' }); };
    $('cAgain').onclick = function () { c.hidden = true; window.scrollTo({ top: 0, behavior: 'smooth' }); };
    $('cCal').onclick = function () { downloadIcs(part); };
  }
  function icsTime(d) { return new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }
  function downloadIcs(part) {
    var p = part.terms || {};
    var lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Side Chair//EN', 'BEGIN:VEVENT', 'UID:' + part.id + '@sidechair', 'DTSTAMP:' + icsTime(new Date()), 'DTSTART:' + icsTime(part.starts_at), 'DTEND:' + icsTime(part.ends_at), 'SUMMARY:Chair rental at ' + part.suite_name.replace(/[,;]/g, ' '), 'LOCATION:' + String(part.address || '').replace(/,/g, '\\,'), 'DESCRIPTION:Leave your space clean.' + (p.overtimeCents > 0 ? ' A ' + cents(p.overtimeCents) + ' overtime charge applies ' + p.graceMinutes + ' minutes after your time ends.' : ''), 'END:VEVENT', 'END:VCALENDAR'];
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar' })); a.download = 'side-chair.ics';
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ---- Coming back from Stripe ----
  function handleReturn() {
    var q = new URLSearchParams(location.search), paid = q.get('paid'), cancelled = q.get('cancelled'), ownerId = q.get('owner');
    if (!paid && !cancelled && !ownerId) return Promise.resolve();
    var keep = q.get('suite');
    history.replaceState(null, '', location.pathname + (keep ? '?suite=' + encodeURIComponent(keep) : ''));
    if (ownerId) return handleOwnerReturn(ownerId, q);
    if (cancelled) {
      return api('POST', '/api/parts/' + encodeURIComponent(cancelled) + '/cancel', {}).catch(function () {}).then(function () { toast('Your payment was not completed, so the chair was released. Start the booking again when you are ready.'); return loadAll(true); });
    }
    var tries = 0; $('confirm').hidden = false; $('confirm').innerHTML = '<div class="confirmcard"><h3>Confirming your payment...</h3><p>This takes a few seconds. Please keep this page open.</p></div>';
    return new Promise(function (resolve) {
      (function poll() {
        api('GET', '/api/reservations/mine').then(function (j) {
          state.mine = j.parts; var part = j.parts.filter(function (p) { return p.id === paid; })[0];
          if (part && part.payment_status === 'paid') { showConfirm(part); renderMine(); resolve(); return; }
          if (++tries > 30) { $('confirm').innerHTML = '<div class="confirmcard"><h3>We have not received your payment yet</h3><p>If you were charged, your booking will appear under Your reservations within a minute. If it does not, email the business owner.</p></div>'; resolve(); return; }
          setTimeout(poll, 2000);
        }).catch(function () { if (++tries > 30) resolve(); else setTimeout(poll, 2000); });
      })();
    });
  }
  function handleOwnerReturn(id, q) {
    state.ownSuiteId = id;
    var go = function () { return loadOwned().then(function () { var s = ownedById(id); if (s) toast(s.payoutsEnabled ? 'Your payouts are connected.' : 'Finish connecting your bank account to get paid.'); }); };
    if (q.get('connect')) return api('POST', '/api/suites/' + id + '/connect/refresh', {}).catch(function () {}).then(go);
    if (q.get('subscribed')) { // the subscription is confirmed by a message from Stripe a moment later
      var tries = 0;
      return new Promise(function (resolve) {
        (function poll() {
          loadOwned().then(function () {
            var s = ownedById(id);
            if ((s && (s.subscriptionStatus === 'active' || s.subscriptionStatus === 'trialing')) || ++tries > 15) { toast(s && s.subscriptionStatus ? 'Your subscription is active.' : 'Your subscription is being confirmed. Refresh in a moment.'); resolve(); return; }
            setTimeout(poll, 2000);
          });
        })();
      });
    }
    return go();
  }

  // ---- My reservations ----
  function refundFor(p) {
    var ms = new Date(p.starts_at).getTime() - Date.now(), t = p.terms || { fullRefundHours: 24, lateRefundPercent: 50 };
    if (ms <= 0) return null;
    var pct = ms >= t.fullRefundHours * 3600000 ? 100 : t.lateRefundPercent; return { pct: pct, cents: Math.floor(p.price_cents * pct / 100) };
  }
  function partLabel(p) { return (p.kind === 'shift' ? 'Full day' : 'Block') + ', ' + p.chair_count + (p.chair_count === 1 ? ' chair' : ' chairs'); }
  function renderMine() {
    var m = state.me; var s = $('mine'); s.hidden = !m; if (!m) return;
    var note = $('strikeNote'), warn = (m.standing || []).filter(function (x) { return x.strikes > 0; });
    if (warn.length) { note.hidden = false; note.innerHTML = warn.map(function (x) { return '<div><b>' + esc(x.name) + ':</b> you have ' + x.strikes + ' overtime ' + (x.strikes > 1 ? 'strikes' : 'strike') + '.' + (x.status === 'banned' ? ' You can no longer book there.' : '') + '</div>'; }).join(''); } else note.hidden = true;
    if (!state.mine.length) { $('blist').innerHTML = '<div class="empty">No upcoming reservations yet. Pick a suite and a day to book your first chair.</div>'; return; }
    $('blist').innerHTML = state.mine.map(function (p) {
      var paid = p.payment_status === 'paid', started = new Date(p.starts_at) <= new Date(), ref = refundFor(p), tag = '', zone = p.timezone;
      if (p.payment_status === 'pending') tag = '<span class="unpaid">Waiting for payment</span>';
      else if (p.payment_status === 'refund_pending') tag = '<span class="unpaid">Refund in progress</span>';
      else if (paid) tag = '<span class="paidtag">Paid</span>';
      var fee = (p.terms || {}).overtimeCents;
      var extra = p.checkout_at ? '<div class="sub">Checked out at ' + esc(fmtTime(p.checkout_at, zone)) + (p.review_status === 'charged' ? '. ' + cents(fee) + ' overtime was charged.' : '') + '</div>' : (p.review_status === 'charged' ? '<div class="sub">' + cents(fee) + ' overtime was charged.</div>' : '');
      var actions = '';
      if (paid && started && !p.checkout_at) actions += '<button type="button" class="btn" data-checkout="' + p.id + '">Done and cleaned up</button>';
      if (paid && ref) actions += '<button type="button" class="btn ghost" data-addshift="' + p.suite_id + '|' + p.service_date + '">Add another shift</button><button type="button" class="btn danger" data-cancel="' + p.id + '">Cancel</button>';
      if (p.payment_status === 'pending') actions += '<button type="button" class="btn danger" data-cancel="' + p.id + '">Release</button>';
      var confirm = '';
      if (state.pendingCancel === p.id && ref && paid) confirm = '<div class="callout" style="flex-basis:100%">Cancelling now refunds ' + cents(ref.cents) + ' (' + ref.pct + '%). <button type="button" class="btn danger" data-cancel-yes="' + p.id + '">Yes, cancel</button> <button type="button" class="btn ghost" data-cancel-no="1">Keep it</button></div>';
      return '<div class="bitem' + (started && paid && !p.checkout_at ? ' active' : '') + '"><div><div class="when">' + esc(p.suite_name) + ' &middot; ' + esc(fmtDay(p.starts_at, zone)) + ' ' + tag + '</div><div class="sub">' + esc(partLabel(p) + ', ' + (p.chairs && p.chairs.length > 1 ? 'chairs ' + p.chairs.join(', ') : 'chair ' + ((p.chairs || ['?'])[0])) + ', ' + fmtTime(p.starts_at, zone) + ' to ' + fmtTime(p.ends_at, zone) + ', ' + cents(p.price_cents)) + '</div>' + (p.address ? '<div class="sub">' + esc(p.address) + '</div>' : '') + extra + '</div><div class="actions">' + actions + '</div>' + confirm + '</div>';
    }).join('');
  }
  function wireMine() {
    $('blist').addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      if (t.dataset.checkout) api('POST', '/api/parts/' + t.dataset.checkout + '/checkout', {}).then(function () { toast('Thank you for leaving the space clean.'); return loadMine(); }).catch(fail);
      else if (t.dataset.addshift) { var x = t.dataset.addshift.split('|'); selectSuite(x[0]).then(function () { state.date = x[1]; state.calMonth = x[1].slice(0, 7); loadAvailability(); $('s3').scrollIntoView({ behavior: 'smooth' }); }); }
      else if (t.dataset.cancel) { var p = state.mine.filter(function (y) { return y.id === t.dataset.cancel; })[0]; if (p && p.payment_status === 'pending') api('POST', '/api/parts/' + p.id + '/cancel', {}).then(loadMine).then(loadAvailability).catch(fail); else { state.pendingCancel = t.dataset.cancel; renderMine(); } }
      else if (t.dataset.cancelYes) api('POST', '/api/parts/' + t.dataset.cancelYes + '/cancel', {}).then(function (j) { state.pendingCancel = null; toast('Cancelled. Refund: ' + cents(j.refundCents || 0) + '.'); return loadMine(); }).then(loadAvailability).catch(fail);
      else if (t.dataset.cancelNo) { state.pendingCancel = null; renderMine(); }
    });
  }

  // ---- Business owners: listing and running a suite ----
  function ownedById(id) { return state.owned.filter(function (s) { return s.id === id; })[0]; }
  function statusBadge(s) {
    if (s.bookable) return '<span class="badge live">Live</span>';
    var m = { draft: 'Draft', active: 'Waiting on setup', paused: 'Paused', suspended: 'Suspended' };
    return '<span class="badge warn">' + (m[s.status] || s.status) + '</span>';
  }
  function renderOwned() {
    var m = state.me, sec = $('ownerSec'); sec.hidden = !(m && (m.accountType === 'owner' || m.isAdmin)); if (sec.hidden) return;
    $('ownedList').innerHTML = state.owned.length ? state.owned.map(function (s) {
      var thumbs = (s.photos || []).map(function (id) { return '<figure><img alt="" src="/api/marketplace/photos/' + esc(id) + '"><button type="button" aria-label="Remove photo" data-delphoto="' + esc(s.id) + '|' + esc(id) + '">&times;</button></figure>'; }).join('');
      var todo = s.checklist.length ? '<div class="callout"><b>Before you can go live:</b><ul>' + s.checklist.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul></div>' : '';
      var btns = '<button type="button" class="btn ghost" data-edit="' + s.id + '">Edit details</button>';
      btns += '<button type="button" class="btn ghost" data-connect="' + s.id + '">' + (s.payoutsEnabled ? 'Update bank details' : s.hasStripeAccount ? 'Finish getting paid' : 'Get paid with Stripe') + '</button>';
      if (s.subscriptionRequired && !s.comped) btns += (s.subscriptionStatus === 'active' || s.subscriptionStatus === 'trialing') ? '<button type="button" class="btn ghost" data-portal="' + s.id + '">Manage billing</button>' : '<button type="button" class="btn ghost" data-subscribe="' + s.id + '">Start ' + cents(s.monthlyFeeCents) + ' monthly subscription</button>';
      btns += s.bookable || s.status === 'active' ? '<button type="button" class="btn ghost" data-pause="' + s.id + '">Pause listing</button>' : (s.status !== 'suspended' ? '<button type="button" class="btn" data-publish="' + s.id + '">Go live</button>' : '');
      btns += '<button type="button" class="btn ghost" data-dash="' + s.id + '">Open dashboard</button>';
      return '<div class="bitem ownercard"><div class="when">' + esc(s.name) + ' ' + statusBadge(s) + '</div><div class="sub">' + esc(s.city + ', ' + s.state) + (s.slug ? ' &middot; ' + esc(location.origin + '/?suite=' + s.slug) : '') + '</div><div class="sub">Monthly fee: ' + cents(s.monthlyFeeCents) + ' for ' + s.chairCount + (s.chairCount === 1 ? ' chair' : ' chairs') + (s.comped ? ' (waived)' : '') + '</div>' + todo +
        '<div class="thumbs">' + thumbs + '</div><label class="btn ghost" style="cursor:pointer">Add a photo<input type="file" accept="image/jpeg,image/png" data-photo="' + s.id + '" hidden></label><div class="actions">' + btns + '</div></div>';
    }).join('') : '<div class="empty">You have not listed a suite yet.</div>';
    var sel = $('ownSel'), opts = state.owned.map(function (s) { return '<option value="' + s.id + '"' + (s.id === state.ownSuiteId ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('');
    if (sel.innerHTML !== opts) sel.innerHTML = opts;
  }
  function loadOwned() {
    return api('GET', '/api/suites/mine').then(function (j) {
      state.owned = j.suites;
      if (!state.ownSuiteId || !ownedById(state.ownSuiteId)) state.ownSuiteId = state.owned.length ? state.owned[0].id : null;
      renderOwned(); return loadOwner();
    });
  }
  function loadOwner() {
    if (!state.ownSuiteId) { state.owner = null; renderOwner(); return Promise.resolve(); }
    return api('GET', '/api/suites/' + state.ownSuiteId + '/overview').then(function (j) { state.owner = j; renderOwner(); });
  }

  // The suite form turns plain text into the lists the server wants.
  function parseSlots(text) {
    var out = [];
    String(text || '').split(',').forEach(function (part) {
      var t = part.trim(); if (!t) return;
      var m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(t);
      if (!m) throw new Error('Write times like 8-16, 17-25. "' + t + '" is not a time range.');
      out.push([Number(m[1]), Number(m[2])]);
    });
    return out;
  }
  function parsePrices(text) {
    var out = {}, any = false;
    String(text || '').split(',').forEach(function (part) {
      var t = part.trim(); if (!t) return;
      var m = /^(\d{1,2})\s*:\s*\$?(\d+(?:\.\d{1,2})?)$/.exec(t);
      if (!m) throw new Error('Write prices like 1:80, 2:100. "' + t + '" is not a price.');
      out[m[1]] = Math.round(Number(m[2]) * 100); any = true;
    });
    return any ? out : null;
  }
  function formBody() {
    var shift = parseSlots($('sfShiftTimes').value), block = parseSlots($('sfBlockTimes').value);
    var slots = {}, prices = {};
    if (shift.length) { slots.shift = shift; prices.shift = parsePrices($('sfShiftPrices').value); }
    if (block.length) { slots.block = block; prices.block = parsePrices($('sfBlockPrices').value); }
    if (slots.shift && !prices.shift) throw new Error('Add prices for your full-day shifts.');
    if (slots.block && !prices.block) throw new Error('Add prices for your blocks.');
    return {
      venueType: $('sfType').value, name: $('sfName').value, description: $('sfDesc').value, addressLine: $('sfAddr').value, city: $('sfCity').value, state: $('sfState').value, zip: $('sfZip').value,
      timezone: $('sfTz').value, contactEmail: $('sfEmail').value, chairCount: Number($('sfChairs').value), slots: slots, prices: prices, houseRules: $('sfRules').value,
      policy: { overtimeCents: Math.round(Number($('sfOtFee').value) * 100), graceMinutes: Number($('sfGrace').value), strikesToBan: Number($('sfStrikes').value), fullRefundHours: Number($('sfFullHrs').value), lateRefundPercent: Number($('sfLatePct').value), requireInsurance: $('sfReqIns').checked, requireLicense: $('sfReqLic').checked },
      agreeToOwnerTerms: $('sfTerms').checked
    };
  }
  function listSlots(l) { return (l || []).map(function (s) { return s[0] + '-' + s[1]; }).join(', '); }
  function listPrices(o) { return Object.keys(o || {}).map(function (k) { return k + ':' + (o[k] / 100); }).join(', '); }
  function openForm(id) {
    state.editingId = id || null;
    var s = id ? ownedById(id) : null, f = $('suiteForm'); f.hidden = false;
    $('sfTitle').textContent = s ? 'Edit ' + s.name : 'List your suite';
    $('sfTermsRow').hidden = !!s;
    $('sfType').value = s ? s.venueType : 'suite'; $('sfName').value = s ? s.name : ''; $('sfDesc').value = s ? s.description : ''; $('sfAddr').value = s ? s.addressLine : ''; $('sfCity').value = s ? s.city : ''; $('sfState').value = s ? s.state : ''; $('sfZip').value = s ? s.zip : '';
    $('sfTz').value = s ? s.timezone : 'America/New_York'; $('sfEmail').value = s ? s.contactEmail : (state.me && state.me.email) || ''; $('sfChairs').value = s ? s.chairCount : 2;
    $('sfShiftTimes').value = s ? listSlots(s.slots.shift) : '8-16, 17-25'; $('sfShiftPrices').value = s ? listPrices(s.prices.shift) : '1:80, 2:100';
    $('sfBlockTimes').value = s ? listSlots(s.slots.block) : ''; $('sfBlockPrices').value = s ? listPrices(s.prices.block) : '';
    var p = s ? s.policy : { overtimeCents: 2500, graceMinutes: 15, strikesToBan: 2, fullRefundHours: 24, lateRefundPercent: 50, requireInsurance: true, requireLicense: true };
    $('sfOtFee').value = p.overtimeCents / 100; $('sfGrace').value = p.graceMinutes; $('sfStrikes').value = p.strikesToBan; $('sfFullHrs').value = p.fullRefundHours; $('sfLatePct').value = p.lateRefundPercent;
    $('sfReqIns').checked = p.requireInsurance; $('sfReqLic').checked = p.requireLicense; $('sfRules').value = s ? s.houseRules : ''; $('sfTerms').checked = false; $('sfNote').textContent = '';
    f.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function wireOwned() {
    $('newSuite').addEventListener('click', function () { openForm(null); });
    $('sfChairs').addEventListener('input', function () {
      var n = Number(this.value), fee = n <= 4 ? 1999 : n <= 8 ? 3500 : 4000;
      $('sfNote').textContent = n >= 1 ? 'Monthly fee for ' + n + (n === 1 ? ' chair' : ' chairs') + ': ' + cents(fee) + '.' : '';
    });
    $('sfCancel').addEventListener('click', function () { $('suiteForm').hidden = true; });
    $('sfSave').addEventListener('click', function () {
      var btn = this, body;
      try { body = formBody(); } catch (err) { $('sfNote').textContent = err.message; return; }
      btn.disabled = true; $('sfNote').textContent = '';
      var req = state.editingId ? api('PUT', '/api/suites/' + state.editingId, body) : api('POST', '/api/suites', body);
      req.then(function (j) { $('suiteForm').hidden = true; state.ownSuiteId = j.suite.id; toast(j.billingNote || 'Saved. Finish the checklist below to go live.'); return loadOwned(); })
        .catch(function (e) { $('sfNote').textContent = e.message; fail(e); }).then(function () { btn.disabled = false; });
    });
    $('ownedList').addEventListener('change', function (e) {
      var id = e.target.dataset && e.target.dataset.photo; if (!id) return;
      var f = e.target.files && e.target.files[0]; if (!f) return;
      if (f.size > 4 * 1024 * 1024) { toast('That photo is over 4 MB. Choose a smaller one.'); e.target.value = ''; return; }
      api('POST', '/api/suites/' + id + '/photos', f, f.name).then(function () { return loadOwned(); }).catch(fail);
    });
    $('ownedList').addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      var d = t.dataset, go = function (p) { return p.then(function (j) { if (j && j.url) window.location.href = j.url; else return loadOwned(); }).catch(function (err) { toast(err.message + (err.data && err.data.checklist ? ' ' + err.data.checklist.join(' ') : '')); }); };
      if (d.edit) openForm(d.edit);
      else if (d.connect) go(api('POST', '/api/suites/' + d.connect + '/connect', {}));
      else if (d.subscribe) go(api('POST', '/api/suites/' + d.subscribe + '/subscribe', {}));
      else if (d.portal) go(api('POST', '/api/suites/' + d.portal + '/billing-portal', {}));
      else if (d.publish) go(api('POST', '/api/suites/' + d.publish + '/publish', {})).then(function () { toast('Your suite is live.'); });
      else if (d.pause) go(api('POST', '/api/suites/' + d.pause + '/pause', {}));
      else if (d.dash) { state.ownSuiteId = d.dash; loadOwner().then(function () { $('allres').scrollIntoView({ behavior: 'smooth' }); }); }
      else if (d.delphoto) { var x = d.delphoto.split('|'); go(api('DELETE', '/api/suites/' + x[0] + '/photos/' + x[1])); }
    });
    $('ownSel').addEventListener('change', function () { state.ownSuiteId = this.value; loadOwner(); });
  }

  // ---- Suite dashboard ----
  function renderOwner() {
    var o = state.owner, sec = $('allres'); sec.hidden = !(state.me && state.owned.length && o); if (sec.hidden) return;
    var zone = (ownedById(state.ownSuiteId) || {}).timezone || DEFAULT_TZ;
    function bookingRow(b, withCancel) {
      return '<div class="bitem"><div><div class="when">' + esc(b.name || 'Unknown') + ' &middot; ' + esc(fmtDay(b.starts_at, zone)) + (b.reasons && b.reasons.length ? ' <span class="unpaid">' + esc(b.reasons.join('; ')) + '</span>' : '') + '</div><div class="sub">' + esc(fmtTime(b.starts_at, zone) + ' to ' + fmtTime(b.ends_at, zone) + ', ' + cents(b.price_cents)) + '</div></div>' +
        (withCancel ? '<div class="actions"><button type="button" class="btn danger" data-ocancel="' + b.id + '">Cancel for them</button></div>' + (state.pendingCancel === b.id ? '<div class="callout" style="flex-basis:100%">Your suite\'s refund terms apply to this cancellation. <button type="button" class="btn danger" data-ocancel-yes="' + b.id + '">Yes, cancel</button> <button type="button" class="btn ghost" data-ocancel-no="1">Keep it</button></div>' : '') : '') + '</div>';
    }
    $('attnList').innerHTML = o.needsAttention.length ? o.needsAttention.map(function (b) { return bookingRow(b, true); }).join('') : '<div class="empty">Nothing needs attention. Every upcoming paid booking has its documents and a saved card.</div>';
    var upcoming = o.bookings.filter(function (b) { return new Date(b.ends_at) > new Date(); });
    $('alist').innerHTML = upcoming.length ? upcoming.map(function (b) { return bookingRow(b, true); }).join('') : '<div class="empty">No upcoming paid bookings.</div>';
    $('clist').innerHTML = o.charges.length ? o.charges.map(function (c) { return '<div class="bitem"><div><div class="when">' + esc(c.name) + ' &middot; ' + cents(c.amount_cents) + '</div><div class="sub">' + esc(c.status) + ' on ' + esc(new Date(c.created_at).toLocaleDateString('en-US', { timeZone: zone })) + '</div></div>' + (c.status === 'succeeded' || c.status === 'failed' ? '<div class="actions"><button type="button" class="btn ghost" data-reverse="' + c.part_id + '">Reverse (refund, clear strike)</button></div>' : '') + '</div>'; }).join('') : '<div class="empty">No overtime charges yet.</div>';
    $('slist').innerHTML = o.users.length ? o.users.map(function (u) {
      var docs = ['insurance', 'license'].map(function (k) { return u.docKinds.indexOf(k) > -1 ? '<a href="/api/documents/' + u.id + '/' + k + '" target="_blank" rel="noopener">' + k + '</a>' : '<span class="flag">no ' + k + (k === 'license' && u.braidingOnly ? ' (braiding only)' : '') + '</span>'; }).join(' &middot; ');
      return '<div class="bitem"><div><div class="when">' + esc(u.name) + ' <span class="sub">' + esc(u.phone) + ' &middot; ' + esc(u.email || '') + '</span></div><div class="sub">Documents: ' + docs + ' &middot; Strikes here: ' + u.strikes + '</div></div><div class="actions"><select data-ustatus="' + u.id + '" aria-label="Status for ' + esc(u.name) + '"><option value="active"' + (u.status === 'active' ? ' selected' : '') + '>Active</option><option value="banned"' + (u.status === 'banned' ? ' selected' : '') + '>Banned</option><option value="payment_due"' + (u.status === 'payment_due' ? ' selected' : '') + '>Payment due</option></select><label class="agree"><input type="checkbox" data-ureset="' + u.id + '">Also reset strikes</label><button type="button" class="btn ghost" data-usave="' + u.id + '">Save status</button></div></div>';
    }).join('') : '<div class="empty">No professionals have booked here yet.</div>';
  }
  function wireOwner() {
    $('allres').addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      var d = t.dataset, sid = state.ownSuiteId, done = function () { return Promise.all([loadOwner(), loadAvailability()]); };
      if (d.ocancel) { state.pendingCancel = d.ocancel; renderOwner(); }
      else if (d.ocancelNo) { state.pendingCancel = null; renderOwner(); }
      else if (d.ocancelYes) api('POST', '/api/suites/' + sid + '/parts/' + d.ocancelYes + '/cancel', {}).then(function (j) { state.pendingCancel = null; toast('Cancelled. Refund: ' + cents(j.refundCents || 0) + '.'); return done(); }).catch(fail);
      else if (d.reverse) api('POST', '/api/suites/' + sid + '/parts/' + d.reverse + '/reverse', {}).then(function () { toast('Charge reversed and strike cleared.'); return loadOwner(); }).catch(fail);
      else if (d.usave) {
        var sel = document.querySelector('[data-ustatus="' + d.usave + '"]'), reset = document.querySelector('[data-ureset="' + d.usave + '"]');
        api('PUT', '/api/suites/' + sid + '/members/' + d.usave + '/status', { status: sel.value, resetStrikes: reset.checked }).then(function () { toast('Status saved.'); return loadOwner(); }).catch(fail);
      }
    });
  }

  // ---- Platform admin ----
  function renderAdmin() {
    var sec = $('adminSec'); sec.hidden = !(state.me && state.me.isAdmin); if (sec.hidden) return;
    $('adminList').innerHTML = state.admin.length ? state.admin.map(function (s) {
      return '<div class="bitem"><div><div class="when">' + esc(s.name) + ' <span class="badge">' + esc(s.status) + '</span>' + (s.comped ? ' <span class="badge live">Comped</span>' : '') + '</div><div class="sub">' + esc(s.city + ', ' + s.state) + ' &middot; owner ' + esc(s.owner_name) + ' ' + esc(s.owner_phone) + ' &middot; payouts ' + (s.payouts_enabled ? 'on' : 'off') + ' &middot; billing ' + esc(s.subscription_status || 'none') + '</div></div>' +
        '<div class="actions"><button type="button" class="btn ghost" data-acomp="' + s.id + '|' + (!s.comped) + '">' + (s.comped ? 'Remove comp' : 'Comp (waive fee)') + '</button><button type="button" class="btn ' + (s.status === 'suspended' ? 'ghost' : 'danger') + '" data-astatus="' + s.id + '|' + (s.status === 'suspended' ? 'paused' : 'suspended') + '">' + (s.status === 'suspended' ? 'Restore' : 'Suspend') + '</button></div></div>';
    }).join('') : '<div class="empty">No suites yet.</div>';
  }
  function loadAdmin() { if (!state.me || !state.me.isAdmin) return Promise.resolve(); return api('GET', '/api/admin/suites').then(function (j) { state.admin = j.suites; renderAdmin(); }); }
  function wireAdmin() {
    $('adminList').addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      var x, body;
      if (t.dataset.acomp) { x = t.dataset.acomp.split('|'); body = { comped: x[1] === 'true' }; }
      else if (t.dataset.astatus) { x = t.dataset.astatus.split('|'); body = { status: x[1] }; }
      else return;
      api('PUT', '/api/admin/suites/' + x[0], body).then(function () { return Promise.all([loadAdmin(), loadOwned()]); }).catch(fail);
    });
  }

  // ---- Loading ----
  function loadMe() { return api('GET', '/api/me').then(function (j) { state.me = j; }); }
  function loadMine() { return api('GET', '/api/reservations/mine').then(function (j) { state.mine = j.parts; renderMine(); renderSuiteInfo(); }); }
  function loadAll(quiet) {
    return loadMe().then(function () { return Promise.all([loadMine(), loadAvailability(), loadOwned(), loadAdmin()]); }).then(renderAll).catch(function (e) { if (e.status === 401) { state.me = null; renderAll(); } else if (!quiet) fail(e); });
  }
  function renderAll() {
    var m = state.me, has = !!state.suite;
    document.body.classList.toggle('signed-in', !!m);
    ['s1', 's2', 's3'].forEach(function (id) { $(id).closest('section').hidden = !(m && has); });
    $('signOutBar').hidden = !m; document.querySelector('.side').hidden = !(m && has);
    renderMarket(); renderAuth(); renderAccount();
    if (has) { renderSuiteInfo(); renderOptions(); renderCal(); renderBoard(); renderReceipt(); }
    renderMine(); renderOwned(); renderOwner(); renderAdmin();
    // Signing in is only needed to book or to list a suite; show it when there is a reason to.
    $('signin').hidden = !!m;
  }

  // ---- Events ----
  function wire() {
    wireAuth(); wireAccount(); wireMine(); wireOwned(); wireOwner(); wireAdmin();
    var searchTimer;
    $('mkQ').addEventListener('input', function () { var v = this.value; clearTimeout(searchTimer); searchTimer = setTimeout(function () { state.q = v.trim(); loadMarket(); }, 300); });
    function searchByZip() {
      var z = $('mkZip').value.trim();
      if (z && !/^\d{5}$/.test(z)) { $('mkNote').textContent = 'Enter a 5-digit ZIP code.'; return; }
      state.near = z ? { zip: z } : null; loadMarket();
    }
    $('mkSearch').addEventListener('click', searchByZip);
    $('mkZip').addEventListener('keydown', function (e) { if (e.key === 'Enter') searchByZip(); });
    ['mkRadius', 'mkType'].forEach(function (id) { $(id).addEventListener('change', loadMarket); });
    $('mkNear').addEventListener('click', function () {
      if (!navigator.geolocation) { $('mkNote').textContent = 'Your browser cannot share your location. Enter your ZIP code instead.'; return; }
      $('mkNote').textContent = 'Finding your location...';
      navigator.geolocation.getCurrentPosition(function (pos) {
        $('mkZip').value = ''; state.near = { lat: pos.coords.latitude, lng: pos.coords.longitude }; loadMarket();
      }, function () { $('mkNote').textContent = 'We could not get your location. Enter your ZIP code instead.'; }, { timeout: 10000 });
    });
    $('suiteGrid').addEventListener('click', function (e) { var b = e.target.closest('[data-suite]'); if (b) selectSuite(b.dataset.suite); });
    $('backToMarket').addEventListener('click', leaveSuite);
    $('calPrev').addEventListener('click', function () { var r = monthRange(state.calMonth), d = new Date(Date.UTC(r.y, r.m - 2, 1)); state.calMonth = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1); loadAvailability(); renderCal(); });
    $('calNext').addEventListener('click', function () { var r = monthRange(state.calMonth), d = new Date(Date.UTC(r.y, r.m, 1)); state.calMonth = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1); loadAvailability(); renderCal(); });
    $('calGrid').addEventListener('click', function (e) { var b = e.target.closest('[data-day]'); if (!b) return; state.date = b.dataset.day; state.slot = null; state.chair = null; state.agree = false; state.insure = false; renderCal(); renderBoard(); renderReceipt(); });
    $('optList').addEventListener('change', function (e) { if (e.target.name !== 'opt') return; state.optIdx = Number(e.target.value); state.slot = null; state.chair = null; state.agree = false; state.insure = false; renderCal(); renderBoard(); renderReceipt(); });
    $('board').addEventListener('click', function (e) { var b = e.target.closest('[data-slot]'); if (!b) return; state.chair = b.dataset.chair; state.slot = Number(b.dataset.slot); renderBoard(); renderReceipt(); });
    $('receipt').addEventListener('change', function (e) { if (e.target.id === 'agree') state.agree = e.target.checked; if (e.target.id === 'insure') state.insure = e.target.checked; renderReceipt(); });
    $('receipt').addEventListener('click', function (e) { if (e.target.id === 'payBtn') startPayment(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && state.me && state.suite) loadAvailability(); });
    setInterval(function () { if (!document.hidden && state.me) { if (state.suite) loadAvailability(); loadMine().catch(function () {}); } }, 30000);
  }

  function init() {
    $('proofIns').href = INSURANCE_URL;
    wire(); resetDate(); renderAll();
    var want = new URLSearchParams(location.search).get('suite');
    loadMarket()
      .then(function () { return want ? selectSuite(want) : null; })
      .then(function () { return loadMe(); })
      .then(function () { return handleReturn(); })
      .then(function () { return loadAll(true); })
      .catch(function (e) { if (e && e.status === 401) { state.me = null; renderAll(); } });
  }
  init();
})();
