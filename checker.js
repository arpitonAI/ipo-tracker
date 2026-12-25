'use strict';
/* In-app IPO allotment checker via private Cloudflare Worker.
   Stateless: sends full PANs only when unlocked, directly to the Worker over HTTPS with Firebase ID token.
   Narada-style full-screen page (tab === 'check'):
     State A — pick one IPO (one card per IPO, never per applicant)
     State B — live check + results for that IPO across all chosen PANs at once. */
const CHECKER_URL = 'https://ipo-allotment-checker.arpitonai.workers.dev';
const CHECKER_REGS = [
  ['mufg', 'MUFG Intime (Link Intime)'],
  ['kfintech', 'KFin Technologies'],
  ['bigshare', 'Bigshare Services']
];
const PAN10_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
let checkerSession = 0;
let CK = null;      // State B session (one IPO)
let CKQ = '';       // State A search text
let ckFrom = 'dash'; // tab to return to from State A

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
function checkerRegShort(k) {
  return k === 'mufg' ? 'MUFG Intime' : k === 'kfintech' ? 'KFintech' : k === 'bigshare' ? 'Bigshare' : 'Registrar?';
}

async function checkerPost(path, payload, token) {
  const resp = await fetch(CHECKER_URL + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    body: JSON.stringify(payload)
  });
  let data = null;
  try { data = await resp.json(); } catch (_) {}
  if (!resp.ok) throw new Error((data && data.error) || ('Request failed (HTTP ' + resp.status + ')'));
  return data;
}

function ckStopRun() { if (CK) { CK.abort = true; CK.runId++; } }

/* Entry: State A (IPO picker). */
function openCheckerHome() {
  ckStopRun();
  if (tab !== 'check') ckFrom = tab;
  CK = null; CKQ = '';
  checkerSession++;
  go('check');
}

/* Entry: State B for a tracked IPO (db.ipos). */
function openChecker(ipoId) {
  const p = db.ipos.find(x => x.id === ipoId);
  if (!p || p.name === '(deleted)') return;
  openCheckerFor({ ipoId: p.id, liveId: p.liveId || '', name: p.name, registrar: p.registrar || '', lot: p.lot });
}

/* Entry: State B for a live IPO from the NSE feed (IPOs → Closed). */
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
  ckStopRun();
  if (tab !== 'check') ckFrom = tab;
  checkerSession++;
  const detected = detectCheckerReg(ctx.registrar);
  CK = {
    ctx, session: checkerSession,
    reg: detected || 'mufg', detected: !!detected, regPicked: false, regOpen: false,
    scope: null,
    companyId: '', companyName: '', availableCompanies: [],
    phase: 'ready', // ready | picking | running | stopped | preview | error
    progress: '', done: 0, total: 0, err: '',
    results: {}, checked: [], checkedMissing: [],
    runId: 0, abort: false, auto: true,
    passDraft: '', passErr: '', unlocking: false,
    saved: 0, missOpen: false, panErr: {}
  };
  if (tab === 'check') render(); else go('check');
  scrollTo(0, 0);
}

/* Called from go() when leaving the checker tab. */
function checkerLeave() { ckStopRun(); }

const ckAllotTxt = p => {
  const d = estAllot(p);
  if (!d) return '';
  return p.allotd ? 'Allotment ' + fd(d) : 'Allotment ~' + fd(d) + ' (est.)';
};

/* ---------------- State A: pick an IPO ---------------- */
function ckPickerData() {
  const tracked = db.ipos.filter(p => p.name !== '(deleted)' && db.apps.some(a => a.ipo === p.id));
  const needs = [], other = [];
  for (const p of tracked) {
    const P = pendOf(p.id);
    if (P.length && overdue(p)) needs.push(p); else other.push(p);
  }
  needs.sort((a, b) => cmpN(a.name, b.name));
  other.sort((a, b) => cmpN(a.name, b.name));
  const shown = new Set(tracked.map(p => p.liveId).filter(Boolean));
  const recent = (live && Array.isArray(live.ipos) ? live.ipos : [])
    .filter(x => liveStatus(x) === 'closed' && !shown.has(x.id))
    .filter(x => { const l = db.ipos.find(q => q.liveId === x.id); return !(l && db.apps.some(a => a.ipo === l.id)); })
    .sort((a, b) => cmpN(a.name, b.name));
  return { needs, other, recent };
}

