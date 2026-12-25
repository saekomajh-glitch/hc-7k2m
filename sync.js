/*
 * 건강 관리 — Google Drive 동기화 · 월간 백업
 * 개인 Google Drive의 "supplement" 폴더(기존 이름 유지)에
 *   supplements-data.json : 영양제·병원약·건강 기록 등 전체 (기기끼리 병합)
 *   backup/YYYY-MM.json   : 매달 첫 동기화 때 1개씩 자동 생성 (덮어쓰지 않음)
 * 권한은 drive.file — 이 앱이 만든 파일만 접근. 클라이언트 ID는 수영 노트와 같은 것을 사용.
 *
 * 수영 노트 시행착오 반영
 *  - 노트북은 "지금 동기화"를 눌러야 반영됨 → 열 때 · 화면으로 돌아올 때 · 저장 5초 뒤 · 열려 있는 동안 5분마다 자동
 *  - 로그인 토큰이 1시간 뒤 만료 → 만료 5분 전에 조용히 재발급, 실패해도 다음 동기화 때 다시 시도
 *  - 노트북을 껐다 켜면 로그인 풀림 → 예전에 로그인했으면 팝업 없이 자동 재로그인 시도
 *  - 파일 id 캐시가 틀어지면 계속 실패 → 404면 캐시를 지우고 다시 찾음
 */
