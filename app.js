/*
 * 건강 관리 — 앱 본체 (영양제 · 병원진료 · 상비약 · 건강 기록 · 식단 · 운동)
 *
 * 수영 노트에서 겪은 시행착오를 처음부터 막는 장치
 *  1. 수정하면 기록이 하나 더 생김 → 모든 항목은 고유 id로 저장·수정. 내용 비교로 중복을 지우지 않음
 *  2. 지운 기록이 동기화 후 되살아남 → 삭제는 tombstone(삭제 표시)으로 남겨 병합 때 반영
 *  3. 폰·노트북에서 처음 실행할 때 예시 기록이 두 번 생김 → 처음 목록·그룹은 고정 id
 *  4. 새 버전을 올려도 옛 화면이 보임 → 서비스 워커 네트워크 우선 + 버전 표시 + "새 버전" 알림
 *  5. 노트북은 동기화를 손으로 눌러야 했음 → 열 때·돌아올 때·저장 5초 뒤·5분마다 자동 (sync.js)
 *  6. 로그인이 1시간 뒤 풀림 → 만료 전에 조용히 재로그인 (sync.js)
 *  7. index.html 더블클릭과 run.bat의 저장 공간이 달라 기록이 안 보임 → file://로 열면 경고
 *  8. 수영 앱과 같은 주소(localhost:8787)를 쓰면 저장 공간이 섞임 → 이 앱은 8788, 저장 키 접두어 hc.
 *  9. 데이터를 잃을까 불안 → 설정에 "데이터 파일 내보내기/가져오기(JSON)" + 월간 백업
 */
