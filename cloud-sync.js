/* Cloud save for the Kids' Games site.
   Every game keeps saving on the device first (localStorage). This file copies each
   player's saves to the "Games Saves" Google Sheet in the background, and loads them
   again on another device. If anything fails, the game works as before. */
(function () {
  'use strict';
  var URL = 'https://script.google.com/macros/s/AKfycbzDgHfXDWkJWv7jD5ZE7jrqJrKLf6XXf949LWbYnvqd1FZjFKxuRmf6k57u0OyOktlO/exec';
  var NAMES = ['Levin', 'Winston', 'Evelyn', 'Haylen', 'Michael', 'Elaine', 'Kevin'];
  var SKIP = /^(mpe_|__cs)/;
  var NAME_RX = new RegExp('(?:^|[^A-Za-z])(' + NAMES.join('|') + ')(?:[^A-Za-z]|$)');
  var ACTIVE = 15000, HIDE_ACTIVE = 120000, FRESH = 4000, PULL_EVERY = 20000, PUSH_DELAY = 3000, PUSH_MAX_WAIT = 20000, PULL_AGAIN = 60000, MAX_PLAIN = 30000, MAX_FAILS = 3;

  var game, LS, SP, oGet, oSet, oRem;
  try {
    var segs = location.pathname.split('/').filter(Boolean);
    if (segs.length && /\.html?$/i.test(segs[segs.length - 1])) segs.pop();
    game = segs.length ? segs[segs.length - 1] : '';
    if (!/^[a-z0-9-]{2,40}$/.test(game)) return;
    if (!window.localStorage || !window.fetch || !window.Storage) return;
    LS = window.localStorage; SP = Storage.prototype;
    oGet = SP.getItem; oSet = SP.setItem; oRem = SP.removeItem;
    oGet.call(LS, '__cs_probe');
  } catch (e) { return; }

  var touched = {};          /* keys this game has read or written during this visit */
  var rowCache = {};         /* row name -> last known cloud data */
  var stamps = {};           /* row name -> {u: time of last change or sync, d: 1 if not yet uploaded, s: 1 once synced} */
  var fails = {};            /* row name -> number of failed uploads */
  var interacted = false, pushTimer = 0, firstDirty = 0, pushing = false, lastPull = 0;
  var lastTouch = 0, ready = false, pulling = false, blocked = {};   /* ready: the first look at the cloud is done; blocked: rows replaced by a newer save from another device */

  function rowOf(k) { var m = NAME_RX.exec(k); return m ? m[1] : '_top'; }
  function stampKey(r) { return '__cs_' + game + '_' + r; }
  function getStamp(r) {
    if (stamps[r]) return stamps[r];
    try { var s = oGet.call(LS, stampKey(r)); if (s) stamps[r] = JSON.parse(s); } catch (e) {}
    return stamps[r] || null;
  }
  function saveStamp(r, st) { stamps[r] = st; try { oSet.call(LS, stampKey(r), JSON.stringify(st)); } catch (e) {} }
  function track(k) { if (typeof k !== 'string' || SKIP.test(k)) return false; touched[k] = 1; return true; }
  function never(st) { return !st || (!st.s && !st.u); }       /* this device has never synced this row */

  function markRead(r) {                       /* a save that exists here but was never uploaded */
    if (getStamp(r)) return;
    saveStamp(r, { u: 0, d: 1, s: 0 }); schedulePush();
  }
  function markChanged(r) {
    var st = getStamp(r) || { u: 0, d: 0, s: 0 }, wasDirty = st.d;
    st.d = 1; st.u = Math.max(Date.now(), (st.b || 0) + 1); stamps[r] = st;
    if (!wasDirty || !st.s) saveStamp(r, st);   /* writing the stamp on every save would be wasteful */
    schedulePush();
  }

  SP.getItem = function (k) {
    var v = oGet.apply(this, arguments);
    try { if (this === LS && track(k) && v !== null) markRead(rowOf(k)); } catch (e) {}
    return v;
  };
  SP.setItem = function (k) {
    if (this === LS && typeof k === 'string' && !SKIP.test(k) && blocked[rowOf(k)]) return;   /* an older page must not overwrite a newer save */
    var res = oSet.apply(this, arguments);
    try { if (this === LS && track(k)) markChanged(rowOf(k)); } catch (e) {}
    return res;
  };
  SP.removeItem = function (k) {
    if (this === LS && typeof k === 'string' && !SKIP.test(k) && blocked[rowOf(k)]) return;
    var res = oRem.apply(this, arguments);
    try { if (this === LS && track(k)) markChanged(rowOf(k)); } catch (e) {}
    return res;
  };

  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) {
    window.addEventListener(ev, function () {
      var was = Date.now() - lastTouch < ACTIVE; interacted = true; lastTouch = Date.now();
      if (!was && ready && dirtyRows().length) schedulePush();     /* this device is being played now: it may save */
    }, { capture: true, passive: true });
  });

  /* ---------- helpers ---------- */
  function b64(bytes) { var s = ''; for (var i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return btoa(s); }
  function unb64(t) { var s = atob(t), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
  function pipe(stream, mode) {
    var cs = mode === 'gz' ? new CompressionStream('gzip') : new DecompressionStream('gzip');
    return new Response(stream.pipeThrough(cs)).arrayBuffer();
  }
  function pack(text) {
    if (text.length <= MAX_PLAIN || !window.CompressionStream) return Promise.resolve(text);
    return pipe(new Response(text).body, 'gz').then(function (buf) { return 'gz:' + b64(new Uint8Array(buf)); });
  }
  function unpack(text) {
    if (typeof text !== 'string' || text.indexOf('gz:') !== 0) return Promise.resolve(text);
    if (!window.DecompressionStream) return Promise.reject(new Error('no gunzip'));
    return pipe(new Response(unb64(text.slice(3))).body, 'gunzip').then(function (buf) { return new TextDecoder().decode(buf); });
  }
  function timeout(ms) { if (!window.AbortController) return undefined; var c = new AbortController(); setTimeout(function () { c.abort(); }, ms); return c.signal; }

  /* ---------- upload ---------- */
  function schedulePush() {
    var now = Date.now(); if (!firstDirty) firstDirty = now;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { push(false); }, Math.max(0, Math.min(PUSH_DELAY, firstDirty + PUSH_MAX_WAIT - now)));
  }
  function rowData(r) {
    var o = {}, k, base = rowCache[r] || {};
    for (k in base) o[k] = base[k];
    for (k in touched) {
      if (rowOf(k) !== r) continue;
      var v = oGet.call(LS, k);
      if (v === null) delete o[k]; else o[k] = v;
    }
    return o;
  }
  function dirtyRows() {
    var rows = {}, k;
    for (k in touched) rows[rowOf(k)] = 1;
    return Object.keys(rows).filter(function (r) { var st = getStamp(r); return st && st.d && (fails[r] || 0) < MAX_FAILS; });
  }
  function push(keepalive) {
    firstDirty = 0;
    if (pushing) return;
    if (Date.now() - lastTouch > (keepalive ? HIDE_ACTIVE : ACTIVE)) return;      /* a page nobody is touching must not overwrite a save made elsewhere */
    if (!ready) { if (!keepalive) { clearTimeout(pushTimer); pushTimer = setTimeout(function () { push(false); }, 1500); } return; }
    var rows = dirtyRows(); if (!rows.length) return;
    if (!keepalive && !pulling && Date.now() - lastPull > FRESH) { pull(function () { push(false); }); return; }   /* look at the cloud right before saving */
    pushing = true;
    var jobs = rows.map(function (r) {
      var st = getStamp(r), data = rowData(r), before = st.u || 0, sentAt = Math.max(before, (st.b || 0) + 1) || Date.now();
      return pack(JSON.stringify(data)).then(function (packed) {
        return fetch(URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow',
          keepalive: !!keepalive && packed.length < 60000, signal: timeout(20000),
          body: JSON.stringify({ game: game, player: r, updated: sentAt, data: packed }) })
          .then(function (res) { return res.json(); })
          .then(function (j) {
            if (!j || !j.ok) { fails[r] = (fails[r] || 0) + 1; return; }
            fails[r] = 0; rowCache[r] = data;
            var now = getStamp(r) || st;
            if (j.saved === false) { lastPull = 0; return; }    /* the cloud already had a newer save: go and look at it */
            if ((now.u || 0) === before) { saveStamp(r, { u: sentAt, b: sentAt, d: 0, s: 1 }); }
            else { now.b = sentAt; saveStamp(r, now); }
          });
      }).catch(function () { fails[r] = (fails[r] || 0) + 1; });
    });
    Promise.all(jobs).then(function () {
      pushing = false;
      if (dirtyRows().length) { clearTimeout(pushTimer); pushTimer = setTimeout(function () { push(false); }, 8000); }
      else if (!lastPull) pull();
    });
  }

  /* ---------- download ---------- */
  function sizeOf(o) { var n = 0, k; for (k in o) n += String(o[k]).length; return n; }
  function applyRow(r, cloudU, data) {
    var st = getStamp(r), k, differs = false, localSize = 0;
    for (k in data) { var lv = oGet.call(LS, k); if (lv !== null) { localSize += lv.length; if (lv !== data[k]) differs = true; } }
    var useCloud;
    rowCache[r] = data;
    if (never(st)) {                                        /* first time on this device: keep the bigger save */
      useCloud = !differs || sizeOf(data) >= localSize;
      if (!useCloud) { saveStamp(r, { u: Math.max(Date.now(), cloudU + 1), b: cloudU, d: 1, s: 0 }); schedulePush(); return false; }
    } else {
      if (st.b === undefined) st.b = st.d ? Math.min(st.u || 0, cloudU) : (st.u || 0);   /* saves made before this fix */
      if (cloudU <= st.b) return false;                      /* this device already has the latest cloud save */
      if (!differs) { saveStamp(r, { u: cloudU, b: cloudU, d: 0, s: 1 }); return false; }
      useCloud = true;                                       /* someone saved on another device since this one last synced */
    }
    var changed = false;
    for (k in data) {
      var cur = oGet.call(LS, k);
      if (cur === data[k]) continue;
      if (cur !== null) { try { oSet.call(LS, '__cs_bak_' + k, cur); } catch (e) {} }
      try { oSet.call(LS, k, data[k]); if (touched[k]) changed = true; } catch (e) {}
    }
    saveStamp(r, { u: cloudU, b: cloudU, d: 0, s: 1 });
    if (changed) blocked[r] = 1;
    return changed;
  }
  function pull(done) {
    if (pulling) { if (done) setTimeout(done, 1500); return; }
    pulling = true; lastPull = Date.now();
    var fin = function () { pulling = false; ready = true; if (done) done(); else if (dirtyRows().length) schedulePush(); };
    fetch(URL + '?action=loadgame&game=' + encodeURIComponent(game), { redirect: 'follow', signal: timeout(15000) })
      .then(function (res) { return res.json(); })
      .then(function (j) {
        if (!j || !j.ok || !j.rows) return;
        return Promise.all(Object.keys(j.rows).map(function (r) {
          return unpack(j.rows[r].d).then(function (t) { return { r: r, u: Number(j.rows[r].u) || 0, data: JSON.parse(t) }; }).catch(function () { return null; });
        })).then(function (list) {
          var changed = false;
          list.forEach(function (x) { if (x && x.data && typeof x.data === 'object') changed = applyRow(x.r, x.u, x.data) || changed; });
          if (changed) refreshGame();
        });
      }).catch(function () {}).then(fin, fin);
  }

  function refreshGame() {
    var last = 0; try { last = +sessionStorage.getItem('__cs_reload') || 0; } catch (e) {}
    if ((!interacted || Date.now() - lastTouch > 30000) && Date.now() - last > 30000) {
      try { sessionStorage.setItem('__cs_reload', String(Date.now())); } catch (e) {}
      location.reload(); return;
    }
    banner();
  }
  function banner() {
    if (document.getElementById('cs-banner') || !document.body) return;
    var b = document.createElement('div'); b.id = 'cs-banner'; b.setAttribute('role', 'button');
    b.style.cssText = 'position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:2147483000;background:#2B3A67;color:#fff;font:600 14px system-ui,sans-serif;padding:10px 16px;border-radius:12px;box-shadow:0 2px 10px rgba(0,0,0,.3);cursor:pointer;max-width:90vw;text-align:center';
    b.textContent = 'Newer saved progress from another device is ready. Tap here to load it.';
    b.onclick = function () { location.reload(); };
    document.body.appendChild(b);
  }

  /* ---------- when to run ---------- */
  pull();
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { clearTimeout(pushTimer); push(true); }
    else if (Date.now() - lastPull > PULL_AGAIN) pull();
  });
  setInterval(function () { if (document.visibilityState === 'visible' && ready && !pulling && Date.now() - lastPull > PULL_EVERY) pull(); }, 5000);
  window.addEventListener('pagehide', function () { clearTimeout(pushTimer); push(true); });
  window.addEventListener('online', function () { fails = {}; schedulePush(); pull(); });
  window.CloudSync = { game: game, push: push, pull: pull, dirty: dirtyRows };
})();
