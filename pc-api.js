/* Plus Control API client — thin, typed-by-convention wrapper over Supabase.
   Usage: const api = PC.create(supabase.createClient(URL, ANON_KEY));  */
(function (root) {
  const ERR_AR = {
    OUTSIDE_ZONE: 'أنت خارج نطاق العمل المسموح بالبصمة منه',
    FACE_NOT_RECOGNISED: 'لم يتم التعرف على الوجه',
    LOCATION_REQUIRED: 'يجب تفعيل الموقع للبصمة',
    NO_ZONE_CONFIGURED: 'لم يحدد المدير نطاق العمل بعد',
    ALREADY_CLOCKED_IN: 'سجلت حضورك بالفعل',
    CONTRACT_EXPIRED: 'انتهى عقد الشركة. تواصل مع الإدارة للتجديد',
    INSUFFICIENT_LEAVE_BALANCE: 'رصيد الإجازات غير كافٍ',
    ONLY_MANAGER_APPROVES_PERMISSIONS: 'الأذونات يعتمدها المدير فقط',
    COLLEAGUE_HAS_NOT_ACCEPTED: 'لم يوافق الزميل على التبديل بعد',
    FORBIDDEN: 'غير مسموح', NOT_FOUND: 'غير موجود'
  };
  const code = (m) => Object.keys(ERR_AR).find((k) => String(m || '').includes(k)) || null;
  const fail = (error) => { const c = code(error.message); const e = new Error(c ? ERR_AR[c] : error.message); e.code = c; throw e; };
  const ok = ({ data, error }) => (error ? fail(error) : data);

  function create(sb) {
    const T = (t) => sb.from(t);
    return {
      raw: sb,
      async login(email, password) {
        ok(await sb.auth.signInWithPassword({ email, password }));
        return this.status();
      },
      logout: () => sb.auth.signOut(),
      status: async () => ok(await sb.rpc('my_status')),          // role, locked, reason, days_left...
      // ---- reads (RLS decides what each role gets) ----
      load: async () => {
        const q = (t, s = '*') => T(t).select(s).then(ok);
        const [employees, shifts, zones, weeks, cells, punches, leave, extra, perm, swaps, service] = await Promise.all([
          q('employees'), q('shift_codes'), q('zones'), q('schedule_weeks'), q('schedule_cells'),
          q('punches'), q('leave_requests'), q('extra_requests'), q('permission_requests'), q('swap_requests'), q('service_requests')]);
        return { employees, shifts, zones, weeks, cells, punches, leave, extra, perm, swaps, service };
      },
      directory: async () => ok(await T('directory').select('*')),
      dailyLog: async (from, to) => ok(await T('daily_log').select('*').gte('day', from).lte('day', to)),
      payroll: async (from, to) => ok(await sb.rpc('payroll_net', { p_from: from, p_to: to })),
      // ---- actions ----
      punch: async (kind, lat, lng, photoPath, faceOk, device) =>
        ok(await sb.rpc('punch_clock', { p_kind: kind, p_lat: lat, p_lng: lng, p_photo: photoPath || null, p_face_ok: faceOk !== false, p_device: device || null })),
      uploadPhoto: async (tenantId, employeeId, blob) => {
        const path = `${tenantId}/${employeeId}/${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.jpg`;
        ok(await sb.storage.from('punch-photos').upload(path, blob, { contentType: 'image/jpeg', upsert: false }));
        return path;
      },
      requestLeave: async (employeeId, from, to, days, reason, extra) =>
        ok(await T('leave_requests').insert(Object.assign({ employee_id: employeeId, from_date: from, to_date: to, days: days || 1, reason }, extra || {})).select().single()),
      requestExtra: async (employeeId, date, kind, hours, reason, extra) =>
        ok(await T('extra_requests').insert(Object.assign({ employee_id: employeeId, work_date: date, kind, hours, reason }, extra || {})).select().single()),
      requestPermission: async (employeeId, date, kind, minutes, reason, extra) =>
        ok(await T('permission_requests').insert(Object.assign({ employee_id: employeeId, work_date: date, kind, minutes, reason }, extra || {})).select().single()),
      requestSwap: async (employeeId, withId, day, withDay, reason) =>
        ok(await T('swap_requests').insert({ employee_id: employeeId, with_id: withId, day, with_day: withDay, reason }).select().single()),
      requestService: async (employeeId, kind, date, endDate, item, reason, extra) =>
        ok(await T('service_requests').insert(Object.assign({ employee_id: employeeId, kind, work_date: date, end_date: endDate || null, item: item || null, reason: reason || null }, extra || {})).select().single()),
      decide: async (kind, id, decision) => ok(await sb.rpc('decide', { p_kind: kind, p_id: id, p_decision: decision })), // kind: leave|extra|permission|swap
      respondSwap: async (id, accept) => ok(await sb.rpc('respond_swap', { p_id: id, p_accept: accept })),
      updateSettings: async (patch) => ok(await sb.rpc('update_settings', { p_settings: patch })),
      // schedule (manager)
      setCell: async (employeeId, day, codeVal) =>
        ok(await T('schedule_cells').upsert({ employee_id: employeeId, day, code: codeVal }, { onConflict: 'employee_id,day' })),
      setWeekStatus: async (weekStart, status) =>
        ok(await T('schedule_weeks').upsert({ week_start: weekStart, status, published_at: status === 'published' ? new Date().toISOString() : null }, { onConflict: 'tenant_id,week_start' })),
      voidPunch: async (id, v) => ok(await T('punches').update({ void: !!v }).eq('id', id)),
      // owner
      ownerTenants: async () => ok(await T('tenants').select('*').order('created_at')),
      ownerSetContract: async (tid, start, end, status) => ok(await sb.rpc('owner_set_contract', { p_tid: tid, p_start: start || null, p_end: end || null, p_status: status || null })),
      fn: async (body) => ok(await sb.functions.invoke('admin-users', { body })), // create_company | create_employee | reset_password | delete_my_account
      errorText: (e) => (e && e.message) || String(e)
    };
  }
  const api = { create, ERR_AR };
  if (typeof module !== 'undefined') module.exports = api; else root.PC = api;
})(typeof window !== 'undefined' ? window : globalThis);