function renderCheckerPicker(v) {
  const { needs, other, recent } = ckPickerData();
  const q = CKQ.trim().toLowerCase();
  const hit = n => !q || String(n || '').toLowerCase().includes(q);
  const regPill = r => { const k = detectCheckerReg(r); return '<span class="ckrpill' + (k ? '' : ' unk') + '">' + esc(k ? checkerRegShort(k) : (r ? rta(r).name : 'Registrar unknown')) + '</span>'; };
  const counts = pid => {
    const L = db.apps.filter(a => a.ipo === pid && a.mandate !== 'Rejected');
    return { applied: L.length, pending: L.filter(a => a.allot === 'Awaiting').length, got: L.filter(a => a.allot === 'Allotted').length };
  };
  const cardT = (p, kind) => {
    const c = counts(p.id);
    const meta = kind === 'needs'
      ? '<span class="ckpend">' + c.pending + ' pending</span> · ' + esc(ckAllotTxt(p))
      : c.applied + ' applied' + (c.got ? ' · <span class="pos">✅ ' + c.got + ' allotted</span>' : '') + (c.pending ? ' · ' + c.pending + ' pending' : '') + (ckAllotTxt(p) ? ' · ' + esc(ckAllotTxt(p)) : '');
    return '<button type="button" class="ckipo' + (kind === 'needs' ? ' hot' : '') + '" data-ckt="' + esc(p.id) + '">'
      + '<span class="ckipob"><span class="ckipon">' + esc(p.name) + '</span>'
      + '<span class="ckipom">' + regPill(p.registrar) + '<span class="ckipox">' + meta + '</span></span></span>'
      + '<span class="ckgo' + (kind === 'needs' ? ' pri' : '') + '">' + (kind === 'needs' ? 'Check all →' : 'Check →') + '</span></button>';
  };
  const cardL = x => {
    const l = db.ipos.find(q => q.liveId === x.id);
    const d = x.allotment || (l && l.allotd);
    return '<button type="button" class="ckipo" data-cklv="' + esc(x.id) + '">'
      + '<span class="ckipob"><span class="ckipon">' + esc(x.name) + '</span>'
      + '<span class="ckipom">' + regPill(x.registrar) + '<span class="ckipox">Closed ' + fd(x.close) + (d ? ' · Allotment ' + fd(d) : '') + ' · not applied</span></span></span>'
      + '<span class="ckgo">Check →</span></button>';
  };
  const N = needs.filter(p => hit(p.name)), O = other.filter(p => hit(p.name)), R = recent.filter(x => hit(x.name));
  const sec = (title, sub, html, n) => n ? '<h3 class="cksec">' + title + ' <span class="cksecn">' + n + '</span></h3>' + (sub ? '<div class="mut cksecsub">' + sub + '</div>' : '') + html : '';
  let h = '<div class="cktop"><button type="button" class="ckback" id="ckexit">← Back</button><div class="ckttl">🔍 Check allotment</div></div>'
    + '<div class="mut ckintro">Pick an IPO once — its allotment is checked for all your saved PANs at the same time.</div>'
    + '<input type="search" id="ckq" class="ckq" placeholder="🔍 Search IPO" value="' + esc(CKQ) + '" autocomplete="off">';
  h += sec('⏳ Needs checking', 'Allotment date reached, results still pending', N.map(p => cardT(p, 'needs')).join(''), N.length);
  h += sec('Other applied IPOs', '', O.map(p => cardT(p, 'other')).join(''), O.length);
  h += sec('Recent closed IPOs', 'Not applied in IPO Tracker — checks all your saved PANs', R.map(cardL).join(''), R.length);
  if (!N.length && !O.length && !R.length) h += '<div class="card mut">' + (q ? 'No IPO matches “' + esc(CKQ) + '”.' : 'No closed IPOs to check yet.') + '</div>';
  h += '<div class="ckmanual"><button type="button" class="lnk" id="ckman0">🎯 Enter allotment manually instead</button></div>';
  v.innerHTML = h;
  $('#ckexit').onclick = () => go(ckFrom && ckFrom !== 'check' ? ckFrom : 'dash');
  const qi = $('#ckq');
  qi.oninput = () => { CKQ = qi.value; const pos = qi.selectionStart; renderCheckerPicker(v); const n = $('#ckq'); n.focus(); try { n.setSelectionRange(pos, pos); } catch (_) {} };
  v.querySelectorAll('[data-ckt]').forEach(b => b.onclick = () => openChecker(b.dataset.ckt));
  v.querySelectorAll('[data-cklv]').forEach(b => b.onclick = () => openCheckerLive(b.dataset.cklv));
  $('#ckman0').onclick = () => openAllot();
}