(function () {
  "use strict";

  var APP_VERSION = "1.11.0";
  var DATA_KEY = "hc.data.v1";
  var DEVICE_KEY = "hc.device.v1";
  var OLD_DATA_KEY = "supp.data.v1", OLD_RECS_KEY = "supp.recs.v1", OLD_DEVICE_KEY = "supp.device.v1";
  var COLLECTIONS = ["supplements", "purchases", "groups", "rotations", "candidates", "hospitals", "medications", "healthLogs", "otcMeds", "meals", "exercises", "visits", "mealLogs", "exerciseLogs"];
  var SEED_TS = "2026-01-01T00:00:00.000Z";
  var LOCK_AFTER_MS = 5 * 60 * 1000;
  var DEFAULT_PERIOD = 5;
  var PERIODS = [3, 4, 5, 6];

  var DEFAULT_GROUPS = [
    ["g-omega3", "오메가3 · 혈행", ["오메가", "omega", "epa", "dha", "rtg", "크릴", "피쉬오일"]],
    ["g-gut", "유산균 · 장", ["유산균", "프로바이오", "probiotic", "프리바이오", "식이섬유", "차전자"]],
    ["g-vitd", "비타민D · 뼈", ["비타민d", "d3", "칼슘", "k2"]],
    ["g-mag", "수면 (멜라토닌 · 마그네슘)", ["마그네슘", "테아닌", "멜라토닌"]],
    ["g-multi", "비타민 (종합 · C)", ["종합비타민", "멀티비타민", "비타민b", "비타민c", "비타민"]],
    ["g-liver", "간 건강", ["밀크씨슬", "실리마린", "udca", "글루타치온", "리버"]],
    ["g-antiox", "항염 · 항산화", ["커큐민", "강황", "코큐텐", "coq10", "코엔자임", "레스베라트롤", "퀘르세틴"]],
    ["g-sugar", "혈당 · 대사", ["베르베린", "바나바", "크롬", "여주", "이눌린"]],
    ["g-eye", "눈 건강", ["루테인", "지아잔틴", "아스타잔틴", "빌베리"]],
    ["g-muscle", "근력 · 운동", ["크레아틴", "단백질", "프로틴", "bcaa", "hmb"]]
  ];
  var LOG_KINDS = [["symptom", "증상"], ["visit", "병원 방문"], ["test", "검사·수치"], ["medchange", "약 변경"], ["etc", "기타"]];
  var SEVERITY = [["mild", "가벼움"], ["moderate", "보통"], ["severe", "심함"]];
  var CAND_SOURCES = [["all", "전체"], ["daiso", "다이소"], ["oliveyoung", "올리브영"], ["pharm", "약사·의사"], ["manual", "직접 추가"]];

  // ---------------------------------------------------------------- 유틸
  function $(s, r) { return (r || document).querySelector(s); }
  function $all(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function nowIso() { return new Date().toISOString(); }
  function uid(p) { return p + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function ymd(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }
  function today() { return ymd(new Date()); }
  function parseYmd(s) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ""); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; }
  function addDays(s, n) { var d = parseYmd(s); d.setDate(d.getDate() + Math.round(n)); return ymd(d); }
  function addMonths(s, n) { var d = parseYmd(s), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return ymd(d); }
  function daysBetween(a, b) { return Math.round((parseYmd(b) - parseYmd(a)) / 86400000); }
  function dday(s) { var n = daysBetween(today(), s); return n === 0 ? "D-day" : (n > 0 ? "D-" + n : "D+" + (-n)); }
  function won(n) { return Math.round(n || 0).toLocaleString("ko-KR") + "원"; }
  function fmtDate(s) { var d = parseYmd(s); return d ? d.getFullYear() + "." + pad2(d.getMonth() + 1) + "." + pad2(d.getDate()) : "-"; }
  function ym(s) { return (s || "").slice(0, 7); }
  function monthAdd(m, n) { var y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1 + n; y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12; return y + "-" + pad2(mo + 1); }
  function monthLabel(m) { return +m.slice(5, 7) + "월"; }
  function norm(s) { return String(s || "").toLowerCase().replace(/[\s·\-_.,/()[\]]/g, ""); }
  function isWide() { return window.matchMedia("(min-width: 861px)").matches; }
  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function trimLines(s) { return String(s || "").replace(/\s+$/g, "").replace(/^\s+/g, ""); }

  // ---------------------------------------------------------------- 저장소
  var data, device;
  function emptyData() { var d = { tombstones: [] }; COLLECTIONS.forEach(function (c) { d[c] = []; }); return d; }
  function loadAll() {
    try { data = JSON.parse(safeGet(DATA_KEY) || "null"); } catch (e) { data = null; }
    try { device = JSON.parse(safeGet(DEVICE_KEY) || "null"); } catch (e) { device = null; }
    if (!device) device = {};
    if (!data) { data = emptyData(); migrateFromV02(); }
    COLLECTIONS.concat(["tombstones"]).forEach(function (c) { if (!Array.isArray(data[c])) data[c] = []; });
    fillStores();
  }
  // 품명으로 구입처 정하기 (사용자가 알려준 규칙)
  var STORE_RULES = [[/^서초보감/, "서초보감"], [/^고려은단/, "고려은단"], [/^여에스더/, "여에스더몰"], [/카무트/, "GS"], [/^링티/, "쿠팡 · 네이버"], [/이노치노하하|命の母/, "이로이로도쿄"], [/^8APM/i, "네이버"]];
  function storeRule(name) { for (var i = 0; i < STORE_RULES.length; i++) if (STORE_RULES[i][0].test(name || "")) return STORE_RULES[i][1]; return ""; }
  function fillStores() {
    if ((device.storesFilled || 0) >= 2) return;
    var t = nowIso(), n = 0;
    data.supplements.forEach(function (x) { if (!(x.store || "").trim()) { var st = storeRule(x.name); if (st) { x.store = st; x.updatedAt = t; n++; } } });
    device.storesFilled = 2; saveDevice(); if (n) saveData();
  }
  function saveData(opt) { if (!safeSet(DATA_KEY, JSON.stringify(data))) toast("저장 공간이 부족합니다. 사진 수를 줄여 주세요."); if (!(opt && opt.noSync) && window.HCSync) window.HCSync.scheduleSync(); }
  function saveDevice() { safeSet(DEVICE_KEY, JSON.stringify(device)); }
  function isDeleted(id) { return data.tombstones.some(function (t) { return t.id === id; }); }
  function get(c, id) { return data[c].find(function (x) { return x.id === id; }) || null; }
  function upsert(c, o) { var t = nowIso(); o.updatedAt = t; if (!o.createdAt) o.createdAt = t; var i = data[c].findIndex(function (x) { return x.id === o.id; }); if (i >= 0) data[c][i] = o; else data[c].push(o); return o; }
  function remove(c, id) { data[c] = data[c].filter(function (x) { return x.id !== id; }); data.tombstones.push({ id: id, deletedAt: nowIso() }); }

  // v0.2(영양제 노트, 같은 주소 localhost:8788)에서 쓰던 기록을 그대로 옮긴다.
  function migrateFromV02() {
    var old; try { old = JSON.parse(safeGet(OLD_DATA_KEY) || "null"); } catch (e) { old = null; }
    var oldDev; try { oldDev = JSON.parse(safeGet(OLD_DEVICE_KEY) || "null"); } catch (e) { oldDev = null; }
    if (oldDev && oldDev.pinHash && !device.pinHash) { device.pinHash = oldDev.pinHash; device.lastExcelMonth = oldDev.lastExcelMonth; saveDevice(); }
    if (!old) return;
    ["supplements", "purchases", "groups", "tombstones"].forEach(function (c) { data[c] = old[c] || []; });
    data.supplements = data.supplements.filter(function (s) { return !s.sample; });
    data.purchases = data.purchases.filter(function (p) { return !p.sample; });
    data.supplements.forEach(function (s) {
      if (s.maker == null) s.maker = s.brand || "";
      if (!s.periodMonths) { var g = get("groups", s.groupId); s.periodMonths = (g && g.periodMonths) || DEFAULT_PERIOD; }
      var lp = data.purchases.filter(function (p) { return p.supplementId === s.id; }).sort(function (a, b) { return a.date < b.date ? 1 : -1; })[0];
      if (s.price == null) s.price = lp ? lp.price : null;
      if (s.store == null) s.store = lp ? lp.store : "";
      if (s.status === "active" && s.startDate) data.rotations.push({ id: "r-mig-" + s.id, type: "start", supplementId: s.id, date: s.startDate, createdAt: SEED_TS, updatedAt: SEED_TS });
    });
    (old.rotations || []).forEach(function (r) {
      if (r.type === "switch") data.rotations.push({ id: r.id + "-end", type: "end", supplementId: r.fromId, date: r.date, createdAt: r.createdAt, updatedAt: r.updatedAt });
    });
    var recs; try { recs = JSON.parse(safeGet(OLD_RECS_KEY) || "null"); } catch (e) { recs = null; }
    if (recs && recs.items) recs.items.forEach(function (r) { data.candidates.push(recToCand(r)); });
    saveData({ noSync: true });
  }

  function seedGroups() {
    var ch = false;
    DEFAULT_GROUPS.forEach(function (g, i) {
      var cur = get("groups", g[0]);
      if (cur || isDeleted(g[0])) return;
      data.groups.push({ id: g[0], name: g[1], keywords: g[2].slice(), periodMonths: DEFAULT_PERIOD, order: [], sortIndex: i, builtin: true, createdAt: SEED_TS, updatedAt: SEED_TS });
      ch = true;
    });
    return ch;
  }
  function importInitial() {
    var init = window.HC_INITIAL;
    if (!init || device.initialImported === init.version) return false;
    var TS = init.version + "T00:00:00.000Z";
    (init.groups || []).forEach(function (g, i) {
      if (get("groups", g.id) || isDeleted(g.id)) return;
      data.groups.push({ id: g.id, name: g.name, keywords: g.keywords.slice(), periodMonths: DEFAULT_PERIOD, order: [], sortIndex: 20 + i, builtin: true, createdAt: TS, updatedAt: TS });
    });
    Object.keys(init.renameGroups || {}).forEach(function (gid) { var g = get("groups", gid); if (g && g.updatedAt <= TS) { g.name = init.renameGroups[gid]; g.updatedAt = TS; } });
    (init.supplements || []).forEach(function (src) {
      if (get("supplements", src.id) || isDeleted(src.id)) return;
      var s = JSON.parse(JSON.stringify(src));
      s.groupLocked = true; s.postponeMonths = 0; s.nextRef = "";
      s.startDate = s.status === "active" ? "2026-10-16" : "";
      s.createdAt = TS; s.updatedAt = TS;
      data.supplements.push(s);
      var g = get("groups", s.groupId); if (g && g.order.indexOf(s.id) < 0) g.order.push(s.id);
      if (s.status === "active") data.rotations.push({ id: "r-init-" + s.id, type: "start", supplementId: s.id, date: s.startDate, createdAt: TS, updatedAt: TS });
    });
    ["hospitals", "medications"].forEach(function (c) {
      (init[c] || []).forEach(function (src) {
        if (get(c, src.id) || isDeleted(src.id)) return;
        var o = JSON.parse(JSON.stringify(src)); o.createdAt = TS; o.updatedAt = TS; if (c === "medications") o.history = []; data[c].push(o);
      });
    });
    device.initialImported = init.version; saveDevice();
    return true;
  }

  // ---------------------------------------------------------------- 그룹 · 계산
  function sortedGroups() { return data.groups.slice().sort(function (a, b) { return (a.sortIndex || 0) - (b.sortIndex || 0) || a.name.localeCompare(b.name); }); }
  function groupName(gid) { var g = get("groups", gid); return g ? g.name : "미분류"; }
  function groupScores(o) {
    var f = { ing: norm(o.ingredients), name: norm(o.name), eff: norm(o.effect) };
    return sortedGroups().map(function (g) {
      var kws = (g.keywords || []).map(norm).filter(Boolean);
      function hit(t) { return kws.some(function (k) { return t.indexOf(k) !== -1; }); }
      var sc = (hit(f.ing) ? 3 : 0) + (hit(f.name) ? 2 : 0) + (hit(f.eff) ? 1 : 0);
      var extra = kws.filter(function (k) { return (f.ing + f.name).indexOf(k) !== -1; }).length * 0.01;
      return { g: g, score: sc ? sc + extra : 0, hits: kws.filter(function (k) { return (f.ing + f.name + f.eff).indexOf(k) !== -1; }) };
    }).filter(function (x) { return x.score > 0; }).sort(function (a, b) { return b.score - a.score; });
  }
  function autoGroup(o) { var s = groupScores(o); if (!s.length) return null; if (s.length > 1 && Math.abs(s[0].score - s[1].score) < 0.001) return null; return s[0].g.id; }
  function members(gid) {
    var g = get("groups", gid), order = (g && g.order) || [];
    return data.supplements.filter(function (s) { return s.groupId === gid; }).sort(function (a, b) {
      var ia = order.indexOf(a.id), ib = order.indexOf(b.id); return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
  }
  function activeOf(gid) { return members(gid).filter(function (s) { return s.status === "active"; }); }
  function statusLabel(st) { return { active: "복용중", waiting: "대기", stopped: "중단", food: "식품 대체" }[st] || st; }
  function doseText(o) { return "1일 " + (o.doseTimes || 1) + "회 " + (o.doseUnits || 1) + "개" + (o.timing ? ", " + o.timing : ""); }
  function dailyDose(o) { return Math.max(0.0001, (+o.doseTimes || 1) * (+o.doseUnits || 1)); }
  function purchasesOf(sid) { return data.purchases.filter(function (p) { return p.supplementId === sid; }).sort(function (a, b) { return a.date < b.date ? -1 : 1; }); }
  function lastPurchase(sid) { var p = purchasesOf(sid); return p.length ? p[p.length - 1] : null; }
  function totalCost(sid) { return purchasesOf(sid).reduce(function (a, p) { return a + (+p.price || 0) * (+p.qty || 1); }, 0); }
  function swapDue(s) { if (!s || s.status !== "active" || !s.startDate) return null; return addMonths(s.startDate, (+s.periodMonths || DEFAULT_PERIOD) + (s.postponeMonths || 0)); }

  // 잔량: 복용 체크 없이 복용 시작일 기준으로 계산 (설계 7-3)
  function stock(s) {
    if (s.status !== "active" || !s.startDate || !s.countPerBottle) return null;
    var total;
    if (s.stockOverride != null && s.stockOverride !== "") total = +s.stockOverride;
    else {
      var bottles = purchasesOf(s.id).filter(function (p) { return p.date >= s.startDate; }).reduce(function (a, p) { return a + (+p.qty || 1); }, 0);
      total = s.countPerBottle * Math.max(1, bottles);
    }
    var d = dailyDose(s), used = Math.max(0, daysBetween(s.startDate, today()) + 1) * d;
    var left = Math.max(0, total - used);
    return { total: total, left: Math.round(left * 10) / 10, ratio: total ? left / total : 0, runOut: addDays(s.startDate, Math.floor(total / d)) };
  }
  function costByMonth(m) { return data.purchases.filter(function (p) { return ym(p.date) === m; }).reduce(function (a, p) { return a + (+p.price || 0) * (+p.qty || 1); }, 0); }
  function clinicFee(v) { return +v.fee || 0; }
  function drugFee(v) { return +v.drugFee || 0; }
  function feeOf(v) { return clinicFee(v) + drugFee(v); }
  // 기간 안 진료비·약값 나눠 보기: 영양제 금액과 함께 "영양제 · 진료비 · 약값" 문구
  function costSub(supAmt, test) {
    var f = 0, d = 0; data.visits.forEach(function (v) { if (test(v.date || "")) { f += clinicFee(v); d += drugFee(v); } });
    return "영양제 " + won(supAmt) + " · 진료비 " + won(f) + " · 약값 " + won(d);
  }
  function feeByMonth(m) { return data.visits.reduce(function (a, v) { return a + (ym(v.date) === m ? feeOf(v) : 0); }, 0); }
  function supByYear(y) { return data.purchases.reduce(function (a, p) { return a + ((p.date || "").slice(0, 4) === y ? (+p.price || 0) * (+p.qty || 1) : 0); }, 0); }
  function feeByYear(y) { return data.visits.reduce(function (a, v) { return a + ((v.date || "").slice(0, 4) === y ? feeOf(v) : 0); }, 0); }
  function costYears() {
    var set = {}; set[today().slice(0, 4)] = 1;
    data.purchases.forEach(function (p) { if (p.date) set[p.date.slice(0, 4)] = 1; });
    data.visits.forEach(function (v) { if (v.date) set[v.date.slice(0, 4)] = 1; });
    return Object.keys(set).sort();
  }
  function costSummary() {
    var y = today().slice(0, 4), m = ym(today()), all = 0, year = 0;
    data.purchases.forEach(function (p) { var v = (+p.price || 0) * (+p.qty || 1); all += v; if ((p.date || "").slice(0, 4) === y) year += v; });
    return { all: all, year: year, month: costByMonth(m), avg: year / (new Date().getMonth() + 1) };
  }
  // 복용 구간 (월별 타임라인)
  function periodsOf(sid) {
    var ev = data.rotations.filter(function (r) { return r.supplementId === sid && (r.type === "start" || r.type === "end"); }).sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : (a.type === "end" ? -1 : 1)); });
    var out = [], open = null;
    ev.forEach(function (r) { if (r.type === "start") { if (open) out.push({ from: open, to: r.date }); open = r.date; } else if (open) { out.push({ from: open, to: r.date }); open = null; } });
    var s = get("supplements", sid);
    if (open) out.push({ from: open, to: null, active: true });
    else if (s && s.status === "active" && s.startDate) out.push({ from: s.startDate, to: null, active: true });
    return out;
  }
  function logRotation(type, sid, date) { upsert("rotations", { id: uid("r"), type: type, supplementId: sid, date: date || today() }); }

  // ---------------------------------------------------------------- 다음 제품 결정 (설계 7-2)
  function recentlyTaken(name) {
    var n = norm(name), lim = addMonths(today(), -6);
    return data.supplements.some(function (s) {
      return norm(s.name) === n && data.rotations.some(function (r) { return r.supplementId === s.id && r.type === "end" && r.date >= lim; });
    });
  }
  function candGroup(c) { return c.groupId || autoGroup({ name: c.name, ingredients: c.ingredients, effect: c.effect }); }
  // 1) 추천 영양제에서: 같은 그룹을 먼저, 다른 그룹도 함께 (예: 장 건강 → 위 건강으로 바꾸기)
  function rankCandidates(s) {
    var mine = data.supplements.map(function (x) { return norm(x.name); });
    var g = get("groups", s.groupId), kws = g ? (g.keywords || []).map(norm) : [];
    return data.candidates.filter(function (c) { return c.status === "candidate" && mine.indexOf(norm(c.name)) < 0 && !recentlyTaken(c.name); })
      .map(function (c) {
        var cg = candGroup(c), same = !!cg && cg === s.groupId, t = norm(c.name + c.ingredients + c.effect);
        var hits = kws.filter(function (k) { return k && t.indexOf(k) !== -1; });
        return { c: c, score: (same ? 10 : 0) + hits.length, why: (same ? "같은 '" + groupName(cg) + "' 그룹" : "다른 그룹: " + groupName(cg)) + (hits.length ? ", " + hits.slice(0, 2).join("·") + " 포함" : "") + (c.channel ? " · 출처: " + c.channel : "") };
      })
      .sort(function (a, b) { return b.score - a.score || (b.c.date || b.c.createdAt || "").localeCompare(a.c.date || a.c.createdAt || ""); });
  }
  // 2) 내 영양제에서: 지금 먹지 않는 제품(대기 → 중단 순), 같은 그룹을 먼저, 다른 그룹도 함께
  function rankMine(s) {
    var lim = addMonths(today(), -6);
    return data.supplements.filter(function (o) { return o.id !== s.id && o.status !== "active"; })
      .map(function (o) {
        var same = !!o.groupId && o.groupId === s.groupId;
        var recent = data.rotations.some(function (r) { return r.supplementId === o.id && r.type === "end" && r.date >= lim; });
        return { o: o, score: (same ? 10 : 0) + (o.status === "waiting" ? 5 : 0) - (recent ? 3 : 0), why: (same ? "같은 '" + groupName(o.groupId) + "' 그룹" : "다른 그룹: " + groupName(o.groupId)) + " · " + statusLabel(o.status) + (recent ? " · 최근 6개월 안에 먹음" : "") };
      })
      .sort(function (a, b) { return b.score - a.score || a.o.name.localeCompare(b.o.name); });
  }
  function resolveRef(ref) {
    if (!ref) return null;
    var p = ref.split(":"), o = get(p[0] === "cand" ? "candidates" : "supplements", p.slice(1).join(":"));
    if (!o) return null;
    if (p[0] === "cand" && o.status === "moved") return null;
    return { type: p[0], obj: o };
  }
  // 알림·그룹 화면에 보여줄 "다음 제품" 요약: 지정 → 추천 영양제 1순위 → 내 영양제 1순위
  function nextChoices(s) {
    var out = [], seen = {};
    function add(type, obj, why, tag) { var k = type + ":" + obj.id; if (seen[k]) return; seen[k] = 1; out.push({ ref: k, type: type, obj: obj, why: why, tag: tag }); }
    var r = resolveRef(s.nextRef);
    if (r) add(r.type, r.obj, "내가 지정한 다음 제품", "지정");
    rankCandidates(s).slice(0, 3).forEach(function (x) { add("cand", x.c, x.why, "추천 영양제"); });
    rankMine(s).slice(0, 3).forEach(function (x) { add("sup", x.o, x.why, "내 영양제"); });
    return out;
  }

  // ---------------------------------------------------------------- 병원약
  function medRunOut(m) { if (!m.prescribedDate || !m.prescribedDays) return null; return addDays(m.prescribedDate, +m.prescribedDays - 1); }
  function hospitalName(id) { var h = get("hospitals", id); return h ? h.name : "-"; }
  function sortedHospitals() { return data.hospitals.slice().sort(function (a, b) { return (a.createdAt || "").localeCompare(b.createdAt || ""); }); }

  // ---------------------------------------------------------------- 알림
  function buildAlerts() {
    var out = [], rebuyList = [], medEnd = [], medGap = [];
    sortedGroups().forEach(function (g) {
      var act = activeOf(g.id);
      if (act.length > 1) out.push({ level: "warn", ico: "⚠️", title: g.name + ": 복용중 " + act.length + "개", text: act.map(function (s) { return s.name; }).join(", ") + " — 같은 그룹 제품을 동시에 먹고 있습니다. 의도한 것이면 그대로 두세요.", link: "#/groups", order: 60 });
    });
    data.supplements.forEach(function (s) {
      var due = swapDue(s);
      if (due) {
        var left = daysBetween(today(), due);
        if (left <= 14) {
          var ch = nextChoices(s), first = ch[0];
          out.push({ level: left <= 0 ? "danger" : (left <= 7 ? "warn" : "info"), ico: "🔄", title: s.name + " 교체 " + dday(due) + " (" + fmtDate(due) + ")",
            text: first ? "다음: " + first.obj.name + " — " + first.why + (ch.length > 1 ? " 외 " + (ch.length - 1) + "개" : "") : "교체할 후보가 없습니다. 추천 영양제에 제품을 추가하거나 [교체]에서 목록을 보세요.",
            actions: [["swap", s.id, "교체"], ["postpone", s.id, "1개월 미루기"]], order: left });
        }
      }
      var st = stock(s);
      if (st) {
        var l2 = daysBetween(today(), st.runOut);
        if (l2 <= 7) {
          var soon = due && due <= addDays(st.runOut, 14);
          if (soon) out.push({ level: l2 <= 0 ? "warn" : "info", ico: "🛒", title: s.name + " 소진 " + dday(st.runOut) + " (남은 " + st.left + "개)",
            text: "교체 예정(" + fmtDate(due) + ")이 가까워요. 다시 사지 말고 교체를 고려하세요.", actions: [["swap", s.id, "지금 교체"]], order: 100 + l2 });
          else rebuyList.push([s, l2]);
        }
      }
    });
    data.medications.forEach(function (m) {
      if (m.status !== "active") return;
      var ro = medRunOut(m), h = get("hospitals", m.hospitalId);
      if (ro) {
        var l = daysBetween(today(), ro);
        if (l <= 7) medEnd.push([m, l]);
        if (false) out.push({ level: l <= 2 ? "danger" : "warn", ico: "💊", title: "처방약 종료 " + dday(ro) + " · " + m.name, text: hospitalName(m.hospitalId) + (h && h.nextVisit ? " 다음 진료 " + fmtDate(h.nextVisit) : " 다음 진료일 미정"), link: "#/meds", order: 20 + l });
        if (h && h.nextVisit && ro < h.nextVisit) medGap.push(m);
        if (false) out.push({ level: "danger", ico: "⚠️", title: "진료 전에 약이 떨어집니다 · " + m.name, text: "약 종료 " + fmtDate(ro) + " / 진료 " + fmtDate(h.nextVisit) + " — 병원에 문의하세요.", link: "#/meds", order: 10 });
      }
    });
    data.hospitals.forEach(function (h) {
      if (!h.nextVisit) return;
      var l = daysBetween(today(), h.nextVisit);
      if (l >= 0 && l <= 7) out.push({ level: l <= 1 ? "warn" : "info", ico: "🏥", title: h.name + " 진료 " + dday(h.nextVisit) + " (" + fmtDate(h.nextVisit) + ")", text: "진료일이 다가옵니다. 누르면 그 병원 진료 기록이 보입니다.", link: "#/meds?h=" + h.id, order: 15 + l });
    });
    if (rebuyList.length) { rebuyList.sort(function (a, b) { return a[1] - b[1]; }); out.push({ level: rebuyList[0][1] <= 0 ? "warn" : "info", ico: "🛒", title: "재구매 필요 " + rebuyList.length + "개", text: "이름을 누르면 구매 기록을 넣을 수 있습니다.", chips: rebuyList.map(function (x) { return ["rebuy", x[0].id, x[0].name]; }), order: 100 }); }
    if (medEnd.length) out.push({ level: medEnd.some(function (x) { return x[1] <= 2; }) ? "danger" : "warn", ico: "💊", title: "처방약 종료 임박 " + medEnd.length + "개", text: "7일 안에 약이 떨어집니다. 이름을 누르면 처방 정보가 보입니다.", chips: medEnd.map(function (x) { return ["med-open", x[0].id, x[0].name]; }), order: 5 });
    if (medGap.length) out.push({ level: "danger", ico: "⚠️", title: "다음 진료 전에 약이 떨어짐 " + medGap.length + "개", text: "병원에 문의하세요.", chips: medGap.map(function (m) { return ["med-open", m.id, m.name]; }), order: 4 });
    var noMed = data.medications.filter(function (m) { return m.status === "active" && !medRunOut(m); });
    if (noMed.length) out.push({ level: "info", ico: "📝", title: "처방약 처방 정보 입력 필요 " + noMed.length + "개", text: "처방일·처방 일수를 넣으면 약 떨어지는 날을 알려드립니다.", link: "#/meds", order: 300 });
    var noBuy = data.supplements.filter(function (s) { return s.status === "active" && !purchasesOf(s.id).length; });
    if (noBuy.length) out.push({ level: "info", ico: "📝", title: "영양제 구매 정보 입력 필요 " + noBuy.length + "개", text: "복용중인데 구매 기록이 없는 영양제입니다. 이름을 누르면 구매일·단가·구매처를 넣을 수 있고, 넣으면 비용과 잔량이 정확해집니다.", chips: noBuy.map(function (s) { return ["rebuy", s.id, s.name]; }), order: 310 });
    var uns = data.supplements.filter(function (s) { return !s.groupId && s.status !== "stopped" && s.status !== "food"; });
    if (uns.length) out.push({ level: "warn", ico: "📂", title: "그룹 지정 필요 " + uns.length + "개", text: uns.map(function (s) { return s.name; }).join(", "), link: "#/groups", order: 50 });
    var exp = data.otcMeds.filter(function (o) { return (o.status || "have") === "have" && o.expiry && daysBetween(today(), o.expiry) <= 30; });
    if (exp.length) { var gone = exp.filter(function (o) { return o.expiry < today(); }).length; out.push({ level: gone ? "warn" : "info", ico: "🩹", title: "상비약 " + exp.length + "개 유효기간 확인", text: gone ? gone + "개는 유효기간이 지났습니다." : "30일 안에 유효기간이 끝납니다.", link: "#/otc", order: 300 }); }
    var ck = checkAll(false).items.filter(function (x) { return x.level !== "ok"; });
    if (ck.length) { var nAv = ck.filter(function (x) { return x.level === "avoid"; }).length; out.push({ level: nAv ? "danger" : "info", ico: "⚖️", title: "영향성 체크: 확인할 조합 " + ck.length + "건" + (nAv ? " (함께 먹지 않기 " + nAv + "건)" : ""), text: "처방약·건강 상태와 영양제 조합을 확인하세요. 진료 때 의사·약사에게 물어볼 내용이 정리돼 있습니다.", link: "#/check", order: nAv ? 30 : 305 }); }
    out.sort(function (a, b) { var L = { danger: 0, warn: 1, info: 2 }; return L[a.level] - L[b.level] || (a.order || 0) - (b.order || 0); });
    return out;
  }

  // ---------------------------------------------------------------- 모달
  var modalOnClose = null;
  function openModal(html, onBind) {
    var m = $("#modal");
    m.innerHTML = "<div class='modal' role='dialog' aria-modal='true'>" + html + "</div>";
    m.hidden = false;
    m.onclick = function (e) { if (e.target === m) closeModal(); };
    if (onBind) onBind($(".modal", m));
    var f = $(".modal input, .modal select, .modal textarea", m); if (f && isWide()) f.focus();
  }
  function closeModal() { $("#modal").hidden = true; $("#modal").innerHTML = ""; if (modalOnClose) { var f = modalOnClose; modalOnClose = null; f(); } }
  function confirmBox(title, text, okLabel, onOk, danger) {
    openModal("<h2>" + esc(title) + "</h2><p class='soft'>" + esc(text) + "</p><div class='row-end'><button class='btn' data-m='no'>취소</button><button class='btn " + (danger ? "btn-danger" : "btn-primary") + "' data-m='ok'>" + esc(okLabel) + "</button></div>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("[data-m=ok]").onclick = function () { closeModal(); onOk(); };
    });
  }
  function segHtml(name, items, val) { return "<div class='seg' data-seg='" + name + "'>" + items.map(function (x) { return "<button type='button' data-v='" + x[0] + "' class='" + (String(x[0]) === String(val) ? "on" : "") + "'>" + esc(x[1]) + "</button>"; }).join("") + "</div><input type='hidden' name='" + name + "' value='" + esc(val == null ? "" : val) + "'>"; }
  function bindSegs(root) {
    $all("[data-seg]", root).forEach(function (seg) {
      var input = root.querySelector("input[name='" + seg.getAttribute("data-seg") + "']");
      $all("button", seg).forEach(function (b) {
        b.onclick = function () { $all("button", seg).forEach(function (x) { x.classList.remove("on"); }); b.classList.add("on"); input.value = b.getAttribute("data-v"); input.dispatchEvent(new Event("change", { bubbles: true })); };
      });
    });
  }

  // ---------------------------------------------------------------- 동작
  function swapModal(sid) {
    var s = get("supplements", sid); if (!s) return;
    var pre = resolveRef(s.nextRef), preRef = pre ? pre.type + ":" + pre.obj.id : "";
    function opt(ref, name, why, tag, checked, extra) {
      return "<label class='opt'" + (extra || "") + "><input type='radio' name='pick' value='" + esc(ref) + "'" + (checked ? " checked" : "") + "><div><div><b>" + esc(name) + "</b> <span class='badge " + (tag === "추천 영양제" ? "warn" : (tag === "지정" ? "active" : "")) + "'>" + tag + "</span></div><div class='why'>" + esc(why) + "</div></div></label>";
    }
    var cands = rankCandidates(s), mine = rankMine(s);
    var h = "<h2>교체: " + esc(s.name) + "</h2><p class='soft'>같은 기능이 아니어도 됩니다. 추천 영양제 또는 내 영양제에서 다음 제품을 고르세요.</p>";
    if (pre) h += "<div class='section-title' style='margin-top:4px'>내가 지정한 다음 제품</div>" + opt(preRef, pre.obj.name, "등록·수정 화면에서 지정한 제품", "지정", true);
    h += "<div class='seg' id='swap-tabs' style='margin:12px 0 10px'><button type='button' class='on' data-pane='p1'>1. 추천 영양제에서</button><button type='button' data-pane='p2'>2. 내 영양제에서</button></div>";
    var t1 = !cands.length && mine.length;
    h = h.replace("<button type='button' class='on' data-pane='p1'>", "<button type='button'" + (t1 ? "" : " class='on'") + " data-pane='p1'>").replace("<button type='button' data-pane='p2'>", "<button type='button'" + (t1 ? " class='on'" : "") + " data-pane='p2'>");
    h += "<div data-p='p1'" + (t1 ? " hidden" : "") + ">" + (cands.length ? "<div class='hint' style='margin-bottom:6px'>같은 그룹을 먼저, 다른 그룹도 함께 보여줍니다.</div>" + cands.map(function (x, i) { return opt("cand:" + x.c.id, x.c.name, x.why, "추천 영양제", !pre && i === 0); }).join("") : "<div class='warnbox'>아직 추천 영양제가 없습니다. [더보기 → 추천 영양제]에 제품을 추가하면 여기에 나타납니다.</div>") + "</div>";
    h += "<div data-p='p2'" + (t1 ? "" : " hidden") + ">" + (mine.length ? "<div class='hint' style='margin-bottom:6px'>지금 먹지 않는 내 영양제(대기·중단)입니다. 같은 그룹을 먼저, 다른 그룹도 함께 보여줍니다.</div>" + mine.map(function (x, i) { return opt("sup:" + x.o.id, x.o.name, x.why, "내 영양제", !pre && !cands.length && i === 0); }).join("") : "<div class='warnbox'>대기·중단 중인 내 영양제가 없습니다.</div>") + "</div>";
    var any = pre || cands.length || mine.length;
    h += "<form id='swap-form' class='form' style='margin-top:12px'>" +
      "<div class='field'><label>새 제품 복용 시작일</label><input class='input' type='date' name='start' value='" + today() + "' required></div>" +
      "<div class='field'><label>새 제품 교체 주기</label>" + segHtml("period", PERIODS.map(function (p) { return [p, p + "개월"]; }), s.periodMonths || DEFAULT_PERIOD) + "</div>" +
      "<div class='field'><label>지금 제품은</label>" + segHtml("prev", [["waiting", "대기로 (다시 먹을 수 있음)"], ["stopped", "중단"]], "waiting") + "</div>" +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'" + (any ? "" : " disabled") + ">교체</button></div></form>";
    openModal(h, function (box) {
      bindSegs(box);
      $all("#swap-tabs button", box).forEach(function (b) {
        b.onclick = function () {
          $all("#swap-tabs button", box).forEach(function (x) { x.classList.toggle("on", x === b); });
          $all("[data-p]", box).forEach(function (p) { p.hidden = p.getAttribute("data-p") !== b.getAttribute("data-pane"); });
        };
      });
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("#swap-form").onsubmit = function (e) {
        e.preventDefault();
        var f = e.target, pick = box.querySelector("input[name=pick]:checked");
        if (!pick) { toast("다음 제품을 하나 고르세요."); return; }
        doSwap(s.id, pick.value, f.start.value || today(), +f.period.value, f.prev.value);
        closeModal();
      };
    });
  }
  function supFromCand(c) {
    var s = { id: uid("s"), name: c.name, maker: c.maker || "", ingredients: c.ingredients || "", effect: c.effect || "", doseTimes: 1, doseUnits: 1, timing: "", countPerBottle: null, price: null, store: "", groupLocked: true, groupId: candGroup(c), status: "waiting", startDate: "", periodMonths: DEFAULT_PERIOD, postponeMonths: 0, nextRef: "", note: (c.link ? "추천 출처: " + (c.channel || "") + " " + c.link : "") };
    var d = dictLookup(s.name, s.maker)[0]; if (d) ["ingredients", "effect", "doseTimes", "doseUnits", "timing", "countPerBottle"].forEach(function (k) { if (!s[k] && d[k]) s[k] = d[k]; });
    upsert("supplements", s);
    c.status = "moved"; c.movedTo = s.id; upsert("candidates", c);
    var g = get("groups", s.groupId); if (g && g.order.indexOf(s.id) < 0) { g.order.push(s.id); upsert("groups", g); }
    return s;
  }
  function doSwap(sid, ref, start, period, prev) {
    var cur = get("supplements", sid), r = resolveRef(ref) || (function () { var p = ref.split(":"); return { type: p[0], obj: get(p[0] === "cand" ? "candidates" : "supplements", p[1]) }; })();
    if (!cur || !r || !r.obj) return;
    var nx = r.type === "cand" ? supFromCand(r.obj) : r.obj;
    cur.status = prev || "waiting"; cur.postponeMonths = 0; cur.nextRef = ""; upsert("supplements", cur);
    logRotation("end", cur.id, start);
    nx.status = "active"; nx.startDate = start; nx.periodMonths = period || cur.periodMonths || DEFAULT_PERIOD; nx.postponeMonths = 0; nx.stockOverride = null;
    if (!nx.groupId) nx.groupId = cur.groupId;
    upsert("supplements", nx);
    logRotation("start", nx.id, start);
    saveData();
    toast("교체했습니다: " + nx.name + (r.type === "cand" ? " — 단가·구매처는 [재구매]로 입력하세요" : ""));
    render();
  }
  function doPostpone(sid) {
    var s = get("supplements", sid); if (!s) return;
    s.postponeMonths = (s.postponeMonths || 0) + 1; upsert("supplements", s);
    upsert("rotations", { id: uid("r"), type: "postpone", supplementId: s.id, date: today() });
    saveData(); toast("교체 예정일을 " + fmtDate(swapDue(s)) + "로 미뤘습니다."); render();
  }
  function rebuyModal(sid) { purchaseModal(sid, null); }
  function purchaseModal(sid, pid) {
    var s = get("supplements", sid); if (!s) return;
    var p = pid ? get("purchases", pid) : null, lp = lastPurchase(sid), src = p || lp || {};
    openModal("<h2>" + (p ? "구매 기록 수정" : "구매 기록 추가") + ": " + esc(s.name) + "</h2><form class='form' id='rb'>" +
      "<div class='two'><div class='field'><label>구매일 <span class='req'>*</span></label><input class='input' type='date' name='date' value='" + esc(p ? p.date : today()) + "' max='" + today() + "' required><div class='hint'>실제로 산 날을 고르세요.</div></div>" +
      "<div class='field'><label>구매처</label>" + storeField(src.store || s.store || "", false) + "</div>" +
      "<div class='field'><label>단가(원, 1통) <span class='req'>*</span></label><input class='input' type='number' min='0' name='price' required value='" + esc(src.price != null && src.price !== "" ? src.price : (s.price || "")) + "'></div>" +
      "<div class='field'><label>수량(통)</label><input class='input' type='number' min='1' name='qty' value='" + esc(p ? (p.qty || 1) : 1) + "'></div></div>" + storeList() +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>저장</button></div></form>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("#rb").onsubmit = function (e) {
        e.preventDefault(); var f = e.target;
        var o = p || { id: uid("p"), supplementId: sid };
        o.date = f.date.value; o.store = f.store.value.trim(); o.price = +f.price.value || 0; o.qty = +f.qty.value || 1;
        upsert("purchases", o);
        var last = lastPurchase(sid);
        if (last && last.id === o.id) { s.price = o.price; s.store = o.store; upsert("supplements", s); }
        saveData(); closeModal(); toast(p ? "구매 기록을 고쳤습니다." : "구매 기록을 저장했습니다."); render();
      };
    });
  }
  function setSupStatus(sid, st) {
    var s = get("supplements", sid); if (!s) return;
    if (st === "active") {
      openModal("<h2>복용 시작: " + esc(s.name) + "</h2><form class='form' id='st'>" +
        "<div class='field'><label>복용 시작일</label><input class='input' type='date' name='start' value='" + today() + "' required></div>" +
        "<div class='field'><label>교체 주기</label>" + segHtml("period", PERIODS.map(function (p) { return [p, p + "개월"]; }), s.periodMonths || DEFAULT_PERIOD) + "</div>" +
        "<div class='field'><label>남은 개수 (선택)</label><input class='input' type='number' min='0' name='left' placeholder='예전에 먹다 남은 양이 있으면 입력'><div class='hint'>비워두면 1통 수량 × 구매 통수로 계산합니다.</div></div>" +
        "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>시작</button></div></form>", function (box) {
        bindSegs(box); box.querySelector("[data-m=no]").onclick = closeModal;
        box.querySelector("#st").onsubmit = function (e) {
          e.preventDefault(); var f = e.target;
          s.status = "active"; s.startDate = f.start.value; s.periodMonths = +f.period.value; s.postponeMonths = 0; s.stockOverride = f.left.value === "" ? null : +f.left.value;
          upsert("supplements", s); logRotation("start", s.id, s.startDate); saveData(); closeModal(); render();
        };
      });
      return;
    }
    if (s.status === "active") logRotation("end", s.id, today());
    s.status = st; upsert("supplements", s); saveData(); render();
  }
  function deleteSup(sid) {
    var s = get("supplements", sid); if (!s) return;
    confirmBox("삭제할까요?", "'" + s.name + "'와 구매 기록을 지웁니다. 되돌릴 수 없습니다.", "삭제", function () {
      purchasesOf(sid).forEach(function (p) { remove("purchases", p.id); });
      var g = get("groups", s.groupId); if (g) { g.order = g.order.filter(function (x) { return x !== sid; }); upsert("groups", g); }
      remove("supplements", sid); saveData(); toast("삭제했습니다."); location.hash = "#/sups";
    }, true);
  }
  function moveToGroup(sid, gid) {
    var s = get("supplements", sid); if (!s) return;
    var old = get("groups", s.groupId); if (old) { old.order = old.order.filter(function (x) { return x !== sid; }); upsert("groups", old); }
    s.groupId = gid || null; s.groupLocked = true;
    if (gid) { var g = get("groups", gid); if (g.order.indexOf(sid) < 0) { g.order.push(sid); upsert("groups", g); } }
    upsert("supplements", s); saveData(); toast("'" + groupName(gid) + "'로 옮겼습니다 (고정)."); render();
  }
  function reorder(gid, sid, dir) {
    var g = get("groups", gid), ids = members(gid).map(function (s) { return s.id; }), i = ids.indexOf(sid), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return; ids[i] = ids[j]; ids[j] = sid; g.order = ids; upsert("groups", g); saveData(); render();
  }

  // ---------------------------------------------------------------- 제품 사전 (자동 채우기)
  function dictLookup(name, maker) {
    var n = norm(name), mk = norm(maker);
    if (!n && !mk) return [];
    var pool = [];
    (window.HC_DICT || []).forEach(function (d) { pool.push({ src: "제품 사전", d: d }); });
    data.supplements.forEach(function (s) { pool.push({ src: "내 영양제", d: s }); });
    data.candidates.forEach(function (c) { if (c.ingredients || c.effect) pool.push({ src: "추천 영양제", d: c }); });
    var seen = {};
    return pool.map(function (p) {
      var pn = norm(p.d.name), pm = norm(p.d.maker || p.d.brand);
      var sc = 0;
      if (n && pn === n) sc += 10; else if (n && (pn.indexOf(n) >= 0 || n.indexOf(pn) >= 0)) sc += 6;
      else if (n) { var words = String(name).split(/\s+/).map(norm).filter(function (w) { return w.length >= 2; }); var hit = words.filter(function (w) { return pn.indexOf(w) >= 0; }).length; if (words.length && hit) sc += 4 * hit / words.length; }
      if (mk && pm && (pm.indexOf(mk) >= 0 || mk.indexOf(pm) >= 0)) sc += 3;
      return { score: sc, src: p.src, d: p.d };
    }).filter(function (x) { if (x.score < 4) return false; var k = norm(x.d.name); if (seen[k]) return false; seen[k] = 1; return true; })
      .sort(function (a, b) { return b.score - a.score; }).slice(0, 5).map(function (x) { var o = JSON.parse(JSON.stringify(x.d)); o._src = x.src; o.maker = o.maker || o.brand || ""; return o; });
  }

  // ---------------------------------------------------------------- 내보내기
  function setExcelStyles(zip) {
    // 맑은 고딕 10pt + 줄바꿈. 스타일 3개: 기본(idx) · 숫자 천 단위 쉼표(idx+1) · 굵게(제목 줄, idx+2)
    return zip.file("xl/styles.xml").async("string").then(function (xml) {
      var F = "<sz val=\"10\"/><name val=\"맑은 고딕\"/><family val=\"3\"/><charset val=\"129\"/>";
      xml = xml.replace(/<font>[\s\S]*?<\/font>|<font\/>/, "<font>" + F + "</font>");
      var fm = /<fonts count="(\d+)"[^>]*>/.exec(xml), bold = fm ? +fm[1] : 1;
      xml = xml.replace(/<fonts count="(\d+)"([^>]*)>([\s\S]*?)<\/fonts>/, function (_, c, at, inner) { return "<fonts count=\"" + (+c + 1) + "\"" + at + ">" + inner + "<font><b/>" + F + "</font></fonts>"; });
      var m = /<cellXfs count="(\d+)">/.exec(xml); var idx = m ? +m[1] : 0;
      var AL = "<alignment vertical=\"top\" wrapText=\"1\"/>";
      xml = xml.replace(/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/, function (_, c, inner) {
        return "<cellXfs count=\"" + (+c + 4) + "\">" + inner +
          "<xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyAlignment=\"1\">" + AL + "</xf>" +
          "<xf numFmtId=\"3\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\" applyAlignment=\"1\">" + AL + "</xf>" +
          "<xf numFmtId=\"3\" fontId=\"" + bold + "\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyFont=\"1\" applyNumberFormat=\"1\" applyAlignment=\"1\">" + AL + "</xf>" +
          "<xf numFmtId=\"0\" fontId=\"" + bold + "\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyFont=\"1\"/></cellXfs>";
      });
      zip.file("xl/styles.xml", xml);
      return idx;
    });
  }
  // 글자 폭(엑셀 열 너비 단위, 숫자 0 = 1): 한글 1.75, 영문·숫자 0.95, 기호 0.6, 띄어쓰기 0.5
  function textWidth(t) { var w = 0; for (var i = 0; i < t.length; i++) { var c = t.charCodeAt(i); w += c >= 0x1100 ? 1.75 : c === 32 ? 0.5 : /[A-Za-z0-9]/.test(t[i]) ? 0.95 : 0.6; } return w; }
  // 셀이 줄바꿈되어 차지하는 줄 수 (엑셀처럼 띄어쓰기 단위로 넘김)
  function cellLines(v, wch) {
    if (v == null || v === "") return 1;
    var avail = Math.max(4, wch - 0.8);
    return String(v).split("\n").reduce(function (a, line) {
      var n = 1, cur = 0;
      line.split(" ").forEach(function (word, k) {
        var w = textWidth(word), sp = k ? 0.5 : 0;
        if (cur && cur + sp + w > avail) { n++; cur = 0; sp = 0; }
        while (w > avail) { n++; w -= avail; }
        cur += sp + w;
      });
      return a + n;
    }, 0);
  }
  function excelBlob(sheets) {
    var XLSX = window.XLSX, wb = XLSX.utils.book_new();
    sheets.forEach(function (sh) {
      var rows = sh[1].map(function (r) { return r.map(function (v) { return typeof v === "string" ? trimLines(v) : v; }); });
      var ws = XLSX.utils.aoa_to_sheet(rows);
      ws["!cols"] = sh[2].map(function (w) { return { wch: w }; });
      // 행 높이를 내용에 맞게: 맑은 고딕 10pt 한 줄 15pt, 위아래 여백 1.5pt
      var tRows = sh[4] || [];
      ws["!rows"] = rows.map(function (r, ri) { var n = 1; if (tRows.indexOf(ri) < 0) r.forEach(function (v, i) { n = Math.max(n, cellLines(v, sh[2][i] || 10)); }); return { hpt: Math.round((n * 15 + 1.5) * 4) / 4 }; });
      ws["!margins"] = { left: 0.59, right: 0.59, top: 0.59, bottom: 0.59, header: 0.3, footer: 0.3 };
      XLSX.utils.book_append_sheet(wb, ws, sh[0]);
    });
    var buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    if (!window.JSZip) return Promise.resolve(new Blob([buf]));
    return window.JSZip.loadAsync(buf).then(function (zip) {
      return setExcelStyles(zip).then(function (idx) {
        var names = Object.keys(zip.files).filter(function (n) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(n); });
        return Promise.all(names.map(function (n) {
          var shIdx = +/sheet(\d+)\.xml$/.exec(n)[1] - 1, boldRows = (sheets[shIdx] && sheets[shIdx][3]) || [0], tRows = (sheets[shIdx] && sheets[shIdx][4]) || [];
          return zip.file(n).async("string").then(function (x) {
            x = x.replace(/<row r="(\d+)"([^>]*)>([\s\S]*?)<\/row>/g, function (_, rn, at, inner) {
              var b = boldRows.indexOf(+rn - 1) >= 0, tt = tRows.indexOf(+rn - 1) >= 0;
              inner = inner.replace(/<c r="([^"]+)"([^>]*?)(\/?)>/g, function (__, ref, rest, sl) {
                rest = rest.replace(/\s*s="\d+"/, "");
                var num = !/\st="(s|str|inlineStr|b|e)"/.test(rest);
                return "<c r=\"" + ref + "\" s=\"" + (tt ? idx + 3 : b ? idx + 2 : num ? idx + 1 : idx) + "\"" + rest + sl + ">";
              });
              return "<row r=\"" + rn + "\"" + at + ">" + inner + "</row>";
            });
            zip.file(n, x);
          });
        }));
      }).then(function () { return zip.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }); });
    });
  }
  function workbookSheets() {
    // 모든 목록은 최신순(날짜가 없는 항목은 맨 아래)
    function desc(f) { return function (a, b) { var x = f(a) || "", y = f(b) || ""; return x === y ? 0 : (x < y ? 1 : -1); }; }
    var s1 = [["그룹", "품명", "제조사", "주성분·함량", "효능", "복용 방법", "상태", "복용 시작일", "교체 주기(개월)", "교체 예정일", "1통 수량", "남은 개수", "소진 예정일", "단가", "구매처", "총 구매비용", "메모"]];
    data.supplements.slice().sort(desc(function (s) { return s.startDate; })).forEach(function (s) {
      var g = { name: s.groupId ? groupName(s.groupId) : "미분류" };
      (function () {
        var st = stock(s);
        s1.push([g.name, s.name, s.maker || "", s.ingredients || "", s.effect || "", doseText(s), statusLabel(s.status), s.startDate || "", s.periodMonths || "", swapDue(s) || "", s.countPerBottle || "", st ? st.left : "", st ? st.runOut : "", s.price || "", s.store || "", totalCost(s.id), [s.status === "food" && s.altFood ? "식품 대체: " + s.altFood : "", s.note || ""].filter(Boolean).join("\n")]);
      })();
    });
    var s2 = [["구매일", "품명", "구매처", "단가", "수량(통)", "금액"]];
    data.purchases.slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; }).forEach(function (p) { var s = get("supplements", p.supplementId); s2.push([p.date, s ? s.name : "(삭제됨)", p.store || "", +p.price || 0, +p.qty || 1, (+p.price || 0) * (+p.qty || 1)]); });
    // 통계: 앱의 월별 리포트 · 누적 비용 · 증상 요약을 한 시트에
    var st = [], bold = [], titles = [0];
    function title(t) { if (st.length) st.push([]); titles.push(st.length); st.push([t]); }
    function head(r) { bold.push(st.length); st.push(r); }
    st.push(["건강 관리 통계 (" + today() + " 기준)"]);
    title("■ 연도별 비용 (누적 비용 화면)"); head(["연도", "영양제", "진료비", "약값", "합계", "누계"]);
    var yrs = costYears(), cum = 0, yrows = [];
    yrs.forEach(function (y) { var a = supByYear(y), f = 0, dr = 0; data.visits.forEach(function (v) { if ((v.date || "").slice(0, 4) === y) { f += clinicFee(v); dr += drugFee(v); } }); cum += a + f + dr; yrows.push([y + "년", a, f, dr, a + f + dr, cum]); });
    yrows.reverse().forEach(function (r) { st.push(r); });
    title("■ 월별 요약 (최근 12개월, 월별 리포트)"); head(["월", "복용 영양제 수", "영양제", "진료비", "약값", "합계", "진료 건수", "건강 기록 수", "많았던 증상"]);
    for (var i = 0; i < 12; i++) {
      var m = monthAdd(ym(today()), -i), f2 = 0, d2 = 0, nv = 0;
      data.visits.forEach(function (v) { if (ym(v.date) === m) { f2 += clinicFee(v); d2 += drugFee(v); nv++; } });
      var sd = symptomData(m + "-01", addDays(monthAdd(m, 1) + "-01", -1));
      st.push([m, activeInMonth(m).length, costByMonth(m), f2, d2, costByMonth(m) + f2 + d2, nv, sd.logs.length, sd.found.slice(0, 4).map(function (x) { return x.name + " " + x.days.length + "일"; }).join(", ")]);
    }
    var from30 = addDays(today(), -29), sy = symptomData(from30, today());
    title("■ 최근 30일 몸 상태 (" + from30 + " ~ " + today() + ", 건강 기록 " + sy.logs.length + "건)"); head(["증상", "기록 일수", "기간", "상태"]);
    sy.found.forEach(function (x) { st.push([x.name, x.days.length, x.days[0] + (x.days.length > 1 ? " ~ " + x.days[x.days.length - 1] : ""), x.tag]); });
    if (sy.other) st.push(["기타 메모", sy.other, "", ""]);
    if (!sy.logs.length) st.push(["이 기간 건강 기록이 없습니다."]);
    title("■ 제조사별 영양제 비용 (전체 기간)"); head(["제조사", "구매 횟수", "금액"]);
    var byMk = {}; data.purchases.forEach(function (p) { var sp = get("supplements", p.supplementId), k = (sp && sp.maker) || "기타"; byMk[k] = byMk[k] || [0, 0]; byMk[k][0]++; byMk[k][1] += (+p.price || 0) * (+p.qty || 1); });
    Object.keys(byMk).sort(function (a, b) { return byMk[b][1] - byMk[a][1]; }).forEach(function (k) { st.push([k, byMk[k][0], byMk[k][1]]); });
    var s4 = [["병원", "진료과", "다음 진료일", "약품명", "성분·함량", "효능", "복용 방법", "주의사항", "처방일", "처방 일수", "약 종료일", "상태"]];
    data.medications.slice().sort(desc(function (m) { return m.prescribedDate; })).forEach(function (m) { var h = get("hospitals", m.hospitalId) || {}; s4.push([h.name || "", h.dept || "", h.nextVisit || "", m.name, m.ingredient || "", m.effect || "", doseText(m), m.caution || "", m.prescribedDate || "", m.prescribedDays || "", medRunOut(m) || "", m.status === "active" ? "복용중" : "중단"]); });
    var s5 = [["날짜", "내용"]];
    data.healthLogs.slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; }).forEach(function (l) { s5.push([l.date, logText(l)]); });
    var s6 = [["출처", "품명", "제조사", "주성분", "효능", "그룹", "상태", "채널", "링크"]];
    data.candidates.slice().sort(desc(function (c) { return c.createdAt; })).forEach(function (c) { s6.push([srcLabel(c.source), c.name, c.maker || "", c.ingredients || "", c.effect || "", groupName(candGroup(c)), { candidate: "후보", hold: "보류", moved: "복용으로 옮김" }[c.status] || "", c.channel || "", c.link || ""]); });
    var s7 = [["구입처", "구매 횟수", "금액"]], bySt = {};
    data.purchases.forEach(function (p) { var k = storeOf(p); bySt[k] = bySt[k] || [0, 0]; bySt[k][0]++; bySt[k][1] += (+p.price || 0) * (+p.qty || 1); });
    title("■ 구입처별 영양제 비용 (전체 기간)"); head(s7[0]);
    Object.keys(bySt).sort(function (a, b) { return bySt[b][1] - bySt[a][1]; }).forEach(function (k) { st.push([k, bySt[k][0], bySt[k][1]]); });
    var s8 = [["약 이름", "효능", "성분·함량", "복용 방법", "주의사항", "구매일", "구매처", "금액", "유효기간", "상태", "메모"]];
    data.otcMeds.slice().sort(desc(function (o) { return o.buyDate; })).forEach(function (o) { s8.push([o.name, o.effect || "", o.ingredient || "", o.dose || "", o.caution || "", o.buyDate || "", o.store || "", o.price == null ? "" : +o.price, o.expiry || "", (o.status || "have") === "have" ? "가지고 있음" : "다 먹음", o.note || ""]); });
    function stepsNum(t) { return kbSteps(t).map(function (x, i) { return (i + 1) + ") " + x; }).join("\n"); }
    var s9 = [["용도", "음식 이름", "재료", "조리 방법", "메모", "사진"]];
    data.meals.slice().sort(desc(function (x) { return x.createdAt; })).forEach(function (x) { s9.push([x.when || "", x.name || "", x.ingredients || "", stepsNum(x.steps), x.note || "", (x.images || []).length ? (x.images.length + "장 (앱에서 보기)") : ""]); });
    var s10 = [["제목", "동작", "메모", "사진"]];
    data.exercises.slice().sort(desc(function (x) { return x.createdAt; })).forEach(function (x) { s10.push([kbTitle("exercises", x), stepsNum(x.steps), x.note || "", (x.images || []).length ? (x.images.length + "장 (앱에서 보기)") : ""]); });
    var s12 = [["날짜", "아침", "점심", "저녁", "간식", "열량(kcal)", "탄수화물(g)", "단백질(g)", "지방(g)", "나트륨(mg)", "칼슘(mg)", "비타민C(mg)", "오메가3 EPA·DHA(g)"]], mdays = {};
    data.mealLogs.forEach(function (x) { if (x.text) mdays[x.date] = 1; });
    Object.keys(mdays).sort().reverse().forEach(function (d) { var its = []; SLOTS.forEach(function (sl) { its = its.concat(parseFoods(mealText(d, sl[0])).items); }); var S = sumFoods(its, 1); s12.push([d].concat(SLOTS.map(function (sl) { return mealText(d, sl[0]); })).concat([Math.round(S.tot.kcal), Math.round(S.tot.carb), Math.round(S.tot.pro), Math.round(S.tot.fat), Math.round(S.tot.na), Math.round(S.tot.ca), Math.round(S.tot.vc), Math.round(S.tot.o3 * 10) / 10])); });
    var s11 = [["병원명", "진료과", "진료일", "진료비", "약값", "증상", "처방전", "다음 진료", "메모"]];
    data.visits.slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; }).forEach(function (v) { s11.push([hospitalName(v.hospitalId), v.dept || "", v.date, clinicFee(v) || "", drugFee(v) || "", v.symptom || "", visitMedsText(v), v.nextVisit || "", v.note || ""]); });
    return [["통계", st, [16, 14, 12, 12, 12, 12, 10, 12, 30], bold, titles], ["영양제", s1, [14, 26, 12, 28, 20, 20, 8, 12, 9, 12, 8, 8, 12, 9, 12, 11, 30]], ["구매 이력", s2, [12, 28, 14, 10, 8, 10]], ["처방약", s4, [14, 10, 12, 24, 22, 24, 18, 40, 12, 9, 12, 8]], ["건강 기록", s5, [12, 80]], ["병원진료", s11, [16, 10, 11, 10, 10, 36, 36, 11, 20]], ["상비약", s8, [22, 18, 18, 24, 22, 11, 12, 9, 11, 10, 20]], ["먹은 음식", s12, [11, 24, 24, 24, 20, 10, 10, 10, 9, 10, 9, 10, 12]], ["운동 기록", exSheet(), [11, 8, 26, 8, 8, 56, 40]], ["식단", s9, [12, 18, 30, 50, 20, 14]], ["운동", s10, [24, 56, 20, 14]], ["추천 영양제", s6, [10, 30, 12, 24, 20, 14, 10, 16, 36]]];
  }
  function saveBlob(blob, filename, mime, ext) {
    if (window.showSaveFilePicker && isWide()) {
      var t = { description: filename, accept: {} }; t.accept[mime] = [ext];
      return window.showSaveFilePicker({ suggestedName: filename, id: "hc-save", types: [t] })
        .then(function (h) { return h.createWritable(); }).then(function (w) { return w.write(blob).then(function () { return w.close(); }); })
        .then(function () { return true; }).catch(function (e) { return e && e.name === "AbortError" ? false : downloadBlob(blob, filename); });
    }
    return Promise.resolve(downloadBlob(blob, filename));
  }
  function downloadBlob(blob, filename) { var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500); return true; }
  var XMIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  function exportExcel(monthly) {
    if (!window.XLSX) { toast("엑셀 라이브러리를 불러오지 못했습니다."); return; }
    var name = (monthly ? "건강관리_백업_" + ym(today()) : "건강관리_" + today()) + ".xlsx";
    excelBlob(workbookSheets()).then(function (b) { return saveBlob(b, name, XMIME, ".xlsx"); }).then(function (ok) {
      if (!ok) return; if (monthly) { device.lastExcelMonth = ym(today()); saveDevice(); } toast("엑셀로 저장했습니다: " + name); render();
    }).catch(function () { toast("엑셀 저장에 실패했습니다."); });
  }
  function icsEsc(s) { return String(s || "").replace(/[\\;,]/g, function (c) { return "\\" + c; }); }
  function exportIcs() {
    var L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//health-care//KO", "CALSCALE:GREGORIAN", "METHOD:PUBLISH"], n = 0, stamp = nowIso().replace(/[-:]/g, "").replace(/\.\d+/, "");
    function ev(uidv, date, summary, alarms) {
      L.push("BEGIN:VEVENT", "UID:" + uidv + "@health-care", "DTSTAMP:" + stamp, "DTSTART;VALUE=DATE:" + date.replace(/-/g, ""), "DTEND;VALUE=DATE:" + addDays(date, 1).replace(/-/g, ""), "SUMMARY:" + icsEsc(summary));
      alarms.forEach(function (a) { L.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsEsc(summary), "TRIGGER:" + a, "END:VALARM"); });
      L.push("END:VEVENT"); n++;
    }
    // 개인정보 보호: 일정에는 약·영양제 이름을 쓰지 않는다
    data.supplements.forEach(function (s) { var d = swapDue(s); if (d) ev("swap-" + s.id, d, "영양제 교체 (" + groupName(s.groupId) + ")", ["-P14D", "-P7D", "PT9H"]); });
    data.hospitals.forEach(function (h) { if (h.nextVisit) ev("visit-" + h.id, h.nextVisit, "진료 예정 (" + h.name + ")", ["-P7D", "-P1D", "PT8H"]); });
    data.medications.forEach(function (m) { var r = medRunOut(m); if (r && m.status === "active") ev("med-" + m.id, r, "처방약 종료 (" + hospitalName(m.hospitalId) + ")", ["-P7D", "PT9H"]); });
    L.push("END:VCALENDAR");
    if (!n) { toast("캘린더에 넣을 일정이 없습니다."); return; }
    downloadBlob(new Blob([L.join("\r\n")], { type: "text/calendar" }), "건강관리_일정.ics");
    toast("캘린더 파일을 받았습니다(" + n + "건). 열어서 캘린더에 추가하세요.");
  }
  function exportJson() {
    downloadBlob(new Blob([JSON.stringify({ app: "health-care", version: APP_VERSION, exportedAt: nowIso(), data: data }, null, 1)], { type: "application/json" }), "건강관리_데이터_" + today() + ".json");
  }
  function importJson(file) {
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var o = JSON.parse(rd.result), d = o.data || o;
        if (!d.supplements) throw new Error("형식");
        confirmBox("데이터 파일 가져오기", "파일의 기록을 지금 기록과 합칩니다(같은 항목은 더 최근에 수정한 쪽이 남음).", "가져오기", function () {
          var merged = window.HCSync ? window.HCSync._merge(data, d) : d;
          window.HCApp.replaceData(merged); saveData(); toast("가져왔습니다."); render();
        });
      } catch (e) { toast("건강 관리 데이터 파일이 아닙니다."); }
    };
    rd.readAsText(file);
  }

  // ---------------------------------------------------------------- 유튜브 엑셀 → 추천 영양제
  var SUPP_WORDS = ["영양제", "비타민", "오메가", "유산균", "프로바이오", "마그네슘", "커큐민", "밀크씨슬", "루테인", "크레아틴", "베르베린", "아연", "철분", "칼슘", "코큐텐", "코엔자임", "글루타치온", "식이섬유", "보충제", "멜라토닌"];
  var COSMETIC = ["크림", "선크림", "화장품", "토너", "세럼", "앰플", "로션", "클렌", "마스크팩", "쿠션", "뷰티템"];
  function recToCand(r) {
    return { id: r.id && r.id.indexOf("rec-") === 0 ? r.id : "rec-" + norm(r.link || r.title).slice(-40), source: r.tab || "pharm", name: r.title, maker: "", ingredients: "", effect: (r.content || "").split("\n")[0].slice(0, 120), content: r.content || "", channel: r.channel || "", link: r.link || "", date: r.date || "", status: "candidate", createdAt: SEED_TS, updatedAt: SEED_TS };
  }
  function importYoutubeExcel(file) {
    toast("엑셀을 읽는 중…");
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var wb = window.XLSX.read(new Uint8Array(rd.result), { type: "array", cellDates: true }), added = 0, total = 0;
        wb.SheetNames.forEach(function (sn) {
          var rows = window.XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: "" });
          var hi = rows.findIndex(function (r) { return r.indexOf("제목") >= 0; }); if (hi < 0) return;
          var H = rows[hi].map(String);
          function col(ns) { return H.findIndex(function (h) { return ns.some(function (n) { return h.indexOf(n) >= 0; }); }); }
          var cT = col(["제목"]), cC = col(["채널"]), cD = col(["수신일"]), cL = col(["링크"]), cX = col(["핵심", "내용", "효과"]);
          var last = "";
          rows.slice(hi + 1).forEach(function (r) {
            var d = r[cD]; if (d instanceof Date) last = ymd(d); else if (d) last = String(d).slice(0, 10);
            var title = String(r[cT] || "").trim(); if (!title) return;
            var content = String(cX >= 0 ? r[cX] : "").trim(), text = title + " " + content;
            if (!SUPP_WORDS.some(function (w) { return text.indexOf(w) >= 0; })) return;
            if (COSMETIC.some(function (w) { return text.indexOf(w) >= 0; }) && !/영양제/.test(text)) return;
            if (sn.indexOf("건강") < 0 && !/다이소|올리브영|올영/.test(text)) return;
            var c = recToCand({ title: title, content: content, channel: String(r[cC] || ""), link: String(r[cL] || "").trim(), date: last, tab: /다이소/.test(text) ? "daiso" : (/올리브영|올영/.test(text) ? "oliveyoung" : "pharm") });
            total++;
            var cur = get("candidates", c.id);
            if (cur || isDeleted(c.id)) return; // 사용자가 고친 후보·지운 후보는 건드리지 않음
            c.createdAt = nowIso(); c.updatedAt = c.createdAt; data.candidates.push(c); added++;
          });
        });
        device.ytImportedAt = nowIso(); device.ytSource = file.name; saveDevice(); saveData();
        toast("추천 " + total + "건 중 새 항목 " + added + "건을 추가했습니다."); render();
      } catch (e) { console.warn(e); toast("엑셀을 읽지 못했습니다. 유튜브 정리 엑셀이 맞는지 확인하세요."); }
    };
    rd.readAsArrayBuffer(file);
  }

  // ---------------------------------------------------------------- 토스트
  var tTimer;
  function toast(msg) { var el = $("#toast"); el.innerHTML = "<span>" + esc(msg) + "</span>"; el.hidden = false; clearTimeout(tTimer); tTimer = setTimeout(function () { el.hidden = true; }, 3500); }

  // ---------------------------------------------------------------- 공통 화면 조각
  var NAV = [["home", "홈", "🏠"], ["sups", "영양제", "💊"], ["meds", "병원진료", "🏥"], ["check", "영향성 체크", "⚖️"], ["otc", "상비약", "🩹"], ["logs", "건강 기록", "📒"], ["meals", "식단", "🥗"], ["exercises", "운동", "🤸"], ["report", "월별 리포트", "📊"], ["cands", "추천 영양제", "⭐"], ["groups", "그룹 · 교체", "🔄"], ["settings", "설정", "⚙️"]];
  var MOBILE_NAV = [["home", "홈", "🏠"], ["sups", "영양제", "💊"], ["meds", "병원진료", "🏥"], ["logs", "기록", "📒"], ["more", "더보기", "☰"]];
  function renderNav(active) {
    var n = buildAlerts().filter(function (a) { return a.level !== "info"; }).length;
    var badge = function (k) { return k === "home" && n ? "<span class='nav-badge'>" + n + "</span>" : ""; };
    $("#sidebar-nav").innerHTML = NAV.map(function (x) { return "<a class='nav-item" + (active === x[0] ? " active" : "") + "' href='#/" + x[0] + "'><span>" + x[2] + "&nbsp; " + x[1] + "</span>" + badge(x[0]) + "</a>"; }).join("");
    var more = ["otc", "meals", "exercises", "report", "cands", "groups", "settings", "more"].indexOf(active) >= 0;
    $("#mobile-bottomnav").innerHTML = MOBILE_NAV.map(function (x) { var on = x[0] === active || (x[0] === "more" && more); return "<a class='mnav" + (on ? " active" : "") + "' href='#/" + x[0] + "'><span class='mnav-ico'>" + x[2] + "</span><span>" + x[1] + "</span>" + badge(x[0]) + "</a>"; }).join("");
    var d = $("#brand-date"); if (d) d.textContent = new Date().toLocaleDateString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" });
    try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n); else navigator.clearAppBadge(); } } catch (e) {}
  }
  function alertHtml(a) {
    var acts = (a.actions || []).map(function (x) { return "<button class='btn btn-sm" + (x[0] === "swap" ? " btn-primary" : "") + "' data-act='" + x[0] + "' data-id='" + x[1] + "'>" + esc(x[2]) + "</button>"; }).join(" ");
    if (a.link) acts += " <a class='btn btn-sm' href='" + a.link + "'>보기</a>";
    var chips = a.chips ? "<div class='chips'>" + a.chips.map(function (x) { return "<button type='button' class='chip' data-act='" + x[0] + "' data-id='" + x[1] + "'>" + esc(x[2]) + "</button>"; }).join("") + "</div>" : "";
    return "<div class='alert " + a.level + "'><div class='ico'>" + a.ico + "</div><div class='body'><div class='title'>" + esc(a.title) + "</div><div class='soft'>" + esc(a.text) + "</div>" + chips + (acts ? "<div class='actions row'>" + acts + "</div>" : "") + "</div></div>";
  }
  var FAV_STORES = ["서초보감", "여에스더몰"];
  function knownStores() {
    var cnt = {};
    data.purchases.forEach(function (p) { var k = (p.store || "").trim(); if (k) cnt[k] = (cnt[k] || 0) + 1; });
    data.supplements.forEach(function (x) { var k = (x.store || "").trim(); if (k) cnt[k] = (cnt[k] || 0) + 0.5; });
    (data.otcMeds || []).forEach(function (x) { var k = (x.store || "").trim(); if (k) cnt[k] = (cnt[k] || 0) + 0.5; });
    var rest = Object.keys(cnt).filter(function (k) { return FAV_STORES.indexOf(k) < 0; }).sort(function (a, b) { return cnt[b] - cnt[a] || a.localeCompare(b, "ko"); });
    return FAV_STORES.concat(rest);
  }
  function storeList() { return "<datalist id='store-list'>" + knownStores().concat(["쿠팡", "네이버", "약국", "다이소", "올리브영"]).filter(function (x, i, a) { return a.indexOf(x) === i; }).map(function (x) { return "<option>" + esc(x) + "</option>"; }).join("") + "</datalist>"; }
  // 구매처 칸: 목록에서 선택, 목록에 없으면 '직접 입력'
  function storeField(val, required) {
    val = (val || "").trim();
    var list = knownStores(), inList = !val || list.indexOf(val) >= 0;
    return "<select class='input' name='storeSel'" + (required ? " required data-reqact='1'" : "") + "><option value=''>선택하세요</option>" + list.map(function (x) { return "<option" + (x === val ? " selected" : "") + ">" + esc(x) + "</option>"; }).join("") +
      "<option value='__new'" + (inList ? "" : " selected") + ">✏️ 직접 입력…</option></select>" +
      "<input class='input' name='store' value='" + esc(val) + "' placeholder='구매처 이름 입력' style='margin-top:6px" + (inList ? ";display:none" : "") + "'>";
  }
  function storeChips() { return "<div class='chips'>" + knownStores().slice(0, 6).map(function (x) { return "<button type='button' class='chip' data-fill-store='" + esc(x) + "'>" + esc(x) + "</button>"; }).join("") + "</div>"; }
  function header(title, right, sub) { return "<div class='view-header'><h1>" + title + "</h1><div class='row'>" + (right || "") + "</div></div>" + (sub ? "<p class='subtitle'>" + sub + "</p>" : "<div style='height:14px'></div>"); }
  function kindLabel(k) { var x = LOG_KINDS.find(function (y) { return y[0] === k; }); return x ? x[1] : "기타"; }
  function sevLabel(k) { var x = SEVERITY.find(function (y) { return y[0] === k; }); return x ? x[1] : ""; }
  function srcLabel(k) { var x = CAND_SOURCES.find(function (y) { return y[0] === k; }); return x ? x[1] : k; }

  // ---------------------------------------------------------------- S1 홈
  function homeVisitStat() {
    var up = data.hospitals.filter(function (x) { return x.nextVisit && x.nextVisit >= today(); }).sort(function (a, b) { return a.nextVisit < b.nextVisit ? -1 : 1; });
    var main = up.length ? esc(up[0].name) + " <span class='muted' style='font-size:15px'>" + fmtDate(up[0].nextVisit).slice(2) + " (" + dday(up[0].nextVisit) + ")</span>" : "예약 없음";
    var more = up.slice(1).map(function (x) { return "<div class='stat-sub'>" + esc(x.name) + " " + fmtDate(x.nextVisit).slice(2) + " (" + dday(x.nextVisit) + ")</div>"; }).join("");
    return "<a class='stat stat-link' href='#/meds" + (up.length ? "?h=" + up[0].id : "") + "'><div class='label'>병원 예약 <span class='go'>›</span></div><div class='value' style='font-size:17px'>" + main + "</div>" + more + "</a>";
  }
  // 건강 기록 메모에서 증상 찾기: [표시 이름, 찾을 말, 검색어]
  var SYMPTOMS = [["두통", /두통|머리가?\s?(아프|아팠|지끈)/, "두통"], ["어지러움", /어지러|어지럼|현기증/, "어지러"], ["소화불량", /소화|더부룩|체했|체한/, "소화"], ["속쓰림", /속쓰림|속이?\s?쓰/, "속"],
    ["복통", /복통|배가?\s?(아프|아팠)/, "배"], ["설사", /설사/, "설사"], ["변비", /변비/, "변비"], ["메스꺼움", /메스꺼|울렁|구역|구토/, "메스꺼"], ["기침", /기침/, "기침"],
    ["콧물 · 코막힘", /콧물|코막힘|코가?\s?막/, "코"], ["목 아픔", /인후통|목이?\s?(아프|아팠|따끔|칼칼)|편도/, "목"], ["발열", /발열|열이?\s?(나|났)|미열|고열/, "열"], ["감기 · 몸살", /감기|몸살/, "감기"],
    ["피로", /피로|피곤|무기력|기운이?\s?없/, "피곤"], ["불면", /불면|잠을?\s?(못|설)|잠이\s?안|자주\s?깼/, "잠"], ["허리 통증", /허리/, "허리"], ["무릎 통증", /무릎/, "무릎"],
    ["어깨 · 목 결림", /어깨|뒷목|목이?\s?결/, "어깨"], ["관절 · 근육통", /관절|근육통|쑤시|결리/, "관절"], ["가슴 답답", /가슴|흉통|답답/, "가슴"], ["두근거림", /두근|가슴이?\s?뛰/, "두근"],
    ["혈압", /혈압/, "혈압"], ["가려움 · 피부", /가려|두드러기|발진|피부/, "가려"], ["눈 불편", /눈이?\s?(아프|피로|침침|건조|뻑뻑)|안구/, "눈"], ["치통 · 잇몸", /치통|이가?\s?아|잇몸/, "잇몸"],
    ["저림", /저림|저리/, "저리"], ["부종", /부종|붓기|부었|부어/, "부"], ["비염 · 알레르기", /알레르기|비염|재채기/, "비염"]];
  // from~to(포함) 기간 요약: 증상별 횟수, 처음 날짜, 새로 시작/반복 여부
  function symptomData(from, to) {
    var logs = data.healthLogs.filter(function (l) { return l.date >= from && l.date <= to; });
    var before = addDays(from, -60), prev = data.healthLogs.filter(function (l) { return l.date >= before && l.date < from; });
    var found = [], matched = {};
    SYMPTOMS.forEach(function (sy) {
      var days = logs.filter(function (l) { if (sy[1].test(logText(l))) { matched[l.id] = 1; return true; } return false; }).map(function (l) { return l.date; });
      days = days.filter(function (d, i) { return days.indexOf(d) === i; }).sort();
      if (!days.length) return;
      var was = prev.some(function (l) { return sy[1].test(logText(l)); });
      var tag = days.length >= 2 ? (was ? "계속 반복" : "새로 시작 · 반복") : (was ? "다시 나타남" : "새로 시작");
      found.push({ name: sy[0], q: sy[2], days: days, tag: tag, lvl: days.length >= 3 || (days.length >= 2 && was) ? "hi" : (days.length >= 2 ? "mid" : "") });
    });
    found.sort(function (a, b) { return b.days.length - a.days.length || (a.days[0] < b.days[0] ? -1 : 1); });
    var other = logs.filter(function (l) { return !matched[l.id]; }).length;
    return { logs: logs, found: found, other: other };
  }
  function symptomSummary(from, to) {
    var D = symptomData(from, to), found = D.found, other = D.other, logs = D.logs;
    if (!logs.length) return { html: "<div class='empty' style='padding:10px'>이 기간 건강 기록이 없습니다.</div>", n: 0 };
    var h = "<div class='sym-list'>" + found.map(function (f) {
      return "<button type='button' class='sym " + f.lvl + "' data-act='log-search' data-id='" + esc(f.q) + "' title='건강 기록에서 찾기'><b>" + esc(f.name) + "</b><span>" + f.days.length + "일" + (f.days.length > 1 ? " (" + fmtDate(f.days[0]).slice(5) + "~" + fmtDate(f.days[f.days.length - 1]).slice(5) + ")" : " (" + fmtDate(f.days[0]).slice(5) + ")") + "</span><em>" + f.tag + "</em></button>";
    }).join("") + (other ? "<a class='sym other' href='#/logs'><b>기타 메모</b><span>" + other + "건</span></a>" : "") + "</div>";
    return { html: h, n: logs.length, found: found.length };
  }
  function viewHome() {
    var alerts = buildAlerts(), c = costSummary();
    var actS = data.supplements.filter(function (s) { return s.status === "active"; }), actM = data.medications.filter(function (m) { return m.status === "active"; });
    var h = header("오늘의 건강 관리", "<a class='btn btn-primary' href='#/sup-new'>+ 영양제 추가</a><a class='btn' href='#/log-new'>+ 건강 기록</a>", new Date().toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "long" }));
    if (location.protocol === "file:") h += "<div class='warnbox'><b>주소 확인:</b> index.html을 직접 열었습니다. 이렇게 열면 기록이 따로 저장됩니다. 노트북에서는 <b>run.bat</b> 또는 설치한 앱 아이콘으로 여세요.</div>";
    if (isWide() && device.lastExcelMonth !== ym(today()) && data.supplements.length) h += "<div class='alert warn'><div class='ico'>💾</div><div class='body'><div class='title'>이번 달(" + ym(today()) + ") 엑셀 백업을 저장하세요</div><div class='actions'><button class='btn btn-sm btn-primary' data-act='excel-monthly'>이번 달 엑셀 저장</button></div></div></div>";
    var nv = data.hospitals.filter(function (x) { return x.nextVisit && x.nextVisit >= today(); }).sort(function (a, b) { return a.nextVisit < b.nextVisit ? -1 : 1; })[0];
    function st(href, label, val, style) { return "<a class='stat stat-link' href='" + href + "'><div class='label'>" + label + " <span class='go'>›</span></div><div class='value'" + (style || "") + ">" + val + "</div></a>"; }
    var fm = feeByMonth(ym(today()));
    h += "<div class='grid-stats three-col'>" + st("#/sups?f=active", "복용중 영양제", actS.length + "개") +
      "<a class='stat stat-link' href='#/report?m=" + ym(today()) + "&go=cost'><div class='label'>이번 달 비용 <span class='go'>›</span></div><div class='value'>" + won(c.month + fm) + "</div><div class='stat-sub'>" + costSub(c.month, function (d) { return ym(d) === ym(today()); }) + "</div></a>" + homeVisitStat() + "</div>";
    var ss = symptomSummary(addDays(today(), -29), today());
    h += "<div class='section-title'>최근 30일 몸 상태 <a class='muted small-link' href='#/logs'>건강 기록 ›</a></div><div class='card sym-card'>" + ss.html + "</div>";
    h += "<div class='section-title'>알림 " + alerts.length + "건</div>" + (alerts.length ? "<div class='alert-grid'>" + alerts.map(alertHtml).join("") + "</div>" : "<div class='empty'>지금 확인할 알림이 없습니다.</div>");
    return h;
  }

  // ---------------------------------------------------------------- S2 영양제 목록
  var supFilter = "active";
  function supCard(s) {
    var due = swapDue(s), st = stock(s), lp = lastPurchase(s.id);
    var bar = st ? "<div class='stockbar " + (st.ratio <= 0 ? "out" : (st.ratio < 0.2 ? "low" : "")) + "'><span style='width:" + Math.round(Math.max(0, Math.min(1, st.ratio)) * 100) + "%'></span></div>" : "";
    return "<div class='item'><div class='spread'><a class='name' href='#/sup/" + s.id + "'>" + esc(s.name) + "</a><span class='badge " + s.status + "'>" + statusLabel(s.status) + "</span></div>" +
      "<div class='meta'><span>" + esc(groupName(s.groupId)) + "</span><span>" + esc(doseText(s)) + "</span>" +
      (st ? "<span>남은 " + st.left + "개 · 소진 " + fmtDate(st.runOut) + "</span>" : (s.status === "active" && !s.countPerBottle ? "<span>1통 수량 입력 필요</span>" : "")) +
      (due ? "<span>교체 " + fmtDate(due) + " (" + dday(due) + ")</span>" : "") +
      "<span>" + (lp ? "최근 구매 " + fmtDate(lp.date) + " · " + esc(lp.store || "") + " " + won(lp.price) + " · 총 " + won(totalCost(s.id)) : "구매 정보 없음") + "</span></div>" + bar +
      "<div class='actions-row'><a class='btn btn-sm' href='#/sup-edit/" + s.id + "'>수정</a><button class='btn btn-sm' data-act='rebuy' data-id='" + s.id + "'>재구매</button>" +
      (s.status === "active" && due ? "<button class='btn btn-sm' data-act='swap' data-id='" + s.id + "'>교체</button>" : "") +
      (s.status !== "active" ? "<button class='btn btn-sm' data-act='sup-status' data-st='active' data-id='" + s.id + "'>복용 시작</button>" : "") +
      "<button class='btn btn-sm btn-danger' data-act='sup-del' data-id='" + s.id + "'>삭제</button></div></div>";
  }
  // 제조사별 목록 (영양제가 많은 제조사 먼저). 복용중은 이름만, 대기·중단은 내용 한 줄 함께
  function supListHtml(items) {
    var by = {}; items.forEach(function (s) { var k = (s.maker || "").trim() || "제조사 미입력"; (by[k] = by[k] || []).push(s); });
    return Object.keys(by).sort(function (a, b) { return (a === "제조사 미입력") - (b === "제조사 미입력") || by[b].length - by[a].length || a.localeCompare(b, "ko"); }).map(function (k) {
      return "<div class='maker-group'><div class='maker-head'>" + esc(k) + " <span class='muted'>" + by[k].length + "개</span></div><div class='kb-list'>" + by[k].sort(function (a, b) { return a.name.localeCompare(b.name, "ko"); }).map(function (x) {
        var st = x.status === "active" ? stock(x) : null, warn = st && daysBetween(today(), st.runOut) <= 7;
        return listRow({ act: "sup-open", id: x.id, title: esc(shortName(x)), sub: x.status === "food" ? "🥗 " + esc(x.altFood || "식품으로 대체") : (x.status !== "active" ? esc(x.effect || groupName(x.groupId)) : ""), badge: warn ? "<span class='badge warn'>곧 소진</span>" : "" });
      }).join("") + "</div></div>";
    }).join("");
  }
  // 제조사로 묶었으니 이름 앞 제조사는 뺀다 (예: 서초보감 위점보 → 위점보)
  function shortName(x) {
    var n = x.name || "", mk = (x.maker || "").trim();
    if (mk && n.indexOf(mk) === 0 && n.length > mk.length + 1) return n.slice(mk.length).replace(/^[\s·\-]+/, "");
    return n;
  }
  function supOpen(id) {
    var s = get("supplements", id); if (!s) return;
    var due = swapDue(s), st = stock(s), lp = lastPurchase(s.id), n = purchasesOf(s.id).length;
    var body = dlRows([["상태", statusLabel(s.status)], ["제조사", esc(s.maker || "")], ["그룹", esc(groupName(s.groupId))], ["효능", esc(s.effect || "")], ["주성분", esc(s.ingredients || "")], ["복용 방법", esc(doseText(s))],
      ["복용 시작일", s.status === "active" && s.startDate ? fmtDate(s.startDate) : ""], ["교체 예정", due ? fmtDate(due) + " " + dday(due) : ""], ["잔량", st ? st.left + " / " + st.total + "개 · 소진 " + fmtDate(st.runOut) + " " + dday(st.runOut) : ""],
      ["구매", lp ? "최근 " + fmtDate(lp.date) + " · " + esc(storeOf(lp)) + " " + won(lp.price) + "<br>총 " + n + "회 · " + won(totalCost(s.id)) : "구매 기록 없음"], ["메모", s.note ? "<span style='white-space:pre-line'>" + esc(s.note) + "</span>" : ""],
      ["대신 먹는 음식", s.status === "food" ? "🥗 " + esc(s.altFood || "") + (s.altSince ? " <span class='muted'>(" + fmtDate(s.altSince) + "부터)</span>" : "") : ""], ["처방약과 함께", supCheckLines(s)], ["식품으로 대신하기", altHtml(s)]]) +
      "<div style='margin-top:8px'><a href='#/sup/" + s.id + "' data-m='page'>구매 기록 고치기 · 복용 이력 ›</a></div>";
    var extra = "<button type='button' class='btn' data-m='rebuy'>재구매</button>" + (s.status === "active" ? "<button type='button' class='btn' data-m='swap'>교체</button>" : "<button type='button' class='btn' data-m='start'>복용 시작</button>") + (s.status !== "food" ? "<button type='button' class='btn' data-m='food'>🥗 식품으로 대체</button>" : "");
    detailModal(esc(s.name), body, { edit: "#/sup-edit/" + s.id, extra: extra,
      onDel: function () { deleteSup(s.id); },
      bind: function (box) {
        box.querySelector("[data-m=page]").onclick = function () { closeModal(); };
        box.querySelector("[data-m=rebuy]").onclick = function () { closeModal(); rebuyModal(s.id); };
        var sw = box.querySelector("[data-m=swap]"); if (sw) sw.onclick = function () { closeModal(); swapModal(s.id); };
        var stt = box.querySelector("[data-m=start]"); if (stt) stt.onclick = function () { closeModal(); setSupStatus(s.id, "active"); };
        var fdb = box.querySelector("[data-m=food]"); if (fdb) fdb.onclick = function () { closeModal(); foodSwapModal(s.id); };
      } });
  }
  function viewSups() {
    var h = header("내 영양제", "<a class='btn btn-primary' href='#/sup-new'>+ 영양제 추가</a>", "영양제가 많은 제조사부터 보여줍니다. 이름을 누르면 자세한 내용이 보입니다.");
    h += "<div class='tabs'>" + [["active", "복용중"], ["waiting", "대기"], ["food", "식품 대체"], ["stopped", "중단"], ["all", "전체"]].map(function (f) {
      var n = data.supplements.filter(function (s) { return f[0] === "all" || s.status === f[0]; }).length;
      return "<button class='tab" + (supFilter === f[0] ? " active" : "") + "' data-act='sup-filter' data-id='" + f[0] + "'>" + f[1] + " " + n + "</button>";
    }).join("") + "</div>";
    var items = data.supplements.filter(function (s) { return supFilter === "all" || s.status === supFilter; });
    if (!items.length) return h + "<div class='empty'>해당하는 영양제가 없습니다.</div>";
    return h + supListHtml(items);
  }

  // ---------------------------------------------------------------- 총 구매 비용 (홈에서 연결)
  var costYear = "";
  function viewCosts() {
    var ys = costYears(); if (!costYear || ys.indexOf(costYear) < 0) costYear = today().slice(0, 4);
    var y = costYear, sp = supByYear(y), fe = feeByYear(y);
    var h = header(y + "년 누적 비용", "<a class='btn' href='#/report'>📊 월별 리포트</a>", "영양제 구매비, 진료비, 약값을 연도별로 모았습니다.");
    h += "<div class='period-bar'>" + periodSel("year", ys.map(function (x) { return [x, x + "년"]; }), y, "cost-year") + "</div>";
    var yd = 0; data.visits.forEach(function (v) { if ((v.date || "").slice(0, 4) === y) yd += drugFee(v); });
    h += "<div class='grid-stats'><div class='stat'><div class='label'>" + y + "년 누적 합계</div><div class='value'>" + won(sp + fe) + "</div></div><div class='stat'><div class='label'>영양제</div><div class='value'>" + won(sp) + "</div></div><div class='stat'><div class='label'>진료비</div><div class='value'>" + won(fe - yd) + "</div></div><div class='stat'><div class='label'>약값</div><div class='value'>" + won(yd) + "</div></div></div>";
    // 연도별 누적
    var run = 0;
    h += "<div class='section-title'>연도별 비용</div><div class='table-wrap'><table class='t'><tr><th>연도</th><th>영양제</th><th>진료비</th><th>약값</th><th>합계</th><th>누계</th></tr>" + ys.map(function (x) {
      var a = supByYear(x), b = feeByYear(x), dd = 0; data.visits.forEach(function (v) { if ((v.date || "").slice(0, 4) === x) dd += drugFee(v); }); run += a + b;
      return "<tr" + (x === y ? " style='background:var(--accent-tint)'" : "") + "><td><button type='button' class='linklike' data-act='cost-year' data-id='" + x + "'>" + x + "년</button></td><td>" + won(a) + "</td><td>" + won(b - dd) + "</td><td>" + won(dd) + "</td><td><b>" + won(a + b) + "</b></td><td>" + won(run) + "</td></tr>";
    }).join("") + "</table></div>";
    // 그해 영양제 품목별
    var list = data.purchases.filter(function (p) { return (p.date || "").slice(0, 4) === y; });
    var by = {}; list.forEach(function (p) { (by[p.supplementId] = by[p.supplementId] || []).push(p); });
    var ids = Object.keys(by).sort(function (a, b) { var x1 = get("supplements", a), y1 = get("supplements", b); return ((x1 && x1.name) || "~").localeCompare((y1 && y1.name) || "~", "ko"); });
    h += "<div class='section-title'>" + y + "년 영양제 구매 (품목별)</div>" + (ids.length ? "<div class='table-wrap'><table class='t'><tr><th>품명</th><th>구매일</th><th>구매처</th><th>단가 × 수량</th><th>금액</th></tr>" + ids.map(function (sid) {
      var spp = get("supplements", sid), rows = by[sid].sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      return rows.map(function (p, i) { return "<tr>" + (i === 0 ? "<td rowspan='" + (rows.length + (rows.length > 1 ? 1 : 0)) + "' class='store-cell'>" + (spp ? "<button type='button' class='linklike' data-act='sup-open' data-id='" + spp.id + "'>" + esc(spp.name) + "</button>" : "(삭제됨)") + "</td>" : "") + "<td class='nowrap'>" + fmtDate(p.date) + "</td><td>" + esc(storeOf(p)) + "</td><td class='nowrap'>" + won(+p.price || 0) + " × " + (p.qty || 1) + "</td><td class='nowrap'>" + won((+p.price || 0) * (+p.qty || 1)) + "</td></tr>"; }).join("") +
        (rows.length > 1 ? "<tr style='background:var(--surface-2)'><td colspan='3' style='text-align:right'>소계 (" + rows.length + "회)</td><td class='nowrap'><b>" + won(sumOf(rows)) + "</b></td></tr>" : "");
    }).join("") + "<tr><td colspan='4' style='text-align:right'><b>영양제 합계</b></td><td class='nowrap'><b>" + won(sp) + "</b></td></tr></table></div>" : "<div class='empty'>구매 기록이 없습니다.</div>");
    h += "<div class='section-title'>" + y + "년 진료비 · 약값</div>" + feeTable(data.visits.filter(function (v) { return (v.date || "").slice(0, 4) === y && feeOf(v); }));
    return h;
  }
  function feeTable(vs) {
    if (!vs.length) return "<div class='empty'>진료비·약값 기록이 없습니다. 진료 기록에 넣으면 여기에 모입니다.</div>";
    vs = vs.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var f = 0, d = 0;
    return "<div class='table-wrap'><table class='t click-rows'><tr><th>진료일</th><th>병원명</th><th>진료과</th><th>진료비</th><th>약값</th><th>합계</th></tr>" + vs.map(function (v) {
      f += clinicFee(v); d += drugFee(v);
      return "<tr data-act='visit-open' data-id='" + v.id + "'><td class='nowrap'>" + fmtDate(v.date) + "</td><td>" + esc(hospitalName(v.hospitalId)) + "</td><td>" + esc(v.dept || "-") + "</td><td class='nowrap'>" + won(clinicFee(v)) + "</td><td class='nowrap'>" + won(drugFee(v)) + "</td><td class='nowrap'>" + won(feeOf(v)) + "</td></tr>";
    }).join("") + "<tr><td colspan='3' style='text-align:right'><b>합계</b></td><td class='nowrap'><b>" + won(f) + "</b></td><td class='nowrap'><b>" + won(d) + "</b></td><td class='nowrap'><b>" + won(f + d) + "</b></td></tr></table></div>";
  }
  // ◀ [목록] ▶ 선택 (연·월 공통)
  function periodSel(kind, opts, val, act) {
    var i = opts.map(function (o) { return o[0]; }).indexOf(val);
    var prev = i > 0 ? opts[i - 1][0] : "", next = i >= 0 && i < opts.length - 1 ? opts[i + 1][0] : "";
    return "<div class='psel'><button type='button' class='btn btn-sm' data-act='" + act + "' data-id='" + prev + "'" + (prev ? "" : " disabled") + " title='이전'>◀</button>" +
      "<select class='input' data-sel='" + act + "'>" + opts.map(function (o) { return "<option value='" + o[0] + "'" + (o[0] === val ? " selected" : "") + ">" + o[1] + "</option>"; }).join("") + "</select>" +
      "<button type='button' class='btn btn-sm' data-act='" + act + "' data-id='" + next + "'" + (next ? "" : " disabled") + " title='다음'>▶</button></div>";
  }

  // ---------------------------------------------------------------- S3 추가 · 수정
  function groupOptions(sel, auto) { return (auto ? "<option value='__auto'" + (sel === "__auto" ? " selected" : "") + ">자동 분류</option>" : "") + "<option value=''" + (sel === "" ? " selected" : "") + ">미분류</option>" + sortedGroups().map(function (g) { return "<option value='" + g.id + "'" + (sel === g.id ? " selected" : "") + ">" + esc(g.name) + "</option>"; }).join(""); }
  function nextOptions(s, gid) {
    var opts = "<option value=''>지정 안 함 (교체 때 추천 영양제·내 영양제에서 추천)</option>", byG = {};
    data.supplements.filter(function (o) { return o.id !== (s && s.id) && o.status !== "active"; }).forEach(function (o) { (byG[o.groupId || ""] = byG[o.groupId || ""] || []).push(["sup:" + o.id, "[내 영양제] " + o.name]); });
    data.candidates.filter(function (c) { return c.status === "candidate"; }).forEach(function (c) { var g = candGroup(c) || ""; (byG[g] = byG[g] || []).push(["cand:" + c.id, "[추천] " + c.name]); });
    Object.keys(byG).sort(function (a, b) { return (a === gid ? -1 : 0) - (b === gid ? -1 : 0) || groupName(a).localeCompare(groupName(b)); }).forEach(function (g) {
      opts += "<optgroup label='" + esc(groupName(g) + (g === gid ? " (같은 그룹)" : "")) + "'>" + byG[g].map(function (x) { return "<option value='" + x[0] + "'" + (s && s.nextRef === x[0] ? " selected" : "") + ">" + esc(x[1]) + "</option>"; }).join("") + "</optgroup>";
    });
    return opts;
  }
  function viewSupForm(id, q) {
    var s = id ? get("supplements", id) : null;
    if (id && !s) return "<div class='empty'>영양제를 찾을 수 없습니다.</div>";
    var lp = s ? lastPurchase(s.id) : null;
    var cand = q && q.cand ? get("candidates", q.cand) : null;
    var v = s || { name: cand ? cand.name : "", maker: cand ? cand.maker : "", ingredients: cand ? cand.ingredients : "", effect: cand ? cand.effect : "", doseTimes: 1, doseUnits: 1, timing: "", countPerBottle: "", price: "", store: "", startDate: today(), periodMonths: DEFAULT_PERIOD, note: cand && cand.link ? "추천 출처: " + cand.channel + " " + cand.link : "", status: "active", nextRef: "" };
    var h = header(s ? "영양제 수정" : "영양제 추가", "<a class='btn btn-text' href='" + (s ? "#/sup/" + s.id : "#/sups") + "'>취소</a>");
    h += "<form class='form' id='sup-form' autocomplete='off'>";
    if (!s) h += "<div class='seg' id='mode'><button type='button' class='on' data-mode='auto'>자동 채우기</button><button type='button' data-mode='manual'>직접 입력</button></div>";
    h += "<div class='two'><div class='field'><label>품명 <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(v.name) + "' placeholder='예: 알티지 오메가3'></div>" +
      "<div class='field'><label>제조사</label><input class='input' name='maker' value='" + esc(v.maker || "") + "' placeholder='예: 여에스더'></div></div>";
    if (!s) h += "<div id='finder'><button type='button' class='btn' id='find-btn'>🔍 찾기 (제품 사전)</button><div id='find-result' style='margin-top:8px'></div></div>";
    h += "<div id='rest'><div class='field'><label>주성분 · 함량</label><input class='input' name='ingredients' value='" + esc(v.ingredients || "") + "'><div class='hint'>자동 그룹 분류의 근거입니다.</div></div>" +
      "<div class='field'><label>효능</label><input class='input' name='effect' value='" + esc(v.effect || "") + "'></div>" +
      "<div class='field'><label>복용 방법 <span class='req'>*</span></label><div class='three'><div><input class='input' type='number' min='1' name='doseTimes' value='" + esc(v.doseTimes) + "' required><div class='hint'>1일 횟수</div></div><div><input class='input' type='number' min='0.5' step='0.5' name='doseUnits' value='" + esc(v.doseUnits) + "' required><div class='hint'>1회 개수</div></div><div><input class='input' name='timing' list='timing-list' value='" + esc(v.timing || "") + "' placeholder='아침 식후'><div class='hint'>시간대</div></div></div>" +
      "<datalist id='timing-list'><option>아침 공복</option><option>아침 식후</option><option>점심 식후</option><option>저녁 식후</option><option>취침 전</option></datalist></div>" +
      "<div class='field'><label>1통 수량</label><input class='input' type='number' min='1' name='countPerBottle' value='" + esc(v.countPerBottle || "") + "' style='max-width:220px'><div class='hint'>잔량 계산용</div></div>" +
      "<fieldset class='buybox'><legend>" + (lp ? "최근 구매 정보" : "구매 정보") + "</legend>" +
      "<div class='four'><div class='field'><label>구매일</label><input class='input' type='date' name='buyDate' max='" + today() + "' value='" + esc(lp ? lp.date : "") + "'><div class='hint'>대기 영양제는 비워 두고 단가·구매처만 참고용으로 넣어도 됩니다.</div></div>" +
      "<div class='field'><label>단가(원, 1통)" + (s ? "" : " <span class='req req-act'>*</span>") + "</label><input class='input' type='number' min='0' name='price' value='" + esc(lp ? lp.price : (v.price == null ? "" : v.price)) + "'" + (s ? "" : " required data-reqact='1'") + "></div>" +
      "<div class='field'><label>수량(통)</label><input class='input' type='number' min='1' name='qty' value='" + esc(lp ? (lp.qty || 1) : 1) + "'></div>" +
      "<div class='field'><label>구매처" + (s ? "" : " <span class='req req-act'>*</span>") + "</label>" + storeField(lp ? (lp.store || "") : (v.store || ""), !s) + "</div></div>" +
      "<div class='hint'>" + (lp ? "고치면 가장 최근 구매 기록(" + fmtDate(lp.date) + ")이 바뀝니다. 새로 산 것은 상세 화면의 [재구매]로 추가하세요." : "구매한 날을 고르세요. 저장하면 구매 기록이 생기고 목록·총 구매 비용에 반영됩니다.") + "</div></fieldset>" +
      (s ? "" : "<div class='field'><label>상태</label>" + segHtml("status", [["active", "지금 복용"], ["waiting", "대기 (나중에 먹을 것)"]], "active") + "</div>") +
      "<div id='start-wrap'><div class='two'><div class='field'><label>복용 시작일</label><input class='input' type='date' name='startDate' value='" + esc(v.startDate || "") + "'></div>" +
      "<div class='field'><label>교체 주기</label>" + segHtml("periodMonths", PERIODS.map(function (p) { return [p, p + "개월"]; }), v.periodMonths || DEFAULT_PERIOD) + "</div></div></div>" +
      "<div class='field'><label>그룹</label><select class='input' name='group'>" + groupOptions(s ? (s.groupLocked ? (s.groupId || "") : "__auto") : "__auto", true) + "</select><div class='preview' id='gp' style='margin-top:8px'></div></div>" +
      "<div class='field'><label>주의사항 · 메모</label><textarea class='input' name='note'>" + esc(v.note || "") + "</textarea></div></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button>" + (s ? "<button class='btn btn-danger' type='button' data-act='sup-del' data-id='" + s.id + "'>삭제</button>" : "") + "<a class='btn btn-text' href='" + (s ? "#/sup/" + s.id : "#/sups") + "'>취소</a></div></form>";
    return h;
  }
  function bindSupForm(id, q) {
    var f = $("#sup-form"); if (!f) return;
    var s = id ? get("supplements", id) : null;
    bindSegs(f);
    // 대기(나중에 먹을 것)로 추가할 때는 구매 정보를 비워도 된다
    function syncReq() { var st = f.elements.namedItem("status"), act = !st || st.value !== "waiting"; $all("[data-reqact]", f).forEach(function (el) { el.required = act; }); $all(".req-act", f).forEach(function (el) { el.style.display = act ? "" : "none"; }); }
    f.addEventListener("click", function (e) { if (e.target.closest(".seg")) setTimeout(syncReq, 0); }); syncReq();
    // 단가를 넣었을 때만 구매일이 필요하다 (구매일은 자동으로 채우지 않음)
    function syncBuy() { var st = f.elements.namedItem("status"), stv = st ? st.value : (s ? s.status : "active"); f.buyDate.required = f.price.value !== "" && stv === "active"; }
    f.price.addEventListener("input", syncBuy); f.addEventListener("click", function (e) { if (e.target.closest(".seg")) setTimeout(syncBuy, 0); }); syncBuy();
    function curGroup() { var sel = f.group.value; return sel === "__auto" ? autoGroup({ name: f.name.value, ingredients: f.ingredients.value, effect: f.effect.value }) : (sel || null); }
    function refresh() {
      var g = curGroup(), sel = f.group.value;
      $("#gp").innerHTML = sel === "__auto" ? (g ? "자동 분류: <b>" + esc(groupName(g)) + "</b>" : "자동 분류: <b>미분류</b> — 그룹을 직접 고르면 고정됩니다.") : "직접 선택: <b>" + esc(sel ? groupName(sel) : "미분류") + "</b> (고정)";
      var st = f.status ? f.status.value : (s && s.status);
      $("#start-wrap").style.display = st === "waiting" ? "none" : "";
    }
    ["name", "ingredients", "effect", "group"].forEach(function (n) { f[n].addEventListener("input", refresh); f[n].addEventListener("change", refresh); });
    if (f.status) f.status.addEventListener("change", refresh);
    refresh();
    function fill(d) {
      ["ingredients", "effect", "doseTimes", "doseUnits", "timing", "countPerBottle"].forEach(function (k) { if (d[k] != null && d[k] !== "") f[k].value = d[k]; });
      if (d.maker && !f.maker.value) f.maker.value = d.maker;
      if (d.name) f.name.value = d.name;
      if (d.price && !f.price.value) f.price.value = d.price;
      if (d.store && !f.store.value) f.store.value = d.store;
      refresh(); $("#rest").style.display = "";
    }
    var mode = $("#mode");
    if (mode) {
      var setMode = function (m) { $all("button", mode).forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-mode") === m); }); $("#finder").style.display = m === "auto" ? "" : "none"; };
      $all("button", mode).forEach(function (b) { b.onclick = function () { setMode(b.getAttribute("data-mode")); }; });
      $("#find-btn").onclick = function () {
        var res = dictLookup(f.name.value, f.maker.value), box = $("#find-result");
        if (!f.name.value.trim() && !f.maker.value.trim()) { box.innerHTML = "<div class='muted'>품명이나 제조사를 먼저 넣으세요.</div>"; return; }
        if (!res.length) { box.innerHTML = "<div class='warnbox'>제품 사전에 없습니다. 아래 칸을 직접 입력하세요. 저장하면 다음부터는 찾아집니다.<br><span class='muted'>사전에 넣고 싶으면 Claude에게 품명·제조사(또는 포장 사진)를 알려주세요.</span></div>"; return; }
        if (res.length === 1) { fill(res[0]); box.innerHTML = "<div class='preview'>✔ '" + esc(res[0].name) + "' 정보로 채웠습니다 (" + res[0]._src + "). 확인 후 저장하세요.</div>"; return; }
        box.innerHTML = "<div class='muted' style='margin-bottom:6px'>여러 개를 찾았습니다. 하나를 고르세요.</div>" + res.map(function (d, i) { return "<button type='button' class='opt' style='width:100%;text-align:left' data-i='" + i + "'><div><b>" + esc(d.name) + "</b> <span class='muted'>" + esc(d.maker || "") + " · " + d._src + "</span><div class='why'>" + esc(d.ingredients || "") + "</div></div></button>"; }).join("");
        $all("[data-i]", box).forEach(function (b) { b.onclick = function () { var d = res[+b.getAttribute("data-i")]; fill(d); box.innerHTML = "<div class='preview'>✔ '" + esc(d.name) + "' 정보로 채웠습니다. 확인 후 저장하세요.</div>"; }; });
      };
    }
    f.onsubmit = function (e) {
      e.preventDefault();
      var isNew = !s, o = s || { id: uid("s"), postponeMonths: 0 };
      var prevGroup = o.groupId || null, wasActive = o.status === "active", prevStart = o.startDate;
      o.name = f.name.value.trim(); o.maker = f.maker.value.trim(); o.ingredients = f.ingredients.value.trim(); o.effect = f.effect.value.trim();
      o.doseTimes = +f.doseTimes.value || 1; o.doseUnits = +f.doseUnits.value || 1; o.timing = f.timing.value.trim(); o.countPerBottle = +f.countPerBottle.value || null;
      o.price = f.price.value === "" ? (o.price || null) : +f.price.value; o.store = f.store.value.trim();
      o.note = f.note.value;
      if (f.group.value === "__auto") { o.groupLocked = false; o.groupId = autoGroup(o); } else { o.groupLocked = true; o.groupId = f.group.value || null; }
      if (isNew) o.status = f.status.value;
      o.periodMonths = +f.periodMonths.value || DEFAULT_PERIOD;
      o.startDate = o.status === "active" ? (f.startDate.value || today()) : (f.startDate.value || "");
      if (prevGroup && prevGroup !== o.groupId) { var og = get("groups", prevGroup); if (og) { og.order = og.order.filter(function (x) { return x !== o.id; }); upsert("groups", og); } }
      if (o.groupId) { var g = get("groups", o.groupId); if (g && g.order.indexOf(o.id) < 0) { g.order.push(o.id); upsert("groups", g); } }
      upsert("supplements", o);
      if (o.status === "active" && (!wasActive || prevStart !== o.startDate)) {
        if (!isNew && wasActive && prevStart !== o.startDate) data.rotations.forEach(function (r) { if (r.supplementId === o.id && r.type === "start" && r.date === prevStart) { r.date = o.startDate; upsert("rotations", r); } });
        else logRotation("start", o.id, o.startDate);
      }
      // 구매 정보 → 구매 기록 (목록·총 구매 비용에 반영)
      var bp0 = !isNew && lastPurchase(o.id);
      if (f.price.value !== "" && (o.status === "active" || f.buyDate.value || bp0)) {
        var bp = bp0;
        var bdate = f.buyDate.value || (bp ? bp.date : today());
        if (bp) { bp.date = bdate; bp.price = +f.price.value; bp.qty = +f.qty.value || 1; bp.store = o.store; upsert("purchases", bp); }
        else upsert("purchases", { id: uid("p"), supplementId: o.id, date: bdate, store: o.store, price: +f.price.value, qty: +f.qty.value || 1 });
      }
      if (q && q.cand) { var c = get("candidates", q.cand); if (c) { c.status = "moved"; c.movedTo = o.id; upsert("candidates", c); } }
      saveData();
      var dup = o.status === "active" && o.groupId && activeOf(o.groupId).length > 1;
      toast((isNew ? "추가했습니다" : "저장했습니다") + " — " + groupName(o.groupId) + (dup ? " (같은 그룹에 복용중이 2개 이상)" : ""));
      location.hash = "#/sup/" + o.id;
    };
  }

  // ---------------------------------------------------------------- S7 영양제 상세
  function viewSup(id) {
    var s = get("supplements", id); if (!s) return "<div class='empty'>영양제를 찾을 수 없습니다. <a href='#/sups'>목록으로</a></div>";
    var due = swapDue(s), st = stock(s);
    var h = header(esc(s.name), "<a class='btn' href='#/sup-edit/" + s.id + "'>수정</a><a class='btn btn-text' href='#/sups'>목록</a>", "<span class='badge " + s.status + "'>" + statusLabel(s.status) + "</span> " + esc(groupName(s.groupId)) + (s.groupLocked ? " (고정)" : " (자동)"));
    h += "<div class='card'><dl class='kv'><dt>제조사</dt><dd>" + esc(s.maker || "-") + "</dd><dt>주성분</dt><dd>" + esc(s.ingredients || "-") + "</dd><dt>효능</dt><dd>" + esc(s.effect || "-") + "</dd><dt>복용 방법</dt><dd>" + esc(doseText(s)) + "</dd>" +
      "<dt>1통 수량</dt><dd>" + (s.countPerBottle || "-") + "</dd><dt>단가 · 구매처</dt><dd>" + (s.price != null ? won(s.price) : "-") + " · " + esc(s.store || "-") + "</dd>" +
      "<dt>복용 시작일</dt><dd>" + fmtDate(s.startDate) + "</dd><dt>교체 주기</dt><dd>" + (s.periodMonths || DEFAULT_PERIOD) + "개월" + (s.postponeMonths ? " (+" + s.postponeMonths + "개월 미룸)" : "") + "</dd>" +
      "<dt>교체 예정일</dt><dd>" + (due ? "<span class='due'>" + fmtDate(due) + "</span> " + dday(due) : "-") + "</dd>" +
      "<dt>잔량</dt><dd>" + (st ? st.left + " / " + st.total + "개 · 소진 " + fmtDate(st.runOut) + " " + dday(st.runOut) : "-") + "</dd>" +
      "<dt>총 구매 비용</dt><dd>" + won(totalCost(s.id)) + "</dd><dt>주의 · 메모</dt><dd style='white-space:pre-line'>" + esc(s.note || "-") + "</dd></dl></div>";
    h += "<div class='actions-row'><button class='btn btn-sm' data-act='rebuy' data-id='" + s.id + "'>재구매</button>" +
      (s.status === "active" ? "<button class='btn btn-sm btn-primary' data-act='swap' data-id='" + s.id + "'>교체</button><button class='btn btn-sm' data-act='postpone' data-id='" + s.id + "'>1개월 미루기</button><button class='btn btn-sm' data-act='sup-status' data-st='waiting' data-id='" + s.id + "'>대기로</button>" : "<button class='btn btn-sm' data-act='sup-status' data-st='active' data-id='" + s.id + "'>복용 시작</button>") +
      (s.status !== "stopped" ? "<button class='btn btn-sm' data-act='sup-status' data-st='stopped' data-id='" + s.id + "'>중단</button>" : "") + (s.status !== "food" ? "<button class='btn btn-sm' data-act='food-swap' data-id='" + s.id + "'>🥗 식품으로 대체</button>" : "") +
      "<button class='btn btn-sm btn-danger' data-act='sup-del' data-id='" + s.id + "'>삭제</button></div>";
    var P = purchasesOf(s.id).slice().reverse();
    h += "<div class='section-title'>구매 이력</div>" + (P.length ? "<table class='t'><tr><th>구매일</th><th>구매처</th><th>단가</th><th>수량</th><th></th></tr>" + P.map(function (p) { return "<tr><td>" + fmtDate(p.date) + "</td><td>" + esc(p.store || "-") + "</td><td>" + won(p.price) + "</td><td>" + (p.qty || 1) + "통</td><td style='white-space:nowrap'><button class='btn btn-sm btn-text' data-act='edit-purchase' data-id='" + p.id + "'>수정</button><button class='btn btn-sm btn-text' data-act='del-purchase' data-id='" + p.id + "'>삭제</button></td></tr>"; }).join("") + "</table>" : "<div class='empty'>구매 기록이 없습니다. [재구매]로 넣으세요.</div>");
    var R = data.rotations.filter(function (r) { return r.supplementId === s.id; }).sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    if (R.length) h += "<div class='section-title'>복용 · 교체 이력</div><div class='card'>" + R.map(function (r) { return "<div style='padding:3px 0'>" + fmtDate(r.date) + " · " + ({ start: "복용 시작", end: "복용 종료(교체·중단)", postpone: "교체 1개월 미룸" }[r.type] || r.type) + "</div>"; }).join("") + "</div>";
    return h;
  }

  // ---------------------------------------------------------------- S5 그룹
  function viewGroups() {
    var h = header("그룹 · 교체 관리", "<button class='btn' data-act='add-group'>+ 그룹 추가</button>", "같은 그룹 안에서 번갈아 복용합니다. 다음 제품을 지정하지 않으면 교체 때 추천 영양제에서 자동 추천합니다.");
    var uns = data.supplements.filter(function (s) { return !s.groupId; });
    if (uns.length) h += "<div class='card' style='background:var(--warn-tint)'><h3>📂 미분류 " + uns.length + "개</h3><div class='members'>" + uns.map(memberRow).join("") + "</div></div>";
    var gs = sortedGroups(), used = gs.filter(function (g) { return members(g.id).length; }), unused = gs.filter(function (g) { return !members(g.id).length; });
    h += used.map(groupCard).join("");
    if (unused.length) h += "<details class='more' style='margin-top:14px'><summary>비어 있는 그룹 " + unused.length + "개</summary>" + unused.map(groupCard).join("") + "</details>";
    return h;
  }
  function memberRow(s, i, arr) {
    return "<div class='member'><span class='badge " + s.status + "'>" + statusLabel(s.status) + "</span><a class='mname' href='#/sup/" + s.id + "'>" + esc(s.name) + "</a>" +
      (s.groupId ? "<button class='btn btn-sm btn-text' data-act='up' data-id='" + s.id + "' data-g='" + s.groupId + "'" + (i === 0 ? " disabled" : "") + ">▲</button><button class='btn btn-sm btn-text' data-act='down' data-id='" + s.id + "' data-g='" + s.groupId + "'" + (i === arr.length - 1 ? " disabled" : "") + ">▼</button>" : "") +
      "<select data-act='move' data-id='" + s.id + "' aria-label='그룹 이동'><option value='__keep'>그룹 이동…</option>" + groupOptions("~") + "</select></div>";
  }
  function groupCard(g) {
    var ms = members(g.id), act = activeOf(g.id);
    var h = "<div class='card group-card'><h3>" + esc(g.name) + "</h3>";
    act.forEach(function (a) {
      var due = swapDue(a), ch = nextChoices(a);
      h += "<div class='muted' style='margin-top:4px'>복용중: <b>" + esc(a.name) + "</b>" + (due ? " · 교체 <span class='due'>" + fmtDate(due) + "</span> (" + dday(due) + ", " + (a.periodMonths || DEFAULT_PERIOD) + "개월)" : "") + " · 다음: " + (ch.length ? esc(ch[0].obj.name) + " <span class='badge'>" + ch[0].tag + "</span>" : "후보 없음") + "</div>" +
        "<div class='actions-row'><button class='btn btn-sm btn-primary' data-act='swap' data-id='" + a.id + "'>교체</button><button class='btn btn-sm' data-act='postpone' data-id='" + a.id + "'>1개월 미루기</button><a class='btn btn-sm' href='#/sup-edit/" + a.id + "'>다음 제품 지정</a></div>";
    });
    if (!act.length && ms.length) h += "<div class='muted'>복용중인 제품이 없습니다.</div>";
    if (ms.length) h += "<div class='members'>" + ms.map(memberRow).join("") + "</div>";
    h += "<details class='more' style='margin-top:6px'><summary>키워드 (" + (g.keywords || []).length + ")</summary><div class='row'><input class='input' data-kw='" + g.id + "' value='" + esc((g.keywords || []).join(", ")) + "' style='flex:1'><button class='btn btn-sm' data-act='save-kw' data-g='" + g.id + "'>저장</button>" + (!ms.length ? "<button class='btn btn-sm btn-danger' data-act='del-group' data-g='" + g.id + "'>그룹 삭제</button>" : "") + "</div></details>";
    return h + "</div>";
  }

  // ---------------------------------------------------------------- S4 월별 리포트
  var reportMonth = null;
  function activeInMonth(m) {
    var a = m + "-01", b = monthAdd(m, 1) + "-01";
    return data.supplements.filter(function (s) { return periodsOf(s.id).some(function (p) { var to = p.to || addDays(today(), 1); return p.from < b && to >= a; }); });
  }
  // 월별 비용 막대 (누르면 그 달 상세로 이동)
  function costChart(endM) {
    var months = []; for (var i = 11; i >= 0; i--) months.push(monthAdd(endM, -i));
    var vals = months.map(costByMonth), max = Math.max.apply(null, vals.concat([1]));
    return "<div class='bars'>" + months.map(function (m, i) {
      var v = vals[i], pct = Math.round(v / max * 100), sel = m === reportMonth;
      return "<button type='button' class='bar-col" + (sel ? " sel" : "") + "' data-act='pick-month' data-id='" + m + "' title='" + m.replace("-", "년 ") + "월 " + won(v) + "'>" +
        "<span class='bar-val'>" + (v ? (v >= 10000 ? (Math.round(v / 1000) / 10).toString().replace(/\.0$/, "") + "만" : won(v).replace("원", "")) : "") + "</span>" +
        "<span class='bar-track'><span class='bar' style='height:" + (v ? Math.max(pct, 3) : 0) + "%'></span></span><span class='bar-label'>" + (m.slice(5) === "01" || i === 0 ? m.slice(2, 4) + "." : "") + (+m.slice(5)) + "월</span></button>";
    }).join("") + "</div><div class='hint'>막대를 누르면 아래에 그 달의 복용 영양제·구매 내역·제조사별 합계가 나옵니다.</div>";
  }
  // 복용 타임라인: 12개월 칸 위에 제품별 복용 기간 막대
  function timelineChart(centerM) {
    var start = monthAdd(centerM, -6), months = []; for (var i = 0; i < 12; i++) months.push(monthAdd(start, i));
    var a = parseYmd(start + "-01"), b = parseYmd(monthAdd(start, 12) + "-01"), span = b - a;
    function P(d) { return Math.max(0, Math.min(100, (parseYmd(d) - a) / span * 100)); }
    var rows = [];
    data.supplements.forEach(function (s) {
      var ps = periodsOf(s.id).map(function (p) { return { from: p.from, to: p.to || today() }; }).filter(function (p) { return parseYmd(p.to) >= a && parseYmd(p.from) < b; });
      var plan = null;
      if (s.status === "active") { var due = swapDue(s); if (due && parseYmd(due) < b) plan = { from: due, to: addMonths(due, s.periodMonths || DEFAULT_PERIOD) }; }
      if (ps.length || plan) rows.push({ s: s, ps: ps, plan: plan, first: ps.length ? ps[0].from : (plan ? plan.from : "9") });
    });
    rows.sort(function (x, y) { return (x.s.maker || "").localeCompare(y.s.maker || "", "ko") || x.s.name.localeCompare(y.s.name, "ko"); });
    var grid = "<div class='tl-grid'>" + months.map(function (m) { return "<span class='" + (m === reportMonth ? "sel" : "") + "'></span>"; }).join("") + "</div>";
    var tp = P(today()), h = "<div class='tl'><div class='tl-row tl-head'><div class='tl-name'>제품 (제조사순)</div><div class='tl-track'>" + months.map(function (m) {
      return "<button type='button' class='tl-m" + (m === reportMonth ? " sel" : "") + "' data-act='pick-month' data-id='" + m + "'>" + (m.slice(5) === "01" ? "<b>" + m.slice(2, 4) + ".</b>" : "") + (+m.slice(5)) + "월</button>";
    }).join("") + "</div></div>";
    if (!rows.length) return h + "<div class='empty'>이 기간에 복용한 영양제가 없습니다.</div></div>";
    h += rows.map(function (r) {
      return "<div class='tl-row'><div class='tl-name' title='" + esc(r.s.name) + "'><a href='#/sup/" + r.s.id + "'>" + esc(r.s.name) + "</a></div><div class='tl-track'>" + grid +
        r.ps.map(function (p) { var l = P(p.from), w = Math.max(P(p.to) - l, 1); return "<span class='tl-bar' style='left:" + l + "%;width:" + w + "%' title='" + fmtDate(p.from) + " ~ " + fmtDate(p.to) + "'></span>"; }).join("") +
        (r.plan ? (function () { var l = P(r.plan.from), w = Math.max(P(r.plan.to) - l, 1); return "<span class='tl-bar plan' style='left:" + l + "%;width:" + w + "%' title='교체 예정 " + fmtDate(r.plan.from) + "'></span>"; })() : "") +
        "<span class='tl-today' style='left:" + tp + "%'></span></div></div>";
    }).join("");
    return h + "</div><div class='tl-legend'><span><i class='lg-bar'></i> 복용 기간</span><span><i class='lg-plan'></i> 교체 후 예정</span><span><i class='lg-today'></i> 오늘</span><span>월을 누르면 그 달 상세로 이동</span></div>";
  }
  var reportTab = "take", reportScroll = false, goCost = false;
  function storeOf(p) { var s = get("supplements", p.supplementId); return (p.store || "").trim() || (s && (s.store || "").trim()) || storeRule(s && s.name) || "구입처 미입력"; }
  function supStore(s) { var lp = lastPurchase(s.id); return ((lp && lp.store) || s.store || "").trim() || storeRule(s.name) || "구입처 미입력"; }
  function storeGroupedTable(list) {
    if (!list.length) return "<div class='empty'>구매 기록이 없습니다.</div>";
    var by = {}; list.forEach(function (p) { (by[storeOf(p)] = by[storeOf(p)] || []).push(p); });
    var stores = Object.keys(by).sort(function (a, b) { return sumOf(by[b]) - sumOf(by[a]); });
    return "<table class='t'><tr><th>구입처</th><th>구매일</th><th>품명</th><th>수량</th><th>금액</th></tr>" + stores.map(function (st) {
      var rows = by[st].sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      return rows.map(function (p, i) { var s = get("supplements", p.supplementId); return "<tr>" + (i === 0 ? "<td rowspan='" + (rows.length + 1) + "' class='store-cell'>" + esc(st) + "</td>" : "") + "<td>" + fmtDate(p.date) + "</td><td>" + esc(s ? s.name : "(삭제됨)") + "</td><td>" + (p.qty || 1) + "통</td><td>" + won((+p.price || 0) * (+p.qty || 1)) + "</td></tr>"; }).join("") +
        "<tr style='background:var(--surface-2)'><td colspan='3' style='text-align:right'>" + esc(st) + " 소계</td><td><b>" + won(sumOf(rows)) + "</b></td></tr>";
    }).join("") + "<tr><td colspan='4' style='text-align:right'><b>합계</b></td><td><b>" + won(sumOf(list)) + "</b></td></tr></table>";
  }
  function storeSummary(list) {
    if (!list.length) return "<div class='empty'>구매 기록이 없습니다.</div>";
    var by = {}; list.forEach(function (p) { (by[storeOf(p)] = by[storeOf(p)] || []).push(p); });
    var total = sumOf(list);
    return "<table class='t'><tr><th>구입처</th><th>구매 횟수</th><th>금액</th><th>비중</th></tr>" + Object.keys(by).sort(function (a, b) { return sumOf(by[b]) - sumOf(by[a]); }).map(function (st) {
      var v = sumOf(by[st]); return "<tr><td>" + esc(st) + "</td><td>" + by[st].length + "회</td><td>" + won(v) + "</td><td>" + (total ? Math.round(v / total * 100) : 0) + "%</td></tr>";
    }).join("") + "</table>";
  }
  function sumOf(list) { return list.reduce(function (a, p) { return a + (+p.price || 0) * (+p.qty || 1); }, 0); }
  function reportMonths() {
    var set = {}, cur = ym(today());
    for (var i = 0; i < 12; i++) set[monthAdd(cur, -i)] = 1;
    data.purchases.forEach(function (p) { if (p.date) set[ym(p.date)] = 1; });
    data.rotations.forEach(function (r) { if (r.date) set[ym(r.date)] = 1; });
    return Object.keys(set).filter(function (m) { return m <= monthAdd(cur, 1); }).sort().reverse();
  }
  function makerSummary(list) {
    if (!list.length) return "<div class='empty'>구매 기록이 없습니다.</div>";
    var by = {}; list.forEach(function (p) { var s = get("supplements", p.supplementId), k = (s && (s.maker || "").trim()) || "제조사 미입력"; (by[k] = by[k] || []).push(p); });
    var total = sumOf(list);
    return "<table class='t'><tr><th>제조사</th><th>구매 횟수</th><th>금액</th><th>비중</th></tr>" + Object.keys(by).sort(function (a, b) { return sumOf(by[b]) - sumOf(by[a]); }).map(function (k) {
      var v = sumOf(by[k]); return "<tr><td>" + esc(k) + "</td><td>" + by[k].length + "회</td><td>" + won(v) + "</td><td>" + (total ? Math.round(v / total * 100) : 0) + "%</td></tr>";
    }).join("") + "<tr style='background:var(--surface-2)'><td><b>합계</b></td><td>" + list.length + "회</td><td><b>" + won(total) + "</b></td><td>100%</td></tr></table>";
  }
  function medsInMonth(m) {
    var a = m + "-01", b = monthAdd(m, 1) + "-01";
    return data.medications.filter(function (x) { var ro = medRunOut(x); if (!x.prescribedDate || !ro) return x.status === "active" && m === ym(today()); return x.prescribedDate < b && ro >= a; });
  }
  function viewReport() {
    var cur = ym(today()); if (!reportMonth) reportMonth = cur;
    var m = reportMonth, yr = m.slice(0, 4), ys = costYears();
    if (ys.indexOf(yr) < 0) ys.push(yr), ys.sort();
    var lastM = yr === cur.slice(0, 4) ? +cur.slice(5) : 12, ms = [];
    for (var i = 1; i <= lastM; i++) ms.push([yr + "-" + (i < 10 ? "0" : "") + i, i + "월"]);
    var h = header("월별 리포트", isWide() ? "<button class='btn' data-act='excel'>엑셀 저장</button>" : "", "연도와 월을 고르면 그 달 내용이 나옵니다.");
    h += "<div class='period-bar'>" + periodSel("year", ys.map(function (x) { return [x, x + "년"]; }), yr, "rep-year") + periodSel("month", ms, m, "rep-month") + "</div>";
    var sp = supByYear(yr), fe = feeByYear(yr), yv = data.visits.filter(function (v) { return (v.date || "").slice(0, 4) === yr; });
    h += "<div class='grid-stats two-col'><a class='stat stat-link' href='#/costs?y=" + yr + "'><div class='label'>" + yr.slice(2) + "년 누적 비용 <span class='go'>›</span></div><div class='value'>" + won(sp + fe) + "</div><div class='stat-sub'>" + costSub(sp, function (d) { return d.slice(0, 4) === yr; }) + "</div></a>" +
      "<a class='stat stat-link' href='#/meds'><div class='label'>" + yr.slice(2) + "년 병원진료 <span class='go'>›</span></div><div class='value'>" + yv.length + "건</div><div class='stat-sub'>" + (yv.length ? "최근 " + fmtDate(yv.map(function (v) { return v.date; }).sort().pop()).slice(2) : "기록 없음") + "</div></a></div>";
    h += "<div class='rep-detail' id='month-detail'>" + monthDetail(m) + "</div>";
    h += "<div class='section-title'>복용 타임라인</div><div class='card chart-card'><div class='chart-wrap'>" + timelineChart(m) + "</div></div>";
    return h;
  }
  function monthDetail(m) {
    var act = activeInMonth(m), buys = data.purchases.filter(function (p) { return ym(p.date) === m; });
    var vs = data.visits.filter(function (v) { return ym(v.date) === m; }).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var sp = sumOf(buys), fe = feeByMonth(m);
    var h = "<h2 class='rep-title'>" + m.replace("-", "년 ") + "월</h2>";
    h += "<div class='grid-stats two-col'><button class='stat stat-link' data-act='rep-cost' data-id='" + m + "'><div class='label'>" + (+m.slice(5)) + "월 비용 <span class='go'>›</span></div><div class='value'>" + won(sp + fe) + "</div><div class='stat-sub'>" + costSub(sp, function (d) { return ym(d) === m; }) + "</div></button>" +
      "<button class='stat stat-link' data-act='rep-sups' data-id='" + m + "'><div class='label'>복용 영양제 <span class='go'>›</span></div><div class='value'>" + act.length + "개</div><div class='stat-sub'>누르면 목록</div></button></div>";
    h += "<div class='sub-title'>🏥 병원 진료 " + vs.length + "건</div>";
    if (!vs.length) h += "<div class='empty' style='padding:12px'>이 달 진료 기록이 없습니다.</div>";
    else {
      var byH = {}; vs.forEach(function (v) { (byH[v.hospitalId] = byH[v.hospitalId] || []).push(v); });
      var many = Object.keys(byH).length > 1;
      h += Object.keys(byH).map(function (hid) {
        return (many ? "<div class='mini-head'>" + esc(hospitalName(hid)) + "</div>" : "") + "<div class='table-wrap'><table class='t click-rows'><tr><th>병원명</th><th>진료과</th><th>진료일</th><th>처방전</th><th>진료비</th><th>약값</th></tr>" + byH[hid].map(function (v) {
          var rx = visitMedsText(v);
          return "<tr data-act='visit-open' data-id='" + v.id + "'><td>" + esc(hospitalName(v.hospitalId)) + "</td><td>" + esc(v.dept || "-") + "</td><td class='nowrap'>" + fmtDate(v.date).slice(5) + "</td><td><div class='clip'>" + (rx ? esc(rx) : "-") + "</div></td><td class='nowrap'>" + (clinicFee(v) ? won(clinicFee(v)) : "-") + "</td><td class='nowrap'>" + (drugFee(v) ? won(drugFee(v)) : "-") + "</td></tr>";
        }).join("") + "</table></div>";
      }).join("");
    }
    var last = monthAdd(m, 1) + "-01", ss = symptomSummary(m + "-01", addDays(last, -1));
    h += "<div class='sub-title'>📒 건강 기록 요약 " + (ss.n ? "<span class='muted'>(" + ss.n + "건 · 증상을 누르면 해당 기록)</span>" : "") + "</div>" + ss.html;
    return h;
  }
  // 비용 내역 창: 제조사별로 묶고 소계 (월 또는 연)
  function costDetailModal(key) {
    var list = data.purchases.filter(function (p) { return key.length === 4 ? (p.date || "").slice(0, 4) === key : ym(p.date) === key; });
    var fv = data.visits.filter(function (v) { return feeOf(v) && (key.length === 4 ? (v.date || "").slice(0, 4) === key : ym(v.date) === key); });
    var title = key.replace("-", "년 ") + (key.length === 4 ? "년" : "월") + " 비용 " + won(sumOf(list) + fv.reduce(function (a, v) { return a + feeOf(v); }, 0));
    var feeHtml = "<div class='sub-title'>🏥 진료비 · 약값</div>" + feeTable(fv);
    if (!list.length) { detailModal(title, "<div class='sub-title'>💊 영양제</div><div class='empty'>구매 기록이 없습니다.</div>" + feeHtml, { bind: function (box) { $all("tr[data-act=visit-open]", box).forEach(function (r) { r.onclick = function (e) { e.stopPropagation(); closeModal(); visitOpen(r.getAttribute("data-id")); }; }); } }); return; }
    var by = {}; list.forEach(function (p) { var sp = get("supplements", p.supplementId), k = (sp && (sp.maker || "").trim()) || "제조사 미입력"; (by[k] = by[k] || []).push(p); });
    var body = "<div class='table-wrap'><table class='t'><tr><th>제조사</th><th>구매일</th><th>품명</th><th>구입처</th><th>금액</th></tr>" + Object.keys(by).sort(function (a, b) { return sumOf(by[b]) - sumOf(by[a]); }).map(function (k) {
      var rows = by[k].sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      return rows.map(function (p, i) { var sp = get("supplements", p.supplementId); return "<tr>" + (i === 0 ? "<td rowspan='" + (rows.length + 1) + "' class='store-cell'>" + esc(k) + "</td>" : "") + "<td class='nowrap'>" + fmtDate(p.date).slice(5) + "</td><td>" + esc(sp ? sp.name : "(삭제됨)") + "</td><td>" + esc(storeOf(p)) + "</td><td class='nowrap'>" + won((+p.price || 0) * (+p.qty || 1)) + ((p.qty || 1) > 1 ? " <span class='muted'>(" + p.qty + "통)</span>" : "") + "</td></tr>"; }).join("") +
        "<tr style='background:var(--surface-2)'><td colspan='3' style='text-align:right'>소계</td><td class='nowrap'><b>" + won(sumOf(rows)) + "</b></td></tr>";
    }).join("") + "<tr><td colspan='4' style='text-align:right'><b>영양제 합계</b></td><td class='nowrap'><b>" + won(sumOf(list)) + "</b></td></tr></table></div>";
    detailModal(title, "<div class='sub-title'>💊 영양제 (제조사별)</div>" + body + feeHtml, { bind: function (box) { $all("tr[data-act=visit-open]", box).forEach(function (r) { r.onclick = function (e) { e.stopPropagation(); closeModal(); visitOpen(r.getAttribute("data-id")); }; }); } });
  }
  function supListModal(m) {
    var act = activeInMonth(m);
    detailModal(m.replace("-", "년 ") + "월 복용 영양제 " + act.length + "개", act.length ? supListHtml(act) : "<div class='empty'>없음</div>", { bind: function (box) { $all("[data-act=sup-open]", box).forEach(function (b) { b.onclick = function (e) { e.stopPropagation(); closeModal(); supOpen(b.getAttribute("data-id")); }; }); } });
  }

  // ---------------------------------------------------------------- S6 추천 영양제 (내 영양제와 분리)
  var candSrc = "all", candShowAll = false;
  function viewCands() {
    var h = header("추천 영양제", "<button class='btn btn-primary' data-act='cand-add'>+ 후보 추가</button>" + (isWide() ? "<label class='btn'>유튜브 엑셀 불러오기<input type='file' accept='.xlsx' id='yt-file' hidden></label>" : ""),
      "내 영양제와 따로 관리하는 후보 목록입니다. 내 영양제와 같은 그룹이면 교체 때 자동 추천됩니다." + (device.ytImportedAt ? " 마지막 엑셀: " + fmtDate(device.ytImportedAt.slice(0, 10)) : ""));
    h += "<div class='tabs'>" + CAND_SOURCES.map(function (t) { var n = data.candidates.filter(function (c) { return (t[0] === "all" || c.source === t[0]) && (candShowAll || c.status !== "moved"); }).length; return "<button class='tab" + (candSrc === t[0] ? " active" : "") + "' data-act='cand-src' data-id='" + t[0] + "'>" + t[1] + " " + n + "</button>"; }).join("") +
      "<button class='tab" + (candShowAll ? " active" : "") + "' data-act='cand-all'>옮긴 항목 보기</button></div>";
    var mineG = {}; data.supplements.forEach(function (s) { if (s.status === "active") mineG[s.groupId] = true; });
    var items = data.candidates.filter(function (c) { return (candSrc === "all" || c.source === candSrc) && (candShowAll || c.status !== "moved"); }).sort(function (a, b) { return (b.date || b.createdAt || "").localeCompare(a.date || a.createdAt || ""); });
    h += items.length ? items.map(function (c) {
      var g = candGroup(c), isCand = mineG[g] && c.status === "candidate";
      return "<div class='card rec'><div class='spread'><h3>" + esc(c.name) + "</h3><div class='row'>" + (isCand ? "<span class='badge warn'>교체 후보</span>" : "") + "<span class='badge'>" + ({ candidate: "후보", hold: "보류", moved: "복용으로 옮김" }[c.status]) + "</span></div></div>" +
        "<div class='muted'>" + srcLabel(c.source) + (c.channel ? " · " + esc(c.channel) : "") + (c.date ? " · " + fmtDate(c.date) : "") + " · 그룹: " + esc(groupName(g)) + "</div>" +
        (c.ingredients ? "<div class='content-text'>주성분: " + esc(c.ingredients) + "</div>" : "") + "<div class='content-text'>" + esc(c.content || c.effect || "") + "</div>" +
        "<div class='actions-row'>" + (c.link ? "<a class='btn btn-sm' href='" + esc(c.link) + "' target='_blank' rel='noopener noreferrer'>▶ 영상</a>" : "") +
        (c.status !== "moved" ? "<a class='btn btn-sm btn-primary' href='#/sup-new?cand=" + encodeURIComponent(c.id) + "'>내 영양제로 옮기기</a><button class='btn btn-sm' data-act='cand-target' data-id='" + c.id + "'>교체 후보로 지정</button><button class='btn btn-sm' data-act='cand-hold' data-id='" + c.id + "'>" + (c.status === "hold" ? "보류 해제" : "보류") + "</button>" : "") +
        "<button class='btn btn-sm' data-act='cand-edit' data-id='" + c.id + "'>수정</button><button class='btn btn-sm btn-danger' data-act='cand-del' data-id='" + c.id + "'>삭제</button></div></div>";
    }).join("") : "<div class='empty'>후보가 없습니다. [+ 후보 추가] 또는 노트북에서 유튜브 엑셀을 불러오세요.</div>";
    return h;
  }
  function candModal(id) {
    var c = id ? get("candidates", id) : null, v = c || { name: "", maker: "", ingredients: "", effect: "", source: "manual", link: "", groupId: "" };
    openModal("<h2>" + (c ? "후보 수정" : "후보 추가") + "</h2><form class='form' id='cf'>" +
      "<div class='two'><div class='field'><label>품명 <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(v.name) + "'></div><div class='field'><label>제조사</label><input class='input' name='maker' value='" + esc(v.maker || "") + "'></div></div>" +
      "<div class='field'><label>주성분</label><input class='input' name='ingredients' value='" + esc(v.ingredients || "") + "'></div><div class='field'><label>효능 · 메모</label><input class='input' name='effect' value='" + esc(v.effect || "") + "'></div>" +
      "<div class='field'><label>그룹</label><select class='input' name='group'>" + groupOptions(v.groupId || "__auto", true) + "</select></div>" +
      "<div class='field'><label>링크 (선택)</label><input class='input' name='link' value='" + esc(v.link || "") + "'></div>" +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>저장</button></div></form>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("#cf").onsubmit = function (e) {
        e.preventDefault(); var f = e.target, o = c || { id: uid("c"), source: "manual", status: "candidate", date: today() };
        o.name = f.name.value.trim(); o.maker = f.maker.value.trim(); o.ingredients = f.ingredients.value.trim(); o.effect = f.effect.value.trim(); o.link = f.link.value.trim();
        o.groupId = f.group.value === "__auto" ? "" : f.group.value;
        upsert("candidates", o); saveData(); closeModal(); toast("저장했습니다 — 그룹: " + groupName(candGroup(o))); render();
      };
    });
  }
  function candTargetModal(id) {
    var c = get("candidates", id), g = candGroup(c);
    var act = data.supplements.filter(function (s) { return s.status === "active" && (!g || s.groupId === g); });
    openModal("<h2>교체 후보로 지정</h2><p class='soft'>'" + esc(c.name) + "'를 어떤 영양제의 다음 제품으로 지정할까요?</p>" +
      (act.length ? act.map(function (s, i) { return "<label class='opt'><input type='radio' name='t' value='" + s.id + "'" + (i === 0 ? " checked" : "") + "><div><b>" + esc(s.name) + "</b><div class='why'>" + esc(groupName(s.groupId)) + (swapDue(s) ? " · 교체 " + fmtDate(swapDue(s)) : "") + "</div></div></label>"; }).join("") : "<div class='warnbox'>같은 그룹에서 복용중인 영양제가 없습니다. 후보의 그룹을 확인하세요.</div>") +
      "<div class='row-end'><button class='btn' data-m='no'>취소</button><button class='btn btn-primary' data-m='ok'" + (act.length ? "" : " disabled") + ">지정</button></div>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("[data-m=ok]").onclick = function () { var r = box.querySelector("input[name=t]:checked"); if (!r) return; var s = get("supplements", r.value); s.nextRef = "cand:" + c.id; upsert("supplements", s); saveData(); closeModal(); toast("'" + s.name + "'의 다음 제품으로 지정했습니다."); render(); };
    });
  }

  // ---------------------------------------------------------------- S9 병원약
  var medHosp = null;
  function visitMedsText(v) {
    var names = (v.medIds || []).map(function (id) { var m = get("medications", id); return m ? m.name : null; }).filter(Boolean);
    var t = names.join(", ") + (names.length && v.days ? " (" + v.days + "일분)" : "");
    return [t, v.prescription || ""].filter(Boolean).join(" · ");
  }
  var hlHosp = "";
  function viewMeds() {
    var hs = sortedHospitals();
    var h = header("병원진료", "<button class='btn btn-primary' data-act='hosp-add'>+ 병원 추가</button>",
      "병원별 진료 기록입니다. 표의 어느 칸을 눌러도 그 진료의 전체 내용(처방전 포함)이 보입니다.");
    if (!hs.length) return h + "<div class='empty'>[+ 병원 추가]로 병원과 첫 진료 기록을 함께 넣으세요.</div>";
    h += hs.map(function (hp) {
      var vs = data.visits.filter(function (v) { return v.hospitalId === hp.id; }).sort(function (a, b) { return a.date < b.date ? 1 : -1; });
      var ms = data.medications.filter(function (m) { return m.hospitalId === hp.id; }).sort(function (a, b) { return (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || a.name.localeCompare(b.name, "ko"); });
      var g = "<section class='hosp-group" + (hp.id === hlHosp ? " hl" : "") + "' id='hosp-" + hp.id + "'><div class='hosp-head'><div><h3>🏥 " + esc(hp.name) + "</h3><div class='muted'>" + (hp.dept ? esc(hp.dept) + " · " : "") + (hp.nextVisit ? "예약 <b>" + fmtDate(hp.nextVisit) + "</b> " + dday(hp.nextVisit) : "예약 없음") + "</div></div>" +
        "<div class='row'><a class='btn btn-sm btn-primary' href='#/visit-new?h=" + hp.id + "'>+ 진료 기록</a></div></div>";
      g += vs.length ? "<div class='table-wrap'><table class='t click-rows'><tr><th>병원명</th><th>진료과</th><th>진료일</th><th>증상</th><th>처방전</th><th>진료비</th><th>약값</th></tr>" + vs.map(function (v) {
        var rx = visitMedsText(v);
        return "<tr data-act='visit-open' data-id='" + v.id + "'><td>" + esc(hp.name) + "</td><td>" + esc(v.dept || hp.dept || "-") + "</td><td class='nowrap'>" + fmtDate(v.date) + "</td><td><div class='clip'>" + esc(v.symptom || "-") + "</div></td><td><div class='clip'>" + (rx ? esc(rx) : "-") + ((v.images || []).length ? " 📷" : "") + "</div></td><td class='nowrap'>" + (clinicFee(v) ? won(clinicFee(v)) : "-") + "</td><td class='nowrap'>" + (drugFee(v) ? won(drugFee(v)) : "-") + "</td></tr>";
      }).join("") + "</table></div>" : "<div class='empty' style='padding:14px'>진료 기록이 없습니다. [+ 진료 기록]으로 진료일·증상·처방을 남기세요.</div>";
      return g + "</section>";
    }).join("");
    h += "<p class='hint'>영양제와 같이 먹어도 되는지는 <a href='#/check'>⚖️ 영향성 체크</a>에서 볼 수 있습니다 (일반 자료 기반 참고용, 최종 판단은 의사·약사).</p>";
    return h;
  }
  function visitOpen(id) {
    var v = get("visits", id); if (!v) return;
    var hp = get("hospitals", v.hospitalId) || {};
    var meds = (v.medIds || []).map(function (i) { return get("medications", i); }).filter(Boolean);
    var body = dlRows([["병원명", esc(hp.name || "-")], ["진료과", esc(v.dept || hp.dept || "")], ["진료일", fmtDate(v.date)], ["진료비", clinicFee(v) ? won(clinicFee(v)) : ""], ["약값", drugFee(v) ? won(drugFee(v)) : ""], ["증상", v.symptom ? "<span style='white-space:pre-line'>" + esc(v.symptom) + "</span>" : ""],
      ["처방약", meds.length ? meds.map(function (m) { var ro = medRunOut(m); return "<div class='rx'><button type='button' class='linklike' data-m='med' data-id='" + m.id + "'>💊 <b>" + esc(m.name) + "</b></button>" + (m.effect ? "<div>" + esc(m.effect) + "</div>" : "") + "<div class='muted'>" + esc(doseText(m)) + (ro ? " · " + fmtDate(m.prescribedDate) + " ~ " + fmtDate(ro) : "") + "</div>" + (m.caution ? "<div class='muted'>⚠ " + esc(m.caution) + "</div>" : "") + "</div>"; }).join("") + (v.days ? "<div class='muted'>" + v.days + "일분</div>" : "") : ""],
      ["처방전 내용", v.prescription ? "<span style='white-space:pre-line'>" + esc(v.prescription) + "</span>" : ""], ["다음 진료", v.nextVisit ? fmtDate(v.nextVisit) : ""], ["메모", v.note ? "<span style='white-space:pre-line'>" + esc(v.note) + "</span>" : ""]]) +
      photosHtml(v.images);
    detailModal("🏥 " + esc(hp.name || "") + " · " + fmtDate(v.date), body, { edit: "#/visit-edit/" + v.id,
      bind: function (box) { $all("[data-m=med]", box).forEach(function (b) { b.onclick = function () { closeModal(); medOpen(b.getAttribute("data-id")); }; }); },
      onDel: function () { confirmBox("진료 기록 삭제", fmtDate(v.date) + " 진료 기록을 지울까요?", "삭제", function () { remove("visits", id); saveData(); toast("삭제했습니다."); render(); }, true); } });
  }
  function medOpen(id) {
    var m = get("medications", id); if (!m) return;
    var ro = medRunOut(m), left = ro ? daysBetween(today(), ro) + 1 : null;
    var body = dlRows([["병원", esc(hospitalName(m.hospitalId))], ["성분 · 함량", esc(m.ingredient || "")], ["효능", esc(m.effect || "")], ["복용 방법", esc(doseText(m))], ["주의사항", m.caution ? "⚠ " + esc(m.caution) : ""],
      ["처방", ro ? fmtDate(m.prescribedDate) + " · " + m.prescribedDays + "일분 · 약 종료 " + fmtDate(ro) + (left > 0 ? " (남은 " + left + "일)" : " (종료)") : (m.prescribedDate ? fmtDate(m.prescribedDate) + " <span class='badge warn'>처방 일수 입력 필요</span>" : "<span class='badge warn'>처방일·처방 일수 입력 필요</span>")],
      ["이전 처방", (m.history || []).length ? m.history.slice().reverse().map(function (x) { return fmtDate(x.date) + (x.days ? " · " + x.days + "일분" : ""); }).join("<br>") : ""], ["상태", m.status === "active" ? "복용중" : "중단" + (m.stoppedDate ? " (" + fmtDate(m.stoppedDate) + ")" : "") + (m.stopReason ? "<div class='muted'>" + esc(m.stopReason) + "</div>" : "")],
      ["영양제와 함께", m.status === "active" ? "<a href='#/check'>⚖️ 영향성 체크에서 보기 ›</a>" : ""]]);
    detailModal("💊 " + esc(m.name), body, { edit: "#/med-edit/" + m.id,
      extra: "<button type='button' class='btn' data-m='renew'>처방 갱신</button><button type='button' class='btn' data-m='tg'>" + (m.status === "active" ? "중단" : "다시 복용") + "</button>",
      onDel: function () { confirmBox("처방약 삭제", "'" + m.name + "'을 지울까요?", "삭제", function () { remove("medications", id); saveData(); toast("삭제했습니다."); render(); }, true); },
      bind: function (box) {
        box.querySelector("[data-m=renew]").onclick = function () { closeModal(); renewModal(id); };
        box.querySelector("[data-m=tg]").onclick = function () { m.status = m.status === "active" ? "stopped" : "active"; if (m.status === "stopped") m.stoppedDate = today(); else { m.stoppedDate = ""; m.stopReason = ""; } upsert("medications", m); saveData(); closeModal(); toast(m.status === "active" ? "다시 복용으로 바꿨습니다." : "중단했습니다."); render(); };
      } });
  }
  function viewVisitForm(id, q) {
    var v = id ? get("visits", id) : null;
    if (id && !v) return "<div class='empty'>진료 기록을 찾을 수 없습니다.</div>";
    var hs = sortedHospitals(), newH = !hs.length || (!v && q && q.new);
    var hid = v ? v.hospitalId : (newH ? "__new" : ((q && q.h) || hs[0].id)), hp = get("hospitals", hid) || {};
    v = v || { hospitalId: hid, dept: hp.dept || "", date: today(), symptom: "", medIds: [], days: "", prescription: "", nextVisit: "", note: "", images: [] };
    kbImgs = (v.images || []).slice();
    var h = header(id ? "진료 기록 수정" : "진료 기록 추가", "<a class='btn btn-text' href='#/meds'>취소</a>", newH ? "새 병원과 첫 진료 기록을 한 번에 넣습니다." : "진료 내용과 처방을 남깁니다. 처방약을 고르고 처방 일수를 넣으면 그 약의 처방 정보도 함께 바뀝니다.");
    h += "<form class='form' id='visit-form' autocomplete='off'>" +
      "<div class='four'><div class='field'><label>병원명 <span class='req'>*</span></label><select class='input' name='hospitalId'>" + hs.map(function (x) { return "<option value='" + x.id + "'" + (x.id === v.hospitalId ? " selected" : "") + ">" + esc(x.name) + "</option>"; }).join("") + "<option value='__new'" + (v.hospitalId === "__new" ? " selected" : "") + ">✏️ 새 병원 입력…</option></select>" +
      "<input class='input' name='newHosp' placeholder='병원 이름' style='margin-top:6px" + (v.hospitalId === "__new" ? "' required" : ";display:none'") + "></div>" +
      "<div class='field'><label>진료과</label><input class='input' name='dept' value='" + esc(v.dept || "") + "'></div>" +
      "<div class='field'><label>진료일 <span class='req'>*</span></label><input class='input' type='date' name='date' required value='" + esc(v.date) + "'></div>" +
      "<div class='field'><label>진료비(원)</label><div class='two-mini'><input class='input' type='number' min='0' name='fee' value='" + esc(v.fee == null ? "" : v.fee) + "' placeholder='진료비'><input class='input' type='number' min='0' name='drugFee' value='" + esc(v.drugFee == null ? "" : v.drugFee) + "' placeholder='약값'></div><div class='hint'>왼쪽 진료비 · 오른쪽 약값(약국)</div></div></div>" +
      "<div class='field'><label>증상</label><textarea class='input' name='symptom' rows='3' placeholder='예: 2주 전부터 어지러움, 혈압 확인'>" + esc(v.symptom || "") + "</textarea></div>" +
      "<fieldset class='buybox'><legend>처방전</legend><div class='field'><label>처방약 (이 병원 약에서 고르기)</label><div id='visit-meds'>" + visitMedChecks(v.hospitalId, v.medIds || []) + "</div>" +
      "<div class='add-med'><input class='input' id='new-med' placeholder='새 처방약 이름 (예: ○○정 10mg)'><button type='button' class='btn btn-sm' id='new-med-btn'>+ 처방약 추가</button></div><div class='hint'>추가한 약은 자동으로 체크됩니다. 복용 방법 등은 진료 기록 창에서 약 이름을 눌러 고칠 수 있습니다.</div></div>" +
      "<div class='two'><div class='field'><label>처방 일수</label><input class='input' type='number' min='1' name='days' value='" + esc(v.days || "") + "' placeholder='예: 90'><div class='hint'>고른 약의 처방일은 진료일로 바뀝니다. 일수를 넣으면 약 떨어지는 날도 계산됩니다.</div></div>" +
      "<div class='field'><label>다음 진료일</label><input class='input' type='date' name='nextVisit' value='" + esc(v.nextVisit || "") + "'><div class='hint'>예약이 있을 때만 넣으세요. 홈에 예약으로 보입니다.</div></div></div>" +
      "<div class='field'><label>처방전 내용 (목록에 없는 약, 검사 등)</label><textarea class='input' name='prescription' rows='2'>" + esc(v.prescription || "") + "</textarea></div>" + imgPickerHtml("처방전 · 검사지 사진") + "</fieldset>" +
      "<div class='field'><label>메모</label><textarea class='input' name='note' rows='2'>" + esc(v.note || "") + "</textarea></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button><a class='btn btn-text' href='#/meds'>취소</a></div></form>";
    return h;
  }
  function visitMedChecks(hid, sel) {
    var ms = data.medications.filter(function (m) { return m.hospitalId === hid; }).sort(function (a, b) { return a.name.localeCompare(b.name, "ko"); });
    return ms.length ? "<div class='checks'>" + ms.map(function (m) { return "<label class='check'><input type='checkbox' name='med' value='" + m.id + "'" + (sel.indexOf(m.id) >= 0 ? " checked" : "") + "> " + esc(m.name) + (m.status !== "active" ? " <span class='muted'>(중단)</span>" : "") + "</label>"; }).join("") + "</div>" : "<div class='hint'>이 병원에 등록된 처방약이 없습니다. 아래 칸에 이름을 넣고 [+ 처방약 추가]를 누르세요.</div>";
  }
  function bindVisitForm(id) {
    var f = $("#visit-form"); if (!f) return;
    var nm = $("#new-med"), nb = $("#new-med-btn");
    function addMed() {
      var name = nm.value.trim(); if (!name) { nm.focus(); return; }
      var hid = f.elements.namedItem("hospitalId").value;
      if (hid === "__new") { var nh = { id: uid("h"), name: (f.elements.namedItem("newHosp").value || "").trim() || "새 병원", dept: (f.elements.namedItem("dept").value || "").trim(), nextVisit: "" }; upsert("hospitals", nh); hid = nh.id;
        var sel = f.elements.namedItem("hospitalId"), op = document.createElement("option"); op.value = hid; op.textContent = nh.name; sel.insertBefore(op, sel.lastElementChild); sel.value = hid; f.elements.namedItem("newHosp").style.display = "none"; f.elements.namedItem("newHosp").required = false; }
      var keep = $all("input[name=med]:checked", f).map(function (c) { return c.value; });
      var m = { id: uid("m"), hospitalId: hid, name: name, doseTimes: 1, doseUnits: 1, status: "active" }; upsert("medications", m); saveData();
      keep.push(m.id); $("#visit-meds").innerHTML = visitMedChecks(hid, keep); nm.value = ""; toast("처방약을 추가했습니다.");
    }
    nb.onclick = addMed; nm.onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); addMed(); } };
    bindImgPicker();
    f.elements.namedItem("hospitalId").onchange = function () {
      var hp = get("hospitals", this.value), nh = f.elements.namedItem("newHosp"), isNew = this.value === "__new";
      nh.style.display = isNew ? "" : "none"; nh.required = isNew; if (isNew) nh.focus();
      $("#visit-meds").innerHTML = visitMedChecks(this.value, []); f.elements.namedItem("dept").value = hp ? (hp.dept || "") : "";
    };
    f.onsubmit = function (e) {
      e.preventDefault();
      function fv(n) { var el = f.elements.namedItem(n); return el && el.value != null ? String(el.value).trim() : ""; }
      var v = id ? get("visits", id) : { id: uid("v") };
      v.hospitalId = fv("hospitalId"); v.dept = fv("dept");
      if (v.hospitalId === "__new") { var nh = { id: uid("h"), name: fv("newHosp") || "새 병원", dept: v.dept, nextVisit: "" }; upsert("hospitals", nh); v.hospitalId = nh.id; } v.date = fv("date") || today(); v.symptom = trimLines(fv("symptom"));
      v.medIds = $all("input[name=med]:checked", f).map(function (c) { return c.value; }); v.days = +fv("days") || null;
      v.fee = fv("fee") === "" ? null : +fv("fee"); v.drugFee = fv("drugFee") === "" ? null : +fv("drugFee"); v.prescription = trimLines(fv("prescription")); v.nextVisit = fv("nextVisit"); v.note = trimLines(fv("note")); v.images = kbImgs.slice();
      upsert("visits", v);
      v.medIds.forEach(function (mid) {
        var m = get("medications", mid); if (!m) return;
        if (m.prescribedDate && m.prescribedDate !== v.date) { m.history = m.history || []; m.history.push({ date: m.prescribedDate, days: m.prescribedDays }); }
        m.prescribedDate = v.date; if (v.days) m.prescribedDays = v.days; m.status = "active"; upsert("medications", m);
      });
      var noDays = v.medIds.filter(function (mid) { var m = get("medications", mid); return m && !m.prescribedDays; }).length;
      var hp = get("hospitals", v.hospitalId);
      if (hp && ((v.nextVisit && hp.nextVisit !== v.nextVisit) || (!hp.dept && v.dept))) { if (v.nextVisit) hp.nextVisit = v.nextVisit; if (!hp.dept && v.dept) hp.dept = v.dept; upsert("hospitals", hp); }
      saveData(); toast(noDays ? "저장했습니다. 처방 일수를 넣어야 약 떨어지는 날을 알 수 있습니다." : "저장했습니다."); location.hash = "#/meds";
    };
  }
  function viewMedForm(id, q) {
    var m = id ? get("medications", id) : null;
    if (id && !m) return "<div class='empty'>약을 찾을 수 없습니다.</div>";
    var v = m || { hospitalId: (q && q.h) || (sortedHospitals()[0] || {}).id, name: "", ingredient: "", effect: "", doseTimes: 1, doseUnits: 1, timing: "아침 식후", caution: "", prescribedDate: "", prescribedDays: "" };
    var h = header(m ? "처방약 수정" : "처방약 추가", "<a class='btn btn-text' href='#/meds'>취소</a>", "복약 안내문 내용을 그대로 옮겨 적으세요.");
    h += "<form class='form' id='med-form'><div class='field'><label>병원</label><select class='input' name='hospitalId'>" + sortedHospitals().map(function (x) { return "<option value='" + x.id + "'" + (x.id === v.hospitalId ? " selected" : "") + ">" + esc(x.name) + "</option>"; }).join("") + "</select></div>" +
      "<div class='field'><label>약품명 <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(v.name) + "'></div>" +
      "<div class='two'><div class='field'><label>성분 · 함량</label><input class='input' name='ingredient' value='" + esc(v.ingredient || "") + "'></div><div class='field'><label>효능</label><input class='input' name='effect' value='" + esc(v.effect || "") + "'></div></div>" +
      "<div class='field'><label>복용 방법</label><div class='three'><div><input class='input' type='number' min='1' name='doseTimes' value='" + esc(v.doseTimes) + "'><div class='hint'>1일 횟수</div></div><div><input class='input' type='number' min='0.5' step='0.5' name='doseUnits' value='" + esc(v.doseUnits) + "'><div class='hint'>1회 정 수</div></div><div><input class='input' name='timing' value='" + esc(v.timing || "") + "' list='timing-list2'><div class='hint'>시간대</div></div></div><datalist id='timing-list2'><option>아침 식전</option><option>아침 식후</option><option>점심 식후</option><option>저녁 식후</option><option>취침 전</option></datalist></div>" +
      "<div class='field'><label>주의사항</label><textarea class='input' name='caution'>" + esc(v.caution || "") + "</textarea></div>" +
      "<div class='two'><div class='field'><label>처방일</label><input class='input' type='date' name='prescribedDate' value='" + esc(v.prescribedDate || "") + "'></div><div class='field'><label>처방 일수</label><input class='input' type='number' min='1' name='prescribedDays' value='" + esc(v.prescribedDays || "") + "' placeholder='예: 90'></div></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button><a class='btn btn-text' href='#/meds'>취소</a></div></form>";
    return h;
  }
  function bindMedForm(id) {
    var f = $("#med-form"); if (!f) return;
    f.onsubmit = function (e) {
      e.preventDefault();
      var m = id ? get("medications", id) : { id: uid("m"), status: "active", history: [] };
      ["hospitalId", "name", "ingredient", "effect", "timing", "caution", "prescribedDate"].forEach(function (k) { m[k] = f[k].value.trim(); });
      m.doseTimes = +f.doseTimes.value || 1; m.doseUnits = +f.doseUnits.value || 1; m.prescribedDays = +f.prescribedDays.value || null;
      upsert("medications", m); saveData(); medHosp = m.hospitalId; toast("저장했습니다."); location.hash = "#/meds";
    };
  }
  function hospModal(id) {
    var hp = id ? get("hospitals", id) : null, v = hp || { name: "", dept: "", nextVisit: "" };
    openModal("<h2>" + (hp ? "병원 정보" : "병원 추가") + "</h2><form class='form' id='hf'><div class='field'><label>병원 이름 <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(v.name) + "'></div>" +
      "<div class='field'><label>진료과</label><input class='input' name='dept' value='" + esc(v.dept || "") + "'></div><div class='field'><label>다음 진료일</label><input class='input' type='date' name='nextVisit' value='" + esc(v.nextVisit || "") + "'></div>" +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>저장</button></div></form>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("#hf").onsubmit = function (e) { e.preventDefault(); var f = e.target, o = hp || { id: uid("h") }; o.name = f.name.value.trim(); o.dept = f.dept.value.trim(); o.nextVisit = f.nextVisit.value; upsert("hospitals", o); saveData(); medHosp = o.id; closeModal(); render(); };
    });
  }
  function renewModal(id) {
    var m = get("medications", id);
    openModal("<h2>처방 갱신: " + esc(m.name) + "</h2><p class='soft'>새로 받은 처방의 날짜와 일수를 넣으세요. 이전 처방은 이력으로 남습니다.</p><form class='form' id='rf'><div class='two'><div class='field'><label>처방일</label><input class='input' type='date' name='d' value='" + today() + "' required></div><div class='field'><label>처방 일수</label><input class='input' type='number' min='1' name='n' value='" + esc(m.prescribedDays || "") + "' required></div></div>" +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>저장</button></div></form>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      box.querySelector("#rf").onsubmit = function (e) { e.preventDefault(); var f = e.target; m.history = m.history || []; if (m.prescribedDate) m.history.push({ date: m.prescribedDate, days: m.prescribedDays }); m.prescribedDate = f.d.value; m.prescribedDays = +f.n.value; m.status = "active"; upsert("medications", m); saveData(); closeModal(); toast("처방을 갱신했습니다. 약 종료 " + fmtDate(medRunOut(m))); render(); };
    });
  }

  // ---------------------------------------------------------------- S10 건강 기록
  var logQuery = "", logDraft = "";
  // 예전 기록(제목·수치 등)도 한 덩어리 내용으로 보여준다
  function logText(l) {
    var parts = [];
    if (l.title && (l.body || "").indexOf(l.title) !== 0) parts.push(l.title);
    if (l.body) parts.push(l.body);
    if (l.value) parts.push("수치: " + l.value);
    return parts.join("\n");
  }
  function hilite(text, q) {
    var t = esc(text); if (!q) return t;
    var words = q.split(/\s+/).filter(Boolean).map(function (w) { return esc(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); });
    return words.length ? t.replace(new RegExp("(" + words.join("|") + ")", "gi"), "<mark>$1</mark>") : t;
  }
  function viewLogs() {
    var h = header("건강 기록", "", "그날의 몸 상태를 메모처럼 남깁니다. 나중에 증상으로 찾아볼 수 있습니다.");
    h += "<form class='card log-quick' id='log-quick'><div class='log-quick-row'><input class='input' type='date' name='date' value='" + today() + "' max='" + today() + "' required>" +
      "<textarea class='input' name='body' rows='2' placeholder='예: 아침에 두통, 오후에 좋아짐' required>" + esc(logDraft) + "</textarea><button class='btn btn-primary' type='submit'>기록</button></div></form>";
    h += searchBox("log-q", "🔍 증상·단어로 찾기 (예: 두통, 소화, 어지러움)", logQuery);
    h += "<div id='log-results'>" + logResults() + "</div>";
    return h;
  }
  function logResults() {
    var words = norm(logQuery).split(/\s+/).filter(Boolean), h = "";
    var items = data.healthLogs.filter(function (l) { var t = norm(logText(l)); return words.every(function (w) { return t.indexOf(w) >= 0; }); })
      .sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : (a.createdAt < b.createdAt ? 1 : -1)); });
    h += "<div class='log-count muted'>" + (words.length ? "'" + esc(logQuery.trim()) + "' 찾은 기록 " + items.length + "건" : "전체 " + items.length + "건") + "</div>";
    var lastM = "";
    h += "<div id='log-list'>" + (items.length ? items.map(function (l) {
      var mm = (l.date || "").slice(0, 7), head = "";
      if (mm !== lastM) { lastM = mm; head = "<div class='log-month'>" + mm.replace("-", "년 ") + "월</div>"; }
      return head + "<div class='log-row'><div class='log-date'>" + fmtDate(l.date).slice(5) + " <span>(" + "일월화수목금토".charAt(new Date(l.date + "T00:00:00").getDay()) + ")</span></div>" +
        "<div class='log-body'>" + hilite(logText(l), logQuery.trim()) + "</div>" +
        "<div class='log-acts'><a class='btn btn-sm btn-text' href='#/log-edit/" + l.id + "'>수정</a><button class='btn btn-sm btn-text' data-act='log-del' data-id='" + l.id + "'>삭제</button></div></div>";
    }).join("") : "<div class='empty'>" + (words.length ? "찾는 기록이 없습니다." : "아직 기록이 없습니다. 위 칸에 오늘 몸 상태를 적어 보세요.") + "</div>") + "</div>";
    return h;
  }
  // 검색칸: 입력칸은 그대로 두고 결과만 바꾼다 (한글 조합 유지). 오른쪽 ✕ 로 지우기
  function searchBox(id, ph, val) {
    return "<div class='search-wrap'><input class='input search' id='" + id + "' placeholder='" + esc(ph) + "' value='" + esc(val || "") + "'><button type='button' class='search-clear' data-act='search-clear' data-id='" + id + "' title='검색어 지우기'" + (val ? "" : " hidden") + ">✕</button></div>";
  }
  function bindSearch(inputSel, setQ, resultSel, draw) {
    var el = $(inputSel); if (!el) return;
    el.addEventListener("input", function () { setQ(el.value); $(resultSel).innerHTML = draw(); var c = el.parentNode.querySelector(".search-clear"); if (c) c.hidden = !el.value; });
  }
  // 목록 한 줄 (식단·운동·상비약·처방약 공통): 누르면 상세 창
  function listRow(o) {
    return "<button type='button' class='kb-row' data-act='" + o.act + "'" + (o.g ? " data-g='" + o.g + "'" : "") + " data-id='" + o.id + "'>" +
      (o.thumb ? "<img class='kb-thumb' src='" + o.thumb + "' alt=''>" : (o.icon ? "<div class='kb-ico'>" + o.icon + "</div>" : "")) +
      "<div class='kb-row-text'><div class='kb-row-title'>" + o.title + "</div>" + (o.sub ? "<div class='kb-row-sub'>" + o.sub + "</div>" : "") + (o.line ? "<div class='kb-row-ingr'>" + o.line + "</div>" : "") + "</div>" +
      (o.badge || "") + "<span class='kb-go'>›</span></button>";
  }
  // 상세 창 (모든 메뉴 공통 버튼 순서: 삭제 · 수정 · 닫기, 그 외 동작은 왼쪽)
  function detailModal(title, bodyHtml, opt) {
    opt = opt || {};
    var h = "<h2>" + title + "</h2>" + bodyHtml + "<div class='row-end detail-btns'>" + (opt.extra || "") +
      (opt.onDel ? "<button type='button' class='btn btn-danger' data-m='del'>삭제</button>" : "") + (opt.edit ? "<a class='btn' href='" + opt.edit + "' data-m='edit'>수정</a>" : "") + "<button type='button' class='btn btn-primary' data-m='no'>닫기</button></div>";
    openModal(h, function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      var e = box.querySelector("[data-m=edit]"); if (e) e.onclick = function () { closeModal(); };
      var d = box.querySelector("[data-m=del]"); if (d) d.onclick = function () { closeModal(); opt.onDel(); };
      if (opt.bind) opt.bind(box);
    });
  }
  function dlRows(rows) { return "<dl class='kv'>" + rows.filter(function (r) { return r[1] !== "" && r[1] != null; }).map(function (r) { return "<dt>" + r[0] + "</dt><dd>" + r[1] + "</dd>"; }).join("") + "</dl>"; }
  function photosHtml(list) { return (list || []).length ? "<div class='kb-photos'>" + list.map(function (u) { return "<img src='" + u + "' alt=''>"; }).join("") + "</div>" : ""; }
  function viewLogForm(id) {
    var l = id ? get("healthLogs", id) : null;
    if (id && !l) return "<div class='empty'>기록을 찾을 수 없습니다.</div>";
    var v = l ? { date: l.date, body: logText(l) } : { date: today(), body: "" };
    var h = header(l ? "건강 기록 수정" : "건강 기록 추가", "<a class='btn btn-text' href='#/logs'>취소</a>");
    h += "<form class='form' id='log-form'><div class='field'><label>날짜 <span class='req'>*</span></label><input class='input' type='date' name='date' required max='" + today() + "' value='" + esc(v.date) + "' style='max-width:220px'></div>" +
      "<div class='field'><label>내용 <span class='req'>*</span></label><textarea class='input' name='body' rows='8' required placeholder='증상, 병원 다녀온 일, 컨디션 등 자유롭게'>" + esc(v.body) + "</textarea></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button>" + (l ? "<button class='btn btn-danger' type='button' data-act='log-del' data-id='" + l.id + "'>삭제</button>" : "") + "<a class='btn btn-text' href='#/logs'>취소</a></div></form>";
    return h;
  }
  function saveLog(l, date, body) {
    l.date = date; l.body = trimLines(body); l.title = ""; l.value = ""; l.kind = l.kind || "etc";
    upsert("healthLogs", l); saveData();
  }
  function bindLogForm(id) {
    var f = $("#log-form"); if (!f) return;
    f.onsubmit = function (e) {
      e.preventDefault();
      if (!f.body.value.trim()) return;
      saveLog(id ? get("healthLogs", id) : { id: uid("l") }, f.date.value, f.body.value);
      toast("저장했습니다."); location.hash = "#/logs";
    };
  }


  // ---------------------------------------------------------------- 상비약 (아플 때 먹는 약)
  var otcQuery = "", otcTab = "have";
  function otcExpiryText(o) {
    if (!o.expiry) return "";
    var d = daysBetween(today(), o.expiry);
    return "<span class='" + (d < 0 ? "due" : (d <= 30 ? "due" : "")) + "'>유효기간 " + fmtDate(o.expiry) + " (" + (d < 0 ? "지남" : dday(o.expiry)) + ")</span>";
  }
  function viewOtc() {
    var h = header("상비약", "<a class='btn btn-primary' href='#/otc-new'>+ 약 추가</a>", "아플 때 먹는 약(감기약, 진통제, 소화제 등)을 정리합니다. 먹은 날과 증상은 [건강 기록]에 남기세요.");
    h += "<div class='tabs'>" + [["have", "가지고 있음"], ["used", "다 먹음 · 버림"], ["all", "전체"]].map(function (t) {
      var n = data.otcMeds.filter(function (o) { return t[0] === "all" || (o.status || "have") === t[0]; }).length;
      return "<button class='tab" + (otcTab === t[0] ? " active" : "") + "' data-act='otc-tab' data-id='" + t[0] + "'>" + t[1] + " " + n + "</button>";
    }).join("") + "</div>";
    h += searchBox("otc-q", "🔍 약 이름·증상으로 찾기 (예: 두통, 감기)", otcQuery);
    return h + "<div id='otc-results'>" + otcResults() + "</div>";
  }
  function otcResults() {
    var words = norm(otcQuery).split(/\s+/).filter(Boolean);
    var items = data.otcMeds.filter(function (o) { return (otcTab === "all" || (o.status || "have") === otcTab) && words.every(function (w) { return norm([o.name, o.ingredient, o.effect, o.dose, o.caution, o.note].join(" ")).indexOf(w) >= 0; }); })
      .sort(function (a, b) { return a.name.localeCompare(b.name, "ko"); });
    if (!items.length) return "<div class='empty'>" + (words.length ? "찾는 약이 없습니다." : "등록된 약이 없습니다. [+ 약 추가]로 넣으세요.") + "</div>";
    var q = otcQuery.trim();
    return (words.length ? "<div class='log-count muted'>'" + esc(q) + "' 찾은 약 " + items.length + "개</div>" : "") + "<div class='kb-list'>" + items.map(function (o) {
      var d = o.expiry ? daysBetween(today(), o.expiry) : null;
      return listRow({ act: "otc-open", id: o.id, title: hilite(o.name, q), sub: o.effect ? "효능: " + hilite(o.effect, q) : "", line: o.dose ? hilite(o.dose, q) : "",
        badge: (o.status || "have") === "used" ? "<span class='badge stopped'>다 먹음</span>" : (d != null && d <= 30 ? "<span class='badge warn'>" + (d < 0 ? "유효기간 지남" : "유효기간 " + dday(o.expiry)) + "</span>" : "") });
    }).join("") + "</div>";
  }
  function otcOpen(id) {
    var o = get("otcMeds", id); if (!o) return;
    var body = dlRows([["효능", esc(o.effect || "")], ["성분 · 함량", esc(o.ingredient || "")], ["복용 방법", esc(o.dose || "")], ["주의사항", o.caution ? "⚠ " + esc(o.caution) : ""],
      ["구매일", o.buyDate ? fmtDate(o.buyDate) : ""], ["구매처", esc(o.store || "")], ["금액", o.price ? won(o.price) : ""], ["유효기간", o.expiry ? otcExpiryText(o) : ""], ["상태", (o.status || "have") === "have" ? "가지고 있음" : "다 먹음 · 버림"], ["메모", o.note ? "<span style='white-space:pre-line'>" + esc(o.note) + "</span>" : ""]]);
    detailModal(esc(o.name), body, { edit: "#/otc-edit/" + o.id, extra: "<button type='button' class='btn' data-m='tg'>" + ((o.status || "have") === "have" ? "다 먹음으로" : "다시 있음으로") + "</button>",
      onDel: function () { confirmBox("상비약 삭제", "'" + o.name + "'을 지울까요?", "삭제", function () { remove("otcMeds", id); saveData(); toast("삭제했습니다."); render(); }, true); },
      bind: function (box) { box.querySelector("[data-m=tg]").onclick = function () { o.status = (o.status || "have") === "have" ? "used" : "have"; upsert("otcMeds", o); saveData(); closeModal(); render(); }; } });
  }
  function viewOtcForm(id) {
    var o = id ? get("otcMeds", id) : null;
    if (id && !o) return "<div class='empty'>약을 찾을 수 없습니다.</div>";
    var v = o || { name: "", ingredient: "", effect: "", dose: "", caution: "", buyDate: today(), store: "", price: "", expiry: "", note: "" };
    var h = header(o ? "상비약 수정" : "상비약 추가", "<a class='btn btn-text' href='#/otc'>취소</a>", "약 상자나 설명서 내용을 옮겨 적으세요.");
    h += "<form class='form' id='otc-form' autocomplete='off'>" +
      "<div class='field'><label>약 이름 <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(v.name) + "' placeholder='예: 타이레놀정 500mg'></div>" +
      "<div class='two'><div class='field'><label>효능 (언제 먹나)</label><input class='input' name='effect' value='" + esc(v.effect || "") + "' placeholder='예: 두통, 치통, 해열'></div>" +
      "<div class='field'><label>성분 · 함량</label><input class='input' name='ingredient' value='" + esc(v.ingredient || "") + "'></div></div>" +
      "<div class='field'><label>복용 방법</label><input class='input' name='dose' value='" + esc(v.dose || "") + "' placeholder='예: 1회 1~2정, 4~6시간 간격, 하루 최대 8정'></div>" +
      "<div class='field'><label>주의사항</label><input class='input' name='caution' value='" + esc(v.caution || "") + "' placeholder='예: 술 마신 날은 먹지 않기'></div>" +
      "<fieldset class='buybox'><legend>구매 정보</legend><div class='four'>" +
      "<div class='field'><label>구매일</label><input class='input' type='date' name='buyDate' max='" + today() + "' value='" + esc(v.buyDate || "") + "'></div>" +
      "<div class='field'><label>금액(원)</label><input class='input' type='number' min='0' name='price' value='" + esc(v.price == null ? "" : v.price) + "'></div>" +
      "<div class='field'><label>구매처</label>" + storeField(v.store || "", false) + "</div>" +
      "<div class='field'><label>유효기간</label><input class='input' type='date' name='expiry' value='" + esc(v.expiry || "") + "'></div></div></fieldset>" +
      "<div class='field'><label>메모</label><textarea class='input' name='note' rows='3'>" + esc(v.note || "") + "</textarea></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button>" + (o ? "<button class='btn btn-danger' type='button' data-act='otc-del' data-id='" + o.id + "'>삭제</button>" : "") + "<a class='btn btn-text' href='#/otc'>취소</a></div></form>";
    return h;
  }
  function bindOtcForm(id) {
    var f = $("#otc-form"); if (!f) return;
    f.onsubmit = function (e) {
      e.preventDefault();
      var o = id ? get("otcMeds", id) : { id: uid("o"), status: "have" };
      ["name", "ingredient", "effect", "dose", "caution", "buyDate", "store", "expiry"].forEach(function (k) { o[k] = f[k].value.trim(); });
      o.price = f.price.value === "" ? null : +f.price.value; o.note = trimLines(f.note.value);
      upsert("otcMeds", o); saveData(); toast("저장했습니다."); location.hash = "#/otc";
    };
  }

  // ---------------------------------------------------------------- 식단 · 운동 방법 (목록은 제목만, 누르면 자세히, 사진 추가)
  var KB = {
    meals: { title: "식단", sub: "용도별 음식과 조리 방법을 적어 둡니다. 제목을 누르면 조리 방법이 보입니다.", hasWhen: true, whenLabel: "용도", whenPh: "예: 아침 식사용", nameLabel: "음식 이름", namePh: "예: 두부브로콜리",
      ingr: true, ingrLabel: "재료", ingrPh: "예: 두부, 브로콜리, 쯔유", stepsLabel: "조리 방법", stepsPh: "한 줄에 한 단계씩 적으세요.\n예:\n쯔유를 넣은 물에 브로콜리를 데친다\n두부는 한입 크기로 썬다",
      presets: ["아침 식사용", "점심 식사용", "저녁 식사용", "간식", "도시락"], addLabel: "+ 식단 추가", searchPh: "🔍 용도·음식·재료로 찾기 (예: 아침, 두부)", tab: "all", q: "" },
    exercises: { title: "운동", sub: "운동 동작을 적어 둡니다. 제목을 누르면 동작과 사진이 보입니다.", hasWhen: false, nameLabel: "제목", namePh: "예: 허리 아플 때 - 고양이 자세",
      ingr: false, stepsLabel: "동작", stepsPh: "한 줄에 한 동작씩 적으세요.\n예:\n네 발로 엎드려 등을 둥글게 말며 숨을 내쉰다\n천천히 허리를 내리며 숨을 들이쉰다 (10회)",
      presets: [], addLabel: "+ 운동 추가", searchPh: "🔍 제목·동작으로 찾기 (예: 허리, 스트레칭)", tab: "all", q: "" }
  };
  function whenIcon(w) {
    w = w || "";
    if (/아침/.test(w)) return "🌅"; if (/점심/.test(w)) return "☀️"; if (/저녁/.test(w)) return "🌙"; if (/간식/.test(w)) return "🍪";
    if (/도시락/.test(w)) return "🍱"; if (/야식/.test(w)) return "🌃"; if (/주말|손님/.test(w)) return "🎉"; return "🍽️";
  }
  function kbTitle(col, x) { return x.name || (col === "exercises" ? x.when : "") || "(제목 없음)"; }
  function kbSteps(text) { return (text || "").split(/\n/).map(function (x) { return x.replace(/^\s*(\d+\s*[).．.]|[-•·])\s*/, "").trim(); }).filter(Boolean); }
  function kbWhens(col) { var seen = {}; data[col].forEach(function (x) { if (x.when) seen[x.when] = 1; }); return Object.keys(seen).sort(function (a, b) { var p = KB[col].presets, ia = p.indexOf(a), ib = p.indexOf(b); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b, "ko"); }); }
  function viewKb(col) {
    var K = KB[col], whens = K.hasWhen ? kbWhens(col) : [];
    if (K.tab !== "all" && whens.indexOf(K.tab) < 0) K.tab = "all";
    var h = header(K.title, "<a class='btn btn-primary' href='#/" + col + "-new'>" + K.addLabel + "</a>", K.sub) + (col === "meals" ? mealModeTabs() : exModeTabs());
    h += "<div class='tabs'>" + [["all", "전체", "📋"]].concat(whens.map(function (w) { return [w, w, whenIcon(w)]; })).map(function (t) {
      var n = data[col].filter(function (x) { return t[0] === "all" || x.when === t[0]; }).length;
      return "<button class='tab" + (K.tab === t[0] ? " active" : "") + "' data-act='kb-tab' data-g='" + col + "' data-id='" + esc(t[0]) + "'>" + t[2] + " " + esc(t[1]) + " " + n + "</button>";
    }).join("") + "</div>";
    h += searchBox("kb-q", K.searchPh, K.q);
    return h + "<div id='kb-results'>" + kbResults(col) + "</div>";
  }
  function kbResults(col) {
    var K = KB[col], q = K.q.trim(), words = norm(q).split(/\s+/).filter(Boolean);
    var items = data[col].filter(function (x) { return (K.tab === "all" || x.when === K.tab) && words.every(function (w) { return norm([x.when, x.name, x.ingredients, x.steps, x.note].join(" ")).indexOf(w) >= 0; }); })
      .sort(function (a, b) { return (K.hasWhen ? (K.presets.indexOf(a.when) + 100 * (K.presets.indexOf(a.when) < 0)) - (K.presets.indexOf(b.when) + 100 * (K.presets.indexOf(b.when) < 0)) : 0) || kbTitle(col, a).localeCompare(kbTitle(col, b), "ko"); });
    var h = words.length ? "<div class='log-count muted'>'" + esc(q) + "' 찾은 항목 " + items.length + "개</div>" : "";
    if (!items.length) return h + "<div class='empty'>" + (words.length ? "찾는 항목이 없습니다." : "아직 없습니다. [" + K.addLabel.replace("+ ", "") + "]로 적어 보세요.") + "</div>";
    return h + "<div class='kb-list" + (K.ingr ? "" : " kb-list-titles") + "'>" + items.map(function (x) {
      return listRow({ act: "kb-open", g: col, id: x.id, thumb: x.images && x.images[0], icon: K.hasWhen ? whenIcon(x.when) : "", title: hilite(kbTitle(col, x), q),
        sub: K.hasWhen && x.when ? whenIcon(x.when) + " " + hilite(x.when, q) : "", line: K.ingr && x.ingredients ? hilite(x.ingredients, q) : "" });
    }).join("") + "</div>";
  }
  function kbOpen(col, id) {
    var K = KB[col], x = get(col, id); if (!x) return;
    var st = kbSteps(x.steps), q = K.q.trim();
    var body = (K.hasWhen && x.when ? "<div class='muted' style='margin-bottom:8px'>" + whenIcon(x.when) + " " + esc(x.when) + "</div>" : "") + photosHtml(x.images) +
      (K.ingr && x.ingredients ? "<div class='kb-ingr'><b>재료</b> " + hilite(x.ingredients, q) + "</div>" : "") +
      (st.length ? "<div class='section-title' style='margin:12px 0 4px'>" + K.stepsLabel + "</div><ol class='kb-steps'>" + st.map(function (t) { return "<li>" + hilite(t, q) + "</li>"; }).join("") + "</ol>" : "") +
      (x.note ? "<div class='muted' style='white-space:pre-line;margin-top:8px'>" + hilite(x.note, q) + "</div>" : "");
    detailModal(esc(kbTitle(col, x)), body, { edit: "#/" + col + "-edit/" + x.id, onDel: function () { confirmBox("삭제", "'" + kbTitle(col, x) + "'을(를) 지울까요?", "삭제", function () { remove(col, id); saveData(); toast("삭제했습니다."); render(); }, true); } });
  }
  // 사진: 긴 변 900px, JPEG로 줄여서 저장 (동기화·백업 파일 크기를 작게)
  function shrinkImage(file) {
    return new Promise(function (ok, no) {
      var fr = new FileReader();
      fr.onload = function () {
        var im = new Image();
        im.onload = function () {
          var MAX = 900, w = im.width, h = im.height, r = Math.min(1, MAX / Math.max(w, h));
          var cv = document.createElement("canvas"); cv.width = Math.round(w * r); cv.height = Math.round(h * r);
          cv.getContext("2d").drawImage(im, 0, 0, cv.width, cv.height); ok(cv.toDataURL("image/jpeg", 0.72));
        };
        im.onerror = no; im.src = fr.result;
      };
      fr.onerror = no; fr.readAsDataURL(file);
    });
  }
  var kbImgs = [];
  function imgPickerHtml(label) {
    return "<div class='field'><label>" + (label || "사진") + " (최대 4장)</label><div class='kb-imgs' id='kb-imgs'>" + kbImgHtml() + "</div>" +
      "<label class='btn btn-sm' style='margin-top:6px;cursor:pointer'>📷 사진 추가<input type='file' id='kb-file' accept='image/*' multiple hidden></label><div class='hint'>사진은 작게 줄여서 저장됩니다. 휴대폰에서는 바로 촬영할 수도 있습니다.</div></div>";
  }
  function bindImgPicker() {
    var box = $("#kb-imgs"), fi = $("#kb-file"); if (!box || !fi) return;
    function redraw() { box.innerHTML = kbImgHtml(); }
    box.onclick = function (e) { var d = e.target.closest(".kb-img-del"); if (d) { kbImgs.splice(+d.getAttribute("data-i"), 1); redraw(); } };
    fi.onchange = function (e) {
      var files = Array.prototype.slice.call(e.target.files || []).slice(0, Math.max(0, 4 - kbImgs.length));
      if (!files.length) { toast("사진은 4장까지 넣을 수 있습니다."); return; }
      Promise.all(files.map(shrinkImage)).then(function (urls) { kbImgs = kbImgs.concat(urls); redraw(); e.target.value = ""; }).catch(function () { toast("사진을 읽지 못했습니다."); });
    };
  }
  function kbImgHtml() { return kbImgs.map(function (u, i) { return "<div class='kb-img-item'><img src='" + u + "' alt=''><button type='button' class='kb-img-del' data-i='" + i + "' title='사진 삭제'>✕</button></div>"; }).join(""); }
  function viewKbForm(col, id) {
    var K = KB[col], x = id ? get(col, id) : null;
    if (id && !x) return "<div class='empty'>찾을 수 없습니다.</div>";
    var v = x || { when: K.tab !== "all" ? K.tab : "", name: "", ingredients: "", steps: "", note: "" };
    kbImgs = (x && x.images) ? x.images.slice() : [];
    var h = header(K.title + (x ? " 수정" : " 추가"), "<a class='btn btn-text' href='#/" + col + "'>취소</a>");
    h += "<form class='form' id='kb-form' autocomplete='off'>";
    if (K.hasWhen) {
      var opts = K.presets.concat(kbWhens(col)).filter(function (w, i, a) { return a.indexOf(w) === i; });
      h += "<div class='field'><label>" + K.whenLabel + " <span class='req'>*</span></label><div class='chips'>" + opts.map(function (w) { return "<button type='button' class='chip" + (w === v.when ? " on" : "") + "' data-fill-when='" + esc(w) + "'>" + whenIcon(w) + " " + esc(w) + "</button>"; }).join("") + "</div>" +
        "<input class='input' name='when' required value='" + esc(v.when || "") + "' placeholder='" + K.whenPh + " (위에서 고르거나 직접 입력)' style='margin-top:6px'></div>";
    }
    h += "<div class='field'><label>" + K.nameLabel + " <span class='req'>*</span></label><input class='input' name='name' required value='" + esc(x ? kbTitle(col, x) : "") + "' placeholder='" + K.namePh + "'></div>" +
      (K.ingr ? "<div class='field'><label>" + K.ingrLabel + "</label><input class='input' name='ingredients' value='" + esc(v.ingredients || "") + "' placeholder='" + K.ingrPh + "'></div>" : "") +
      "<div class='field'><label>" + K.stepsLabel + "</label><textarea class='input' name='steps' rows='8' placeholder='" + esc(K.stepsPh) + "'>" + esc(v.steps || "") + "</textarea><div class='hint'>저장하면 1), 2), 3) 번호가 자동으로 붙습니다.</div></div>" +
      imgPickerHtml("사진") +
      "<div class='field'><label>메모</label><textarea class='input' name='note' rows='2'>" + esc(v.note || "") + "</textarea></div>" +
      "<div class='row'><button class='btn btn-primary' type='submit'>저장</button>" + (x ? "<button class='btn btn-danger' type='button' data-act='kb-del' data-g='" + col + "' data-id='" + x.id + "'>삭제</button>" : "") + "<a class='btn btn-text' href='#/" + col + "'>취소</a></div></form>";
    return h;
  }
  function bindKbForm(col, id) {
    var f = $("#kb-form"); if (!f) return;
    $all("[data-fill-when]", f).forEach(function (b) { b.onclick = function () { f.when.value = b.getAttribute("data-fill-when"); $all("[data-fill-when]", f).forEach(function (c) { c.classList.toggle("on", c === b); }); }; });
    bindImgPicker();
    f.onsubmit = function (e) {
      e.preventDefault();
      var x = id ? get(col, id) : { id: uid(col === "meals" ? "f" : "x") };
      function fv(n) { var el = f.elements.namedItem(n); return el && el.value != null ? String(el.value).trim() : ""; }
      x.when = fv("when"); x.name = fv("name"); if (KB[col].ingr) x.ingredients = fv("ingredients");
      x.steps = kbSteps(fv("steps")).join("\n"); x.note = trimLines(fv("note")); x.images = kbImgs.slice();
      upsert(col, x); saveData(); toast("저장했습니다."); location.hash = "#/" + col;
    };
  }

  // ---------------------------------------------------------------- v1.10 진료 반영 (앱 시작 때 한 번)
  // 공개 배포본: 개인 진료 정보는 넣지 않는다 (노트북 run.bat 판에서 한 번 적용 → Drive 동기화로 받음)
  function applyUpdates() { return false; }

  // ---------------------------------------------------------------- v1.10 영양 · 영향성 (자료: nutrition-data.js)
  var NU = window.HC_NUTRI || { cols: [], nutrients: {}, tags: {}, foods: [], supKeys: [], alts: {}, meds: {}, kidneyWords: /$^/, rules: [], foodRules: [], medRules: [], supRules: [] };
  var SLOTS = [["b", "아침", "🌅", "예: 현미밥 반 공기, 된장찌개, 김치"], ["l", "점심", "☀️", "예: 비빔밥, 미역국"], ["d", "저녁", "🌙", "예: 고등어구이, 시금치나물, 잡곡밥"], ["s", "간식", "🍪", "예: 귤 2개, 플레인 요거트"]];
  var KNUM = { "한": 1, "하나": 1, "두": 2, "둘": 2, "세": 3, "셋": 3, "네": 4, "넷": 4, "다섯": 5 };
  var QUNIT = "개|공기|그릇|잔|조각|토막|쪽|장|컵|인분|접시|마리|팩|봉지|봉|병|캔|줌|큰술|스푼|숟가락|모|알|송이|줄|g|ml|그램";
  var QTY_HEAD = new RegExp("^(\\d+(?:\\.\\d+)?\\s*/\\s*\\d+|\\d+(?:\\.\\d+)?|반|한|하나|두|둘|세|셋|네|넷|다섯)?\\s*(" + QUNIT + ")?");
  var STOPW = /^(조금|약간|반찬|등|과|와|및|그리고|먹음|먹었음|했음|외|기타|정도|많이|적게|이랑|하고|랑)$/;
  function compact(s) { return String(s || "").toLowerCase().replace(/\s+/g, ""); }
  var FOOD_ALIAS = null;
  function foodAliases() {
    if (FOOD_ALIAS) return FOOD_ALIAS;
    FOOD_ALIAS = [];
    NU.foods.forEach(function (f) { f.names.forEach(function (n) { FOOD_ALIAS.push([compact(n), f]); }); });
    FOOD_ALIAS.sort(function (a, b) { return b[0].length - a[0].length; });
    return FOOD_ALIAS;
  }
  function servingGrams(f) { var m = /(\d+)\s*(g|ml)/i.exec(f.serving || ""); return m ? +m[1] : 0; }
  // 이름 바로 뒤의 양: "2개", "반 공기", "1/2", "200g", "두 개"
  function qtyOf(rest, f) {
    var m = QTY_HEAD.exec(rest); if (!m || !m[0] || (!m[1] && !m[2])) return [1, 0];
    var n = 1, u = m[2] || "";
    if (m[1]) { if (/\//.test(m[1])) { var pr = m[1].split("/"); n = +pr[0] / +pr[1]; } else if (KNUM[m[1]]) n = KNUM[m[1]]; else if (m[1] === "반") n = 0.5; else n = +m[1]; }
    else if (!/^(g|ml|그램)$/.test(u)) n = 1;
    if (/^(g|ml|그램)$/.test(u) && m[1]) { var sg = servingGrams(f); n = sg ? n / sg : 1; }
    if (!(n > 0)) n = 1;
    return [Math.min(n, 20), m[0].length];
  }
  function cleanLeft(seg) {
    return seg.replace(QTY_HEAD, "").replace(new RegExp("(\\d+(?:\\.\\d+)?|반|한|두|세|네)(" + QUNIT + ")?$"), "").replace(/^(과|와|랑|이랑|하고|및)|(과|와|랑|이랑|하고)$/g, "").replace(/[()\[\]~.!?]/g, "");
  }
  // 먹은 음식 글 → 사전 음식 목록 + 모르는 음식
  function parseFoods(text) {
    var items = [], unknown = [], al = foodAliases();
    String(text || "").split(/[,，、\n+·;]/).forEach(function (raw) {
      var s = compact(raw); if (!s) return;
      var used = [], hits = [], i, j;
      for (i = 0; i < s.length; i++) used.push(false);
      al.forEach(function (a) {
        if (a[0].length < 2) return;
        var from = 0, p;
        while ((p = s.indexOf(a[0], from)) >= 0) {
          var free = true; for (j = p; j < p + a[0].length; j++) if (used[j]) { free = false; break; }
          if (free) { for (j = p; j < p + a[0].length; j++) used[j] = true; hits.push({ pos: p, end: p + a[0].length, f: a[1] }); }
          from = p + 1;
        }
      });
      hits.sort(function (a, b) { return a.pos - b.pos; });
      hits.forEach(function (h, k) {
        var stop = k + 1 < hits.length ? hits[k + 1].pos : s.length, q = qtyOf(s.slice(h.end, stop), h.f);
        for (j = h.end; j < h.end + q[1]; j++) used[j] = true;
        items.push({ f: h.f, q: q[0] });
      });
      // 남은 글: 한 글자 음식(밥·떡·배…)이면 사전에서, 아니면 모르는 음식
      var segs = [], cur = "";
      for (i = 0; i <= s.length; i++) { if (i < s.length && !used[i]) cur += s[i]; else if (cur) { segs.push(cur); cur = ""; } }
      segs.forEach(function (seg) {
        var c = cleanLeft(seg); if (!c) return;
        var one = c.length === 1 && al.find(function (a) { return a[0] === c; });
        if (one) { items.push({ f: one[1], q: qtyOf(seg.slice(seg.indexOf(c) + 1), one[1])[0] }); return; }
        if (c.length >= 2 && !STOPW.test(c) && !/^\d+$/.test(c)) unknown.push(c);
      });
    });
    return { items: items, unknown: unknown };
  }
  function foodName(it) { return it.f.names[0] + (Math.abs(it.q - 1) > 0.01 ? " ×" + (Math.round(it.q * 10) / 10) : ""); }
  // 성분 합계 (div: 며칠 평균일 때 나눌 수)
  function sumFoods(items, div) {
    div = div || 1;
    var S = { tot: {}, src: {}, tags: {} };
    NU.cols.forEach(function (c) { S.tot[c] = 0; S.src[c] = {}; });
    items.forEach(function (it) {
      var nm = it.f.names[0];
      NU.cols.forEach(function (c) { var v = (it.f[c] || 0) * it.q / div; if (v) { S.tot[c] += v; S.src[c][nm] = (S.src[c][nm] || 0) + v; } });
      it.f.tags.forEach(function (t) { S.tags[t] = S.tags[t] || []; if (S.tags[t].indexOf(nm) < 0) S.tags[t].push(nm); });
    });
    return S;
  }
  function fmtN(v, n) { return n && n.d ? (Math.round(v * 10) / 10).toLocaleString("ko-KR") : Math.round(v).toLocaleString("ko-KR"); }
  function topSrc(m, n) { return Object.keys(m || {}).sort(function (a, b) { return m[b] - m[a]; }).slice(0, n || 2); }
  function keyLabel(k) { var x = NU.supKeys.find(function (y) { return y[0] === k; }); return x ? x[2] : (NU.nutrients[k] ? NU.nutrients[k].label : (NU.tags[k] || k)); }
  function supText(s) { return [s.name, s.ingredients, s.effect, s.note].join(" "); }
  function supKeysOf(s) { var t = [s.name, s.ingredients, s.effect].join(" "); return NU.supKeys.filter(function (x) { return x[1].test(t); }).map(function (x) { return x[0]; }); }

  // ---------------------------------------------------------------- 영향성 체크
  function medKeysOf(m) { var t = [m.name, m.ingredient].join(" "), ks = []; Object.keys(NU.meds).forEach(function (k) { if (NU.meds[k].test(t)) ks.push(k); }); if (/고혈압|혈압/.test(m.effect || "")) ks.push("bp"); return ks; }
  function healthConds() {
    var c = { bp: [], kidney: [] }, since = addDays(today(), -365);
    data.medications.forEach(function (m) { if (m.status === "active" && /고혈압|혈압/.test(m.effect || "")) c.bp.push(m.name); });
    data.visits.forEach(function (v) { if (v.date >= since && NU.kidneyWords.test([v.symptom, v.note, v.prescription].join(" "))) c.kidney.push(fmtDate(v.date) + " " + hospitalName(v.hospitalId) + " 진료 기록"); });
    data.healthLogs.forEach(function (l) { if (l.date >= since && NU.kidneyWords.test(logText(l)) && !c.kidney.some(function (x) { return x.indexOf(fmtDate(l.date)) === 0; })) c.kidney.push(fmtDate(l.date) + " 건강 기록"); });
    return c;
  }
  function checkAll(withWaiting) {
    var actM = data.medications.filter(function (m) { return m.status === "active"; }), cond = healthConds(), have = {};
    actM.forEach(function (m) { medKeysOf(m).forEach(function (k) { have[k] = have[k] || []; if (have[k].indexOf(m.name) < 0) have[k].push(m.name); }); });
    if (cond.kidney.length) have.kidney = ["콩팥 수치 주의"];
    if (actM.length) have.any = ["처방약"];
    function why(keys) { var out = []; keys.forEach(function (k) { (k === "kidney" ? ["콩팥 수치 주의"] : k === "any" ? ["복용 중인 처방약"] : have[k]).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); }); }); return out; }
    var sups = data.supplements.filter(function (s) { return s.status === "active" || (withWaiting && s.status === "waiting"); }).sort(function (a, b) { return a.name.localeCompare(b.name, "ko"); });
    var items = [], hit = {};
    NU.rules.forEach(function (r) {
      var on = r.on.filter(function (k) { return have[k]; }); if (!on.length) return;
      sups.forEach(function (s) { if (!r.sup.test(supText(s))) return; items.push({ kind: "sup", level: r.level, title: r.title, text: r.text, todo: r.todo, sup: s, why: why(on) }); hit[s.id] = 1; });
    });
    NU.medRules.forEach(function (r) { if (r.all.every(function (k) { return have[k]; })) items.push({ kind: "med", level: r.level, title: r.title, text: r.text, todo: r.todo, why: why(r.all) }); });
    NU.supRules.forEach(function (r) {
      var found = [];
      r.words.forEach(function (w) { sups.forEach(function (s) { if (w[0].test(supText(s)) && !found.some(function (x) { return x[0] === s.id && !r.same && x[1] === w[1]; })) found.push([s.id, w[1], s]); }); });
      var labels = found.map(function (x) { return x[1]; }).filter(function (x, i, a) { return a.indexOf(x) === i; }), ss = found.map(function (x) { return x[2]; }).filter(function (x, i, a) { return a.indexOf(x) === i; });
      if (r.same ? ss.length >= 2 : (labels.length >= 2 && ss.length >= 2)) items.push({ kind: "supsup", level: r.level, title: r.title, text: r.text + " (" + labels.join(" · ") + ")", todo: r.todo, sups: ss });
    });
    var foods = NU.foodRules.filter(function (r) { return r.on.some(function (k) { return have[k]; }); }).map(function (r) { return { kind: "food", level: r.level, tag: r.tag, title: r.title, text: r.text, todo: r.todo, why: why(r.on.filter(function (k) { return have[k]; })) }; });
    return { meds: actM, cond: cond, have: have, sups: sups, items: items, foods: foods, clean: sups.filter(function (s) { return !hit[s.id]; }) };
  }
  var LEVELS = [["avoid", "🚫", "함께 먹지 않기"], ["caution", "⚠️", "주의하며 먹기"], ["ok", "✅", "함께 먹어도 괜찮음 (참고)"]];
  function lvIco(l) { var x = LEVELS.find(function (y) { return y[0] === l; }); return x ? x[1] : ""; }
  function ckCard(it) {
    var head = it.kind === "sup" ? "💊 <button type='button' class='linklike' data-act='sup-open' data-id='" + it.sup.id + "'><b>" + esc(it.sup.name) + "</b></button>" + (it.sup.status === "waiting" ? " <span class='badge waiting'>대기</span>" : "") + " <span class='muted'>↔ " + esc(it.why.join(", ")) + "</span>"
      : it.kind === "food" ? "🍽️ <b>" + esc(it.title) + "</b> <span class='muted'>↔ " + esc(it.why.join(", ")) + "</span>"
      : it.kind === "med" ? "🏥 <b>" + esc(it.title) + "</b>"
      : "💊 영양제끼리: " + it.sups.map(function (s) { return "<button type='button' class='linklike' data-act='sup-open' data-id='" + s.id + "'>" + esc(s.name) + "</button>"; }).join(", ");
    return "<div class='ck-card lv-" + it.level + "'><div class='ck-head'>" + head + "</div>" + (it.kind === "sup" || it.kind === "supsup" ? "<div class='ck-title'>" + esc(it.kind === "sup" ? it.title : it.title) + "</div>" : "") +
      "<div class='ck-text'>" + esc(it.text) + "</div><div class='ck-todo'>→ " + esc(it.todo) + "</div></div>";
  }
  var checkWaiting = false;
  function viewCheck() {
    var R = checkAll(checkWaiting);
    var h = header("영향성 체크", "", "복용 중인 처방약·건강 상태와 영양제가 서로 영향을 주는지 일반 자료로 확인합니다. 참고용이며, 약이나 영양제를 바꾸기 전에는 의사·약사와 상의하세요.");
    h += "<div class='tabs'>" + [[false, "복용중 영양제"], [true, "대기 영양제까지"]].map(function (t) { return "<button class='tab" + (checkWaiting === t[0] ? " active" : "") + "' data-act='check-waiting' data-id='" + (t[0] ? 1 : 0) + "'>" + t[1] + "</button>"; }).join("") + "</div>";
    var condT = [];
    if (R.cond.bp.length) condT.push("혈압약 복용 <span class='muted'>(" + esc(R.cond.bp.join(", ")) + ")</span>");
    if (R.cond.kidney.length) condT.push("<b>콩팥 수치 주의</b> <span class='muted'>(" + esc(R.cond.kidney[0]) + (R.cond.kidney.length > 1 ? " 외 " + (R.cond.kidney.length - 1) + "건" : "") + ")</span>");
    h += "<div class='card'>" + dlRows([["복용중 처방약", R.meds.length ? R.meds.map(function (m) { return "<button type='button' class='linklike' data-act='med-open' data-id='" + m.id + "'>" + esc(m.name) + "</button>"; }).join("<br>") : "없음"],
      ["건강 상태", condT.length ? condT.join("<br>") : "없음"], ["확인한 영양제", R.sups.length + "개"]]) +
      "<div class='hint' style='margin-top:6px'>콩팥 수치 주의는 최근 1년 진료·건강 기록에 '콩팥·신장 수치·크레아티닌' 같은 말이 있으면 켜집니다.</div></div>";
    var all = R.items.slice();
    LEVELS.forEach(function (L) {
      var list = all.filter(function (x) { return x.level === L[0]; }); if (!list.length) return;
      h += "<div class='section-title'>" + L[1] + " " + L[2] + " <span class='muted'>" + list.length + "건</span></div><div class='ck-list'>" + list.map(ckCard).join("") + "</div>";
    });
    if (!all.length) h += "<div class='empty'>알려진 영향이 있는 조합이 없습니다.</div>";
    if (R.clean.length) h += "<div class='section-title'>🟢 알려진 영향이 없는 영양제 <span class='muted'>" + R.clean.length + "개</span></div><div class='chips'>" + R.clean.map(function (s) { return "<button type='button' class='chip' data-act='sup-open' data-id='" + s.id + "'>" + esc(s.name) + "</button>"; }).join("") + "</div>";
    if (R.foods.length) h += "<div class='section-title'>🍽️ 처방약과 음식</div><div class='ck-list'>" + R.foods.map(ckCard).join("") + "</div>";
    h += "<p class='hint' style='margin-top:14px'>영양제를 음식으로 바꾸려면 영양제 이름을 누르고 <b>[🥗 식품으로 대체]</b>를 누르세요. 대신 먹을 음식이 함께 나옵니다.<br>이 화면은 일반적인 약·영양제 자료를 정리한 것이며 개인 진단이 아닙니다.</p>";
    return h;
  }
  // 영양제 상세 창에 넣을 내용
  function supCheckLines(s) {
    var R = checkAll(true), its = R.items.filter(function (x) { return (x.sup && x.sup.id === s.id) || (x.sups && x.sups.some(function (y) { return y.id === s.id; })); });
    return its.length ? its.map(function (x) { return "<div class='ck-mini lv-" + x.level + "'>" + lvIco(x.level) + " " + esc(x.title) + (x.why ? " <span class='muted'>↔ " + esc(x.why.join(", ")) + "</span>" : "") + "<div class='muted'>→ " + esc(x.todo) + "</div></div>"; }).join("") + "<a href='#/check' class='muted'>영향성 체크 전체 보기 ›</a>" : "";
  }
  function altHtml(s) {
    var keys = supKeysOf(s).filter(function (k) { return NU.alts[k]; });
    if (!keys.length) return "<span class='muted'>대신 먹을 음식 자료가 아직 없습니다.</span>";
    return keys.map(function (k) { var a = NU.alts[k]; return "<div class='alt-row'><b>" + esc(keyLabel(k)) + "</b> " + (a.foods.length ? esc(a.foods.join(" · ")) : "") + (a.amount ? "<div class='muted'>" + esc(a.amount) + "</div>" : "") + (a.note ? "<div class='muted'>💡 " + esc(a.note) + "</div>" : "") + "</div>"; }).join("");
  }
  function foodSwapModal(sid) {
    var s = get("supplements", sid); if (!s) return;
    var keys = supKeysOf(s).filter(function (k) { return NU.alts[k]; }), foods = [], amt = [];
    keys.forEach(function (k) { NU.alts[k].foods.forEach(function (f) { if (foods.indexOf(f) < 0) foods.push(f); }); if (NU.alts[k].amount) amt.push(NU.alts[k].amount); });
    openModal("<h2>🥗 식품으로 대체</h2><p class='soft'><b>" + esc(s.name) + "</b>을(를) 사지 않고 음식으로 대신합니다. 상태가 '식품 대체'로 바뀌어 재구매·교체 알림에서 빠지고, 식단의 [먹은 음식]에서 이 성분을 얼마나 채웠는지 보여 줍니다.</p>" +
      "<form class='form' id='fsf'>" + (foods.length ? "<div class='field'><label>추천 음식 (누르면 아래 칸에 들어갑니다)</label><div class='chips'>" + foods.map(function (f) { return "<button type='button' class='chip' data-food='" + esc(f) + "'>" + esc(f) + "</button>"; }).join("") + "</div>" + (amt.length ? "<div class='hint'>" + esc(amt.join(" / ")) + "</div>" : "") + "</div>" : "<div class='warnbox'>이 영양제는 대신할 음식 자료가 없습니다. 직접 적어 주세요.</div>") +
      "<div class='field'><label>대신 먹을 음식 <span class='req'>*</span></label><input class='input' name='alt' required value='" + esc(s.altFood || "") + "' placeholder='예: 귤 하루 2~3개'></div>" +
      "<div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>대체로 바꾸기</button></div></form>", function (box) {
      box.querySelector("[data-m=no]").onclick = closeModal;
      var inp = box.querySelector("[name=alt]");
      $all("[data-food]", box).forEach(function (b) { b.onclick = function () { var v = b.getAttribute("data-food"), cur = inp.value.split(/\s*,\s*/).filter(Boolean); if (cur.indexOf(v) < 0) cur.push(v); inp.value = cur.join(", "); }; });
      box.querySelector("#fsf").onsubmit = function (e) {
        e.preventDefault(); if (s.status === "active") logRotation("end", s.id, today());
        s.status = "food"; s.altFood = inp.value.trim(); s.altSince = today(); upsert("supplements", s); saveData(); closeModal(); toast("식품 대체로 바꿨습니다. 다시 먹으려면 [복용 시작]을 누르세요."); render();
      };
    });
  }

  // ---------------------------------------------------------------- 운동: 날짜별 완료 체크 (v1.11)
  // 기록 1건 = 날짜 + 운동 (exerciseLogs). 완료한 동작은 글자로 남겨, 나중에 운동 방법을 고쳐도 예전 기록이 바뀌지 않는다.
  var exMode = "check", exDate = null;
  function exModeTabs() { return "<div class='tabs mode-tabs'>" + [["check", "✅ 운동 체크"], ["how", "📖 운동 방법"]].map(function (t) { return "<button class='tab" + (exMode === t[0] ? " active" : "") + "' data-act='ex-mode' data-id='" + t[0] + "'>" + t[1] + "</button>"; }).join("") + "</div>"; }
  function exLogId(d, k) { return "el-" + d + "-" + k; }
  function exIsWeek(x) { return /주간\s*일정/.test(kbTitle("exercises", x)); }
  // '주간 일정' 항목에 "토: 수영 (오전)"처럼 적힌 그 요일 일정. 헬스·휴식이 아니면 한 번에 체크하는 운동으로 보여 준다.
  function exWeekPlan(d) {
    var w = wdName(d).charAt(0), out = "";
    data.exercises.filter(exIsWeek).forEach(function (x) { kbSteps(x.steps).forEach(function (t) { var m = /^([월화수목금토일])(?:요일)?\s*[:：]\s*(.+)$/.exec(t); if (m && m[1] === w) out = m[2]; }); });
    return out;
  }
  // 그날 보여 줄 운동: 제목에 요일이 든 운동 + 주간 일정의 다른 운동 + 이미 기록이 있는 운동
  function exCards(d) {
    var out = [], seen = {}, plan = exWeekPlan(d);
    function put(k, title, steps, log) { if (seen[k]) return; seen[k] = 1; out.push({ k: k, title: title, steps: steps, log: log || get("exerciseLogs", exLogId(d, k)) }); }
    function fromEx(x) { var t = kbTitle("exercises", x), st = kbSteps(x.steps); put(x.id, t, /요일|헬스/.test(t) && st.length ? st : [t.replace(/^.* - /, "") + " 완료"]); }
    data.exercises.filter(function (x) { return !exIsWeek(x) && kbTitle("exercises", x).indexOf(wdName(d)) >= 0; }).sort(function (a, b) { return kbTitle("exercises", a).localeCompare(kbTitle("exercises", b), "ko"); }).forEach(fromEx);
    if (plan && !/헬스|휴식|쉼/.test(plan)) put("act", plan, [plan.replace(/\s*\(.*\)\s*$/, "") + " 완료"]);
    data.exerciseLogs.filter(function (l) { return l.date === d && l.exId !== "memo"; }).forEach(function (l) { var x = get("exercises", l.exId); if (x) fromEx(x); else put(l.exId, l.title, (l.steps || l.done || []), l); });
    out.forEach(function (c) { var done = (c.log && c.log.done) || []; c.done = done; c.steps = c.steps.concat(done.filter(function (t) { return c.steps.indexOf(t) < 0; })); });
    return out;
  }
  function exSave(c, d, done) {
    var id = exLogId(d, c.k), l = get("exerciseLogs", id) || { id: id, date: d, exId: c.k };
    l.title = c.title; l.steps = c.steps.slice(); l.total = c.steps.length; l.done = done; upsert("exerciseLogs", l); saveData();
  }
  function exToggle(k, i) {
    var d = exDate || today(), c = exCards(d).find(function (x) { return x.k === k; }); if (!c) return;
    var all = c.done.length >= c.steps.length, t = c.steps[i];
    exSave(c, d, i < 0 ? (all ? [] : c.steps.slice()) : c.steps.filter(function (s) { return s === t ? c.done.indexOf(s) < 0 : c.done.indexOf(s) >= 0; }));
    render();
  }
  function exMemo(d) { var l = get("exerciseLogs", exLogId(d, "memo")); return l ? l.note || "" : ""; }
  function exSaveMemo(d, text) {
    var id = exLogId(d, "memo"), l = get("exerciseLogs", id), t = trimLines(text);
    if ((l ? l.note || "" : "") === t) return;
    l = l || { id: id, date: d, exId: "memo" }; l.note = t; upsert("exerciseLogs", l); saveData();
  }
  // 그날 상태: 2 모두 완료, 1 일부, 0 없음
  function exState(d) {
    var ls = data.exerciseLogs.filter(function (l) { return l.date === d && (l.done || []).length; });
    return !ls.length ? 0 : ls.every(function (l) { return l.done.length >= l.total; }) ? 2 : 1;
  }
  // 동작 이름과 같은 '운동 방법'(그림 있는 것) 찾기
  function exHow(step) {
    var head = norm(step.split(":")[0]);
    return data.exercises.filter(function (x) { var n = kbTitle("exercises", x).split(" - ").pop(); return (x.images || []).length && n.length > 1 && head.indexOf(norm(n)) >= 0; });
  }
  function viewExCheck() {
    var d = exDate || today(), cards = exCards(d), mon = addDays(d, -((parseYmd(d).getDay() + 6) % 7)), days = {}, i;
    var h = header("운동", "", "그날 한 운동을 눌러 체크합니다. 누르면 바로 저장됩니다.") + exModeTabs();
    h += "<div class='period-bar meal-date'><div class='psel'><button class='btn btn-sm' data-act='ex-day' data-id='-1' title='전날'>◀</button><input class='input' type='date' id='ex-date' value='" + d + "' max='" + today() + "'><button class='btn btn-sm' data-act='ex-day' data-id='1' title='다음날'" + (d >= today() ? " disabled" : "") + ">▶</button></div><span class='muted'>" + wdName(d) + "</span>" + (d !== today() ? "<button class='btn btn-sm' data-act='ex-day' data-id='0'>오늘로</button>" : "") + "</div>";
    h += "<div class='ex-week'>";
    for (i = 0; i < 7; i++) { var w = addDays(mon, i), st = exState(w); h += "<button type='button' class='ex-d s" + st + (w === d ? " sel" : "") + "' data-act='ex-goto' data-id='" + w + "'" + (w > today() ? " disabled" : "") + " aria-label='" + wdName(w) + " " + ["기록 없음", "일부 완료", "모두 완료"][st] + "'><span>" + wdName(w).charAt(0) + "</span><b>" + ["·", "△", "✓"][st] + "</b><small>" + parseYmd(w).getDate() + "</small></button>"; }
    h += "</div>";
    data.exerciseLogs.forEach(function (l) { if (ym(l.date) === ym(d) && (l.done || []).length) days[l.date] = 1; });
    h += "<div class='muted ex-sum'>" + monthLabel(ym(d)) + " 운동한 날 <b>" + Object.keys(days).length + "일</b> (✓ 모두 완료, △ 일부 완료)</div>";
    if (!cards.length) h += "<div class='empty'>" + (/휴식|쉼/.test(exWeekPlan(d)) ? "쉬는 날입니다. 따로 한 운동이 있으면 아래에서 고르세요." : "이 요일에 정해진 운동이 없습니다. 아래에서 고르세요.") + "</div>";
    h += "<div class='ex-cards'>" + cards.map(function (c) {
      var all = c.done.length >= c.steps.length, one = c.steps.length === 1;
      return "<div class='card ex-card'><div class='ex-head'><b>" + esc(c.title) + "</b>" + (one ? "" : "<span class='muted'>" + c.done.length + " / " + c.steps.length + "</span>") + "</div>" + c.steps.map(function (t, n) {
        var on = c.done.indexOf(t) >= 0, how = exHow(t);
        return "<div class='ex-row'><button type='button' class='ex-st" + (on ? " on" : "") + "' role='checkbox' aria-checked='" + on + "' data-act='ex-check' data-id='" + esc(c.k) + "' data-g='" + n + "'><i>" + (on ? "✓" : "") + "</i><span>" + esc(t) + "</span></button>" +
          (how.length ? "<span class='ex-how'>" + how.map(function (x) { return "<button type='button' class='linklike' data-act='kb-open' data-g='exercises' data-id='" + esc(x.id) + "'>" + (how.length > 1 ? esc(kbTitle("exercises", x).split(" - ").pop()) : "그림") + "</button>"; }).join("") + "</span>" : "") + "</div>";
      }).join("") + (one && !c.log ? "" : "<div class='actions-row'>" + (one ? "" : "<button class='btn btn-sm' data-act='ex-all' data-id='" + esc(c.k) + "'>" + (all ? "모두 해제" : "모두 완료") + "</button>") + (c.log ? "<button class='btn btn-sm btn-text' data-act='ex-remove' data-id='" + esc(c.k) + "'>이날 기록 지우기</button>" : "") + "</div>") + "</div>";
    }).join("") + "</div>";
    var rest = data.exercises.filter(function (x) { return !exIsWeek(x) && !cards.some(function (c) { return c.k === x.id; }); }).sort(function (a, b) { return kbTitle("exercises", a).localeCompare(kbTitle("exercises", b), "ko"); });
    h += "<div class='field'><label for='ex-add'>다른 운동 추가</label><select class='input' id='ex-add'><option value=''>운동을 고르세요</option>" + rest.map(function (x) { return "<option value='" + esc(x.id) + "'>" + esc(kbTitle("exercises", x)) + "</option>"; }).join("") + "</select></div>";
    return h + "<div class='field' style='margin-top:12px'><label for='ex-memo'>메모</label><textarea class='input meal-in' id='ex-memo' rows='2' placeholder='예: 걷기 25분까지 편했음, 다음엔 1세트 더'>" + esc(exMemo(d)) + "</textarea></div>";
  }
  function bindExCheck() {
    var d = exDate || today(), di = $("#ex-date"), ad = $("#ex-add"), me = $("#ex-memo"), tm = null;
    di.onchange = function () { if (di.value) { exDate = di.value > today() ? today() : di.value; render(); } };
    ad.onchange = function () { var x = get("exercises", ad.value); if (!x) return; var t = kbTitle("exercises", x), st = kbSteps(x.steps); exSave({ k: x.id, title: t, steps: /요일|헬스/.test(t) && st.length ? st : [t.replace(/^.* - /, "") + " 완료"] }, d, []); render(); };
    me.oninput = function () { clearTimeout(tm); tm = setTimeout(function () { exSaveMemo(d, me.value); }, 600); };
    me.onblur = function () { clearTimeout(tm); exSaveMemo(d, me.value); };
  }
  function exSheet() {
    var rows = [["날짜", "요일", "운동", "완료", "전체", "완료한 동작", "메모"]], by = {};
    data.exerciseLogs.forEach(function (l) { if (l.note || (l.done || []).length) (by[l.date] = by[l.date] || []).push(l); });
    Object.keys(by).sort().reverse().forEach(function (d) {
      var ls = by[d].filter(function (l) { return l.exId !== "memo"; }), m = exMemo(d);
      if (!ls.length) rows.push([d, wdName(d), "", "", "", "", m]);
      ls.forEach(function (l, i) { rows.push([d, wdName(d), l.title || "", l.done.length, l.total, l.done.join("\n"), i ? "" : m]); });
    });
    return rows;
  }

  // ---------------------------------------------------------------- 식단: 먹은 음식 기록 · 성분 분석
  var mealMode = "log", mealDate = null, mealRange = "day";
  function mealModeTabs() { return "<div class='tabs mode-tabs'>" + [["log", "🍚 먹은 음식"], ["recipe", "📖 조리 방법"]].map(function (t) { return "<button class='tab" + (mealMode === t[0] ? " active" : "") + "' data-act='meal-mode' data-id='" + t[0] + "'>" + t[1] + "</button>"; }).join("") + "</div>"; }
  function mealText(date, slot) { var r = get("mealLogs", "ml-" + date + "-" + slot); return r ? r.text || "" : ""; }
  function saveMeal(date, slot, text) {
    var id = "ml-" + date + "-" + slot, r = get("mealLogs", id), t = trimLines(text);
    if (!r && !t) return; if (r && (r.text || "") === t) return;
    r = r || { id: id, date: date, slot: slot }; r.text = t; upsert("mealLogs", r); saveData();
  }
  function wdName(d) { return ["일", "월", "화", "수", "목", "금", "토"][parseYmd(d).getDay()] + "요일"; }
  function recogHtml(t) {
    var p = parseFoods(t); if (!p.items.length && !p.unknown.length) return "";
    return p.items.map(function (it) { return "<span class='fchip'>" + esc(foodName(it)) + "</span>"; }).join("") + p.unknown.map(function (u) { return "<span class='fchip unk' title='음식 사전에 없음'>❓" + esc(u) + "</span>"; }).join("");
  }
  function viewMealLog() {
    var d = mealDate || today();
    var h = header("식단", "", "아침·점심·저녁에 먹은 음식을 적으면 섭취 성분을 대략 계산하고, 먹고 있는 영양제와 비교합니다.") + mealModeTabs();
    h += "<div class='period-bar meal-date'><div class='psel'><button class='btn btn-sm' data-act='meal-day' data-id='-1' title='전날'>◀</button><input class='input' type='date' id='meal-date' value='" + d + "' max='" + today() + "'><button class='btn btn-sm' data-act='meal-day' data-id='1' title='다음날'" + (d >= today() ? " disabled" : "") + ">▶</button></div><span class='muted'>" + wdName(d) + "</span>" + (d !== today() ? "<button class='btn btn-sm' data-act='meal-day' data-id='0'>오늘로</button>" : "") + "</div>";
    h += "<div class='meal-slots'>" + SLOTS.map(function (sl) { var t = mealText(d, sl[0]); return "<div class='meal-slot'><div class='meal-slot-head'>" + sl[2] + " " + sl[1] + "</div><textarea class='input meal-in' rows='2' data-slot='" + sl[0] + "' placeholder='" + esc(sl[3]) + "'>" + esc(t) + "</textarea><div class='meal-rec' id='mr-" + sl[0] + "'>" + recogHtml(t) + "</div></div>"; }).join("") + "</div>";
    h += "<div class='hint' style='margin:-4px 0 12px'>쉼표로 나눠 적으세요. '반 공기', '2개', '200g'처럼 양을 쓰면 반영됩니다. 적으면 바로 저장됩니다.</div>";
    h += "<div class='tabs'>" + [["day", "이날"], ["week", "최근 7일 하루 평균"]].map(function (t) { return "<button class='tab" + (mealRange === t[0] ? " active" : "") + "' data-act='meal-range' data-id='" + t[0] + "'>" + t[1] + "</button>"; }).join("") + "</div>";
    return h + "<div id='meal-ana'>" + mealAnalysis(d) + "</div>";
  }
  function keyVerdict(k, S) {
    var n = NU.nutrients[k];
    if (n) {
      var amt = S.tot[k] || 0, pct = Math.round(amt / n.ref * 100), top = topSrc(S.src[k]).join(", ");
      if (k === "na") return [amt >= n.ref ? "ok" : "mid", "나트륨 " + fmtN(amt, n) + n.unit + (amt >= n.ref ? " — 음식으로 이미 충분 (따로 보충할 필요 없음)" : ""), top];
      if (k === "k") return ["mid", "칼륨 " + fmtN(amt, n) + n.unit, top];
      var v = pct >= 100 ? ["ok", "음식으로 충분"] : pct >= 30 ? ["mid", "일부 채움"] : ["lo", "음식으론 부족"];
      var extra = k === "o3" && S.tot.ala >= 0.1 ? " · 식물성 ALA " + fmtN(S.tot.ala, { d: 1 }) + "g 따로" : "";
      return [v[0], n.label + " 약 " + fmtN(amt, n) + n.unit + " (기준치 " + pct + "%) · " + v[1] + extra, top];
    }
    var names = S.tags[k] || [];
    return names.length ? ["mid", keyLabel(k) + " — 같은 성분이 든 음식을 먹음", names.slice(0, 4).join(", ")] : ["lo", keyLabel(k) + " — 먹은 음식엔 없음", ""];
  }
  function cmpCard(s, S) {
    var keys = supKeysOf(s); if (!keys.length) return "";
    return "<div class='cmp'><div class='cmp-name'>" + (s.status === "food" ? "🥗 " : "💊 ") + "<button type='button' class='linklike' data-act='sup-open' data-id='" + s.id + "'>" + esc(s.name) + "</button>" + (s.status === "food" && s.altFood ? " <span class='muted'>→ " + esc(s.altFood) + "</span>" : "") + "</div>" +
      keys.map(function (k) { var v = keyVerdict(k, S); return "<div class='cmp-row v-" + v[0] + "'><span class='dot'></span><span>" + esc(v[1]) + (v[2] ? " <span class='muted'>(" + esc(v[2]) + ")</span>" : "") + "</span></div>"; }).join("") + "</div>";
  }
  function mealAnalysis(d) {
    var days = [d]; if (mealRange === "week") for (var i = 1; i < 7; i++) days.push(addDays(d, -i));
    var all = [], unk = [], logged = 0;
    days.forEach(function (dd) { var got = 0; SLOTS.forEach(function (sl) { var p = parseFoods(mealText(dd, sl[0])); all = all.concat(p.items); unk = unk.concat(p.unknown); got += p.items.length; }); if (got) logged++; });
    unk = unk.filter(function (x, i, a) { return a.indexOf(x) === i; });
    var unkH = unk.length ? "<div class='warnbox' style='margin-top:12px'>❓ 음식 사전에 없어 계산에서 빠진 음식: <b>" + esc(unk.join(", ")) + "</b><div class='hint'>비슷한 이름(예: 고등어조림 → 고등어)으로 적거나, Claude에게 알려 주면 사전에 추가합니다.</div></div>" : "";
    if (!all.length) return "<div class='empty'>" + (mealRange === "week" ? "최근 7일 동안 적은 음식이 없습니다." : "먹은 음식을 적으면 여기에 섭취 성분이 나옵니다.") + "</div>" + unkH;
    var S = sumFoods(all, mealRange === "week" ? logged : 1), N = NU.nutrients;
    var h = "<div class='section-title' style='margin-top:4px'>" + (mealRange === "week" ? "최근 7일 하루 평균 <span class='muted'>(기록한 " + logged + "일 기준)</span>" : "이날 먹은 음식 성분 <span class='muted'>(대략)</span>") + "</div>";
    h += "<div class='grid-stats meal-kpi'>" + [["kcal", "열량"], ["carb", "탄수화물"], ["pro", "단백질"], ["fat", "지방"]].map(function (x) { return "<div class='stat'><div class='label'>" + x[1] + "</div><div class='value'>" + fmtN(S.tot[x[0]], N[x[0]]) + "<small> " + N[x[0]].unit + "</small></div></div>"; }).join("") + "</div>";
    h += "<div class='table-wrap'><table class='t nut-t'><tr><th>성분</th><th>섭취</th><th>1일 기준치 대비</th><th>주로 온 음식</th></tr>" + ["fib", "na", "k", "ca", "mg", "fe", "zn", "vc", "vd", "ve", "o3", "ala"].map(function (k) {
      var n = N[k], v = S.tot[k] || 0, pct = Math.round(v / n.ref * 100), cls = n.limit ? (pct > 100 ? "hi" : "ok") : (pct >= 100 ? "ok" : pct >= 50 ? "mid" : "lo");
      return "<tr><td class='nowrap'>" + n.label + "</td><td class='nowrap'>" + fmtN(v, n) + " " + n.unit + "</td><td><div class='nbar'><i class='" + cls + "' style='width:" + Math.min(pct, 100) + "%'></i></div><span class='npct " + cls + "'>" + pct + "%" + (n.limit && pct > 100 ? " 많음" : "") + "</span></td><td class='muted'>" + esc(topSrc(S.src[k]).join(", ")) + "</td></tr>";
    }).join("") + "</table></div>";
    var tg = Object.keys(S.tags).filter(function (t) { return ["grapefruit", "alcohol", "salty"].indexOf(t) < 0; });
    if (tg.length) h += "<div class='chips' style='margin-top:8px'>" + tg.map(function (t) { return "<span class='chip off'>" + esc(NU.tags[t] || t) + ": " + esc(S.tags[t].join(", ")) + "</span>"; }).join("") + "</div>";
    // 처방약과 주의할 음식
    var R = checkAll(false), warn = R.foods.filter(function (r) { return r.tag === "salty" ? (S.tot.na > NU.nutrients.na.ref || S.tags.salty) : S.tags[r.tag]; });
    if (warn.length) h += "<div class='section-title'>⚠️ 처방약 · 건강 상태와 함께 주의할 음식</div><div class='ck-list'>" + warn.map(function (r) { var it = Object.assign({}, r); if (r.tag === "salty") it.text = r.text + " 나트륨 약 " + fmtN(S.tot.na) + "mg" + (S.tags.salty ? " (" + S.tags.salty.join(", ") + ")" : ""); else it.text = r.text + " 먹은 음식: " + S.tags[r.tag].join(", "); return ckCard(it); }).join("") + "</div>";
    // 영양제와 비교
    var act = data.supplements.filter(function (s) { return s.status === "active"; }), fd = data.supplements.filter(function (s) { return s.status === "food"; });
    var cA = act.map(function (s) { return cmpCard(s, S); }).filter(Boolean), cF = fd.map(function (s) { return cmpCard(s, S); }).filter(Boolean);
    if (cF.length) h += "<div class='section-title'>🥗 식품으로 대체한 영양제 — 음식으로 채웠나요?</div><div class='cmp-list'>" + cF.join("") + "</div>";
    if (cA.length) h += "<div class='section-title'>💊 복용 중인 영양제와 같은 성분</div><div class='hint' style='margin:-4px 0 8px'>초록 = 음식으로 충분 · 노랑 = 일부 · 회색 = 음식에는 거의 없음. 초록이 계속되면 그 영양제는 <b>식품으로 대체</b>를 고려해 볼 수 있습니다.</div><div class='cmp-list'>" + cA.join("") + "</div>";
    var none = act.filter(function (s) { return !supKeysOf(s).length; });
    if (none.length) h += "<div class='hint'>성분을 비교할 수 없는 영양제: " + esc(none.map(function (s) { return s.name; }).join(", ")) + "</div>";
    h += unkH + "<p class='hint' style='margin-top:10px'>값은 음식 사전의 1인분 기준 대략값입니다 (조리법·양에 따라 달라짐). 기준치는 식약처 1일 영양성분 기준치입니다.</p>";
    return h;
  }
  function bindMealLog() {
    var di = $("#meal-date"); if (di) di.onchange = function () { if (di.value) { mealDate = di.value > today() ? today() : di.value; render(); } };
    var tmr = {};
    $all(".meal-in").forEach(function (ta) {
      var sl = ta.getAttribute("data-slot");
      function flush() { clearTimeout(tmr[sl]); tmr[sl] = null; var d = mealDate || today(); saveMeal(d, sl, ta.value); var rec = $("#mr-" + sl); if (rec) rec.innerHTML = recogHtml(ta.value); var an = $("#meal-ana"); if (an) an.innerHTML = mealAnalysis(d); }
      ta.addEventListener("input", function () { clearTimeout(tmr[sl]); tmr[sl] = setTimeout(flush, 600); });
      ta.addEventListener("blur", function () { if (tmr[sl]) flush(); });
    });
  }

  // ---------------------------------------------------------------- 더보기 · 설정
  function viewMore() {
    return header("더보기") + "<div class='more-list'>" + NAV.filter(function (x) { return ["check", "meals", "otc", "exercises", "report", "cands", "groups", "settings"].indexOf(x[0]) >= 0; }).map(function (x) { return "<a href='#/" + x[0] + "'><span>" + x[2] + " " + x[1] + "</span><span>›</span></a>"; }).join("") + "</div>";
  }
  var installEvt = null;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; });
  function viewSettings() {
    var h = header("설정", "", "건강 관리 앱 버전 " + APP_VERSION + " · 주소 " + esc(location.origin));
    h += "<div class='section-title'>동기화 · 백업 (Google Drive)</div><div id='sync-panel'></div>";
    h += "<div class='section-title'>앱</div><div class='card'><div class='actions-row' style='margin-top:0'><button class='btn' data-act='check-update'>새 버전 확인</button>" + (installEvt ? "<button class='btn btn-primary' data-act='install'>이 기기에 앱 설치</button>" : "") + "</div><div class='hint' style='margin-top:8px'>새 버전을 올린 뒤에는 앱을 한 번 다시 열거나 [새 버전 확인]을 누르면 바로 반영됩니다. 캐시 지우기는 필요 없습니다.</div></div>";
    h += "<div class='section-title'>내보내기</div><div class='card'><div class='actions-row' style='margin-top:0'><button class='btn' data-act='excel'>엑셀로 내보내기</button><button class='btn' data-act='ics'>캘린더에 일정 추가 (.ics)</button></div><div class='hint' style='margin-top:8px'>캘린더에는 교체·진료·처방 종료 일정이 들어가며, 약·영양제 이름은 넣지 않습니다." + (device.lastExcelMonth ? " 마지막 월간 엑셀: " + device.lastExcelMonth : "") + "</div></div>";
    h += "<div class='section-title'>데이터 파일 (만일을 위한 보관)</div><div class='card'><div class='actions-row' style='margin-top:0'><button class='btn' data-act='json-export'>데이터 파일 내보내기</button><label class='btn'>데이터 파일 가져오기<input type='file' accept='.json' id='json-file' hidden></label></div><div class='hint' style='margin-top:8px'>다른 주소(예: run.bat → GitHub Pages)로 옮길 때나 동기화가 안 될 때 사용합니다. 가져오면 지금 기록과 합쳐집니다.</div></div>";
    h += "<div class='section-title'>잠금</div><div class='card'><div class='actions-row' style='margin-top:0'><button class='btn' data-act='change-pin'>PIN 변경</button><button class='btn' data-act='lock-now'>지금 잠그기</button></div><div class='hint' style='margin-top:8px'>PIN은 이 기기에만 저장됩니다. 5분 이상 떠나 있으면 다시 잠깁니다.</div></div>";
    return h;
  }

  // ---------------------------------------------------------------- PIN
  function hashPin(pin) {
    var salt = "supp-note-v1:"; // v0.2와 같은 방식이라 기존 PIN 그대로 사용
    if (window.crypto && crypto.subtle && window.TextEncoder) return crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + pin)).then(function (b) { return Array.prototype.map.call(new Uint8Array(b), function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); });
    var h = 0; (salt + pin).split("").forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) | 0; }); return Promise.resolve("w" + h);
  }
  var lk = null, hiddenAt = 0;
  function showLock(mode, err) {
    lk = { mode: mode, pin: "", first: lk && mode === "confirm" ? lk.first : "", err: err || "" };
    drawLock();
  }
  function drawLock() {
    var t = { unlock: "PIN을 입력하세요", setup: "새 PIN 4자리를 정하세요", confirm: "한 번 더 입력하세요" }[lk.mode];
    $("#lock").innerHTML = "<div class='lock-box'><h2>🔒 " + t + "</h2><p>건강 관리</p><div class='pin-dots'>" + [0, 1, 2, 3].map(function (i) { return "<span class='" + (i < lk.pin.length ? "on" : "") + "'></span>"; }).join("") + "</div><div class='pin-err'>" + esc(lk.err) + "</div><div class='pad'>" +
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "⌫"].map(function (k) { return k ? "<button type='button' data-k='" + k + "'>" + k + "</button>" : "<span></span>"; }).join("") + "</div>" +
      (lk.mode === "unlock" ? "<button class='link' data-k='forgot'>PIN을 잊었어요</button>" : (device.pinHash ? "<button class='link' data-k='cancel'>취소</button>" : "")) + "</div>";
    $("#lock").hidden = false;
  }
  function hideLock() { $("#lock").hidden = true; lk = null; }
  function lockKey(k) {
    if (!lk) return;
    if (k === "cancel") { hideLock(); return; }
    if (k === "forgot") { $("#lock").innerHTML = "<div class='lock-box'><h2>PIN 초기화</h2><p>PIN을 초기화하면 이 기기의 기록이 지워집니다. Google Drive에 동기화된 기록은 남아 있어, 새 PIN을 정하고 설정에서 다시 로그인하면 돌아옵니다.</p><div class='row' style='justify-content:center'><button class='btn' data-k='reset-ok'>초기화</button><button class='btn btn-primary' data-k='back'>돌아가기</button></div></div>"; return; }
    if (k === "back") { showLock("unlock"); return; }
    if (k === "reset-ok") { safeSet(DATA_KEY, ""); try { localStorage.removeItem(DATA_KEY); } catch (e) {} device = {}; saveDevice(); loadAll(); seedGroups(); importInitial(); saveData({ noSync: true }); showLock("setup"); return; }
    if (k === "⌫") lk.pin = lk.pin.slice(0, -1); else if (/^\d$/.test(k) && lk.pin.length < 4) lk.pin += k;
    lk.err = "";
    if (lk.pin.length < 4) { drawLock(); return; }
    var pin = lk.pin;
    if (lk.mode === "setup") { lk = { mode: "confirm", pin: "", first: pin, err: "" }; drawLock(); return; }
    if (lk.mode === "confirm") {
      if (pin !== lk.first) { lk = null; showLock("setup", "PIN이 일치하지 않습니다. 다시 정하세요."); return; }
      hashPin(pin).then(function (h) { device.pinHash = h; saveDevice(); hideLock(); toast("PIN을 설정했습니다."); render(); afterUnlock(); });
      return;
    }
    drawLock();
    hashPin(pin).then(function (h) { if (h === device.pinHash) { hideLock(); render(); afterUnlock(); } else { lk.pin = ""; lk.err = "PIN이 맞지 않습니다."; drawLock(); } });
  }
  function afterUnlock() { if (window.HCSync) window.HCSync.onAppReady(); }

  // ---------------------------------------------------------------- 라우터 · 이벤트
  function parseRoute() {
    var h = (location.hash || "#/home").slice(2), q = {}, qi = h.indexOf("?");
    if (qi >= 0) { h.slice(qi + 1).split("&").forEach(function (kv) { var p = kv.split("="); q[p[0]] = decodeURIComponent(p[1] || ""); }); h = h.slice(0, qi); }
    var p = h.split("/"); return { name: p[0] || "home", id: p[1] ? decodeURIComponent(p[1]) : null, q: q };
  }
  var NAV_OF = { home: "home", sups: "sups", "sup-new": "sups", "sup-edit": "sups", sup: "sups", groups: "groups", report: "report", cands: "cands", meds: "meds", "med-new": "meds", "med-edit": "meds", "visit-new": "meds", "visit-edit": "meds", logs: "logs", "log-new": "logs", "log-edit": "logs", settings: "settings", costs: "sups", more: "more", check: "check", otc: "otc", "otc-new": "otc", "otc-edit": "otc", meals: "meals", "meals-new": "meals", "meals-edit": "meals", exercises: "exercises", "exercises-new": "exercises", "exercises-edit": "exercises" };
  function render() {
    var r = parseRoute(), html;
    renderNav(NAV_OF[r.name] || "home");
    switch (r.name) {
      case "sups": if (r.q.f) { supFilter = r.q.f; history.replaceState(null, "", "#/sups"); } html = viewSups(); break;
      case "sup-new": html = viewSupForm(null, r.q); break;
      case "sup-edit": html = viewSupForm(r.id); break;
      case "sup": html = viewSup(r.id); break;
      case "groups": html = viewGroups(); break;
      case "report": if (r.q.m) { reportMonth = r.q.m; goCost = r.q.go === "cost"; history.replaceState(null, "", "#/report"); } html = viewReport(); break;
      case "cands": html = viewCands(); break;
      case "meds": if (r.q.h) { hlHosp = r.q.h; history.replaceState(null, "", "#/meds"); } html = viewMeds(); break;
      case "med-new": html = viewMedForm(null, r.q); break;
      case "visit-new": html = viewVisitForm(null, r.q); break;
      case "visit-edit": html = viewVisitForm(r.id); break;
      case "med-edit": html = viewMedForm(r.id); break;
      case "logs": html = viewLogs(); break;
      case "log-new": html = viewLogForm(null); break;
      case "log-edit": html = viewLogForm(r.id); break;
      case "otc": html = viewOtc(); break;
      case "otc-new": html = viewOtcForm(null); break;
      case "otc-edit": html = viewOtcForm(r.id); break;
      case "check": html = viewCheck(); break;
      case "meals": html = mealMode === "log" ? viewMealLog() : viewKb("meals"); break;
      case "exercises": html = exMode === "check" ? viewExCheck() : viewKb("exercises"); break;
      case "meals-new": case "exercises-new": html = viewKbForm(r.name.split("-")[0], null); break;
      case "meals-edit": case "exercises-edit": html = viewKbForm(r.name.split("-")[0], r.id); break;
      case "costs": if (r.q.y) { costYear = r.q.y; history.replaceState(null, "", "#/costs"); } html = viewCosts(); break;
      case "settings": html = viewSettings(); break;
      case "more": html = viewMore(); break;
      default: html = viewHome();
    }
    $("#main").innerHTML = html;
    if (r.name === "sup-new") bindSupForm(null, r.q);
    if (r.name === "sup-edit") bindSupForm(r.id);
    if (r.name === "med-new" || r.name === "med-edit") bindMedForm(r.id);
    if (r.name === "visit-new" || r.name === "visit-edit") bindVisitForm(r.id);
    if (r.name === "log-new" || r.name === "log-edit") bindLogForm(r.id);
    if (r.name === "logs") {
      var qf = $("#log-quick"); qf.onsubmit = function (e) { e.preventDefault(); if (!qf.body.value.trim()) return; saveLog({ id: uid("l") }, qf.date.value || today(), qf.body.value); logDraft = ""; toast("기록했습니다."); render(); };
      qf.body.oninput = function () { logDraft = qf.body.value; };
      qf.body.onkeydown = function (e) { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) qf.requestSubmit(); };
      bindSearch("#log-q", function (v) { logQuery = v; }, "#log-results", logResults); }
    if (r.name === "otc") bindSearch("#otc-q", function (v) { otcQuery = v; }, "#otc-results", otcResults);
    if (r.name === "otc-new" || r.name === "otc-edit") bindOtcForm(r.id);
    if (r.name === "meals" && mealMode === "log") bindMealLog();
    if (r.name === "exercises" && exMode === "check") bindExCheck();
    if (KB[r.name] && $("#kb-q")) bindSearch("#kb-q", function (v) { KB[r.name].q = v; }, "#kb-results", function () { return kbResults(r.name); });
    if (/^(meals|exercises)-(new|edit)$/.test(r.name)) bindKbForm(r.name.split("-")[0], r.id);
    if (r.name === "cands") { var fi = $("#yt-file"); if (fi) fi.onchange = function () { if (fi.files[0]) importYoutubeExcel(fi.files[0]); }; }
    if (r.name === "settings") { var jf = $("#json-file"); jf.onchange = function () { if (jf.files[0]) importJson(jf.files[0]); }; if (window.HCSync) window.HCSync.renderPanel($("#sync-panel")); }
    if (r.name === "meds" && hlHosp) { var hg = $("#hosp-" + hlHosp); hlHosp = ""; if (hg) setTimeout(function () { hg.scrollIntoView({ block: "start", behavior: "smooth" }); }, 0); }
    if (r.name === "report") { var tw = $(".chart-card .chart-wrap"), ts = $(".tl-m.sel"); if (tw && ts && tw.scrollWidth > tw.clientWidth) { var nm = $(".tl-head .tl-name"), d = ts.getBoundingClientRect().left - tw.getBoundingClientRect().left - (nm ? nm.offsetWidth : 150) - ts.offsetWidth * 2; tw.scrollLeft = Math.max(0, tw.scrollLeft + d); } }
    if (r.name === "report" && reportScroll) { reportScroll = false; var md = $("#month-detail"); if (md) setTimeout(function () { md.scrollIntoView({ block: "start" }); }, 0); }
    else if (r.name === "report" && goCost) { goCost = false; var cc = $("#month-detail"); if (cc) setTimeout(function () { cc.scrollIntoView({ block: "start" }); }, 0); }
    if (window.HCSync) window.HCSync.renderBadges();
  }
  function isFormRoute() { var n = parseRoute().name, ae = document.activeElement; return /-(new|edit)$/.test(n) || !$("#modal").hidden || !!(ae && ae.classList && ae.classList.contains("meal-in")); }

  function onClick(e) {
    var k = e.target.closest("#lock [data-k]"); if (k) { lockKey(k.getAttribute("data-k")); return; }
    var fs = e.target.closest("[data-fill-store]");
    if (fs) { var fm = fs.closest("form"), si = fm && fm.querySelector("input[name=store]"); if (si) { si.value = fs.getAttribute("data-fill-store"); si.dispatchEvent(new Event("input", { bubbles: true })); } return; }
    var b = e.target.closest("[data-act]"); if (!b || b.tagName === "SELECT") return;
    var a = b.getAttribute("data-act"), id = b.getAttribute("data-id"), gid = b.getAttribute("data-g");
    switch (a) {
      case "swap": swapModal(id); break;
      case "postpone": doPostpone(id); break;
      case "rebuy": rebuyModal(id); break;
      case "log-search": logQuery = id; location.hash = "#/logs"; break;
      case "sup-open": supOpen(id); break;
      case "edit-purchase": (function () { var pp = get("purchases", id); if (pp) purchaseModal(pp.supplementId, pp.id); })(); break;
      case "sup-status": setSupStatus(id, b.getAttribute("data-st")); break;
      case "sup-del": deleteSup(id); break;
      case "sup-filter": supFilter = id; render(); break;
      case "del-purchase": confirmBox("구매 기록 삭제", "이 구매 기록을 지울까요?", "삭제", function () { remove("purchases", id); saveData(); render(); }, true); break;
      case "up": reorder(gid, id, -1); break;
      case "down": reorder(gid, id, 1); break;
      case "save-kw": var g = get("groups", gid); g.keywords = $("[data-kw='" + gid + "']").value.split(",").map(function (x) { return x.trim(); }).filter(Boolean); upsert("groups", g); saveData(); toast("키워드를 저장했습니다."); render(); break;
      case "del-group": confirmBox("그룹 삭제", "'" + groupName(gid) + "' 그룹을 지울까요?", "삭제", function () { remove("groups", gid); saveData(); render(); }, true); break;
      case "add-group":
        openModal("<h2>그룹 추가</h2><form class='form' id='gf'><div class='field'><label>그룹 이름</label><input class='input' name='n' required placeholder='예: 콜라겐 · 피부'></div><div class='field'><label>자동 분류 키워드 (쉼표로 구분)</label><input class='input' name='k' placeholder='예: 콜라겐, 히알루론산'></div><div class='row-end'><button type='button' class='btn' data-m='no'>취소</button><button class='btn btn-primary' type='submit'>추가</button></div></form>", function (box) {
          box.querySelector("[data-m=no]").onclick = closeModal;
          box.querySelector("#gf").onsubmit = function (ev) { ev.preventDefault(); var f = ev.target; upsert("groups", { id: uid("g"), name: f.n.value.trim(), keywords: f.k.value.split(",").map(function (x) { return x.trim(); }).filter(Boolean), periodMonths: DEFAULT_PERIOD, order: [], sortIndex: 100 + data.groups.length }); saveData(); closeModal(); render(); };
        }); break;
      case "pick-month": reportMonth = id; reportScroll = true; render(); break;
      case "rep-cost": costDetailModal(id); break;
      case "cost-year": if (id) { costYear = id; render(); } break;
      case "rep-year": if (id) { reportMonth = id + "-" + (reportMonth || ym(today())).slice(5); if (reportMonth > ym(today()) && id === today().slice(0, 4)) reportMonth = ym(today()); render(); } break;
      case "rep-month": if (id) { reportMonth = id; render(); } break;
      case "rep-sups": supListModal(id); break;
      case "month": reportMonth = monthAdd(reportMonth || ym(today()), +id); reportScroll = true; render(); break;
      case "cand-src": candSrc = id; render(); break;
      case "cand-all": candShowAll = !candShowAll; render(); break;
      case "cand-add": candModal(null); break;
      case "cand-edit": candModal(id); break;
      case "cand-target": candTargetModal(id); break;
      case "cand-hold": var c = get("candidates", id); c.status = c.status === "hold" ? "candidate" : "hold"; upsert("candidates", c); saveData(); render(); break;
      case "cand-del": confirmBox("후보 삭제", "이 추천 후보를 지울까요? 유튜브 엑셀을 다시 불러와도 되살아나지 않습니다.", "삭제", function () { remove("candidates", id); data.supplements.forEach(function (s) { if (s.nextRef === "cand:" + id) { s.nextRef = ""; upsert("supplements", s); } }); saveData(); render(); }, true); break;
      case "visit-open": visitOpen(id); break;
      case "check-waiting": checkWaiting = id === "1"; render(); break;
      case "food-swap": foodSwapModal(id); break;
      case "ex-mode": exMode = id; render(); break;
      case "ex-day": exDate = id === "0" ? today() : addDays(exDate || today(), +id); if (exDate > today()) exDate = today(); render(); break;
      case "ex-goto": if (id <= today()) { exDate = id; render(); } break;
      case "ex-check": exToggle(id, +gid); break;
      case "ex-all": exToggle(id, -1); break;
      case "ex-remove": confirmBox("운동 기록 지우기", "이날의 이 운동 체크를 지울까요?", "지우기", function () { remove("exerciseLogs", exLogId(exDate || today(), id)); saveData(); render(); }, true); break;
      case "meal-mode": mealMode = id; render(); break;
      case "meal-range": mealRange = id; render(); break;
      case "meal-day": mealDate = id === "0" ? today() : addDays(mealDate || today(), +id); if (mealDate > today()) mealDate = today(); render(); break;
      case "med-open": medOpen(id); break;
      case "hosp-add": location.hash = "#/visit-new?new=1"; break;
      case "hosp-edit": hospModal(id); break;
      case "hosp-del":
        var cnt = data.medications.filter(function (m) { return m.hospitalId === id; }).length;
        if (cnt) { toast("이 병원의 약 " + cnt + "개를 먼저 지우거나 다른 병원으로 옮기세요."); break; }
        confirmBox("병원 삭제", "'" + hospitalName(id) + "'을 지울까요?", "삭제", function () { remove("hospitals", id); medHosp = null; saveData(); render(); }, true); break;
      case "med-renew": renewModal(id); break;
      case "med-toggle": var m = get("medications", id); confirmBox(m.status === "active" ? "복용 중단" : "다시 복용", m.status === "active" ? "의사 지시에 따라 중단한 경우에만 표시하세요." : "다시 복용중으로 바꿉니다.", "확인", function () { m.status = m.status === "active" ? "stopped" : "active"; upsert("medications", m); saveData(); render(); }); break;
      case "otc-del": confirmBox("상비약 삭제", "이 약을 지울까요?", "삭제", function () { remove("otcMeds", id); saveData(); toast("삭제했습니다."); location.hash = "#/otc"; render(); }, true); break;
      case "otc-toggle": (function () { var o = get("otcMeds", id); if (o) { o.status = o.status === "used" ? "have" : "used"; upsert("otcMeds", o); saveData(); render(); } })(); break;
      case "otc-tab": otcTab = id; otcQuery = ""; render(); break;
      case "otc-open": otcOpen(id); break;
      case "kb-tab": KB[gid].tab = id; KB[gid].q = ""; render(); break;
      case "search-clear": (function () { var el = $("#" + id); if (el) { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); el.focus(); } })(); break;
      case "kb-open": kbOpen(gid, id); break;
      case "kb-del": confirmBox("삭제", "이 항목을 지울까요?", "삭제", function () { remove(gid, id); saveData(); toast("삭제했습니다."); location.hash = "#/" + gid; render(); }, true); break;
      case "med-del": confirmBox("병원약 삭제", "'" + get("medications", id).name + "'을 지울까요?", "삭제", function () { remove("medications", id); saveData(); location.hash = "#/meds"; render(); }, true); break;
      case "log-del": confirmBox("기록 삭제", "이 건강 기록을 지울까요?", "삭제", function () { remove("healthLogs", id); saveData(); toast("삭제했습니다."); location.hash = "#/logs"; render(); }, true); break;
      case "excel": exportExcel(false); break;
      case "excel-monthly": exportExcel(true); break;
      case "print": window.print(); break;
      case "ics": exportIcs(); break;
      case "json-export": exportJson(); break;
      case "change-pin": lk = null; showLock("setup"); break;
      case "lock-now": showLock("unlock"); break;
      case "install": if (installEvt) { installEvt.prompt(); installEvt = null; } break;
      case "check-update": checkUpdate(true); break;
    }
  }
  function onChange(e) { var t = e.target;
    if (t.matches("select[data-sel]")) { var a = t.getAttribute("data-sel"), v = t.value;
      if (a === "cost-year") costYear = v; else if (a === "rep-year") { reportMonth = v + "-" + (reportMonth || ym(today())).slice(5); if (reportMonth > ym(today())) reportMonth = ym(today()); } else if (a === "rep-month") reportMonth = v;
      render(); return; }
    if (t.name === "storeSel") { var si = t.form && t.form.querySelector("input[name=store]"); if (si) { if (t.value === "__new") { si.style.display = ""; si.value = ""; si.focus(); } else { si.style.display = "none"; si.value = t.value; } } return; } if (t.matches("select[data-act='move']") && t.value !== "__keep") moveToGroup(t.getAttribute("data-id"), t.value); }
  function onKey(e) { if (!$("#lock").hidden) { if (/^\d$/.test(e.key)) lockKey(e.key); else if (e.key === "Backspace") lockKey("⌫"); } else if (e.key === "Escape" && !$("#modal").hidden) closeModal(); }

  // 서비스 워커 — 새 버전이 오면 상단에 "새로고침" 표시 (수영 앱: 캐시 때문에 옛 화면이 보이던 문제)
  var swReg = null;
  function setupSW() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    navigator.serviceWorker.register("sw.js").then(function (reg) {
      swReg = reg; reg.update().catch(function () {});
      reg.addEventListener("updatefound", function () { var nw = reg.installing; if (nw) nw.addEventListener("statechange", function () { if (nw.state === "installed" && navigator.serviceWorker.controller) $("#update-bar").hidden = false; }); });
    }).catch(function () {});
    $("#update-btn").onclick = function () { location.reload(); };
  }
  function checkUpdate(manual) {
    if (!swReg) { if (manual) location.reload(); return; }
    swReg.update().then(function () { if (manual) { toast("최신 파일을 확인했습니다. 다시 불러옵니다."); setTimeout(function () { location.reload(); }, 800); } }).catch(function () { if (manual) toast("인터넷 연결을 확인하세요."); });
  }

  function init() {
    loadAll();
    var ch = seedGroups(); ch = importInitial() || ch; ch = applyUpdates() || ch; if (ch) saveData({ noSync: true });
    document.addEventListener("click", onClick); document.addEventListener("change", onChange); document.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", function () { if (!$("#modal").hidden) { $("#modal").hidden = true; } render(); window.scrollTo(0, 0); });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") hiddenAt = Date.now();
      else { if (device.pinHash && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS) showLock("unlock"); else if (!isFormRoute()) render(); checkUpdate(false); }
    });
    setupSW();
    render();
    if (!device.pinHash) showLock("setup"); else showLock("unlock");
  }

  window.HCApp = {
    version: APP_VERSION, collections: COLLECTIONS,
    getData: function () { return data; },
    replaceData: function (d) { COLLECTIONS.concat(["tombstones"]).forEach(function (c) { data[c] = d[c] || []; }); seedGroups(); saveData({ noSync: true }); },
    isUnlocked: function () { return $("#lock").hidden; },
    render: function () { if (isFormRoute()) { renderNav(NAV_OF[parseRoute().name]); if (window.HCSync) window.HCSync.renderBadges(); } else render(); },
    toast: toast,
    _t: { stock: stock, swapDue: swapDue, nextChoices: nextChoices, dictLookup: dictLookup, buildAlerts: buildAlerts, periodsOf: periodsOf, medRunOut: medRunOut, activeInMonth: activeInMonth, workbookSheets: workbookSheets, excelBlob: excelBlob, parseFoods: parseFoods, sumFoods: sumFoods, checkAll: checkAll, supKeysOf: supKeysOf }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
