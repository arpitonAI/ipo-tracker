'use strict';
/* In-app IPO allotment checker via private Cloudflare Worker.
   Stateless: sends full PANs only when unlocked, directly to the Worker over HTTPS with Firebase ID token.
   Narada-style: one tap opens the checker and the lookup starts straight away. */
const CHECKER_URL = 'https://ipo-allotment-checker.arpitonai.workers.dev';
const CHECKER_REGS = [
  ['mufg', 'MUFG Intime (Link Intime)'],
  ['kfintech', 'KFin Technologies'],
  ['bigshare', 'Bigshare Services']
];
const PAN10_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
let checkerSession = 0; // bumps whenever a checker opens, so an older run can never repaint a newer modal

function detectCheckerReg(name) {
  const s = String(name || '');
  if (/mufg|link\s*intime/i.test(s)) return 'mufg';
  if (/kfin|karvy/i.test(s)) return 'kfintech';
  if (/bigshare/i.test(s)) return 'bigshare';
  return '';
}

function checkerRegLabel(k) {
  const f = CHECKER_REGS.find(x => x[0] === k);
  return f ? f[1] : 'Registrar';
}

async function checkerPost(path, payload, token) {
  const resp = await fetch(CHECKER_URL + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token
    },
    body: JSON.stringify(payload)
  });
  let data = null;
  try { data = await resp.json(); } catch (_) {}
  if (!resp.ok) {
    throw new Error((data && data.error) || ('Request failed (HTTP ' + resp.status + ')'));
  }
  return data;
}

/* Tracked IPO (db.ipos). */
function openChecker(ipoId) {
  const p = db.ipos.find(x => x.id === ipoId);
  if (!p || p.name === '(deleted)') return;
  openCheckerFor({ ipoId: p.id, liveId: p.liveId || '', name: p.name, registrar: p.registrar || '', lot: p.lot });
}

/* Live IPO from the NSE feed (e.g. IPOs → Closed). Uses the linked tracked IPO if there is one,
   otherwise checks by name without creating anything. */
function openCheckerLive(liveId) {
  const x = live && Array.isArray(live.ipos) ? live.ipos.find(y => y.id === liveId) : null;
  const linked = db.ipos.find(q => q.liveId === liveId);
  if (!x && !linked) return;
  openCheckerFor({
    ipoId: linked ? linked.id : '',
    liveId,
    name: (x && x.name) || linked.name,
    registrar: (x && x.registrar) || (linked && linked.registrar) || '',
    lot: (x && x.lot) ?? (linked && linked.lot)
  });
}