(function () {
  "use strict";
  var K = {
    clientId: "hc.drive.clientId.v1", oldClientId: "supp.drive.clientId.v1", swimClientId: "swimNotes.drive.clientId.v1",
    lastSync: "hc.drive.lastSyncAt.v1", wasSignedIn: "hc.drive.wasSignedIn.v1",
    folderId: "hc.drive.folderId.v1", backupFolderId: "hc.drive.backupFolderId.v1", fileId: "hc.drive.fileId.v1",
    lastBackupMonth: "hc.drive.lastBackupMonth.v1"
  };
  var FOLDER = "supplement", BACKUP = "backup", FILE = "supplements-data.json";
  var SCOPE = "https://www.googleapis.com/auth/drive.file";
  var st = { token: null, expiresAt: 0, client: null, signedIn: false, syncing: false, error: null, silent: false, backups: null, pending: false };
  var timer = null;

  function g(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function s(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function rm(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function esc(x) { return String(x == null ? "" : x).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function app() { return window.HCApp; }
  function online() { return navigator.onLine !== false; }
  function month() { var d = new Date(); return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2); }

  function clientId() { var v = g(K.clientId); if (v !== null) return v; return g(K.oldClientId) || g(K.swimClientId) || ""; }
  function setClientId(id) { s(K.clientId, (id || "").trim()); [K.folderId, K.backupFolderId, K.fileId].forEach(rm); st.client = null; st.token = null; st.signedIn = false; st.error = null; init(); changed(); }
  function status() { return { configured: !!clientId(), signedIn: st.signedIn, syncing: st.syncing, error: st.error, lastSync: g(K.lastSync), lastBackup: g(K.lastBackupMonth) }; }
  function changed() { renderBadges(); var p = document.getElementById("sync-panel"); if (p) renderPanel(p); }

  function gis() { return window.google && google.accounts && google.accounts.oauth2; }
  function init() {
    if (!clientId() || !gis()) return;
    try {
      st.client = google.accounts.oauth2.initTokenClient({
        client_id: clientId(), scope: SCOPE,
        callback: function (r) {
          st.silent = false;
          if (r && r.access_token) {
            st.token = r.access_token; st.expiresAt = Date.now() + ((+r.expires_in || 3600) - 300) * 1000; st.signedIn = true; st.error = null;
            s(K.wasSignedIn, "1"); changed();
            if (st.pending) { st.pending = false; } syncNow(true);
          } else { st.error = "로그인에 실패했습니다."; changed(); }
        },
        error_callback: function () { if (!st.silent) st.error = "로그인이 취소되었거나 실패했습니다."; st.silent = false; st.syncing = false; changed(); }
      });
    } catch (e) { st.error = "Google 로그인 초기화 실패 — 클라이언트 ID와 승인된 주소(" + location.origin + ")를 확인하세요."; changed(); }
  }
  function signIn() {
    st.error = null; if (!st.client) init();
    if (!st.client) { st.error = gis() ? "먼저 클라이언트 ID를 입력하세요." : "Google 로그인 스크립트를 불러오지 못했습니다 (인터넷 확인)."; changed(); return; }
    try { st.client.requestAccessToken({ prompt: st.token ? "" : "consent" }); } catch (e) { st.error = "로그인을 시작할 수 없습니다."; changed(); }
  }
  function signOut() { if (st.token && gis()) { try { google.accounts.oauth2.revoke(st.token, function () {}); } catch (e) {} } st.token = null; st.signedIn = false; rm(K.wasSignedIn); changed(); }
  function silent() {
    if (!clientId() || g(K.wasSignedIn) !== "1") return false;
    if (!st.client) init(); if (!st.client) return false;
    try { st.silent = true; st.client.requestAccessToken({ prompt: "none" }); return true; } catch (e) { st.silent = false; return false; }
  }
  function tokenValid() { return st.token && Date.now() < st.expiresAt; }

  function api(url, o) {
    o = o || {}; o.headers = o.headers || {}; o.headers.Authorization = "Bearer " + st.token;
    return fetch(url, o).then(function (r) {
      if (r.status === 401) { st.token = null; st.signedIn = false; throw new Error("AUTH"); }
      if (!r.ok) throw new Error("Drive 요청 실패 (" + r.status + ")");
      return r;
    });
  }
  function q(x) { return encodeURIComponent(x); }
  function folder(name, parent, key) {
    var c = g(key); if (c) return Promise.resolve(c);
    var query = "name = '" + name + "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and '" + (parent || "root") + "' in parents";
    return api("https://www.googleapis.com/drive/v3/files?q=" + q(query) + "&fields=files(id)").then(function (r) { return r.json(); }).then(function (d) {
      if (d.files && d.files.length) { s(key, d.files[0].id); return d.files[0].id; }
      var meta = { name: name, mimeType: "application/vnd.google-apps.folder" }; if (parent) meta.parents = [parent];
      return api("https://www.googleapis.com/drive/v3/files?fields=id", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta) }).then(function (r) { return r.json(); }).then(function (f) { s(key, f.id); return f.id; });
    });
  }
  function findFile(name, fid) { return api("https://www.googleapis.com/drive/v3/files?q=" + q("name = '" + name + "' and '" + fid + "' in parents and trashed = false") + "&fields=files(id)").then(function (r) { return r.json(); }).then(function (d) { return d.files && d.files.length ? d.files[0].id : null; }); }
  function createFile(name, fid, obj) {
    var b = "hc_" + Date.now(), body = "--" + b + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify({ name: name, parents: [fid] }) + "\r\n--" + b + "\r\nContent-Type: application/json\r\n\r\n" + JSON.stringify(obj) + "\r\n--" + b + "--";
    return api("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + b }, body: body }).then(function (r) { return r.json(); }).then(function (f) { return f.id; });
  }
  function dataFile(fid) {
    var c = g(K.fileId); if (c) return Promise.resolve(c);
    return findFile(FILE, fid).then(function (id) { if (id) { s(K.fileId, id); return id; } return createFile(FILE, fid, { tombstones: [] }).then(function (n) { s(K.fileId, n); return n; }); });
  }
  function readJson(id) { return api("https://www.googleapis.com/drive/v3/files/" + id + "?alt=media").then(function (r) { return r.json().catch(function () { return null; }); }); }
  function writeJson(id, o) { return api("https://www.googleapis.com/upload/drive/v3/files/" + id + "?uploadType=media", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) }); }

  // 병합: 같은 id면 수정 시각이 더 최근인 쪽, 삭제 표시가 더 최근이면 삭제. 내용 비교로 지우지 않음.
  function ts(e) { return e.updatedAt || e.createdAt || ""; }
  function merge(a, b) {
    a = a || {}; b = b || {};
    var cols = (app() && app().collections) || ["supplements", "purchases", "groups", "rotations", "candidates", "hospitals", "medications", "healthLogs", "otcMeds", "meals", "exercises", "visits", "mealLogs", "exerciseLogs"];
    var tomb = {};
    (a.tombstones || []).concat(b.tombstones || []).forEach(function (t) { if (!tomb[t.id] || t.deletedAt > tomb[t.id].deletedAt) tomb[t.id] = t; });
    var out = { tombstones: Object.keys(tomb).map(function (k) { return tomb[k]; }) };
    cols.forEach(function (c) {
      var by = {};
      (a[c] || []).forEach(function (e) { by[e.id] = e; });
      (b[c] || []).forEach(function (e) { if (!by[e.id] || ts(e) > ts(by[e.id])) by[e.id] = e; });
      out[c] = Object.keys(by).map(function (k) { return by[k]; }).filter(function (e) { var t = tomb[e.id]; return !(t && t.deletedAt >= ts(e)); });
    });
    return out;
  }

  function syncNow(retried) {
    if (!app()) return Promise.resolve();
    if (!online()) { st.error = "오프라인 — 인터넷이 연결되면 자동으로 맞춥니다."; changed(); return Promise.resolve(); }
    if (st.syncing) { st.pending = true; return Promise.resolve(); }
    if (!tokenValid()) {
      if (!retried && silent()) return Promise.resolve(); // 성공하면 콜백에서 다시 syncNow
      if (clientId() && g(K.wasSignedIn) === "1") st.error = "로그인이 풀렸습니다. 설정에서 [Google 계정으로 로그인]을 누르세요.";
      st.signedIn = false; changed(); return Promise.resolve();
    }
    st.syncing = true; st.error = null; changed();
    var fid;
    return folder(FOLDER, null, K.folderId)
      .then(function (f) { fid = f; return dataFile(f); })
      .then(function (id) { return readJson(id).then(function (remote) { var m = merge(app().getData(), remote || {}); m.savedAt = new Date().toISOString(); m.app = "health-care"; app().replaceData(m); return writeJson(id, m).then(function () { return m; }); }); })
      .then(function (m) { return backup(fid, m); })
      .then(function () {
        st.syncing = false; s(K.lastSync, new Date().toISOString()); changed();
        if (app().isUnlocked()) app().render();
        if (st.pending) { st.pending = false; schedule(1000); }
      })
      .catch(function (e) {
        st.syncing = false; var msg = (e && e.message) || "동기화 오류";
        if (/404/.test(msg)) [K.folderId, K.backupFolderId, K.fileId].forEach(rm);
        if (msg === "AUTH" && !retried && silent()) { changed(); return; }
        st.error = msg === "AUTH" ? "로그인이 만료되었습니다. 다시 로그인하세요." : msg; changed();
      });
  }
  function backup(fid, m) {
    var mo = month(); if (g(K.lastBackupMonth) === mo) return Promise.resolve();
    return folder(BACKUP, fid, K.backupFolderId).then(function (bid) {
      return findFile(mo + ".json", bid).then(function (id) {
        if (id) return;
        var snap = JSON.parse(JSON.stringify(m)); snap.backupMonth = mo;
        return createFile(mo + ".json", bid, snap).then(function () { app().toast("이번 달(" + mo + ") 원본 백업을 Drive에 저장했습니다."); });
      }).then(function () { s(K.lastBackupMonth, mo); st.backups = null; });
    });
  }
  function listBackups() {
    return folder(FOLDER, null, K.folderId).then(function (f) { return folder(BACKUP, f, K.backupFolderId); }).then(function (bid) {
      return api("https://www.googleapis.com/drive/v3/files?q=" + q("'" + bid + "' in parents and trashed = false") + "&fields=files(id,name,modifiedTime)&orderBy=name desc&pageSize=100").then(function (r) { return r.json(); });
    }).then(function (d) { st.backups = d.files || []; changed(); });
  }
  function restore(id, name) {
    if (!window.confirm(name + " 백업으로 되돌릴까요?\n지금 상태는 복원 직전 백업으로 따로 저장됩니다.")) return;
    st.syncing = true; changed();
    var stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    createFile("restore-before-" + stamp + ".json", g(K.backupFolderId), app().getData())
      .then(function () { return readJson(id); })
      .then(function (snap) {
        var t = new Date().toISOString(), cols = app().collections; snap = snap || {};
        cols.forEach(function (c) { (snap[c] || []).forEach(function (e) { e.updatedAt = t; }); });
        app().replaceData(snap); return writeJson(g(K.fileId), app().getData());
      })
      .then(function () { st.syncing = false; changed(); app().toast(name + " 백업으로 복원했습니다."); app().render(); })
      .catch(function (e) { st.syncing = false; st.error = "복원 실패: " + (e.message || e); changed(); });
  }
  function schedule(ms) { clearTimeout(timer); if (!st.signedIn && g(K.wasSignedIn) !== "1") return; timer = setTimeout(function () { syncNow(); }, ms == null ? 5000 : ms); }

  function when(iso) { if (!iso) return "아직 없음"; try { return new Date(iso).toLocaleString("ko-KR", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }); } catch (e) { return iso; } }
  function badge() {
    var x = status(), label = !x.configured ? "동기화 설정 필요" : x.syncing ? "동기화 중…" : x.error ? "동기화 확인 필요" : x.signedIn ? "동기화됨 " + when(x.lastSync) : "로그인 필요";
    return "<a href='#/settings'><span class='sync-dot " + (x.error ? "err" : x.signedIn ? "ok" : "") + "'></span><span>" + esc(label) + "</span></a>";
  }
  function renderBadges() { ["sync-status", "mobile-sync-status"].forEach(function (id) { var el = document.getElementById(id); if (el) el.innerHTML = badge(); }); }
  function renderPanel(el) {
    if (!el) return;
    var x = status(), h = "<div class='card'>";
    if (x.error) h += "<div class='alert danger'><div class='ico'>⚠️</div><div class='body'>" + esc(x.error) + "</div></div>";
    if (!x.configured) {
      h += "<p class='soft' style='margin-top:0'>수영 노트에서 쓰던 Google 클라이언트 ID를 붙여넣으세요(기기마다 한 번). GitHub Pages 주소에서 열면 수영 노트의 ID를 자동으로 가져옵니다.</p><input class='input' id='cid' placeholder='xxxxxxxx.apps.googleusercontent.com'><div class='row' style='margin-top:10px'><button class='btn btn-primary' id='cid-save'>저장</button></div>";
    } else {
      h += "<dl class='kv'><dt>상태</dt><dd>" + (x.signedIn ? "로그인됨" : "로그인 필요") + (x.syncing ? " · 동기화 중…" : "") + "</dd><dt>마지막 동기화</dt><dd>" + esc(when(x.lastSync)) + "</dd><dt>월간 백업</dt><dd>" + (x.lastBackup ? x.lastBackup + " 저장됨" : "아직 없음") + " (Drive › supplement › backup)</dd></dl>" +
        "<div class='actions-row'>" + (x.signedIn ? "<button class='btn btn-primary' id='sync-now'" + (x.syncing ? " disabled" : "") + ">지금 동기화</button><button class='btn' id='list-bk'>백업 목록</button><button class='btn btn-text' id='sign-out'>로그아웃</button>" : "<button class='btn btn-primary' id='sign-in'>Google 계정으로 로그인</button>") + "<button class='btn btn-text' id='cid-reset'>클라이언트 ID 변경</button></div>";
      if (st.backups) h += "<div class='section-title'>월간 백업 (최근 24개)</div>" + (st.backups.length ? "<table class='t'><tr><th>파일</th><th>저장 시각</th><th></th></tr>" + st.backups.slice(0, 24).map(function (f) { return "<tr><td>" + esc(f.name) + "</td><td>" + esc(when(f.modifiedTime)) + "</td><td><button class='btn btn-sm' data-restore='" + esc(f.id) + "' data-name='" + esc(f.name) + "'>이 시점으로 복원</button></td></tr>"; }).join("") + "</table>" : "<div class='empty'>백업이 아직 없습니다.</div>");
    }
    h += "<div class='hint' style='margin-top:10px'>열 때 · 화면으로 돌아올 때 · 저장 5초 뒤 · 열려 있는 동안 5분마다 자동으로 맞춥니다. 처음 쓰는 주소는 Google Cloud Console의 '승인된 자바스크립트 원본'에 등록되어 있어야 합니다: " + esc(location.origin) + "</div></div>";
    el.innerHTML = h;
    function on(id, fn) { var b = el.querySelector("#" + id); if (b) b.onclick = fn; }
    on("cid-save", function () { var v = el.querySelector("#cid").value; if (v.trim()) setClientId(v); });
    on("sign-in", signIn); on("sign-out", signOut); on("sync-now", function () { syncNow(); });
    on("list-bk", function () { listBackups().catch(function (e) { st.error = e.message; changed(); }); });
    on("cid-reset", function () { signOut(); s(K.clientId, ""); st.client = null; changed(); });
    Array.prototype.forEach.call(el.querySelectorAll("[data-restore]"), function (b) { b.onclick = function () { restore(b.getAttribute("data-restore"), b.getAttribute("data-name")); }; });
  }

  function onAppReady() { var n = 0; (function w() { if (gis()) { init(); syncNow(); return; } if (++n < 25) setTimeout(w, 400); })(); }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && app() && app().isUnlocked() && g(K.wasSignedIn) === "1") syncNow(); });
  window.addEventListener("online", function () { if (g(K.wasSignedIn) === "1") syncNow(); });
  setInterval(function () { if (document.visibilityState === "visible" && app() && app().isUnlocked() && g(K.wasSignedIn) === "1") syncNow(); }, 5 * 60 * 1000);

  window.HCSync = { scheduleSync: schedule, syncNow: syncNow, renderPanel: renderPanel, renderBadges: renderBadges, onAppReady: onAppReady, _merge: merge };
  renderBadges();
})();
