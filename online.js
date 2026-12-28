/* Plus Control — ONLINE MODE adapter.
   Loaded after the app script. If window.PC_CONFIG is missing, nothing happens (demo mode).
   The server (Postgres + RLS) is the source of truth: every action is sent to the server,
   then the screen state is rebuilt from what the server returns. */
(function () {
  'use strict';
  var CONF = window.PC_CONFIG;
  if (!CONF || !CONF.url || !CONF.key || !window.supabase || !window.PC) return;

  var sb = window.supabase.createClient(CONF.url, CONF.key, { auth: { persistSession: true, autoRefreshToken: true } });
  var api = window.PC.create(sb);
  var O = { in: false, st: null, tenantId: null, uuid: {}, code: {}, weeks: {}, snap: null, busy: 0, zoneId: null };
  window.__PC_ONLINE = O;

  var cap = function (s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; };
  var low = function (s) { return String(s || '').toLowerCase(); };
  var HM = function (t) { return t ? String(t).slice(0, 5) : ''; };

  // ---------- tiny UI helpers --------------------------------------------
  function toast(msg, bad) {
    var el = document.getElementById('pc-toast');
    if (!el) {
      el = document.createElement('div'); el.id = 'pc-toast';
      el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99999;max-width:92vw;padding:12px 18px;border-radius:10px;font:14px system-ui;color:#fff;box-shadow:0 8px 30px rgba(0,0,0,.25)';
      document.body.appendChild(el);
    }
    el.style.background = bad ? '#9b1c1c' : '#1f2937'; el.textContent = msg; el.style.display = 'block';
    clearTimeout(el._t); el._t = setTimeout(function () { el.style.display = 'none'; }, bad ? 6000 : 2500);
  }
  window.toast = toast;
  function busy(on) {
    O.busy += on ? 1 : -1;
    var el = document.getElementById('pc-busy');
    if (!el) {
      el = document.createElement('div'); el.id = 'pc-busy';
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;height:3px;z-index:99999;background:linear-gradient(90deg,#8A1538,#d4849b);display:none';
      document.body.appendChild(el);
    }
    el.style.display = O.busy > 0 ? 'block' : 'none';
  }
  function fail(e) { toast((e && e.message) || String(e), true); }

  // ---------- server rows -> the app's in-memory shapes -------------------
  var wkOf = function (d) { return wkStart(d); };

  function mapEmployees(rows) {
    O.uuid = {}; O.code = {};
    return rows.map(function (r) {
      O.uuid[r.code] = r.id; O.code[r.id] = r.code;
      return { id: r.code, name: r.name, email: r.email || '', role: cap(r.role), _p: r.profile_id, rate: +(r.salary || 0),
        hire: r.hire_date, jt: r.job_title || '', fp: r.fp_code || '', perms: r.perms || null, face: !!r.face_desc, on: r.active ? 1 : 0, left: r.left_on || null, del: r.deleted_at || null, hist: r.history || [], made: r.created_at || null, sch: r.in_schedule === false ? 0 : 1, wst: r.wst || 'Old', cov: r.coverage || '', ph: '', _u: r.id };
    });
  }
  function mapState(d) {
    var emps = mapEmployees(d.employees);
    var delCodes = {}; d.employees.forEach(function (r) { if (r.deleted_at) delCodes[r.code] = 1; });
    var cfg = Object.assign({}, CFG, d.tenant && d.tenant.settings ? d.tenant.settings : {});
    var sh = {}, kind = {}, shl = [], lt = {}, no = {}, scol = {}, lbl = {};
    var LCOL = { AL: '#b7791f', SL: '#2b8a6e', CL: '#2a7f9e', UL: '#8a5a44', ML: '#c2417c', MG: '#d946a8', BL: '#475569', PH: '#0f766e' };
    d.shifts.forEach(function (s) {
      kind[s.code] = s.kind;
      lbl[s.code] = s.label || s.code;
      if (s.color) scol[s.code] = s.color;
      if (s.kind === 'work') { sh[s.code] = [HM(s.start_t), HM(s.end_t)]; shl.push(s.code); }
      else if (s.kind === 'leave') { lt[s.code] = [s.label || s.code, s.color || LCOL[s.code] || '#475569']; }
      else { no[s.code] = s.label || s.code; }
    });
    shl.sort();
    O.weeks = {}; d.weeks.forEach(function (w) { O.weeks[w.week_start] = w.status; });

    var R = [], ROS = {}, ri = 0;
    d.cells.forEach(function (c) {
      var ws = wkOf(c.day), st = O.weeks[ws], eid = O.code[c.employee_id];
      if (!eid || delCodes[eid]) return;
      if (st === 'published') {
        var leave = kind[c.code] === 'leave';
        R.push({ i: ri++, date: c.day, eid: eid, code: (kind[c.code] === 'work' || kind[c.code] === 'off') ? c.code : 'OFF', lt: leave ? c.code : null, sp: 0, ep: 0, notes: '', leave: 0 });
      } else {
        var w = ROS[ws] = ROS[ws] || { cells: {}, pub: false, lock: st === 'saved', dirty: false };
        (w.cells[eid] = w.cells[eid] || {})[c.day] = c.code;
      }
    });
    // Managers and admins have no schedule cells, so each day they punch gets an attendance-only
    // row of its own: recorded and shown, never counted in the agent coverage numbers.
    var roleOf = {}; emps.forEach(function (e) { roleOf[e.id] = e.role; });
    var haveDay = {}; R.forEach(function (r) { haveDay[r.eid + '|' + r.date] = 1; });
    var seenDay = {};
    d.punches.forEach(function (p) {
      var eid = O.code[p.employee_id]; if (!eid || roleOf[eid] === 'Agent') return;
      var day = dstr(new Date(p.at)); var k = eid + '|' + day;
      if (haveDay[k] || seenDay[k]) return;
      seenDay[k] = 1;
      R.push({ i: ri++, date: day, eid: eid, code: '', sp: 0, ep: 0, notes: '', leave: 0 });
    });
    var F = d.punches.map(function (p) {
      return { id: p.id, eid: O.code[p.employee_id], m: Date.parse(p.at) / 60000,
        type: p.kind === 'in' ? 'Check-In' : 'Check-Out', dev: p.device || 'Face + GPS',
        lat: p.lat, lng: p.lng, dist: p.distance_m, img: null, void: p.void ? 1 : 0, face: p.face_ok === false ? 0 : 1,
        ed: p.edited ? { by: 'Manager', at: '', was: 'Edited' } : null, _id: p.id };
    }).filter(function (p) { return p.eid; });
    var by = function (x) { return x || ''; };
    var LV = d.leave.map(function (l) { return { id: l.ref, eid: O.code[l.employee_id], from: l.from_date, to: l.to_date, days: l.days, ltype: l.leave_type || '', lsub: l.leave_subtype || '', daysText: l.days_text || '', reason: l.reason || '', file: l.file_path || '', fname: l.file_name || '', st: l.status, by: by(l.decided_by), _u: l.id }; });
    var PM = d.perm.map(function (p) { return { id: p.ref, date: p.work_date, eid: O.code[p.employee_id], type: p.kind, min: p.minutes, reason: p.reason || '', from_time: p.from_time || '', to_time: p.to_time || '', to_date: p.to_date || '', st: p.status, by: by(p.decided_by), _u: p.id }; });
    var XR = d.extra.map(function (x) { return { id: x.ref, eid: O.code[x.employee_id], date: x.work_date, type: x.kind, hours: +x.hours, reason: x.reason || '', from_time: x.from_time || '', to_time: x.to_time || '', to_date: x.to_date || '', st: x.status, by: by(x.decided_by), _u: x.id }; });
    var SW = d.swaps.map(function (s) { return { id: s.ref, eid: O.code[s.employee_id], date: s.day, with: O.code[s.with_id], wdate: s.with_day, reason: s.reason || '', st: s.status, by: by(s.decided_by), _u: s.id }; });
    var SV = (d.service || []).map(function (s) { return { id: s.ref, eid: O.code[s.employee_id], k: s.kind, date: s.work_date, end: s.end_date || s.work_date, item: s.item || '', qty: s.quantity, itype: s.item_type || '', price: s.price, file: s.file_path || '', fname: s.file_name || '', reason: s.reason || '', st: s.status, by: by(s.decided_by), _u: s.id }; });
    var z = (d.zones || [])[0];
    O.zoneId = z ? z.id : null;
    var ZONE = z ? { name: z.name, lat: z.lat, lng: z.lng, r: z.radius_m } : { name: '', lat: 30.0444, lng: 31.2357, r: 150 };
    var ADJ = {};
    (d.adj || []).forEach(function (a) { var c = O.code[a.employee_id]; if (c) ADJ[c + a.period_from + a.period_to] = +a.amount; });
    emps.sort(function (a, b) { return String(a.id).localeCompare(String(b.id), undefined, { numeric: true }); });
    return { E: emps, R: R, F: F, LV: LV, PM: PM, XR: XR, SW: SW, SV: SV, ROS: ROS, ZONE: ZONE, CFG: cfg, SH: sh, SHL: shl, LT: lt, NO: no, SCOL: scol, SLBL: lbl, ADJ: ADJ };
  }

  // leave marking + permissions are derived client-side exactly like the demo does
  function derive() {
    LV.forEach(function (l) {
      if (l.st === 'Approved') R.forEach(function (r) { if (r.eid === l.eid && r.date >= l.from && r.date <= l.to && r.code !== 'OFF') r.leave = 1; });
    });
    PM.forEach(applyPerm);
  }

  function loadTenantData(tid) {
    var f = function (t, q) { var x = sb.from(t).select(q || '*'); if (tid) x = x.eq('tenant_id', tid); return x.then(function (r) { if (r.error) throw r.error; return r.data; }); };
    var isAgent = O.st && O.st.role === 'agent';
    var tq = sb.from('tenants').select('*'); if (tid) tq = tq.eq('id', tid);
    return Promise.all([
      tq.then(function (r) { if (r.error) throw r.error; return r.data[0]; }),
      isAgent ? Promise.all([sb.from('directory').select('*'), sb.from('employees').select('*')]).then(function (a) {
        if (a[0].error) throw a[0].error; if (a[1].error) throw a[1].error;
        var own = {}; a[1].data.forEach(function (e) { own[e.id] = e; });          // RLS: an agent receives only their own row here
        return a[0].data.map(function (e) { return own[e.id] || { id: e.id, code: e.code, name: e.name, role: e.role, active: e.active, job_title: e.job_title || null, in_schedule: e.in_schedule, salary: 0, hire_date: '2000-01-01', email: '' }; });
      }) : f('employees'),
      f('shift_codes'), f('zones'), f('schedule_weeks'), f('schedule_cells'), f('punches'),
      f('leave_requests'), f('extra_requests'), f('permission_requests'), f('swap_requests'), f('pay_adjustments'), f('service_requests')
    ]).then(function (a) {
      return mapState({ tenant: a[0], employees: a[1], shifts: a[2], zones: a[3], weeks: a[4], cells: a[5], punches: a[6], leave: a[7], extra: a[8], perm: a[9], swaps: a[10], adj: a[11], service: a[12] });
    });
  }

  function install(st) {
    E = st.E; R = st.R; F = st.F; LV = st.LV; PM = st.PM; XR = st.XR; SW = st.SW; SV = st.SV || []; ROS = st.ROS; ZONE = st.ZONE; CFG = st.CFG; SH = st.SH; SHL = st.SHL; LT = st.LT; NO = st.NO; SCOL = st.SCOL || {}; SLBL = st.SLBL || {}; ADJ = st.ADJ;
    derive(); reFE(); takeSnap();
  }

  // ---------- change detection for inline edits (settings, roster, punches) --------
  function snapOf() {
    return {
      E: JSON.stringify(E.map(function (e) { return [e.id, e.role, e.hire, e.rate, e.on, e.name]; })),
      CFG: JSON.stringify(CFG), ZONE: JSON.stringify(ZONE), ADJ: JSON.stringify(ADJ),
      F: JSON.stringify(F.map(function (p) { return [p.id, p.m, p.type, p.void]; }))
    };
  }
  function takeSnap() { O.snap = snapOf(); O.snapObj = { E: E.map(function (e) { return Object.assign({}, e); }), CFG: Object.assign({}, CFG), ZONE: Object.assign({}, ZONE), ADJ: Object.assign({}, ADJ), F: F.map(function (p) { return { id: p.id, m: p.m, type: p.type, void: p.void, _id: p._id }; }) }; }

  function diffSync() {
    if (!O.in || !O.snap || !S.user) return;
    var now = snapOf(), jobs = [], prev = O.snapObj, isMgr = S.user.role === 'Manager';
    if (!isMgr) { takeSnap(); return; }
    if (now.E !== O.snap) E.forEach(function (e) {
      var p = prev.E.find(function (x) { return x.id === e.id; });
      if (!p || !e._u) return;
      var ch = {};
      if (p.role !== e.role) ch.role = low(e.role);
      if (p.hire !== e.hire) ch.hire_date = e.hire;
      if (p.rate !== e.rate) ch.salary = e.rate;
      if (p.name !== e.name) ch.name = e.name;
      if (p.on !== e.on) { ch.active = !!e.on; ch.history = logEv(e._u, e.on ? 'restored' : 'deactivated', 'auto'); }
      if (Object.keys(ch).length) { ch.updated_at = new Date().toISOString(); ch.updated_by = (S.user && S.user.name) || 'app'; jobs.push(sb.from('employees').update(ch).eq('id', e._u)); }
    });
    if (now.CFG !== O.snap.CFG) {
      var patch = {}; Object.keys(CFG).forEach(function (k) { if (CFG[k] !== prev.CFG[k]) patch[k] = CFG[k]; });
      if (Object.keys(patch).length) jobs.push(api.updateSettings(patch));
    }
    if (now.ZONE !== O.snap.ZONE) {
      var zrow = { name: ZONE.name, lat: ZONE.lat, lng: ZONE.lng, radius_m: Math.round(ZONE.r) };
      jobs.push(O.zoneId ? sb.from('zones').update(zrow).eq('id', O.zoneId) : sb.from('zones').insert(zrow));
    }
    if (now.ADJ !== O.snap.ADJ) Object.keys(ADJ).forEach(function (k) {
      if (ADJ[k] === prev.ADJ[k]) return;
      var to = k.slice(-10), from = k.slice(-20, -10), code = k.slice(0, -20), u = O.uuid[code];
      if (u) jobs.push(sb.from('pay_adjustments').upsert({ employee_id: u, period_from: from, period_to: to, amount: +ADJ[k] || 0 }, { onConflict: 'employee_id,period_from,period_to' }));
    });
    if (now.F !== O.snap.F) F.forEach(function (p) {
      var o = prev.F.find(function (x) { return x.id === p.id; });
      if (!o || !p._id) return;
      var ch = {};
      if (o.void !== p.void) ch.void = !!p.void;
      if (o.m !== p.m) ch.at = new Date(p.m * 60000).toISOString();
      if (o.type !== p.type) ch.kind = p.type === 'Check-In' ? 'in' : 'out';
      if (Object.keys(ch).length) jobs.push(sb.from('punches').update(ch).eq('id', p._id));
    });
    O.snap = now; takeSnap();
    if (jobs.length) { busy(true); Promise.all(jobs.map(function (j) { return Promise.resolve(j).then(function (r) { if (r && r.error) throw r.error; }); }))
      .then(function () { toast(S.lang === 'ar' ? 'تم الحفظ' : 'Saved'); })
      .catch(function (e) { fail(e); return refresh(); }).then(function () { busy(false); }); }
  }

  // ---------- refresh from the server ----------------------------------------
  function refresh() {
    if (!O.in) return Promise.resolve();
    return loadTenantData(S.ownerView ? O.tenantId : null).then(function (st) {
      var keepView = S.view; install(st); S.view = keepView; render();
    }).catch(fail);
  }
  function act(promise) { busy(true); return Promise.resolve(promise).then(function (r) { if (r && r.error) throw r.error; return refresh(); }).catch(function (e) { fail(e); return refresh(); }).then(function () { busy(false); }); }

  // ---------- login / lock / owner --------------------------------------------
  function lockScreen(st) {
    S.lock = { name: st.company, end: st.contract_end, why: st.reason || 'expired' }; S.user = null; O.in = false;
    return sb.auth.signOut().then(function () { render(); });
  }
  function afterAuth(st) {
    O.st = st; S.lock = null;
    if (!st) { return sb.auth.signOut().then(function () { S.lerr = 1; render(); }); }
    if (st.role === 'owner') return enterOwner(st);
    if (st.locked) return lockScreen(st);
    O.in = true; O.tenantId = st.tenant_id; S.ownerView = false;
    return loadTenantData(null).then(function (data) {
      install(data);
      var me = E.find(function (e) { return e._u === st.employee_id; });
      if (!me) throw new Error(S.lang === 'ar' ? 'حسابك غير مرتبط بموظف' : 'Your account is not linked to an employee record');
      if (!me.on) {
        O.in = false; S.user = null;
        S.lock = { name: st.company, end: st.contract_end, why: 'archived' };
        return sb.auth.signOut().then(function () { render(); });
      }
      var nav = null; try { nav = JSON.parse(sessionStorage.getItem('pc-nav') || 'null'); } catch (e) {}
      S.tid = 'ONLINE'; S.user = me;
      S.view = (nav && nav.view && nav.view !== 'owner' && typeof V[nav.view] === 'function') ? nav.view
        : (/[?&]open=requests/.test(location.search) ? 'requests' : 'home');
      if (S.view === 'requests' && nav && nav.rtab) S.rtab = nav.rtab;
      S.lerr = 0; render();
    });
  }
  function ownerTenants() {
    return Promise.all([sb.from('tenants').select('*').order('created_at'), sb.from('employees').select('*')]).then(function (a) {
      if (a[0].error) throw a[0].error; if (a[1].error) throw a[1].error;
      TEN.length = 0;
      a[0].data.forEach(function (t) {
        var ems = a[1].data.filter(function (e) { return e.tenant_id === t.id; }).map(function (r) { return { id: r.code, name: r.name, email: r.email || '', role: cap(r.role), _p: r.profile_id, rate: +r.salary, hire: r.hire_date, on: r.active ? 1 : 0, left: r.left_on || null, ph: '', _u: r.id }; });
        TEN.push({ id: t.id, name: t.name, start: t.contract_start, end: t.contract_end, active: t.status === 'active',
          d: { E: ems, R: [], F: [], LV: [], PM: [], XR: [], SW: [], ROS: {}, ZONE: (typeof ZONE0 !== 'undefined' ? ZONE0 : ZONE), CFG: Object.assign({}, CFG, t.settings || {}), SH: SH, ADJ: {} } });
      });
    });
  }
  function enterOwner(st) {
    O.in = true; O.tenantId = null; S.tid = null; S.ownerView = false;
    return ownerTenants().then(function () {
      OWNER.name = st.name; OWNER.email = st.email || OWNER.email;
      S.user = OWNER; S.view = 'owner'; S.lerr = 0; render();
    });
  }
  window.doLogin = function (em, pw) {
    busy(true);
    return sb.auth.signInWithPassword({ email: em, password: pw }).then(function (r) {
      if (r.error) { S.lerr = 1; render(); return; }
      return api.status().then(function (st) {
        if (PWD0 && pw === PWD0 && st && st.role !== 'owner') { forceChange_(st); return; }
        return afterAuth(st);
      });
    }).catch(function (e) { fail(e); }).then(function () { busy(false); });
  };

  // owner actions
  window.mkTenant = function () {
    if (!isOwner()) return;
    var nm = $('#cn').value.trim(), an = $('#cm').value.trim(), em = $('#ce').value.trim().toLowerCase(), st = $('#cs').value || TODAY, en = $('#cen').value;
    if (!nm || !an || !em || !en || en < st) { S.oerr = tt('Fill every field and make sure the end date is after the start date.'); return render(); }
    var pw = PWD0;
    busy(true);
    api.fn({ action: 'create_company', name: nm, contract_start: st, contract_end: en, manager_name: an, manager_email: em, manager_password: pw })
      .then(function () { S.tmp = { t: 'Company created', name: an, email: em, pw: pw }; return ownerTenants(); })
      .then(function () { render(); }).catch(function (e) { S.oerr = e.message; render(); }).then(function () { busy(false); });
  };
  function ownerContract(id, start, end, status) { busy(true); return api.ownerSetContract(id, start, end, status).then(ownerTenants).then(function () { render(); }).catch(fail).then(function () { busy(false); }); }
  window.setT = function (id, k, v) { if (!isOwner() || !v) return; var t = tById(id); if (k === 'end' && v < t.start || k === 'start' && v > t.end) return render(); ownerContract(id, k === 'start' ? v : null, k === 'end' ? v : null, null); };
  window.extT = function (id, n) { if (!isOwner()) return; var t = tById(id); ownerContract(id, null, addMonths(t.end > TODAY ? t.end : TODAY, n), null); };
  window.togT = function (id) { if (!isOwner()) return; var t = tById(id); ownerContract(id, null, null, t.active ? 'suspended' : 'active'); };
  window.resetT = function (id) {
    if (!isOwner()) return; var t = tById(id), m = t.d.E.find(function (e) { return e.role === 'Manager'; }); if (!m) return;
    var pw = PWD0; busy(true);
    sb.from('profiles').select('id').eq('tenant_id', id).eq('role', 'manager').then(function (r) {
      if (r.error || !r.data.length) throw (r.error || new Error('manager not found'));
      return api.fn({ action: 'reset_password', user_id: r.data[0].id, password: pw });
    }).then(function () { S.tmp = { t: 'Password reset', name: m.name, email: m.email, pw: pw }; render(); }).catch(fail).then(function () { busy(false); });
  };
  window.openT = function (id) {
    if (!isOwner()) return; busy(true); O.tenantId = id;
    loadTenantData(id).then(function (st) {
      install(st); S.tid = id; S.ownerView = true;
      S.user = Object.assign(Object.create(OWNER), { role: 'Manager', name: 'Youssef Ahmed (Owner)', _u: null }); S.view = 'home'; render();
    }).catch(fail).then(function () { busy(false); });
  };
  window.backOwner = function () { S.ownerView = false; O.tenantId = null; ownerTenants().then(function () { S.user = OWNER; S.tid = null; S.view = 'owner'; render(); }); };

  // ---------- employee accounts ---------------------------------------------
  window.addEmp = function () {
    var n = $('#nn').value.trim(), em = $('#ne').value.trim().toLowerCase(), jt = $('#njl') ? $('#njl').value.trim() : '';
    if (!n || !em) { S.eerr = tt('Enter a name and an email.'); return render(); }
    var code = 'E' + pad(Math.max(0, Math.max.apply(null, E.map(function (e) { return +e.id.slice(1) || 0; }))) + 1), pw = PWD0, role = low($('#nr').value);
    busy(true);
    api.fn({ action: 'create_employee', email: em, password: pw, name: n, role: role, code: code, salary: ($('#ns') ? +$('#ns').value : 0) || 0, hire_date: $('#nh').value || TODAY })
      .then(function () {
        S.eerr = ''; S.tmp = { t: 'Account created', name: n, email: em, pw: pw };
        if (!jt) return refresh();
        return sb.from('employees').update({ job_title: jt, updated_at: new Date().toISOString(), updated_by: (S.user && S.user.name) || 'app' }).eq('email', em).then(function () { return refresh(); });
      })
      .catch(function (e) { S.eerr = e.message; render(); }).then(function () { busy(false); });
  };

  // ---------- wrap the app's action handlers --------------------------------------
  function wrapAfter(name, after) {
    var orig = window[name]; if (typeof orig !== 'function') return;
    window[name] = function () {
      var args = arguments, ctx = after.before ? after.before.apply(null, args) : null;
      var res = orig.apply(this, args);
      if (!O.in || (S.user && S.user.role === 'Owner' && !S.ownerView)) return res;
      var p = after.run(ctx, args);
      if (p) act(p);
      return res;
    };
  }
  function lastOf(arr, ctxLen) { return arr.length > ctxLen ? arr[arr.length - 1] : null; }

  wrapAfter('addLeave', { before: function () { return LV.length; }, run: function (n) { var l = lastOf(LV, n); return l && api.requestLeave(S.user._u, l.from, l.to, l.days, l.reason, { leave_type: l.ltype || null, leave_subtype: l.lsub || null, days_text: l.daysText || null, file_path: l.file || null, file_name: l.fname || null }); } });
  wrapAfter('addXR', { before: function () { return XR.length; }, run: function (n) { var x = lastOf(XR, n); return x && api.requestExtra(S.user._u, x.date, x.type, x.hours, x.reason, { from_time: x.from_time || null, to_time: x.to_time || null, to_date: x.to_date || null }); } });
  wrapAfter('addPerm', { before: function () { return PM.length; }, run: function (n) { var p = lastOf(PM, n); return p && api.requestPermission(S.user._u, p.date, p.type, p.min, p.reason, { from_time: p.from_time || null, to_time: p.to_time || null, to_date: p.to_date || null }); } });
  wrapAfter('addSW', { before: function () { return SW.length; }, run: function (n) { var s = lastOf(SW, n); return s && api.requestSwap(S.user._u, O.uuid[s.with], s.date, s.wdate, s.reason); } });
  wrapAfter('decideLv', { run: function (_, a) { var l = LV.find(function (x) { return x.id == a[0]; }); return l && l._u && api.decide('leave', l._u, a[1]); } });
  wrapAfter('decideXR', { run: function (_, a) { var x = XR.find(function (v) { return v.id == a[0]; }); return x && x._u && api.decide('extra', x._u, a[1]); } });
  wrapAfter('addSV', { before: function () { return SV.length; }, run: function (n) { var s = lastOf(SV, n); return s && api.requestService(S.user._u, s.k, s.date, s.end, s.item, s.reason, { quantity: s.qty || null, item_type: s.itype || null, price: (s.price === '' || s.price === undefined) ? null : s.price, file_path: s.file || null, file_name: s.fname || null }); } });
  wrapAfter('decideSV', { run: function (_, a) { var s = SV.find(function (v) { return v.id == a[0]; }); return s && s._u && api.decide('service', s._u, a[1]); } });
  wrapAfter('decide', { run: function (_, a) { var p = PM.find(function (v) { return v.id == a[0]; }); return p && p._u && api.decide('permission', p._u, a[1]); } });
  wrapAfter('decideSW', { run: function (_, a) {
    var s = SW.find(function (x) { return x.id == a[0]; }); if (!s || !s._u) return null;
    return (a[1] === 'accept' || a[1] === 'decline') ? api.respondSwap(s._u, a[1] === 'accept') : api.decide('swap', s._u, a[1]);
  } });

  function weekPayload(ws) {
    var w = getW(ws), ds = wkDays(ws), cells = [];
    E.filter(function (e) { return typeof pcSchedRow === 'function' ? pcSchedRow(e, ws) : (e.on && e.role === 'Agent'); }).forEach(function (e) {
      ds.forEach(function (d) { var c = (w.cells[e.id] || {})[d]; if (c) cells.push({ emp: O.uuid[e.id], day: d, code: c }); });
    });
    return cells;
  }
  var _save = window.saveW;
  window.saveW = function () { _save.apply(this, arguments); if (O.in && isM()) act(sb.rpc('save_week', { p_week: RW, p_status: 'saved', p_cells: weekPayload(RW) })); };
  var _pub = window.publishW;
  window.publishW = function () {
    var ws = RW, payload = weekPayload(ws);
    var r = _pub.apply(this, arguments);
    var w = getW(ws);
    if (!O.in || !isM()) return r;
    /* only send the week when the app really published it: a refused publish (empty cells) used to
       reach the server anyway and replace the week's cells with the payload it had */
    if (!w || !w.pub) return r;
    act(sb.rpc('save_week', { p_week: ws, p_status: 'published', p_cells: payload }));
    return r;
  };



  // the request forms submit through this hook (one insert per submitted request)
  window.__pcSyncRequest = function (kind, row) {
    if (!O.in || !S.user) return;
    var p = null;
    if (kind === 'leave') p = api.requestLeave(S.user._u, row.from, row.to, row.days, row.reason, { leave_type: row.ltype || null, leave_subtype: row.lsub || null, days_text: row.daysText || null, file_path: row.file || null, file_name: row.fname || null });
    else if (kind === 'permission') p = api.requestPermission(S.user._u, row.date, row.type, row.min, row.reason, { from_time: row.from_time || null, to_time: row.to_time || null, to_date: row.to_date || null });
    else if (kind === 'overtime') p = api.requestExtra(S.user._u, row.date, row.type, row.hours, row.reason, { from_time: row.from_time || null, to_time: row.to_time || null, to_date: row.to_date || null });
    else p = api.requestService(S.user._u, row.k, row.date, row.end, row.item, row.reason, { quantity: row.qty || null, item_type: row.itype || null, price: (row.price === '' || row.price === undefined) ? null : row.price, file_path: row.file || null, file_name: row.fname || null });
    if (p) act(p);
  };


  // a requester can cancel their own pending request
  window.__pcCancelRequest = function (kind, id) {
    if (!O.in || !S.user || !id) return Promise.reject(new Error('offline'));
    return act(sb.rpc('cancel_request', { p_kind: kind, p_id: id }));
  };

  window.__pcKey = async function (key) {
    var s = await sb.auth.getSession();
    var tok = s && s.data && s.data.session && s.data.session.access_token;
    if (!tok) throw new Error('unauthorized');
    var r = await fetch(window.PC_CONFIG.url + '/functions/v1/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, apikey: window.PC_CONFIG.key },
      body: JSON.stringify({ action: 'set_key', key: key })
    });
    var d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error(d.error || ('http ' + r.status));
    return d;
  };
  window.__pcKeyStatus = async function () {
    var s = await sb.auth.getSession();
    var tok = s && s.data && s.data.session && s.data.session.access_token;
    if (!tok) return { set: false };
    var r = await fetch(window.PC_CONFIG.url + '/functions/v1/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, apikey: window.PC_CONFIG.key },
      body: JSON.stringify({ action: 'key_status' })
    });
    var d = {}; try { d = await r.json(); } catch (e) {}
    return d;
  };

  // ---------- assistant bridge: the model call lives in the edge function ----------
  window.__pcAskStream = async function (messages, image, onDelta) {
    var s = await sb.auth.getSession();
    var tok = s && s.data && s.data.session && s.data.session.access_token;
    if (!tok) throw new Error('unauthorized');
    var r = await fetch(window.PC_CONFIG.url + '/functions/v1/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, apikey: window.PC_CONFIG.key },
      body: JSON.stringify({ messages: messages, image: image || null, lang: (window.S && S.lang) || 'en' })
    });
    if (!r.ok || !r.body) {
      var d = {}; try { d = await r.json(); } catch (e) {}
      throw new Error(d.error || ('http ' + r.status));
    }
    var rd = r.body.getReader(), dec = new TextDecoder(), buf = '', out = '', err = '';
    while (true) {
      var c = await rd.read();
      if (c.done) break;
      buf += dec.decode(c.value, { stream: true });
      var nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        var line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (line.indexOf('data:') !== 0) continue;
        var pay = line.slice(5).trim(); if (!pay) continue;
        var j = null; try { j = JSON.parse(pay); } catch (e) { continue; }
        if (j.d) { out += j.d; if (onDelta) onDelta(out); }
        else if (j.error) { err = String(j.error); }
      }
    }
    if (!out && err) throw new Error(err);
    if (!out) throw new Error(err || 'empty');
    return out;
  };
  window.__pcAsk = async function (messages, image) { return window.__pcAskStream(messages, image, null); };

  // ---------- notifications (leave requests for manager and admin) ----------
  var NOTES = [], notesLoading = false, notesAt = 0;
  function paintNotes() {
    var b = document.getElementById('pc-notes-btn'); if (!b) return;
    var n = NOTES.filter(function (x) { return !x.read_at; }).length;
    var ar = window.S && S.lang == 'ar';
    b.textContent = ar ? (n ? 'الإشعارات (' + n + ')' : 'الإشعارات') : (n ? 'Notifications (' + n + ')' : 'Notifications');
    b.style.fontWeight = n ? '700' : '';
    try {
      if (n && navigator.setAppBadge) navigator.setAppBadge(n);
      else if (navigator.clearAppBadge) navigator.clearAppBadge();
    } catch (e) {}
  }
  window.__pcPaintNotes = paintNotes;
  setInterval(function () { if (document.getElementById('pc-notes-btn')) paintNotes(); }, 2000);
  function loadNotes(force) {
    if (!O.in || notesLoading) return;
    if (!force && Date.now() - notesAt < 60000) return;
    notesLoading = true; notesAt = Date.now();
    sb.from('notifications').select('*').order('created_at', { ascending: false }).limit(20).then(function (r) {
      notesLoading = false; if (r.error) return; NOTES = r.data || []; paintNotes();
    });
  }
  window.__pcShowNotes = function () {
    if (!O.in) return;
    var ar = window.S && S.lang == 'ar';
    var rows = NOTES.map(function (n) {
      var tt2 = (ar && n.title_ar) ? n.title_ar : n.title;
      var bb = (ar && n.body_ar) ? n.body_ar : (n.body || '');
      return '<div style="padding:8px 0;border-bottom:1px solid var(--bd)"><b>' + esc(tt2) + '</b><div class="note">' + esc(bb) + '</div><div class="note">' + new Date(n.created_at).toLocaleString() + '</div></div>';
    }).join('') || '<p class="note">' + (ar ? 'لا توجد إشعارات.' : 'No notifications.') + '</p>';
    pcModal('<b>'+(window.S&&S.lang=='ar'?'الإشعارات':'Notifications')+'</b>' + rows + pushButtonHtml() + '<div class="bar"><button class="btn" onclick="pcModalClose()">Close</button></div>');
    pushDiag();
    var unread = NOTES.filter(function (n) { return !n.read_at; }).map(function (n) { return n.id; });
    if (unread.length) sb.from('notifications').update({ read_at: new Date().toISOString() }).in('id', unread).then(function () { loadNotes(true); });
  };


  // ---------- Web Push: alerts that arrive with the site closed ----------
  function b64ToU8(b64) {
    var s = (b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(s), a = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i);
    return a;
  }
  function isIos() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function isStandalone() { return (navigator.standalone === true) || !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches); }
  function iosNeedsInstall() { return isIos() && !isStandalone(); }
  function pushReady() { return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window); }
  function pushNote() {
    if (iosNeedsInstall()) return 'On iPhone or iPad: tap Share, then "Add to Home Screen", open Plus Control from that icon, and enable notifications there. iOS only allows notifications for sites added to the Home Screen (iOS 16.4 or later).';
    if (!pushReady()) return 'Push is not supported in this browser.';
    if (Notification.permission === 'denied') return 'Blocked: allow notifications for this site in your browser settings.';
    return null;
  }
  window.__pcPushNote = pushNote;
  window.__pcEnablePush = function () {
    var warn = pushNote();
    if (warn && Notification && Notification.permission === 'denied') { alert(warn); return; }
    if (iosNeedsInstall()) { alert(pushNote()); return; }
    if (!pushReady()) { alert(warn || 'Push is not supported in this browser.'); return; }
    var key = (window.PC_CONFIG && window.PC_CONFIG.vapidPublicKey) || '';
    if (!key) { alert('Push key missing from config.js'); return; }
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') { alert(window.S&&S.lang=='ar'?'الإشعارات غير مسموح بها على هذا الجهاز.':'Notifications were not allowed on this device.'); return; }
      return navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription().then(function (ex) {
          return ex || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) });
        });
      }).then(function (sub) {
        var j = sub.toJSON();
        return sb.from('push_subscriptions').upsert({
          tenant_id: O.tenantId, profile_id: S.user._p, endpoint: j.endpoint,
          p256dh: j.keys.p256dh, auth: j.keys.auth, ua: navigator.userAgent
        }, { onConflict: 'endpoint' });
      }).then(function (r) {
        if (r && r.error) throw r.error;
        alert(window.S&&S.lang=='ar'?'الإشعارات مفعّلة على هذا الجهاز.':'Notifications are on for this device.');
        if (window.__pcShowNotes) window.__pcShowNotes();
      });
    }).catch(function (e) { alert('Could not enable notifications: ' + ((e && e.message) || e)); });
  };
  function pushDiag() {
    var box = document.getElementById('pc-pushbox'); if (!box) return;
    var hasN = ('Notification' in window), hasP = ('PushManager' in window);
    var bits = [
      'Build ' + (window.PC_BUILD || 'unknown'),
      (isStandalone() ? 'installed app' : 'browser tab'),
      'notifications ' + (hasN ? 'yes' : 'no'),
      'push ' + (hasP ? 'yes' : 'no'),
      'permission ' + (hasN ? Notification.permission : 'n/a')
    ];
    var el = document.createElement('div');
    el.className = 'note'; el.id = 'pc-pushdiag'; el.style.marginTop = '8px';
    el.textContent = bits.join(' · ') + ' · subscription checking';
    box.appendChild(el);
    if (!hasN || !hasP) { el.textContent = bits.join(' · ') + ' · subscription unavailable'; return; }
    try {
      navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
        el.textContent = bits.join(' · ') + ' · subscription ' + (sub ? 'active on this device' : 'none on this device');
      }).catch(function () { el.textContent = bits.join(' · ') + ' · subscription error'; });
    } catch (e) { el.textContent = bits.join(' · ') + ' · subscription error'; }
  }
  function pushButtonHtml() {
    if (!pushReady() && iosNeedsInstall()) {
      var msg = (S.lang === 'ar')
        ? 'على الآيفون: اضغط مشاركة ثم "إضافة إلى الشاشة الرئيسية"، وافتح التطبيق من الأيقونة لتفعيل الإشعارات (iOS 16.4 أو أحدث).'
        : 'On iPhone or iPad: tap Share, then "Add to Home Screen", open Plus Control from that icon, then enable notifications there. iOS needs the site on the Home Screen (iOS 16.4+).';
      return '<div style="margin-top:12px;padding:10px;border:1px solid var(--bd);border-radius:8px"><b>' + (S.lang === 'ar' ? 'خطوة واحدة على الآيفون' : 'One extra step on iPhone') + '</b><div class="note" style="margin-top:4px">' + msg + '</div></div>';
    }
    if (!pushReady() || Notification.permission === 'granted') return '';
    var lbl = (S.lang === 'ar') ? 'تشغيل الإشعارات على هذا الجهاز' : 'Enable notifications on this device';
    return '<div id="pc-pushbox" style="margin-top:12px"><button class="btn" onclick="__pcEnablePush()">' + lbl + '</button></div>';
  }

  // ---------- live notifications: chime + counts while the app is open ----------
  var noteCh = null;
  function playChime() {
    try { var a = document.getElementById('pc-chime'); if (a) { a.currentTime = 0; var pr = a.play(); if (pr && pr.catch) pr.catch(function () {}); window.__pcChimeAt = Date.now(); } } catch (e) {}
  }
  function listenPushClicks() {
    if (!('serviceWorker' in navigator) || window.__pcPushClickBound) return;
    window.__pcPushClickBound = 1;
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.open === 'requests') { try { go('requests'); } catch (x) {} }
    });
  }
  function subscribeNotes() {
    if (!O.in || noteCh) return;
    try {
      noteCh = sb.channel('pc-notif').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, function () {
        playChime(); loadNotes(true); try { refresh(); } catch (e) { try { render(); } catch (e2) {} }
      }).subscribe();
    } catch (e) {}
  }

  // ---------- request attachments ----------
  window.__pcUploadRequestFile = function (kind, file) {
    if (!O.in || !O.st) return Promise.reject(new Error('not signed in'));
    var safe = String(file.name || 'file').replace(/[^\w.\-]+/g, '_');
    var path = O.st.tenant_id + '/' + O.st.employee_id + '/' + Date.now() + '-' + safe;
    return sb.storage.from('request-files').upload(path, file, { upsert: false }).then(function (r) { if (r.error) throw r.error; return path; });
  };
  window.__pcOpenRequestFile = function (path) {
    return sb.storage.from('request-files').createSignedUrl(path, 3600).then(function (r) { if (r.error) throw r.error; return r.data && r.data.signedUrl; });
  };

  // punching: the server decides (zone, time, face flag). The app's local push is reconciled by the refresh.
  var _punch = window.doPunch;
  window.doPunch = function () {
    var n = F.length;
    return Promise.resolve(_punch.apply(this, arguments)).then(function () {
      if (!O.in || F.length <= n) return;
      var p = F[F.length - 1];
      var up = !p.img ? Promise.resolve(null) : fetch(p.img).then(function (r) { return r.blob(); })
        .then(function (b) { return api.uploadPhoto(O.st.tenant_id, O.st.employee_id, b); }).catch(function () { return null; });
      return up.then(function (path) {
        return api.punch(p.type === 'Check-In' ? 'in' : 'out', p.lat, p.lng, path, true, p.dev);
      }).then(function () { return refresh(); }).catch(function (e) { S.pmsg = e.message; return refresh(); });
    });
  };

  // ---------- render hook: logout detection + inline-edit sync ----------------------
  var _render = window.render, _hadUser = false;
  window.render = function () {
    var r = _render.apply(this, arguments);
    try {
      /* pc40/pc43: signing out is his decision. A render never destroys the stored session;
         but once he really is signed in, dropping the user (any sign-out button, whatever its
         markup) ends the session properly. During boot this never fires. */
      if (O.in && !S.user && !S.lock) {
        O.in = false;
        if (_hadUser && O.boot === 'ok' && typeof window.pcSignOut === 'function') { window.pcSignOut(); }
      }
      else if (O.in && S.user) { _hadUser = true; diffSync(); loadNotes(false); subscribeNotes(); listenPushClicks(); }
      paintNotes();
    } catch (e) { console.error(e); }
    return r;
  };

  // ---------- shift code management (manager only) ---------------------------
  function isoOf_(d) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
  function plusDays_(iso, n) { var q = iso.split('-'); var d = new Date(+q[0], +q[1] - 1, +q[2] + n); return isoOf_(d); }
  function publishedDays_() {
    var pub = Object.keys(O.weeks).filter(function (w) { return O.weeks[w] === 'published'; }).sort();
    var set = {};
    pub.forEach(function (w) { for (var i = 0; i < 7; i++) set[plusDays_(w, i)] = 1; });
    return { set: set };
  }
  window.__pcAddCode = function (obj, msg) {
    if (!O.in || !isM()) return Promise.resolve();
    busy(true);
    var row = { tenant_id: O.st.tenant_id, code: obj.code, kind: obj.kind, label: obj.label,
      start_t: obj.start ? obj.start + ':00' : null, end_t: obj.end ? obj.end + ':00' : null, paid: true, color: obj.color || null };
    return sb.from('shift_codes').insert(row).then(function (r) {
      if (r.error) throw r.error;
      if (msg) msg.textContent = 'Added.';
      return refresh();
    }).catch(function (e) { if (msg) msg.textContent = (e && e.message) || String(e); })
      .then(function () { busy(false); });
  };
  window.__pcDelCode = function (code) {
    if (!O.in || !isM()) return Promise.resolve();
    busy(true);
    var pd = publishedDays_();
    return sb.from('schedule_cells').select('day').eq('code', code).limit(5000).then(function (r) {
      if (r.error) throw r.error;
      var used = (r.data || []).filter(function (c) { return pd.set[c.day]; });
      if (used.length) { toast('This code is used in a published week, so it cannot be deleted.', true); return null; }
      return sb.from('shift_codes').delete().eq('code', code).then(function (d) {
        if (d.error) throw d.error;
        toast(S.lang === 'ar' ? 'تم الحذف' : 'Deleted');
        return refresh();
      });
    }).catch(function (e) { fail(e); }).then(function () { busy(false); });
  };

  window.__pcSaveEmp = function (obj, msg) {
    if (!O.in || !isM()) return Promise.resolve();
    var e = E.find(function (x) { return x.id === obj.id; });
    if (!e || !e._u) return Promise.resolve();
    busy(true);
    var patch = { name: obj.name, email: obj.email, role: low(obj.role), hire_date: obj.hire, job_title: obj.jt || null, in_schedule: obj.sch !== 0, fp_code: (obj.fp || null), perms: (obj.perms && obj.perms.length ? obj.perms : null) };
    if (obj.code && obj.code !== e.id) patch.code = obj.code;
    return sb.from('employees').update(patch).eq('id', e._u).then(function (r) {
      if (r.error) throw r.error;
      if (e._p) return sb.from('profiles').update({ full_name: obj.name, role: low(obj.role) }).eq('id', e._p);
      return null;
    }).then(function (r2) {
      if (r2 && r2.error) console.warn('profile update skipped:', r2.error.message);
      S.empEdit = null; S.empPending = null;
      toast(S.lang === 'ar' ? 'تم الحفظ' : 'Saved');
      return refresh();
    }).catch(function (err) {
      if (err && (err.code === '23505' || /duplicate key/i.test(err.message || ''))) {
        if (msg) msg.textContent = S.lang === 'ar' ? 'هذا الكود مستخدم بالفعل لموظف آخر.' : 'This code is already used by another employee.';
        return;
      }
      fail(err); if (msg) msg.textContent = (err && err.message) || String(err);
    })
      .then(function () { busy(false); });
  };
  function logEv(uuid, kind, detail) {
    var e = null;
    try { e = E.filter(function (x) { return x._u === uuid; })[0]; } catch (x) {}
    var h = (e && e.hist ? e.hist.slice() : []);
    h.push({ at: new Date().toISOString(), by: (S.user && S.user.name) || 'app', kind: kind, detail: detail || '' });
    return h;
  }
  window.__pcSetEmpDeleted = function (uuid, on) {
    if (!O.in || !isM() || !uuid) return Promise.resolve();
    busy(true);
    return sb.from('employees').update({ deleted_at: on ? new Date().toISOString() : null, active: on ? false : true, history: logEv(uuid, on ? 'deleted' : 'undeleted', ''), updated_at: new Date().toISOString(), updated_by: (S.user && S.user.name) || 'app' }).eq('id', uuid).then(function (r) {
      if (r.error) throw r.error;
      toast(S.lang === 'ar' ? (on ? 'تم الحذف' : 'تمت الاستعادة') : (on ? 'Deleted' : 'Restored'));
      return refresh();
    }).catch(function (e) { fail(e); }).then(function () { busy(false); });
  };
  window.__pcSetEmpLeft = function (uuid, date, active) {
    if (!O.in || !isM() || !uuid) return Promise.resolve();
    busy(true);
    var prevE = E.filter(function (x) { return x._u === uuid; })[0];
    var lk = !date ? 'left_cleared' : ((prevE && prevE.left) ? 'left_changed' : 'left_set');
    var ldetail = !date ? (prevE && prevE.left ? prevE.left : '') : date;
    return sb.from('employees').update({ left_on: date || null, active: !!active, history: logEv(uuid, lk, ldetail), updated_at: new Date().toISOString(), updated_by: (S.user && S.user.name) || 'app' }).eq('id', uuid).then(function (r) {
      if (r.error) throw r.error;
      toast(S.lang === 'ar' ? 'تم حفظ تاريخ المشي' : 'Leaving date saved');
      return refresh();
    }).catch(function (e) { fail(e); }).then(function () { busy(false); });
  };
  window.__pcSetEmpActive = function (uuid, active) {
    if (!O.in || !isM() || !uuid) return Promise.resolve();
    busy(true);
    return sb.from('employees').update({ active: !!active, history: logEv(uuid, active ? 'restored' : 'deactivated', ''), updated_at: new Date().toISOString(), updated_by: (S.user && S.user.name) || 'app' }).eq('id', uuid).then(function (r) {
      if (r.error) throw r.error;
      toast(S.lang === 'ar' ? (active ? 'تمت الاستعادة' : 'تم الحذف') : (active ? 'Restored' : 'Deleted'));
      return refresh();
    }).catch(function (e) { fail(e); }).then(function () { busy(false); });
  };

  window.__pcSaveCode = function (obj, msg) {
    if (!O.in || !isM()) return Promise.resolve();
    busy(true);
    var patch = { label: obj.label, kind: obj.kind,
      start_t: obj.start ? obj.start + ':00' : null,
      end_t: obj.end ? obj.end + ':00' : null,
      color: obj.color || null };
    return sb.from('shift_codes').update(patch).eq('tenant_id', O.st.tenant_id).eq('code', obj.code).then(function (r) {
      if (r.error) throw r.error;
      S.codeEdit = null; S.pendingCode = null;
      toast(S.lang === 'ar' ? 'تم الحفظ' : 'Saved');
      return refresh();
    }).catch(function (e) { fail(e); if (msg) msg.textContent = (e && e.message) || String(e); })
      .then(function () { busy(false); });
  };
  function codeCells_() {
    return Promise.all([
      sb.from('schedule_cells').select('code,day').limit(20000),
      sb.from('schedule_weeks').select('week_start,status')
    ]).then(function (a) {
      if (a[0].error) throw a[0].error;
      if (a[1].error) throw a[1].error;
      var pub = {};
      a[1].data.forEach(function (w) { if (w.status === 'published') pub[w.week_start] = 1; });
      var per = {}, pubCells = 0, cells = 0;
      a[0].data.forEach(function (c) {
        var p = per[c.code] = per[c.code] || { all: 0, pub: 0 };
        p.all++; cells++;
        if (pub[wkOf(c.day)]) { p.pub++; pubCells++; }
      });
      return { per: per, pubCells: pubCells, cells: cells };
    });
  }
  window.__pcCodeUsage = function (code) {
    if (!O.in) return Promise.resolve({ pubCells: 0, cells: 0 });
    return codeCells_().then(function (m) {
      var p = m.per[code] || { all: 0, pub: 0 };
      return { pubCells: p.pub, cells: p.all };
    }).catch(function (e) { fail(e); return { pubCells: 0, cells: 0 }; });
  };

  // ---------- face descriptor (own record only) --------------------------------
  window.pcFaceGet = function () {
    return sb.rpc('my_face').then(function (r) { if (r.error) throw r.error; var d = r.data; return Array.isArray(d) ? d : (d ? JSON.parse(d) : null); });
  };
  window.pcFaceSet = function (desc) {
    return sb.rpc('set_my_face', { p_desc: desc }).then(function (r) { if (r.error) throw r.error; return true; });
  };
  window.pcFaceClear = function (employeeId) {
    return sb.rpc('clear_face', { p_employee: employeeId }).then(function (r) { if (r.error) throw r.error; return true; });
  };

  // ---------- device (WebAuthn) binding ---------------------------------------
  window.pcDeviceGet = function () {
    return sb.rpc('my_device').then(function (r) { if (r.error) throw r.error; return r.data || null; });
  };
  window.pcDeviceSet = function (cred) {
    return sb.rpc('set_my_device', { p_cred: cred }).then(function (r) { if (r.error) throw r.error; return true; });
  };
  window.pcDeviceClear = function (employeeId) {
    return sb.rpc('clear_device', { p_employee: employeeId }).then(function (r) { if (r.error) throw r.error; return true; });
  };

  // ---------- passwords -------------------------------------------------------
  window.pcExportGuard = function () { return sb.rpc('export_guard').then(function (r) { return r.error ? { ok: false, msg: r.error.message } : { ok: true }; }); };
  var PWD0 = 'Doctoorum@1';
  window.PC_FIRST_PW = PWD0;   // single source of truth: the sign-in check, the reset and the Settings card all read this
  function forceChange_(st) {
    var el = document.createElement('div');
    el.id = 'pc-fc';
    el.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(43,10,22,.94);display:flex;align-items:center;justify-content:center;padding:16px';
    el.innerHTML = '<div style="background:#fff;border-radius:14px;max-width:380px;width:100%;padding:20px;font:14px system-ui;color:#222">' +
      '<h3 style="margin:0 0 8px">Set a new password</h3>' +
      '<p style="margin:0 0 12px;color:#555">You are still on the shared first password. Choose your own password to continue.</p>' +
      '<input id="fc1" type="password" placeholder="New password (min 8 characters)" style="width:100%;padding:10px;margin-bottom:8px;box-sizing:border-box">' +
      '<input id="fc2" type="password" placeholder="Confirm new password" style="width:100%;padding:10px;margin-bottom:8px;box-sizing:border-box">' +
      '<p id="fcm" style="color:#9b1c1c;margin:0 0 8px"></p>' +
      '<button id="fcb" style="width:100%;padding:10px;background:#8A1538;color:#fff;border:0;border-radius:8px">Save and continue</button>' +
      '</div>';
    document.body.appendChild(el);
    document.getElementById('fcb').onclick = function () {
      var a = document.getElementById('fc1').value, b = document.getElementById('fc2').value, m = document.getElementById('fcm');
      if (a.length < 8 || a !== b) { m.textContent = 'New passwords must match and have at least 8 characters.'; return; }
      busy(true);
      sb.auth.updateUser({ password: a }).then(function (r) {
        if (r.error) throw r.error;
        if (el.parentNode) el.parentNode.removeChild(el);
        busy(false);
        return afterAuth(st);
      }).catch(function (e) { m.textContent = (e && e.message) || String(e); busy(false); });
    };
  }
  window.chgPw = function () {
    var m = document.getElementById('pmsg');
    if (!m) return;
    var g = function (id) { var x = document.getElementById(id); return x ? x.value : ''; };
    var cur = g('cp'), a = g('np'), b = g('np2');
    if (a.length < 8 || a !== b) { m.textContent = 'New passwords must match and have at least 8 characters.'; return; }
    busy(true);
    sb.auth.signInWithPassword({ email: (S.user && S.user.email) || '', password: cur }).then(function (r) {
      if (r.error) { m.textContent = 'Current password is incorrect.'; return null; }
      return sb.auth.updateUser({ password: a }).then(function (u) {
        if (u.error) throw u.error;
        m.textContent = 'Password changed.';
      });
    }).catch(function (e) { m.textContent = (e && e.message) || String(e); }).then(function () { busy(false); });
  };
  window.setPw = function (id) {
    if (!O.in || !isM()) return;
    var e = E.find(function (x) { return x.id == id; });
    var m = document.getElementById('rm' + id);
    if (!e || !e._p) { if (m) m.textContent = 'This employee has no login account.'; return; }
    busy(true);
    api.fn({ action: 'reset_password', user_id: e._p, password: PWD0 }).then(function () {
      if (m) m.textContent = 'Reset to the shared password.';
    }).catch(function (er) { if (m) m.textContent = (er && er.message) || String(er); }).then(function () { busy(false); });
  };

  // ---------- keep the session across reloads ---------------------------------------
  // pc40: a failed status call is a network problem, not a logout. Retry, and never
  // throw the stored session away.
  window.__pcSoftRefresh = function () { return refresh(); };
  window.pcSignOut = function () {
    try { localStorage.removeItem('pc-uid'); sessionStorage.removeItem('pc-nav'); } catch (e) {}
    O.in = false; S.user = null; S.lock = null; S.ownerView = false;
    return sb.auth.signOut().then(function () { render(); }).catch(function () { render(); });
  };
  O.boot = 'pending';
  sb.auth.getSession().then(function (r) {
    if (!r.data || !r.data.session) { O.boot = 'none'; return; }
    busy(true);
    var attempt = function (n) {
      return api.status().then(afterAuth).catch(function (e) {
        if (n <= 1) throw e;
        return new Promise(function (res) { setTimeout(res, 900 * (4 - n)); }).then(function () { return attempt(n - 1); });
      });
    };
    return attempt(3).then(function () { O.boot = 'ok'; busy(false); })
      .catch(function (e) { O.boot = 'fail'; busy(false); try { console.warn('Plus Control: session restore failed', e && e.message); } catch (_) {} });
  });
})();