/* ctx: { ipoId, liveId, name, registrar, lot } */
function openCheckerFor(ctx) {
  const dlg = $('#dlg');
  const f = $('#frm');
  const session = ++checkerSession;
  const detected = detectCheckerReg(ctx.registrar);

  const st = {
    reg: detected || 'mufg',
    detected: !!detected,
    regPicked: false,
    scope: null, // 'applied' | 'all' (null = decide automatically)
    companyId: '',
    companyName: '',
    availableCompanies: [],
    phase: 'ready', // ready | picking | running | stopped | preview | error
    progress: '',
    err: '',
    results: {}, // acctId -> { status, shares, appliedShares, records, error, apply }
    checked: [], // account ids in the latest run (for preview)
    checkedMissing: [],
    runId: 0,
    abort: false,
    auto: true
  };

  // Tracked IPO id: explicit, or a db.ipos row linked to this live IPO (may appear after the user applies).
  const curIpoId = () => ctx.ipoId || ((db.ipos.find(q => ctx.liveId && q.liveId === ctx.liveId) || {}).id || '');
  const ipoApps = () => { const pid = curIpoId(); return pid ? db.apps.filter(a => a.ipo === pid && a.mandate !== 'Rejected') : []; };
  const appliedAccts = () => { const s = new Set(ipoApps().map(a => a.acct)); return accs().filter(c => s.has(c.id)); };
  const scope = () => st.scope || (appliedAccts().length ? 'applied' : 'all');
  const hasPan = c => PAN10_RE.test(String(c.panFull || '').trim().toUpperCase());
  const appliedSharesOf = a => (+a.lots || 0) * (+ctx.lot || +ipo(a.ipo).lot || 0);

  // One target per account (deduplicated); every application of that account on this IPO stays linked.
  const targets = () => {
    const apps = ipoApps();
    const list = scope() === 'applied' ? appliedAccts() : accs();
    const ready = [], missing = [];
    for (const c of list) {
      const t = { acctId: c.id, name: c.name || '', apps: apps.filter(a => a.acct === c.id).sort((a, b) => cmpN(a.cat, b.cat)) };
      (hasPan(c) ? ready : missing).push(t);
    }
    return { ready, missing, total: list.length };
  };

  const regSel = (dis) => '<select id="ckreg" class="ckreg" aria-label="Registrar"' + (dis ? ' disabled' : '') + '>'
    + (!st.detected && !st.regPicked ? '<option value="" selected disabled>Pick registrar…</option>' : '')
    + CHECKER_REGS.map(([k, l]) => '<option value="' + k + '"' + ((st.detected || st.regPicked) && st.reg === k ? ' selected' : '') + '>' + esc(l) + '</option>').join('')
    + '</select>';

  const scopeChips = () => {
    const n = appliedAccts().length;
    if (!n) return '';
    const s = scope();
    return '<div class="ckchips" role="group" aria-label="Which accounts to check">'
      + '<button type="button" class="ckchip' + (s === 'applied' ? ' on' : '') + '" data-scope="applied">Applied accounts (' + n + ')</button>'
      + '<button type="button" class="ckchip' + (s === 'all' ? ' on' : '') + '" data-scope="all">All saved PANs (' + db.accounts.length + ')</button></div>';
  };

  const missNote = (missing) => {
    if (!missing.length) return '';
    const names = [...new Set(missing.map(t => t.name))].sort(cmpN);
    return '<details class="ckmissbox"><summary>⚠️ ' + names.length + ' account' + (names.length === 1 ? '' : 's') + ' skipped · full PAN missing</summary>'
      + '<div class="ckmiss">' + names.map(n => '<span>' + esc(n) + '</span>').join('') + '</div>'
      + '<button type="button" class="xs" id="ckaccts">Open Accounts to add full PAN</button></details>';
  };

  // Per-application view of an account result: when the registrar returns several records for one PAN
  // (e.g. Retail + sHNI), match each application by its applied shares.
  const recStatus = rec => (+rec.allottedShares > 0) ? { status: 'allotted', shares: +rec.allottedShares || 0 }
    : (+rec.appliedShares > 0) ? { status: 'not_allotted', shares: 0 } : { status: 'not_found', shares: 0 };
  const appResult = (r, a, t) => {
    const recs = Array.isArray(r.records) ? r.records : [];
    if (t.apps.length < 2 || recs.length < 2) return r;
    const exp = appliedSharesOf(a);
    const m = exp > 0 ? recs.filter(x => +x.appliedShares === exp) : [];
    if (!m.length) return r;
    return { ...r, ...recStatus(m.find(x => +x.allottedShares > 0) || m[0]) };
  };
  const rank = s => s === 'allotted' ? 0 : s === 'not_allotted' ? 1 : 2;
  const acctStatus = (r, t) => {
    if (!t.apps.length || r.status === 'error' || r.status === 'rate_limited') return r.status;
    return t.apps.map(a => appResult(r, a, t).status).sort((a, b) => rank(a) - rank(b))[0];
  };
  const badge = r => r.status === 'allotted' ? '<span class="pos">✅ Allotted · ' + (+r.shares || 0) + ' sh</span>'
    : r.status === 'not_allotted' ? '<span>❌ Not allotted</span>'
    : r.status === 'not_found' ? '<span class="mut">— No record</span>'
    : r.status === 'rate_limited' ? '<span class="warn">⚠️ Rate limited</span>'
    : '<span class="neg">⚠️ ' + esc(r.error || 'Error') + '</span>';

  function renderModal() {
    const cs = window.Cloud ? Cloud.state() : null;
    if (!cs || !cs.user) {
      f.innerHTML = '<h2>Check allotments</h2>'
        + '<p class="mut"><b>' + esc(ctx.name) + '</b></p>'
        + '<p>Sign in with Google in <b>More → Backup &amp; sync</b> first so the allotment checker can verify your account.</p>'
        + '<div class="btns"><button value="cancel" formnovalidate>Close</button><button type="button" class="pri" id="ckgo">Open Backup &amp; sync</button></div>';
      f.onsubmit = null;
      const g = f.querySelector('#ckgo');
      if (g) g.onclick = () => { dlg.close(); go('data'); };
      if (!dlg.open) dlg.showModal();
      return;
    }

    if (cs.vault && !cs.unlocked) {
      f.innerHTML = '<h2>Unlock PANs first</h2>'
        + '<p class="mut"><b>' + esc(ctx.name) + '</b></p>'
        + '<p class="mut">Enter your sync passcode so your saved full PANs can be decrypted on this phone for checking.</p>'
        + '<input type="password" id="ckpass" placeholder="Sync passcode" autocomplete="current-password">'
        + '<div id="ckperr" class="neg mut"></div>'
        + '<div class="btns"><button value="cancel" formnovalidate>Cancel</button><button type="button" class="pri" id="ckun">Unlock</button></div>';
      f.onsubmit = e => e.preventDefault();
      const btn = f.querySelector('#ckun');
      const inp = f.querySelector('#ckpass');
      const doUnlock = async () => {
        const v = inp.value;
        if (!v) return;
        btn.disabled = true;
        btn.textContent = 'Unlocking…';
        const ok = await Cloud.passcode(v);
        if (ok) { st.auto = true; renderModal(); }
        else {
          btn.disabled = false;
          btn.textContent = 'Unlock';
          f.querySelector('#ckperr').textContent = 'Wrong passcode. Try again.';
        }
      };
      btn.onclick = doUnlock;
      inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doUnlock(); } };
      if (!dlg.open) dlg.showModal();
      setTimeout(() => inp.focus(), 50);
      return;
    }

    const { ready, missing, total } = targets();
    let body = '<h2>🔍 Check allotments</h2><div class="mut"><b>' + esc(ctx.name) + '</b></div>';
    const bar = (extra, dis) => '<div class="ckbar">' + regSel(dis) + (extra || '') + '</div>';

    if (st.phase === 'ready' || st.phase === 'error' || st.phase === 'stopped') {
      body += scopeChips();
      const canRun = ready.length && (st.detected || st.regPicked);
      const label = st.phase === 'ready' ? '🔍 Check now (' + ready.length + ')' : '↻ Retry (' + ready.length + ')';
      body += bar('<button type="button" class="' + (st.phase === 'ready' ? 'pri' : '') + '" id="ckrun"' + (canRun ? '' : ' disabled') + '>' + label + '</button>');
      if (!st.detected && !st.regPicked) body += '<div class="mut cknote">Registrar not recognised for this IPO. Pick it above to start.</div>';
      if (!ready.length) body += '<div class="mut cknote">' + (total ? 'No saved full PAN to check yet.' : (scope() === 'applied' ? 'No applied accounts for this IPO.' : 'No accounts saved yet.')) + '</div>';
      if (st.phase === 'stopped') body += '<div class="mut cknote">⏹ Stopped.</div>';
      if (st.err) body += '<div class="neg mut cknote">⚠️ ' + esc(st.err) + '</div>';
      body += missNote(missing);
      body += '<div class="btns"><button value="cancel" formnovalidate>Close</button></div>';
    } else if (st.phase === 'picking') {
      const sorted = [...st.availableCompanies].sort((a, b) => cmpN(a.name, b.name));
      body += bar('', false);
      if (sorted.length) {
        body += '<p class="mut cknote">Couldn\'t auto-match <b>' + esc(ctx.name) + '</b> on ' + esc(checkerRegLabel(st.reg)) + '. Pick it from the list below:</p>'
          + '<select id="ckcomp"><option value="">Choose IPO on registrar…</option>'
          + sorted.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>').join('') + '</select>'
          + '<div class="btns"><button value="cancel" formnovalidate>Cancel</button><button type="button" class="pri" id="ckpick" disabled>Check selected IPO</button></div>';
      } else {
        body += '<p class="mut cknote">No IPOs returned by ' + esc(checkerRegLabel(st.reg)) + '. Registrars drop older IPOs after a few weeks.</p>'
          + '<div class="btns"><button value="cancel" formnovalidate>Close</button></div>';
      }
    } else if (st.phase === 'running') {
      body += bar('<button type="button" id="ckstop">⏹ Stop</button>', true);
      body += '<div class="ckprog">⏳ ' + esc(st.progress || 'Checking…') + '</div>'
        + '<p class="mut">' + esc(scope() === 'applied' ? 'Applied accounts' : 'All saved PANs') + ' · ' + esc(checkerRegLabel(st.reg)) + (st.companyName ? ' · ' + esc(st.companyName) : '') + '</p>';
    } else if (st.phase === 'preview') {
      const byId = new Map([...ready, ...missing].map(t => [t.acctId, t]));
      const rows = st.checked.map(aid => byId.get(aid) || { acctId: aid, name: acc(aid).name || '', apps: [] })
        .map(t => ({ t, r: st.results[t.acctId] || { status: 'error', error: 'Not checked', apply: false } }))
        .map(x => ({ ...x, s: acctStatus(x.r, x.t) }))
        .sort((a, b) => rank(a.s) - rank(b.s) || cmpN(a.t.name, b.t.name));
      const got = rows.filter(x => x.s === 'allotted');
      const gotN = got.length;
      const gotSh = got.reduce((s, x) => s + (x.t.apps.length
        ? x.t.apps.reduce((q, a) => { const rr = appResult(x.r, a, x.t); return q + (rr.status === 'allotted' ? (+rr.shares || 0) : 0); }, 0)
        : (+x.r.shares || 0)), 0);
      const notN = rows.filter(x => x.s === 'not_allotted').length;
      const nfN = rows.filter(x => x.s === 'not_found').length;
      const failN = rows.filter(x => x.s === 'rate_limited' || x.s === 'error').length;
      const savable = x => x.t.apps.length && (x.r.status === 'allotted' || x.r.status === 'not_allotted' || x.r.status === 'not_found');
      const saveN = rows.filter(x => savable(x) && x.r.apply).reduce((s, x) => s + x.t.apps.length, 0);
      const anyApps = rows.some(x => x.t.apps.length);

      body += scopeChips();
      body += bar('<button type="button" id="ckredo">↻ Re-check</button>', false);
      body += '<div class="mut cknote">' + esc(checkerRegLabel(st.reg)) + (st.companyName ? ' · ' + esc(st.companyName) : '') + '</div>'
        + '<div class="cksum">'
        + '<div class="cksb ok"><b>✅ ' + gotN + '</b><span>Allotted' + (gotSh > 0 ? ' · ' + gotSh + ' sh' : '') + '</span></div>'
        + '<div class="cksb no"><b>❌ ' + notN + '</b><span>Not allotted</span></div>'
        + (nfN ? '<div class="cksb"><b>— ' + nfN + '</b><span>No record</span></div>' : '')
        + (failN ? '<div class="cksb"><b>⚠️ ' + failN + '</b><span>Failed</span></div>' : '')
        + '</div>';

      const groups = [[0, '✅ Allotted'], [1, '❌ Not allotted'], [2, '— No record / error']];
      body += '<div class="cklist">' + groups.map(([g, title]) => {
        const G = rows.filter(x => rank(x.s) === g);
        if (!G.length) return '';
        return '<div class="ckgrp">' + title + ' (' + G.length + ')</div>' + G.map(x => {
          const t = x.t, r = x.r;
          const multi = t.apps.length > 1;
          const lines = multi
            ? t.apps.map(a => '<div class="ckst"><span class="badge">' + esc(a.cat) + '</span> ' + badge(appResult(r, a, t)) + '</div>').join('')
            : '<div class="ckst">' + (t.apps.length ? '<span class="badge">' + esc(t.apps[0].cat) + '</span> ' : '') + badge(r) + '</div>';
          const logged = t.apps.length ? '' : '<div class="ckst mut">Not logged in Applications</div>';
          const info = '<div class="ckinfo"><div class="ckname"><b>' + esc(t.name) + '</b></div>' + lines + logged + '</div>';
          if (!t.apps.length) return '<div class="ckrow noapp">' + info + '</div>';
          const can = savable(x);
          return '<label class="ckrow' + (can ? '' : ' dis') + '">'
            + '<input type="checkbox" data-cka="' + esc(t.acctId) + '"' + (r.apply && can ? ' checked' : '') + (can ? '' : ' disabled') + '>' + info + '</label>';
        }).join('');
      }).join('') + '</div>';

      body += missNote(st.checkedMissing.length ? st.checkedMissing.map(aid => ({ name: acc(aid).name || '' })) : missing);
      if (anyApps) body += '<div class="mut cknote">Ticked results are saved to your applications and synced.</div>';
      body += '<div class="btns"><button value="cancel" formnovalidate>Close</button>'
        + (failN ? '<button type="button" id="ckretry">↻ Retry failed (' + failN + ')</button>' : '')
        + (anyApps ? '<button type="button" class="pri" id="cksave"' + (saveN ? '' : ' disabled') + '>Save results (' + saveN + ')</button>' : '')
        + '</div>';
    }

    f.innerHTML = body;
    f.onsubmit = e => {
      if (e.submitter && e.submitter.value === 'cancel') { st.abort = true; st.runId++; return; }
      e.preventDefault();
    };

    const regEl = f.querySelector('#ckreg');
    if (regEl) regEl.onchange = () => {
      if (!regEl.value) return;
      st.reg = regEl.value; st.regPicked = true;
      st.companyId = ''; st.companyName = ''; st.availableCompanies = []; st.err = '';
      st.abort = true; st.runId++;
      st.phase = 'ready'; st.auto = true;
      renderModal();
    };
    f.querySelectorAll('[data-scope]').forEach(b => b.onclick = () => {
      if (scope() === b.dataset.scope) return;
      st.scope = b.dataset.scope;
      st.abort = true; st.runId++;
      st.results = {}; st.err = '';
      st.phase = 'ready'; st.auto = true;
      renderModal();
    });
    const acctsEl = f.querySelector('#ckaccts');
    if (acctsEl) acctsEl.onclick = () => { st.abort = true; st.runId++; dlg.close(); go('accts'); };
    const runEl = f.querySelector('#ckrun');
    if (runEl) runEl.onclick = () => runCheck(targets().ready, true);
    const redoEl = f.querySelector('#ckredo');
    if (redoEl) redoEl.onclick = () => runCheck(targets().ready, true);
    const compEl = f.querySelector('#ckcomp');
    const pickEl = f.querySelector('#ckpick');
    if (compEl && pickEl) {
      compEl.onchange = () => { pickEl.disabled = !compEl.value; };
      pickEl.onclick = () => {
        st.companyId = compEl.value;
        const found = st.availableCompanies.find(c => String(c.id) === st.companyId);
        st.companyName = found ? found.name : st.companyId;
        runCheck(targets().ready, true);
      };
    }
    const stopEl = f.querySelector('#ckstop');
    if (stopEl) stopEl.onclick = () => { st.abort = true; st.runId++; st.auto = false; st.phase = 'stopped'; renderModal(); };
    const retryEl = f.querySelector('#ckretry');
    if (retryEl) retryEl.onclick = () => {
      const failed = targets().ready.filter(t => st.checked.includes(t.acctId) && (!st.results[t.acctId] || st.results[t.acctId].status === 'rate_limited' || st.results[t.acctId].status === 'error'));
      runCheck(failed, false);
    };
    f.querySelectorAll('[data-cka]').forEach(el => {
      el.onchange = () => {
        if (st.results[el.dataset.cka]) st.results[el.dataset.cka].apply = el.checked;
        renderModal();
      };
    });
    const saveEl = f.querySelector('#cksave');
    if (saveEl) saveEl.onclick = () => {
      let updated = 0;
      const byId = new Map(targets().ready.map(t => [t.acctId, t]));
      for (const aid of st.checked) {
        const t = byId.get(aid), r = st.results[aid];
        if (!t || !r || !r.apply || !t.apps.length) continue;
        for (const a of t.apps) {
          const liveApp = db.apps.find(x => x.id === a.id);
          if (!liveApp) continue;
          const rr = appResult(r, liveApp, t);
          if (rr.status === 'allotted') {
            liveApp.allot = 'Allotted'; liveApp.shares = String(+rr.shares || 0);
          } else if (rr.status === 'not_allotted' || rr.status === 'not_found') {
            liveApp.allot = 'Not allotted'; liveApp.shares = '0';
          } else continue;
          liveApp.allotSrc = 'registrar';
          if (liveApp.mandate === 'Pending') liveApp.mandate = 'Accepted';
          updated++;
        }
      }
      if (updated) {
        save();
        toast(updated + ' result' + (updated === 1 ? '' : 's') + ' saved');
      }
      dlg.close();
      render();
    };

    if (!dlg.open) dlg.showModal();

    // One-tap: start straight away when everything needed is ready.
    if (st.phase === 'ready' && st.auto && (st.detected || st.regPicked) && ready.length) {
      st.auto = false;
      runCheck(ready, true);
    }
  }

  async function runCheck(list, fresh) {
    if (!list.length) { st.phase = 'ready'; st.auto = false; renderModal(); return; }
    const my = ++st.runId;
    const dead = () => st.abort || my !== st.runId || !dlg.open || session !== checkerSession;
    st.abort = false;
    st.err = '';
    if (fresh) {
      st.results = {};
      st.checked = list.map(t => t.acctId);
      st.checkedMissing = targets().missing.map(t => t.acctId);
    }
    st.phase = 'running';
    st.progress = 'Signing request…';
    renderModal();

    let token;
    try {
      token = await Cloud.idToken();
      if (!token) throw new Error('Not signed in');
    } catch (e) {
      if (my !== st.runId) return;
      st.phase = 'error';
      st.err = e.message || 'Could not get Firebase sign-in token';
      renderModal();
      return;
    }
    if (dead()) return;

    // Step 1: Resolve registrar companyId if not chosen yet
    if (!st.companyId) {
      st.progress = 'Finding IPO on ' + checkerRegLabel(st.reg) + '…';
      renderModal();
      try {
        const info = await checkerPost('/api/ipos', {
          registrar: st.reg,
          ipoName: ctx.name,
          symbol: ctx.liveId || ''
        }, token);
        if (dead()) return;
        st.availableCompanies = info.availableCompanies || [];
        if (!info.matchedCompany) {
          st.phase = 'picking';
          renderModal();
          return;
        }
        st.companyId = info.matchedCompany.id;
        st.companyName = info.matchedCompany.name;
      } catch (e) {
        if (my !== st.runId) return;
        st.phase = 'error';
        st.err = e.message || 'Could not load IPO list from registrar';
        renderModal();
        return;
      }
    }

    // Step 2: Check PANs in batches (one lookup per account)
    const batchSize = st.reg === 'bigshare' ? 3 : 5;
    let done = 0;
    for (let i = 0; i < list.length; i += batchSize) {
      if (dead()) return;
      const chunk = list.slice(i, i + batchSize);
      st.progress = 'Checking ' + Math.min(done + chunk.length, list.length) + ' of ' + list.length + '…';
      renderModal();

      const items = chunk.map(t => ({
        acctId: t.acctId,
        pan: String(acc(t.acctId).panFull || '').trim().toUpperCase(),
        appliedShares: t.apps.length === 1 ? appliedSharesOf(t.apps[0]) : 0
      }));

      try {
        const res = await checkerPost('/api/check', {
          registrar: st.reg,
          companyId: st.companyId,
          companyName: st.companyName,
          items
        }, token);
        if (dead()) return;
        const seen = new Set();
        for (const r of (res.results || [])) {
          const key = r.acctId || (chunk.find(t => t.apps.some(a => a.id === r.appId)) || {}).acctId;
          if (!key) continue;
          seen.add(key);
          st.results[key] = {
            status: r.status,
            shares: r.shares || 0,
            appliedShares: r.appliedShares || 0,
            records:Array.isArray(r.records) ? r.records : [],
            error: r.error || '',
            apply: r.status === 'allotted' || r.status === 'not_allotted'
          };
        }
        for (const t of chunk) if (!seen.has(t.acctId)) st.results[t.acctId] = { status: 'error', shares: 0, error: 'No response', apply: false };
      } catch (e) {
        if (dead()) return;
        for (const t of chunk) {
          st.results[t.acctId] = { status: 'error', shares: 0, error: e.message || 'Batch failed', apply: false };
        }
      }

      done += chunk.length;
      if (st.reg === 'bigshare' && i + batchSize < list.length) {
        await new Promise(r => setTimeout(r, 800));
      }
    }
    if (dead()) return;

    st.phase = 'preview';
    renderModal();
  }

  renderModal();
}