/* ---------------- Page entry ---------------- */
function renderCheckerPage(v) {
  if (!CK) { renderCheckerPicker(v); return; }
  renderCheckerIpo(v);
}

/* ---------------- State B: one IPO ---------------- */
function renderCheckerIpo(v) {
  const st = CK, ctx = st.ctx, session = st.session;
  const active = () => tab === 'check' && CK === st && session === checkerSession;

  const curIpoId = () => ctx.ipoId || ((db.ipos.find(q => ctx.liveId && q.liveId === ctx.liveId) || {}).id || '');
  const ipoApps = () => { const pid = curIpoId(); return pid ? db.apps.filter(a => a.ipo === pid && a.mandate !== 'Rejected') : []; };
  const appliedAccts = () => { const s = new Set(ipoApps().map(a => a.acct)); return accs().filter(c => s.has(c.id)); };
  const scope = () => st.scope || (appliedAccts().length ? 'applied' : 'all');
  const hasPan = c => PAN10_RE.test(String(c.panFull || '').trim().toUpperCase());
  const appliedSharesOf = a => (+a.lots || 0) * (+ctx.lot || +ipo(a.ipo).lot || 0);

  const targets = () => {
    const apps = ipoApps();
    const list = scope() === 'applied' ? appliedAccts() : accs();
    const ready = [], missing = [];
    for (const c of list) {
      const t = { acctId: c.id, name: c.name || '', apps: apps.filter(a => a.acct === c.id).sort((a, b) => cmpN(a.cat, b.cat)) };
      (hasPan(c) ? ready : missing).push(t);
    }
    ready.sort((a, b) => cmpN(a.name, b.name));
    missing.sort((a, b) => cmpN(a.name, b.name));
    return { ready, missing, total: list.length };
  };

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
  const badge = r => r.status === 'allotted' ? '<span class="ckb ok">✅ Allotted · ' + (+r.shares || 0) + ' share' + ((+r.shares || 0) === 1 ? '' : 's') + '</span>'
    : r.status === 'not_allotted' ? '<span class="ckb no">❌ Not allotted</span>'
    : r.status === 'not_found' ? '<span class="ckb nf">— No record</span>'
    : r.status === 'rate_limited' ? '<span class="ckb fl">⚠️ Rate limited</span>'
    : '<span class="ckb fl">⚠️ ' + esc(r.error || 'Error') + '</span>';

  const cloudState = () => {
    if (!window.Cloud) return { loading: !window.CLOUD_OFF };
    const cs = Cloud.state();
    if (!cs.ready) return { loading: true };
    return cs;
  };

  const toPicker = () => { ckStopRun(); checkerSession++; CK = null; render(); scrollTo(0, 0); };

  function header() {
    const regKnown = st.detected || st.regPicked;
    const running = st.phase === 'running';
    let h = '<div class="cktop"><button type="button" class="ckback" id="ckall">← All IPOs</button></div>'
      + '<div class="card ckhead"><div class="ckipon big">' + esc(ctx.name) + '</div><div class="ckheadr">'
      + '<button type="button" class="ckrpill btn' + (regKnown ? '' : ' unk') + '" id="ckregbtn"' + (running ? ' disabled' : '') + ' aria-label="Registrar, tap to change">🏦 '
      + esc(regKnown ? checkerRegLabel(st.reg) : 'Pick registrar') + ' ▾</button>';
    const p = curIpoId() ? ipo(curIpoId()) : (live && ctx.liveId ? live.ipos.find(y => y.id === ctx.liveId) : null);
    if (p) { const tx = ckAllotTxt({ allotd: p.allotd || p.allotment || '', close: p.close }); if (tx) h += '<span class="mut ckdate">' + esc(tx) + '</span>'; }
    h += '</div>';
    if (st.regOpen && !running) {
      h += '<div class="ckregs" role="group" aria-label="Choose registrar">' + CHECKER_REGS.map(([k, l]) =>
        '<button type="button" class="ckchip' + (regKnown && st.reg === k ? ' on' : '') + '" data-reg="' + k + '">' + esc(l) + '</button>').join('') + '</div>';
    }
    const n = appliedAccts().length;
    if (n) {
      const s = scope();
      h += '<div class="ckchips" role="group" aria-label="Which accounts to check">'
        + '<button type="button" class="ckchip' + (s === 'applied' ? ' on' : '') + '" data-scope="applied"' + (running ? ' disabled' : '') + '>Applied (' + n + ')</button>'
        + '<button type="button" class="ckchip' + (s === 'all' ? ' on' : '') + '" data-scope="all"' + (running ? ' disabled' : '') + '>All saved PANs (' + db.accounts.length + ')</button></div>';
    } else {
      h += '<div class="mut cknote">No applications logged for this IPO — checking all ' + db.accounts.length + ' saved accounts.</div>';
    }
    return h + '</div>';
  }

  function missingCard(missing) {
    if (!missing.length) return '';
    const list = [...missing].sort((a, b) => cmpN(a.name, b.name));
    const n = list.length;
    return '<details class="ckmissbox"' + (st.missOpen ? ' open' : '') + ' id="ckmissd"><summary>⚠️ ' + n + ' account' + (n === 1 ? '' : 's') + ' need' + (n === 1 ? 's' : '') + ' full PAN saved</summary>'
      + '<div class="mut cknote">Add the 10-character PAN once; it is saved encrypted and reused for every future check.</div>'
      + list.map(t => '<div class="ckmrow"><div class="ckmname">' + esc(t.name) + '</div><div class="ckmadd">'
        + '<input type="text" class="ckpan" data-panfor="' + esc(t.acctId) + '" maxlength="10" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="Full PAN" aria-label="Full PAN for ' + esc(t.name) + '">'
        + '<button type="button" class="pri" data-pansave="' + esc(t.acctId) + '">Add PAN</button></div>'
        + (st.panErr[t.acctId] ? '<div class="neg mut">' + esc(st.panErr[t.acctId]) + '</div>' : '') + '</div>').join('')
      + '<button type="button" id="ckaccts">Open Accounts</button></details>';
  }

  function paint() {
    if (!active()) return;
    const y = scrollY;
    const focusId = document.activeElement && document.activeElement.id;
    const cs = cloudState();
    let h = '', foot = '';

    if (cs.loading) {
      h = '<div class="cktop"><button type="button" class="ckback" id="ckall">← All IPOs</button></div><div class="card ckhead"><div class="ckipon big">' + esc(ctx.name) + '</div><div class="mut cknote">Checking sign-in…</div></div>';
    } else if (!cs.user) {
      h = '<div class="cktop"><button type="button" class="ckback" id="ckall">← All IPOs</button></div><div class="card ckhead"><div class="ckipon big">' + esc(ctx.name) + '</div></div>'
        + '<div class="card"><b>Sign in to check allotments</b><p class="mut">The allotment checker verifies your Google sign-in before asking the registrar. Sign in once under Backup &amp; sync.</p>'
        + '<button type="button" class="pri big" id="cksignin">☁️ Open Backup &amp; sync</button></div>';
    } else if (cs.vault && !cs.unlocked) {
      h = '<div class="cktop"><button type="button" class="ckback" id="ckall">← All IPOs</button></div><div class="card ckhead"><div class="ckipon big">' + esc(ctx.name) + '</div></div>'
        + '<div class="card ckunlock"><b>🔒 Unlock your saved PANs</b><p class="mut">Enter your sync passcode once on this phone. Checking starts automatically right after.</p>'
        + '<input type="password" id="ckpass" placeholder="Sync passcode" autocomplete="current-password" value="' + esc(st.passDraft) + '">'
        + '<div id="ckperr" class="neg mut">' + esc(st.passErr) + '</div>'
        + '<button type="button" class="pri big" id="ckun"' + (st.unlocking ? ' disabled' : '') + '>' + (st.unlocking ? 'Unlocking…' : 'Unlock &amp; check') + '</button></div>';
    } else {
      const { ready, missing, total } = targets();
      h = header();
      const regKnown = st.detected || st.regPicked;
      if (st.phase === 'ready' || st.phase === 'error' || st.phase === 'stopped') {
        if (!regKnown) h += '<div class="card cknote2">Registrar not recognised for this IPO. Tap the registrar pill above and pick it to start.</div>';
        if (!ready.length) h += '<div class="card mut">' + (total ? 'No full PAN saved yet for these accounts. Add them below to check.' : (scope() === 'applied' ? 'No applied accounts for this IPO.' : 'No accounts saved yet.')) + '</div>';
        if (st.phase === 'stopped') h += '<div class="card mut">⏹ Stopped.</div>';
        if (st.err) h += '<div class="card neg">⚠️ ' + esc(st.err) + '</div>';
        if (ready.length && (regKnown || st.phase !== 'ready')) h += '<button type="button" class="pri big" id="ckrun"' + (regKnown ? '' : ' disabled') + '>' + (st.phase === 'ready' ? '🔍 Check ' + ready.length + ' PAN' + (ready.length === 1 ? '' : 's') : '↻ Retry ' + ready.length + ' PAN' + (ready.length === 1 ? '' : 's')) + '</button>';
        h += missingCard(missing);
      } else if (st.phase === 'picking') {
        const sorted = [...st.availableCompanies].sort((a, b) => cmpN(a.name, b.name));
        if (sorted.length) {
          h += '<div class="card"><b>Which IPO is this on ' + esc(checkerRegLabel(st.reg)) + '?</b>'
            + '<p class="mut cknote">Couldn\'t auto-match “' + esc(ctx.name) + '”. Pick it below and checking starts right away.</p>'
            + '<select id="ckcomp" aria-label="IPO on registrar"><option value="">Choose IPO on registrar…</option>'
            + sorted.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>').join('') + '</select>'
            + '<button type="button" class="pri big ckgap" id="ckpick" disabled>Check selected IPO</button></div>';
        } else {
          h += '<div class="card mut">No IPOs returned by ' + esc(checkerRegLabel(st.reg)) + '. Registrars drop older IPOs after a few weeks. You can still <button type="button" class="lnk" id="ckman">enter allotment manually</button>.</div>';
        }
      } else if (st.phase === 'running') {
        const pct = st.total ? Math.round((st.shown ?? st.done) * 100 / st.total) : 0;
        h += '<div class="card ckprogcard"><div class="ckprogrow"><b>' + esc(st.progress || 'Checking…') + '</b><button type="button" id="ckstop">⏹ Stop</button></div>'
          + '<div class="ckbar2" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div style="width:' + pct + '%"></div></div>'
          + '<div class="mut">' + esc(scope() === 'applied' && appliedAccts().length ? 'Applied accounts' : 'All saved PANs') + ' · ' + esc(checkerRegLabel(st.reg)) + (st.companyName ? ' · ' + esc(st.companyName) : '') + '</div></div>';
        const partial = st.checked.filter(aid => st.results[aid]).length;
        if (partial) h += '<div class="mut cknote">' + partial + ' result' + (partial === 1 ? '' : 's') + ' received so far…</div>';
      } else if (st.phase === 'preview') {
        const byId = new Map([...ready, ...missing].map(t => [t.acctId, t]));
        const rows = st.checked.map(aid => byId.get(aid) || { acctId: aid, name: acc(aid).name || '', apps: [] })
          .map(t => ({ t, r: st.results[t.acctId] || { status: 'error', error: 'Not checked', apply: false } }))
          .map(x => ({ ...x, s: acctStatus(x.r, x.t) }))
          .sort((a, b) => rank(a.s) - rank(b.s) || cmpN(a.t.name, b.t.name));
        const got = rows.filter(x => x.s === 'allotted');
        const gotSh = got.reduce((s, x) => s + (x.t.apps.length
          ? x.t.apps.reduce((q, a) => { const rr = appResult(x.r, a, x.t); return q + (rr.status === 'allotted' ? (+rr.shares || 0) : 0); }, 0)
          : (+x.r.shares || 0)), 0);
        const notN = rows.filter(x => x.s === 'not_allotted').length;
        const nfN = rows.filter(x => x.s === 'not_found').length;
        const failN = rows.filter(x => x.s === 'rate_limited' || x.s === 'error').length;
        const savable = x => x.t.apps.length && (x.r.status === 'allotted' || x.r.status === 'not_allotted' || x.r.status === 'not_found');
        const saveN = rows.filter(x => savable(x) && x.r.apply).reduce((s, x) => s + x.t.apps.length, 0);
        const anyApps = rows.some(x => x.t.apps.length);

        h += '<div class="cksum3">'
          + '<div class="ckt ok"><b>' + got.length + '</b><span>Allotted</span><small>' + gotSh + ' share' + (gotSh === 1 ? '' : 's') + '</small></div>'
          + '<div class="ckt no"><b>' + notN + '</b><span>Not allotted</span><small>&nbsp;</small></div>'
          + '<div class="ckt nf"><b>' + (nfN + failN) + '</b><span>' + (failN && !nfN ? 'Failed' : failN ? 'No record / failed' : 'No record') + '</span><small>' + (failN && nfN ? failN + ' failed' : '&nbsp;') + '</small></div>'
          + '</div>'
          + '<div class="ckmeta"><span class="mut">' + esc(checkerRegLabel(st.reg)) + (st.companyName ? ' · ' + esc(st.companyName) : '') + '</span><button type="button" class="lnk" id="ckredo">↻ Re-check</button></div>';

        const groups = [[0, '✅ Allotted', 'ok'], [1, '❌ Not allotted', 'no'], [2, '— No record / failed', 'nf']];
        h += '<div class="cklist">' + groups.map(([g, title, cls]) => {
          const G = rows.filter(x => rank(x.s) === g);
          if (!G.length) return '';
          return '<div class="ckgrp ' + cls + '">' + title + ' (' + G.length + ')</div>' + G.map(x => {
            const t = x.t, r = x.r;
            const multi = t.apps.length > 1;
            const lines = multi
              ? t.apps.map(a => '<div class="ckst"><span class="badge">' + esc(a.cat) + '</span> ' + badge(appResult(r, a, t)) + '</div>').join('')
              : '<div class="ckst">' + (t.apps.length ? '<span class="badge">' + esc(t.apps[0].cat) + '</span> ' : '') + badge(r) + '</div>';
            const logged = t.apps.length ? '' : '<div class="ckst mut">Not logged in Applications</div>';
            const info = '<div class="ckinfo"><div class="ckname">' + esc(t.name) + '</div>' + lines + logged + '</div>';
            const cls2 = 'ckrow g' + cls;
            if (!t.apps.length) return '<div class="' + cls2 + ' noapp">' + info + '</div>';
            const can = savable(x);
            return '<label class="' + cls2 + (can ? '' : ' dis') + '">'
              + '<input type="checkbox" data-cka="' + esc(t.acctId) + '"' + (r.apply && can ? ' checked' : '') + (can ? '' : ' disabled') + '>' + info + '</label>';
          }).join('');
        }).join('') + '</div>';

        if (failN) h += '<button type="button" class="big ckgap" id="ckretry">↻ Retry failed (' + failN + ')</button>';
        const miss = st.checkedMissing.length ? st.checkedMissing.map(aid => ({ acctId: aid, name: acc(aid).name || '' })).filter(t => !hasPan(acc(t.acctId))) : missing;
        h += missingCard(miss.length ? miss : missing);
        if (!anyApps) h += '<div class="ckmanual"><button type="button" class="lnk" id="ckman">🎯 Enter allotment manually</button></div>';

        if (anyApps) {
          foot = '<div class="apfoot ckfoot"><div class="ckfootl"><b>' + saveN + '</b> ticked to save' + (st.saved ? '<div class="saved">✓ ' + st.saved + ' saved</div>' : '')
            + '<button type="button" class="lnk" id="ckman">🎯 Manual entry</button></div>'
            + '<button type="button" class="pri" id="cksave"' + (saveN ? '' : ' disabled') + '>Save ' + saveN + ' result' + (saveN === 1 ? '' : 's') + '</button></div>';
        }
      }
    }

    v.innerHTML = '<div class="ckpage">' + h + '</div>' + foot;
    bind(v);
    scrollTo(0, y);
    if (focusId === 'ckpass') { const i = $('#ckpass'); if (i && !st.unlocking) { i.focus(); } }
  }

  function bind(v) {
    const all = v.querySelector('#ckall');
    if (all) all.onclick = toPicker;
    const si = v.querySelector('#cksignin');
    if (si) si.onclick = () => go('data');
    const btn = v.querySelector('#ckun'), inp = v.querySelector('#ckpass');
    if (btn && inp) {
      inp.oninput = () => { st.passDraft = inp.value; };
      const doUnlock = async () => {
        const val = inp.value;
        if (!val || st.unlocking) return;
        st.unlocking = true; st.passErr = ''; paint();
        let ok = false;
        try { ok = await Cloud.passcode(val); } catch (_) { ok = false; }
        if (CK !== st) return;
        st.unlocking = false;
        if (ok) { st.passDraft = ''; st.auto = true; paint(); }
        else { st.passErr = 'Wrong passcode. Try again.'; paint(); const i = $('#ckpass'); if (i) i.focus(); }
      };
      btn.onclick = doUnlock;
      inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doUnlock(); } };
    }
    const rb = v.querySelector('#ckregbtn');
    if (rb) rb.onclick = () => { st.regOpen = !st.regOpen; paint(); };
    v.querySelectorAll('[data-reg]').forEach(b => b.onclick = () => {
      st.regOpen = false;
      if ((st.detected || st.regPicked) && st.reg === b.dataset.reg && st.phase === 'preview') { paint(); return; }
      st.reg = b.dataset.reg; st.regPicked = true;
      st.companyId = ''; st.companyName = ''; st.availableCompanies = []; st.err = '';
      st.abort = true; st.runId++;
      st.phase = 'ready'; st.auto = true;
      paint();
    });
    v.querySelectorAll('[data-scope]').forEach(b => b.onclick = () => {
      if (scope() === b.dataset.scope) return;
      st.scope = b.dataset.scope;
      st.abort = true; st.runId++;
      st.results = {}; st.err = ''; st.saved = 0;
      st.phase = 'ready'; st.auto = true;
      paint();
    });
    const md = v.querySelector('#ckmissd');
    if (md) md.ontoggle = () => { st.missOpen = md.open; };
    v.querySelectorAll('[data-pansave]').forEach(b => b.onclick = () => {
      const aid = b.dataset.pansave;
      const inp2 = v.querySelector('[data-panfor="' + CSS.escape(aid) + '"]');
      const val = String(inp2 ? inp2.value : '').trim().toUpperCase();
      st.missOpen = true;
      if (!PAN10_RE.test(val)) { st.panErr[aid] = 'Enter the full 10-character PAN (5 letters, 4 digits, 1 letter).'; paint(); return; }
      const c = db.accounts.find(x => x.id === aid);
      if (!c) return;
      delete st.panErr[aid];
      c.panFull = val; c.pan = val.slice(6); delete c.panLocked;
      save();
      toast('PAN saved for ' + c.name);
      // Include the newly saved account in the check.
      st.abort = true; st.runId++;
      st.phase = 'ready'; st.auto = true; st.saved = 0;
      paint();
    });
    const acctsEl = v.querySelector('#ckaccts');
    if (acctsEl) acctsEl.onclick = () => { ckStopRun(); go('accts'); };
    const runEl = v.querySelector('#ckrun');
    if (runEl) runEl.onclick = () => runCheck(targets().ready, true);
    const redoEl = v.querySelector('#ckredo');
    if (redoEl) redoEl.onclick = () => runCheck(targets().ready, true);
    const compEl = v.querySelector('#ckcomp'), pickEl = v.querySelector('#ckpick');
    if (compEl && pickEl) {
      // Picking from the dropdown checks immediately.
      compEl.onchange = () => {
        if (!compEl.value) return;
        st.companyId = compEl.value;
        const found = st.availableCompanies.find(c => String(c.id) === st.companyId);
        st.companyName = found ? found.name : st.companyId;
        runCheck(targets().ready, true);
      };
      pickEl.onclick = () => { if (compEl.value) compEl.onchange(); };
    }
    const stopEl = v.querySelector('#ckstop');
    if (stopEl) stopEl.onclick = () => { st.abort = true; st.runId++; st.auto = false; st.phase = Object.keys(st.results).length ? 'preview' : 'stopped'; if (st.phase === 'preview') { for (const aid of st.checked) if (!st.results[aid]) st.results[aid] = { status: 'error', shares: 0, error: 'Stopped', apply: false }; } paint(); };
    const retryEl = v.querySelector('#ckretry');
    if (retryEl) retryEl.onclick = () => {
      const failed = targets().ready.filter(t => st.checked.includes(t.acctId) && (!st.results[t.acctId] || st.results[t.acctId].status === 'rate_limited' || st.results[t.acctId].status === 'error'));
      runCheck(failed, false);
    };
    v.querySelectorAll('[data-cka]').forEach(el => {
      el.onchange = () => { if (st.results[el.dataset.cka]) { st.results[el.dataset.cka].apply = el.checked; st.saved = 0; } paint(); };
    });
    v.querySelectorAll('#ckman').forEach(b => b.onclick = () => {
      ckStopRun();
      let pid = curIpoId();
      if (!pid && ctx.liveId && live && live.ipos.some(x => x.id === ctx.liveId)) { pid = linkLive(ctx.liveId); save(); }
      openAllot(pid || '');
    });
    const saveEl = v.querySelector('#cksave');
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
          if (rr.status === 'allotted') { liveApp.allot = 'Allotted'; liveApp.shares = String(+rr.shares || 0); }
          else if (rr.status === 'not_allotted' || rr.status === 'not_found') { liveApp.allot = 'Not allotted'; liveApp.shares = '0'; }
          else continue;
          liveApp.allotSrc = 'registrar';
          if (liveApp.mandate === 'Pending') liveApp.mandate = 'Accepted';
          updated++;
        }
      }
      if (updated) { save(); toast('✓ ' + updated + ' result' + (updated === 1 ? '' : 's') + ' saved & synced'); }
      else toast('Nothing to save');
      st.saved = updated;
      paint();
    };

    // One-tap: start straight away when everything needed is ready.
    const cs = cloudState();
    if (!cs.loading && cs.user && !(cs.vault && !cs.unlocked) && st.phase === 'ready' && st.auto && (st.detected || st.regPicked)) {
      const { ready } = targets();
      if (ready.length) { st.auto = false; runCheck(ready, true); }
    }
  }

  async function runCheck(list, fresh) {
    if (!list.length) { st.phase = 'ready'; st.auto = false; paint(); return; }
    const my = ++st.runId;
    const dead = () => st.abort || my !== st.runId || !active();
    st.abort = false;
    st.err = '';
    st.saved = 0;
    if (fresh) {
      st.results = {};
      st.checked = list.map(t => t.acctId);
      st.checkedMissing = targets().missing.map(t => t.acctId);
    }
    st.phase = 'running';
    st.total = list.length;
    st.done = 0; st.shown = 0;
    st.progress = 'Signing request…';
    paint();

    let token;
    try {
      token = await Cloud.idToken();
      if (!token) throw new Error('Not signed in');
    } catch (e) {
      if (my !== st.runId) return;
      st.phase = 'error';
      st.err = e.message || 'Could not get Firebase sign-in token';
      paint();
      return;
    }
    if (dead()) return;

    if (!st.companyId) {
      st.progress = 'Finding IPO on ' + checkerRegLabel(st.reg) + '…';
      paint();
      try {
        const info = await checkerPost('/api/ipos', { registrar: st.reg, ipoName: ctx.name, symbol: ctx.liveId || '' }, token);
        if (dead()) return;
        st.availableCompanies = info.availableCompanies || [];
        if (!info.matchedCompany) { st.phase = 'picking'; paint(); return; }
        st.companyId = info.matchedCompany.id;
        st.companyName = info.matchedCompany.name;
      } catch (e) {
        if (my !== st.runId) return;
        st.phase = 'error';
        st.err = e.message || 'Could not load IPO list from registrar';
        paint();
        return;
      }
    }

    const batchSize = st.reg === 'bigshare' ? 3 : 5;
    let done = 0;
    for (let i = 0; i < list.length; i += batchSize) {
      if (dead()) return;
      const chunk = list.slice(i, i + batchSize);
      st.shown = Math.min(done + chunk.length, list.length);
      st.progress = 'Checking ' + Math.min(done + chunk.length, list.length) + ' of ' + list.length + ' PANs…';
      paint();

      const items = chunk.map(t => ({
        acctId: t.acctId,
        pan: String(acc(t.acctId).panFull || '').trim().toUpperCase(),
        appliedShares: t.apps.length === 1 ? appliedSharesOf(t.apps[0]) : 0
      }));

      try {
        const res = await checkerPost('/api/check', { registrar: st.reg, companyId: st.companyId, companyName: st.companyName, items }, token);
        if (dead()) return;
        const seen = new Set();
        for (const r of (res.results || [])) {
          const key = r.acctId || (chunk.find(t => t.apps.some(a => a.id === r.appId)) || {}).acctId;
          if (!key) continue;
          seen.add(key);
          st.results[key] = {
            status: r.status, shares: r.shares || 0, appliedShares: r.appliedShares || 0,
            records: Array.isArray(r.records) ? r.records : [], error: r.error || '',
            apply: r.status === 'allotted' || r.status === 'not_allotted'
          };
        }
        for (const t of chunk) if (!seen.has(t.acctId)) st.results[t.acctId] = { status: 'error', shares: 0, error: 'No response', apply: false };
      } catch (e) {
        if (dead()) return;
        for (const t of chunk) st.results[t.acctId] = { status: 'error', shares: 0, error: e.message || 'Batch failed', apply: false };
      }

      done += chunk.length;
      st.done = done;
      if (st.reg === 'bigshare' && i + batchSize < list.length) await new Promise(r => setTimeout(r, 800));
    }
    if (dead()) return;
    st.phase = 'preview';
    paint();
  }

  paint();
}
