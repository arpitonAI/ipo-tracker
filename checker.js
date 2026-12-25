'use strict';
/* In-app IPO allotment checker via private Cloudflare Worker.
   Stateless: sends full PANs only when unlocked, directly to the Worker over HTTPS with Firebase ID token. */
const CHECKER_URL = 'https://ipo-allotment-checker.arpitonai.workers.dev';
const CHECKER_REGS = [
  ['mufg', 'MUFG Intime (Link Intime)'],
  ['kfintech', 'KFin Technologies'],
  ['bigshare', 'Bigshare Services']
];
const PAN10_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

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

function openChecker(ipoId) {
  const p = ipo(ipoId);
  if (!p || p.name === '(deleted)') return;
  const dlg = $('#dlg');
  const f = $('#frm');

  const st = {
    ipoId,
    reg: detectCheckerReg(p.registrar) || 'mufg',
    detected: !!detectCheckerReg(p.registrar),
    includeMarked: false,
    companyId: '',
    companyName: '',
    availableCompanies: [],
    phase: 'ready', // ready | picking | running | preview | error
    progress: '',
    err: '',
    results: {}, // appId -> { status, shares, appliedShares, error, apply }
    abort: false
  };

  const allApps = () => db.apps
    .filter(a => a.ipo === ipoId && a.mandate !== 'Rejected')
    .sort((a, b) => cmpN(acc(a.acct).name, acc(b.acct).name) || cmpN(a.cat, b.cat));

  const targetApps = () => {
    const L = allApps();
    if (st.includeMarked) return L;
    const pend = L.filter(a => a.allot === 'Awaiting');
    return pend.length ? pend : L;
  };

  const splitApps = () => {
    const L = targetApps();
    const ready = [], missing = [];
    for (const a of L) {
      const c = acc(a.acct);
      const pan = String(c.panFull || '').trim().toUpperCase();
      if (PAN10_RE.test(pan)) ready.push(a);
      else missing.push(a);
    }
    return { ready, missing, total: L.length };
  };

  function renderModal() {
    const cs = window.Cloud ? Cloud.state() : null;
    if (!cs || !cs.user) {
      f.innerHTML = `<h2>Check allotments</h2>
        <p class="mut"><b>${esc(p.name)}</b></p>
        <p>Sign in with Google in <b>More → Backup &amp; sync</b> first so the allotment checker can verify your account.</p>
        <div class="btns"><button value="cancel" formnovalidate>Close</button><button type="button" class="pri" id="ckgo">Open Backup &amp; sync</button></div>`;
      f.onsubmit = null;
      const g = f.querySelector('#ckgo');
      if (g) g.onclick = () => { dlg.close(); go('data'); };
      if (!dlg.open) dlg.showModal();
      return;
    }

    if (cs.vault && !cs.unlocked) {
      f.innerHTML = `<h2>Unlock PANs first</h2>
        <p class="mut"><b>${esc(p.name)}</b></p>
        <p class="mut">Enter your sync passcode so your saved full PANs can be decrypted on this phone for checking.</p>
        <input type="password" id="ckpass" placeholder="Sync passcode" autocomplete="current-password">
        <div id="ckperr" class="neg mut"></div>
        <div class="btns"><button value="cancel" formnovalidate>Cancel</button><button type="button" class="pri" id="ckun">Unlock</button></div>`;
      f.onsubmit = e => e.preventDefault();
      const btn = f.querySelector('#ckun');
      const inp = f.querySelector('#ckpass');
      const doUnlock = async () => {
        const v = inp.value;
        if (!v) return;
        btn.disabled = true;
        btn.textContent = 'Unlocking…';
        const ok = await Cloud.passcode(v);
        if (ok) { renderModal(); }
        else {
          btn.disabled = false;
          btn.textContent = 'Unlock';
          f.querySelector('#ckperr').textContent = 'Wrong passcode. Try again.';
        }
      };
      btn.onclick = doUnlock;
      inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doUnlock(); } };
      if (!dlg.open) dlg.showModal();
      return;
    }

    const { ready, missing, total } = splitApps();
    const pendCount = allApps().filter(a => a.allot === 'Awaiting').length;
    const regSel = `<label>Registrar${!st.detected ? ' (pick one)' : ''}</label>
      <select id="ckreg"${st.phase === 'running' ? ' disabled' : ''}>
        ${CHECKER_REGS.map(([k, l]) => `<option value="${k}"${st.reg === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}
      </select>`;

    let body = `<h2>Check allotments</h2><div class="mut"><b>${esc(p.name)}</b></div>`;

    if (st.phase === 'ready' || st.phase === 'error') {
      body += regSel;
      if (pendCount > 0 && pendCount < allApps().length) {
        body += `<label class="chk ckopt"><input type="checkbox" id="ckall"${st.includeMarked ? ' checked' : ''}> Also re-check already marked (${allApps().length} total)</label>`;
      }
      body += `<div class="mut" style="margin:8px 0">Ready to check <b>${ready.length}</b> of ${total} application${total === 1 ? '' : 's'}.</div>`;
      if (missing.length) {
        const missNames = [...new Set(missing.map(a => acc(a.acct).name))].sort(cmpN);
        body += `<div class="ckwarn"><b>Missing full PAN (${missNames.length})</b><div class="mut">Add full PAN in Accounts to auto-check:</div>
          <div class="ckmiss">${missNames.map(n => `<span>${esc(n)}</span>`).join('')}</div></div>`;
      }
      if (st.err) {
        body += `<div class="neg mut" style="margin:8px 0">⚠️ ${esc(st.err)}</div>`;
      }
      body += `<div class="btns"><button value="cancel" formnovalidate>Cancel</button>
        ${missing.length ? '<button type="button" id="ckaccts">Accounts</button>' : ''}
        <button type="button" class="pri" id="ckrun"${ready.length ? '' : ' disabled'}>🔍 Check now (${ready.length})</button></div>`;
    } else if (st.phase === 'picking') {
      const sorted = [...st.availableCompanies].sort((a, b) => cmpN(a.name, b.name));
      body += regSel;
      if (sorted.length) {
        body += `<p class="mut" style="margin:8px 0">Couldn't auto-match <b>${esc(p.name)}</b> on ${esc(checkerRegLabel(st.reg))}. Pick it from the active list below:</p>
          <select id="ckcomp"><option value="">Choose IPO on registrar…</option>
          ${sorted.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>
          <div class="btns"><button value="cancel" formnovalidate>Cancel</button><button type="button" class="pri" id="ckpick" disabled>Check selected IPO</button></div>`;
      } else {
        body += `<p class="mut" style="margin:8px 0">No active IPOs returned by ${esc(checkerRegLabel(st.reg))}. Registrars drop older IPOs after a few weeks.</p>
          <div class="btns"><button value="cancel" formnovalidate>Close</button><button type="button" id="ckback">Back</button></div>`;
      }
    } else if (st.phase === 'running') {
      body += `<div class="ckprog">⏳ ${esc(st.progress || 'Checking…')}</div>
        <p class="mut">Querying ${esc(checkerRegLabel(st.reg))}${st.companyName ? ' · ' + esc(st.companyName) : ''}</p>
        <div class="btns"><button type="button" id="ckstop">Cancel</button></div>`;
    } else if (st.phase === 'preview') {
      const rows = ready.map(a => ({ a, r: st.results[a.id] || { status: 'error', error: 'Not checked' } }));
      const gotN = rows.filter(x => x.r.status === 'allotted').length;
      const notN = rows.filter(x => x.r.status === 'not_allotted').length;
      const nfN = rows.filter(x => x.r.status === 'not_found').length;
      const failN = rows.filter(x => x.r.status === 'rate_limited' || x.r.status === 'error').length;
      const saveN = rows.filter(x => x.r.apply && (x.r.status === 'allotted' || x.r.status === 'not_allotted' || x.r.status === 'not_found')).length;

      body += `<div class="mut" style="margin:4px 0 8px">${esc(checkerRegLabel(st.reg))}${st.companyName ? ' · ' + esc(st.companyName) : ''}</div>
        <div class="cksum">✅ <b>${gotN}</b> allotted · ❌ <b>${notN}</b> not allotted${nfN ? ' · ⚪ <b>' + nfN + '</b> no record' : ''}${failN ? ' · ⚠️ <b>' + failN + '</b> failed' : ''}</div>
        <div class="cklist">${rows.map(({ a, r }) => {
          const canApply = r.status === 'allotted' || r.status === 'not_allotted' || r.status === 'not_found';
          const badge = r.status === 'allotted'
            ? `<span class="pos">✅ Allotted · ${r.shares} sh</span>`
            : r.status === 'not_allotted'
              ? `<span>❌ Not allotted</span>`
              : r.status === 'not_found'
                ? `<span class="mut">⚪ No record found</span>`
                : r.status === 'rate_limited'
                  ? `<span class="warn">⚠️ Rate limited</span>`
                  : `<span class="neg">⚠️ ${esc(r.error || 'Error')}</span>`;
          return `<label class="ckrow${canApply ? '' : ' dis'}">
            <input type="checkbox" data-cka="${a.id}"${r.apply ? ' checked' : ''}${canApply ? '' : ' disabled'}>
            <div class="ckinfo"><div class="ckname"><b>${esc(acc(a.acct).name)}</b> <span class="badge">${esc(a.cat)}</span></div>
            <div class="ckst">${badge}</div></div></label>`;
        }).join('')}</div>`;

      if (missing.length) {
        const missNames = [...new Set(missing.map(a => acc(a.acct).name))].sort(cmpN);
        body += `<div class="mut" style="margin-top:8px">Skipped (missing full PAN): ${esc(missNames.join(', '))}</div>`;
      }
      body += `<div class="btns"><button value="cancel" formnovalidate>Close</button>
        ${failN ? `<button type="button" id="ckretry">↻ Retry failed (${failN})</button>` : ''}
        <button type="button" class="pri" id="cksave"${saveN ? '' : ' disabled'}>Save results (${saveN})</button></div>`;
    }

    f.innerHTML = body;
    f.onsubmit = e => {
      if (e.submitter && e.submitter.value === 'cancel') { st.abort = true; return; }
      e.preventDefault();
    };

    const regEl = f.querySelector('#ckreg');
    if (regEl) regEl.onchange = () => { st.reg = regEl.value; st.companyId = ''; st.companyName = ''; st.availableCompanies = []; st.err = ''; st.phase = 'ready'; renderModal(); };
    const allEl = f.querySelector('#ckall');
    if (allEl) allEl.onchange = () => { st.includeMarked = allEl.checked; renderModal(); };
    const acctsEl = f.querySelector('#ckaccts');
    if (acctsEl) acctsEl.onclick = () => { dlg.close(); go('accts'); };
    const runEl = f.querySelector('#ckrun');
    if (runEl) runEl.onclick = () => runCheck(ready);
    const backEl = f.querySelector('#ckback');
    if (backEl) backEl.onclick = () => { st.phase = 'ready'; renderModal(); };
    const compEl = f.querySelector('#ckcomp');
    const pickEl = f.querySelector('#ckpick');
    if (compEl && pickEl) {
      compEl.onchange = () => { pickEl.disabled = !compEl.value; };
      pickEl.onclick = () => {
        st.companyId = compEl.value;
        const found = st.availableCompanies.find(c => c.id === st.companyId);
        st.companyName = found ? found.name : st.companyId;
        runCheck(ready);
      };
    }
    const stopEl = f.querySelector('#ckstop');
    if (stopEl) stopEl.onclick = () => { st.abort = true; st.phase = 'ready'; renderModal(); };
    const retryEl = f.querySelector('#ckretry');
    if (retryEl) retryEl.onclick = () => {
      const failed = ready.filter(a => {
        const r = st.results[a.id];
        return !r || r.status === 'rate_limited' || r.status === 'error';
      });
      runCheck(failed);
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
      for (const a of ready) {
        const r = st.results[a.id];
        if (!r || !r.apply) continue;
        if (r.status === 'allotted') {
          a.allot = 'Allotted';
          a.shares = String(r.shares || 0);
          a.allotSrc = 'registrar';
          if (a.mandate === 'Pending') a.mandate = 'Accepted';
          updated++;
        } else if (r.status === 'not_allotted' || r.status === 'not_found') {
          a.allot = 'Not allotted';
          a.shares = '0';
          a.allotSrc = 'registrar';
          if (a.mandate === 'Pending') a.mandate = 'Accepted';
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
  }

  async function runCheck(appsToCheck) {
    if (!appsToCheck.length) return;
    st.abort = false;
    st.err = '';
    st.phase = 'running';
    st.progress = 'Signing request…';
    renderModal();

    let token;
    try {
      token = await Cloud.idToken();
      if (!token) throw new Error('Not signed in');
    } catch (e) {
      st.phase = 'error';
      st.err = e.message || 'Could not get Firebase sign-in token';
      renderModal();
      return;
    }

    // Step 1: Resolve registrar companyId if not chosen yet
    if (!st.companyId) {
      st.progress = 'Finding IPO on ' + checkerRegLabel(st.reg) + '…';
      renderModal();
      try {
        const info = await checkerPost('/api/ipos', {
          registrar: st.reg,
          ipoName: p.name,
          symbol: p.liveId || ''
        }, token);
        if (st.abort) return;
        st.availableCompanies = info.availableCompanies || [];
        if (!info.matchedCompany) {
          st.phase = 'picking';
          renderModal();
          return;
        }
        st.companyId = info.matchedCompany.id;
        st.companyName = info.matchedCompany.name;
      } catch (e) {
        st.phase = 'error';
        st.err = e.message || 'Could not load IPO list from registrar';
        renderModal();
        return;
      }
    }

    // Step 2: Check PANs in batches
    const batchSize = st.reg === 'bigshare' ? 3 : 5;
    let done = 0;
    for (let i = 0; i < appsToCheck.length; i += batchSize) {
      if (st.abort) return;
      const chunk = appsToCheck.slice(i, i + batchSize);
      st.progress = `Checking ${Math.min(done + chunk.length, appsToCheck.length)} of ${appsToCheck.length}…`;
      renderModal();

      const items = chunk.map(a => ({
        appId: a.id,
        acctId: a.acct,
        pan: String(acc(a.acct).panFull || '').trim().toUpperCase(),
        appliedShares: appliedSh(a)
      }));

      try {
        const res = await checkerPost('/api/check', {
          registrar: st.reg,
          companyId: st.companyId,
          companyName: st.companyName,
          items
        }, token);
        if (st.abort) return;
        for (const r of (res.results || [])) {
          const key = r.appId || r.acctId;
          st.results[key] = {
            status: r.status,
            shares: r.shares || 0,
            appliedShares: r.appliedShares || 0,
            error: r.error || '',
            apply: r.status === 'allotted' || r.status === 'not_allotted'
          };
        }
      } catch (e) {
        for (const a of chunk) {
          st.results[a.id] = { status: 'error', shares: 0, error: e.message || 'Batch failed', apply: false };
        }
      }

      done += chunk.length;
      if (st.reg === 'bigshare' && i + batchSize < appsToCheck.length) {
        await new Promise(r => setTimeout(r, 800));
      }
    }

    st.phase = 'preview';
    renderModal();
  }

  renderModal();
}
