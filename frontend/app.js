const API_BASE = window.location.protocol === "file:" ? "http://127.0.0.1:3456" : "";

let currentReport = null;
let discoveredJobs = [];
let tierFilter = 'all';
let sectorFilter = 'all';
let splashTimer = null;
let latestStatusData = null;

const FALLBACK_LOGO_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'%3E%3Crect x='4' y='4' width='120' height='120' rx='28' fill='%230b1328' stroke='%2338bdf8' stroke-width='4'/%3E%3Cpath d='M26 30L46 30L64 78L54 100L26 30Z' fill='%2338bdf8'/%3E%3Cpath d='M102 30L82 30L54 100L72 100L102 30Z' fill='%23a855f7'/%3E%3Cpath d='M64 26L71 42L62 47L69 62L55 44L63 39L57 26H64Z' fill='%2322c55e'/%3E%3C/svg%3E";

function handleBrokenAsset(img) {
  if (img.dataset.fallbackApplied) return;
  img.dataset.fallbackApplied = '1';
  img.src = FALLBACK_LOGO_DATA_URI;
  showToast('Restart "npm run ui" in your terminal so new image & crawler routes load!');
}

/* ==================== SPLASH SCREEN ==================== */
function runSplash() {
  const splash = document.getElementById('splashScreen');
  const bar = document.getElementById('splashBar');
  const step = document.getElementById('splashStep');
  const steps = [
    { pct: 30, text: 'Loading candidate profile & qualifications...' },
    { pct: 68, text: 'Connecting Volatile private & government crawlers...' },
    { pct: 100, text: 'Volatile ATS & Career Discovery studio ready!' }
  ];
  splash.classList.remove('hidden');
  bar.style.width = '10%';
  let idx = 0;
  clearInterval(splashTimer);
  splashTimer = setInterval(() => {
    if (idx < steps.length) {
      bar.style.width = steps[idx].pct + '%';
      step.textContent = steps[idx].text;
      idx++;
    } else {
      clearInterval(splashTimer);
      setTimeout(hideSplash, 260);
    }
  }, 340);
}

function hideSplash() {
  clearInterval(splashTimer);
  document.getElementById('splashScreen').classList.add('hidden');
}

function replaySplash() {
  runSplash();
}

/* ==================== SCROLL PROGRESS & REVEAL ANIMATIONS ==================== */
window.addEventListener('scroll', () => {
  const doc = document.documentElement;
  const scrollTop = doc.scrollTop || document.body.scrollTop;
  const maxScroll = Math.max(1, doc.scrollHeight - doc.clientHeight);
  document.getElementById('scrollProgress').style.width = Math.min(100, (scrollTop / maxScroll) * 100) + '%';
}, { passive: true });

const revealObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add('in-view');
        revealObserver.unobserve(entry.target);
      }
    }
  },
  { threshold: 0.08, rootMargin: '0px 0px -30px 0px' }
);

function observeReveals(root = document) {
  root.querySelectorAll('.reveal').forEach((el, i) => {
    if (!el.classList.contains('in-view')) {
      el.style.transitionDelay = Math.min(i * 45, 220) + 'ms';
      revealObserver.observe(el);
    }
  });
}

function showToast(text) {
  const toast = document.getElementById('toast');
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => toast.classList.remove('show'), 3600);
}

function setButtonBusy(btn, busy, idleHtml, busyLabel) {
  if (!btn) return;
  btn.disabled = busy;
  btn.innerHTML = busy ? `<span class="btn-spinner"></span><span>${busyLabel}</span>` : idleHtml;
}

/* ==================== APP STATE & API ==================== */
async function refreshStatus() {
  const res = await fetch(API_BASE + '/api/status');
  const data = await res.json();
  latestStatusData = data;

  const dbBadge = document.getElementById('dbBadge');
  if (dbBadge && data.dbDialect) {
    dbBadge.innerHTML = `<span class="dot"></span><span>DB: ${escapeHtml(data.dbDialect.toUpperCase())}</span>`;
  }

  const ragBadge = document.getElementById('ragBadge');
  if (ragBadge) {
    const chunks = data.ragStats?.totalChunks || 0;
    ragBadge.innerHTML = `<span class="dot"></span><span>RAG: ${chunks} chunks</span>`;
    ragBadge.className = chunks > 0 ? 'pill ok' : 'pill';
  }

  const authBtn = document.getElementById('authBtn');
  const signedInBox = document.getElementById('signedInBox');
  const authFormsBox = document.getElementById('authFormsBox');
  const googleWrap = document.getElementById('googleOAuthWrap');
  if (googleWrap) {
    googleWrap.style.display = data.googleOAuthConfigured ? 'block' : 'none';
  }

  if (data.authenticated && data.user) {
    const label = data.user.email || data.user.phone || data.user.fullName || 'Account';
    if (authBtn) authBtn.textContent = label;
    if (signedInBox) signedInBox.style.display = 'block';
    if (authFormsBox) authFormsBox.style.display = 'none';
    const idEl = document.getElementById('signedInIdentity');
    if (idEl) {
      idEl.textContent = `${data.user.fullName ? data.user.fullName + ' • ' : ''}${data.user.email || ''} ${data.user.phone || ''} (${data.user.authProvider})`.trim();
    }
  } else {
    if (authBtn) authBtn.textContent = 'Sign In (Gmail / OTP)';
    if (signedInBox) signedInBox.style.display = 'none';
    if (authFormsBox) authFormsBox.style.display = 'block';
  }

  const storedBanner = document.getElementById('storedResumeBanner');
  const uploadBtn = document.getElementById('uploadBtn');
  if (data.storedResume) {
    if (storedBanner) storedBanner.style.display = 'flex';
    const metaEl = document.getElementById('storedResumeMeta');
    if (metaEl) {
      metaEl.textContent = `${data.storedResume.filename} • Version ${data.storedResume.versionCount} • Saved ${new Date(data.storedResume.updatedAt).toLocaleString()}`;
    }
    if (uploadBtn && !uploadBtn.disabled) {
      uploadBtn.textContent = 'Update Stored Resume';
    }
  } else {
    if (storedBanner) storedBanner.style.display = 'none';
    if (uploadBtn && !uploadBtn.disabled) {
      uploadBtn.textContent = 'Upload & Store Resume';
    }
  }

  const pBadge = document.getElementById('profileBadge');
  if (data.hasProfile && data.profileSummary) {
    pBadge.innerHTML = `<span class="dot"></span><span>${escapeHtml(data.profileSummary.fullName)} (${data.profileSummary.skillsCount} skills)</span>`;
    pBadge.className = 'pill ok';
  } else {
    pBadge.innerHTML = '<span class="dot"></span><span>No resume stored</span>';
    pBadge.className = 'pill warn';
  }

  const prefs = data.preferences || {};
  if (!document.getElementById('dSkills').value) {
    document.getElementById('dSkills').value = prefs.skillsText || (data.profileSummary?.skills || []).join(', ');
  }
  if (!document.getElementById('dQuals').value) {
    document.getElementById('dQuals').value = prefs.qualificationsText || (data.profileSummary?.qualifications || []).join(', ');
  }
  if (!document.getElementById('dRoles').value) {
    document.getElementById('dRoles').value = prefs.targetRolesText || (data.profileSummary?.targetTitles || []).join(', ');
  }
  if (!document.getElementById('dExpYears').value && prefs.experienceYears !== null && prefs.experienceYears !== undefined) {
    document.getElementById('dExpYears').value = prefs.experienceYears;
  }
  if (!document.getElementById('dLocation').value) {
    document.getElementById('dLocation').value = prefs.preferredLocation || data.profileSummary?.location || '';
  }
  if (!document.getElementById('prefFreeform').value && prefs.freeformPreferences) {
    document.getElementById('prefFreeform').value = prefs.freeformPreferences;
  }

  document.getElementById('llmBadge').innerHTML = `<span class="dot"></span><span>LLM: ${escapeHtml(data.llmProvider)}</span>`;
  renderApps(data.applications || []);
}

function openAuthModal() {
  document.getElementById('authModal').classList.add('open');
}

function closeAuthModal() {
  document.getElementById('authModal').classList.remove('open');
}

function switchAuthTab(tab, btn) {
  document.querySelectorAll('#authModal .tab-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  document.getElementById('authTabGmail').style.display = tab === 'gmail' ? 'block' : 'none';
  document.getElementById('authTabMobile').style.display = tab === 'mobile' ? 'block' : 'none';
  document.getElementById('authMsg').textContent = '';
}

async function requestAuthOtp(channel) {
  const msg = document.getElementById('authMsg');
  const target =
    channel === 'email'
      ? document.getElementById('authEmail').value.trim()
      : document.getElementById('authPhone').value.trim();
  msg.textContent = `Sending ${channel === 'email' ? 'Email' : 'SMS'} OTP...`;
  try {
    const res = await fetch(API_BASE + '/api/auth/otp/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, target }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to send OTP');
    if (channel === 'email') document.getElementById('emailOtpVerifyWrap').style.display = 'block';
    else document.getElementById('smsOtpVerifyWrap').style.display = 'block';
    msg.textContent = data.devOtp
      ? `Local Dev OTP for ${data.target}: ${data.devOtp} (configure Twilio/Resend in .env for live delivery)`
      : `OTP sent to ${data.target}. Enter the 6-digit code.`;
    showToast('OTP sent!');
  } catch (e) {
    msg.textContent = 'Error: ' + e.message;
  }
}

async function verifyAuthOtp(channel) {
  const msg = document.getElementById('authMsg');
  const target =
    channel === 'email'
      ? document.getElementById('authEmail').value.trim()
      : document.getElementById('authPhone').value.trim();
  const code =
    channel === 'email'
      ? document.getElementById('authEmailOtp').value.trim()
      : document.getElementById('authPhoneOtp').value.trim();
  const fullName =
    channel === 'email'
      ? document.getElementById('authEmailName').value.trim()
      : document.getElementById('authPhoneName').value.trim();

  try {
    const res = await fetch(API_BASE + '/api/auth/otp/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, target, code, fullName }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'OTP verification failed');
    showToast('Signed in successfully!');
    closeAuthModal();
    await refreshStatus();
  } catch (e) {
    msg.textContent = 'Error: ' + e.message;
  }
}

async function logoutUser() {
  await fetch(API_BASE + '/api/auth/logout', { method: 'POST' });
  showToast('Signed out');
  closeAuthModal();
  await refreshStatus();
}

function toggleResumeVersions() {
  const box = document.getElementById('resumeVersionsBox');
  if (box.style.display === 'none') {
    const versions = latestStatusData?.storedResume?.versions || [];
    box.innerHTML = versions.length
      ? versions
          .map(
            (v) =>
              `<div>• ${escapeHtml(v.filename)} (${v.isActive ? '<strong>Active</strong>' : 'Archived'}) — ${new Date(v.updatedAt).toLocaleString()}</div>`
          )
          .join('')
      : 'No saved resume versions yet.';
    box.style.display = 'block';
  } else {
    box.style.display = 'none';
  }
}

async function savePreferences() {
  const btn = document.getElementById('savePrefsBtn');
  const idle = btn.innerHTML;
  setButtonBusy(btn, true, idle, 'Saving...');
  try {
    const res = await fetch(API_BASE + '/api/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skillsText: document.getElementById('dSkills').value.trim(),
        qualificationsText: document.getElementById('dQuals').value.trim(),
        targetRolesText: document.getElementById('dRoles').value.trim(),
        experienceYears: document.getElementById('dExpYears').value.trim(),
        preferredLocation: document.getElementById('dLocation').value.trim(),
        freeformPreferences: document.getElementById('prefFreeform').value.trim(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save preferences');
    showToast('Preferences saved to database!');
  } catch (e) {
    showToast('Save preferences error: ' + e.message);
  } finally {
    setButtonBusy(btn, false, idle);
  }
}

async function uploadResume() {
  const fileInput = document.getElementById('resumeFile');
  const msg = document.getElementById('uploadMsg');
  const loader = document.getElementById('uploadLoader');
  const file = fileInput.files?.[0];
  if (!file) {
    msg.textContent = 'Choose a .pdf, .docx, .txt, or .md resume file first.';
    showToast('Select a resume file first.');
    return;
  }
  const btn = document.getElementById('uploadBtn');
  const idle = btn.innerHTML;
  setButtonBusy(btn, true, idle, 'Parsing...');
  loader.classList.add('active');
  msg.textContent = `Parsing ${file.name}...`;

  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const contentBase64 = btoa(binary);

    const res = await fetch(API_BASE + '/api/profile/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, contentBase64 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload failed');

    const b = data.profile.basics || {};
    msg.textContent = `Loaded resume for ${b.fullName || 'Candidate'} (${b.email || 'no email'}). Click "View / Edit Parsed Profile" to inspect or adjust details.`;
    showToast('Resume parsed successfully!');
    refreshStatus();
  } catch (e) {
    msg.textContent = 'Upload error: ' + e.message;
    showToast('Upload error: ' + e.message);
  } finally {
    loader.classList.remove('active');
    setButtonBusy(btn, false, idle);
  }
}

async function toggleProfileEditor() {
  const box = document.getElementById('profileEditorBox');
  if (box.style.display === 'none') {
    const res = await fetch(API_BASE + '/api/profile');
    if (!res.ok) {
      showToast('Upload your resume first.');
      return;
    }
    const profile = await res.json();
    document.getElementById('profileJsonText').value = JSON.stringify(profile, null, 2);
    box.style.display = 'block';
  } else {
    box.style.display = 'none';
  }
}

async function saveProfileJson() {
  try {
    const parsed = JSON.parse(document.getElementById('profileJsonText').value);
    const res = await fetch(API_BASE + '/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    if (!res.ok) throw new Error('Save failed');
    document.getElementById('uploadMsg').textContent = 'Saved updated profile.';
    showToast('Profile saved!');
    refreshStatus();
  } catch (e) {
    showToast('Invalid JSON: ' + e.message);
  }
}

function renderApps(apps) {
  const body = document.getElementById('appsBody');
  if (!apps.length) {
    body.innerHTML = '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:18px;">No applications tracked yet. Tailor a job above to start.</td></tr>';
    return;
  }
  body.innerHTML = apps.map(a => `
    <tr>
      <td data-label="Company">${escapeHtml(a.company)}</td>
      <td data-label="Role">${escapeHtml(a.title)}</td>
      <td data-label="ATS"><span class="tag priv">${a.atsScore ?? '-'}%</span></td>
      <td data-label="Fit"><span class="tag good">${a.fitScore ?? '-'}%</span></td>
      <td data-label="Slop">${a.slopScore ?? '-'}</td>
      <td data-label="Status"><span class="tag ${a.status === 'applied' ? 'good' : 'warn'}">${escapeHtml(a.status)}</span></td>
      <td data-label="Actions" style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="secondary" style="margin:0;min-height:30px;padding:4px 10px;font-size:12px;" onclick="loadReport('${escapeHtml(a.jobId)}')">Inspect</button>
        <button class="secondary" style="margin:0;min-height:30px;padding:4px 10px;font-size:12px;" onclick="markStatus('${escapeHtml(a.jobId)}','applied')">Mark Applied</button>
      </td>
    </tr>
  `).join('');
}

async function tailorJob() {
  const tBtn = document.getElementById('tailorBtn');
  const tIdle = tBtn.innerHTML;
  const msg = document.getElementById('tailorMsg');
  const loader = document.getElementById('tailorLoader');

  setButtonBusy(tBtn, true, tIdle, 'Tailoring...');
  loader.classList.add('active');
  msg.textContent = 'Reading JD, tailoring resume for YOU, checking ATS & anti-slop...';

  try {
    const res = await fetch(API_BASE + '/api/tailor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jdUrl: document.getElementById('jdUrl').value.trim(),
        applyUrl: document.getElementById('applyUrl').value.trim(),
        company: document.getElementById('company').value.trim(),
        title: document.getElementById('title').value.trim(),
        jdText: document.getElementById('jdText').value.trim(),
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Tailor failed');
    showReport(data);
    msg.textContent = data.usedLlm
      ? 'Tailored with LLM + anti-slop loop.'
      : 'Tailored with deterministic engine (configure .env for LLM rewriting).';
    showToast('Tailored resume & PDF ready!');
    refreshStatus();
  } catch (e) {
    msg.textContent = 'Error: ' + e.message;
    showToast('Tailor error: ' + e.message);
  } finally {
    loader.classList.remove('active');
    setButtonBusy(tBtn, false, tIdle);
  }
}

async function loadReport(jobId) {
  const res = await fetch(API_BASE + '/api/report/' + encodeURIComponent(jobId));
  if (res.ok) {
    showReport(await res.json());
    document.getElementById('secReport').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function showReport(report) {
  currentReport = report;
  document.getElementById('reportEmpty').style.display = 'none';
  document.getElementById('reportBox').style.display = 'block';
  const previewCard = document.getElementById('previewCard');
  previewCard.style.display = 'block';
  previewCard.classList.add('in-view');

  document.getElementById('candName').textContent = report.candidateName || report.tailoredResume?.basics?.fullName || '-';
  document.getElementById('atsScore').textContent = report.finalAts.atsScore + '%';
  document.getElementById('fitScore').textContent = report.finalAts.fitScore + '%';
  document.getElementById('slopScore').textContent = report.antiSlop.slopScore;
  document.getElementById('pdfLink').href = API_BASE + '/api/pdf/' + encodeURIComponent(report.jobId);

  const applyLinkBtn = document.getElementById('applyLinkBtn');
  const directApplyUrl = report.job?.applyUrl || report.job?.jdUrl || '';
  if (applyLinkBtn) {
    if (directApplyUrl) {
      applyLinkBtn.href = directApplyUrl;
      applyLinkBtn.style.display = 'inline-block';
    } else {
      applyLinkBtn.style.display = 'none';
    }
  }

  document.getElementById('matchedTags').innerHTML =
    (report.finalAts.matchedInResume || []).map(k => `<span class="tag good">${escapeHtml(k)}</span>`).join('') || '<span class="tag">None</span>';
  document.getElementById('gapTags').innerHTML =
    (report.finalAts.missingFromProfile || []).map(k => `<span class="tag bad">${escapeHtml(k)}</span>`).join('') || '<span class="tag good">None</span>';

  document.getElementById('slopFindings').innerHTML = report.antiSlop.findings.length
    ? report.antiSlop.findings.map(f => `<div>• [${f.severity}] ${escapeHtml(f.location)}: ${escapeHtml(f.message)}</div>`).join('')
    : 'Clean! Zero AI-slop clichés or ungrounded claims detected.';

  const ragEl = document.getElementById('ragFindings');
  if (ragEl) {
    const ragChunks = report.ragContext?.retrievedChunks || [];
    ragEl.innerHTML = ragChunks.length
      ? `<div><span class="tag">${escapeHtml(report.ragContext.provider || 'local-hash')} • ${escapeHtml(report.ragContext.model || '')}</span></div>` +
        ragChunks.map(c => `<div>• [${escapeHtml(c.section)} • ${Math.round((c.similarity || 0) * 100)}% sim] ${escapeHtml(String(c.content || '').replace(/\s+/g, ' ').slice(0, 170))}</div>`).join('')
      : 'Indexed profile used directly.';
  }

  const r = report.tailoredResume;
  const lines = [
    `NAME: ${r.basics?.fullName || ''} (${r.basics?.email || ''})\n`,
    `SUMMARY:\n${r.summary}\n`,
    `COVER NOTE:\n${report.coverNote || '-'}\n`,
    ...r.experience.map(e => `${e.title} @ ${e.company}\n` + (e.highlights || []).map(h => `  • ${h}`).join('\n'))
  ];
  document.getElementById('resumePreview').textContent = lines.join('\n');
}

async function markStatus(jobId, status) {
  await fetch(API_BASE + '/api/applications/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId, status })
  });
  showToast(`Marked as ${status}`);
  refreshStatus();
}

async function loadCachedDiscoveries() {
  try {
    const res = await fetch(API_BASE + '/api/discover');
    if (!res.ok) return;
    const data = await res.json();
    if (data?.jobs?.length) renderDiscoveryPayload(data);
  } catch {}
}

async function crawlJobs() {
  const btn = document.getElementById('crawlBtn');
  const idle = btn.innerHTML;
  const msg = document.getElementById('crawlMsg');
  const loader = document.getElementById('crawlLoader');
  const listEl = document.getElementById('discoverList');

  setButtonBusy(btn, true, idle, 'Crawling Web...');
  loader.classList.add('active');
  msg.textContent = 'Crawling live job boards & government notification feeds...';
  listEl.innerHTML = '<div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div>';

  try {
    const res = await fetch(API_BASE + '/api/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: document.getElementById('dMode').value,
        skills: document.getElementById('dSkills').value.trim(),
        qualifications: document.getElementById('dQuals').value.trim(),
        targetRoles: document.getElementById('dRoles').value.trim(),
        experienceYears: document.getElementById('dExpYears').value.trim(),
        experienceSummary: document.getElementById('dExpSummary').value.trim(),
        location: document.getElementById('dLocation').value.trim(),
        freeformPreferences: document.getElementById('prefFreeform').value.trim(),
        boardUrls: document.getElementById('dBoards').value.trim(),
        includeForeignOnly: document.getElementById('chkIncludeForeign')?.checked || false,
        includeUnrelatedFields: document.getElementById('chkIncludeAllFields')?.checked || false,
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Discovery failed');
    renderDiscoveryPayload(data);
    const okSources = (data.sources || []).filter(s => s.ok).map(s => `${s.name}(${s.count})`).join(', ');
    const filteredNote = (data.counts.filteredByLocation || data.counts.filteredByField)
      ? ` Filtered out ${data.counts.filteredByLocation || 0} foreign-only & ${data.counts.filteredByField || 0} off-field jobs.`
      : '';
    msg.textContent = `Showing ${data.counts.total} matching openings.${filteredNote} Sources: ${okSources}`;
    showToast(`Found ${data.counts.greatFit} Great Fit & ${data.counts.governmentJobs} Govt openings!`);
  } catch (e) {
    msg.textContent = 'Error: ' + e.message;
    listEl.innerHTML = '';
    showToast('Crawl error: ' + e.message);
  } finally {
    loader.classList.remove('active');
    setButtonBusy(btn, false, idle);
  }
}

function renderDiscoveryPayload(data) {
  discoveredJobs = data.jobs || [];
  const c = data.counts || { total: discoveredJobs.length, greatFit: 0, okayFit: 0, badFit: 0, privateJobs: 0, governmentJobs: 0 };
  const statsEl = document.getElementById('discoverStats');
  statsEl.style.display = 'flex';
  statsEl.innerHTML = `
    <div class="metric"><span>Total Matched</span><strong>${c.total}</strong></div>
    <div class="metric"><span>Great Fit</span><strong style="color:var(--good)">${c.greatFit}</strong></div>
    <div class="metric"><span>Okay Fit</span><strong style="color:var(--warn)">${c.okayFit}</strong></div>
    <div class="metric"><span>Bad Fit</span><strong style="color:var(--bad)">${c.badFit}</strong></div>
    <div class="metric"><span>Private Jobs</span><strong style="color:var(--accent)">${c.privateJobs}</strong></div>
    <div class="metric"><span>Govt Notifications</span><strong style="color:#d8b4fe">${c.governmentJobs}</strong></div>
  `;
  document.getElementById('discoverFilters').style.display = 'flex';
  renderDiscoveredJobs();
}

function setTierFilter(tier, btn) {
  tierFilter = tier;
  document.querySelectorAll('#discoverFilters .filter-btn').forEach(b => {
    if (['All Fits','Great Fit','Okay Fit','Bad Fit'].includes(b.textContent)) b.classList.remove('active');
  });
  btn.classList.add('active');
  renderDiscoveredJobs();
}

function setSectorFilter(sector, btn) {
  sectorFilter = sector;
  document.querySelectorAll('#discoverFilters .filter-btn').forEach(b => {
    if (['All Sectors','Private Only','Govt Only'].includes(b.textContent)) b.classList.remove('active');
  });
  btn.classList.add('active');
  renderDiscoveredJobs();
}

function renderDiscoveredJobs() {
  const listEl = document.getElementById('discoverList');
  const q = (document.getElementById('dFilterText').value || '').toLowerCase().trim();
  const filtered = discoveredJobs.filter(j => {
    if (tierFilter !== 'all' && j.fitTier !== tierFilter) return false;
    if (sectorFilter !== 'all' && j.sourceType !== sectorFilter) return false;
    if (q) {
      const hay = `${j.title} ${j.company} ${j.category} ${j.location} ${(j.matchedSkills || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = '<div class="hint">No crawled jobs match the current filter.</div>';
    return;
  }

  listEl.innerHTML = filtered.slice(0, 80).map((j) => {
    const realIdx = discoveredJobs.indexOf(j);
    const tierCls = j.fitTier === 'Great Fit' ? 'good' : (j.fitTier === 'Okay Fit' ? 'warn' : 'bad');
    const barColor = j.fitTier === 'Great Fit' ? 'var(--good)' : (j.fitTier === 'Okay Fit' ? 'var(--warn)' : 'var(--bad)');
    const sectorCls = j.sourceType === 'government' ? 'govt' : 'priv';
    const sectorLabel = j.sourceType === 'government' ? 'GOVT NOTIFICATION' : 'PRIVATE';
    const applyHref = j.applyUrl || j.jdUrl || '#';
    const metaParts = [
      j.company,
      j.location,
      j.source,
      j.vacancies ? `${j.vacancies} Posts` : '',
      j.lastDate ? `Last Date: ${j.lastDate}` : '',
      j.salary || ''
    ].filter(Boolean).join(' • ');

    return `
      <div class="job-item reveal">
        <div class="job-head">
          <div>
            <div style="font-weight:700;font-size:15px;">${escapeHtml(j.title)}</div>
            <div class="hint" style="margin-top:2px;">${escapeHtml(metaParts)}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <span class="tag ${sectorCls}">${sectorLabel}</span>
            <span class="tag ${tierCls}">${escapeHtml(j.fitTier)} • ${j.fitScore}% (${escapeHtml(j.likelihood)} Likelihood)</span>
          </div>
        </div>
        <div class="fit-meter"><div class="fit-meter-fill" style="width:${j.fitScore}%;background:${barColor};"></div></div>
        <div class="job-reasons">
          ${(j.fitReasons || []).map(r => `<div>• ${escapeHtml(r)}</div>`).join('')}
        </div>
        <div style="margin:6px 0;">
          ${(j.matchedSkills || []).slice(0, 6).map(s => `<span class="tag good">${escapeHtml(s)}</span>`).join('')}
          ${(j.missingSkills || []).slice(0, 4).map(s => `<span class="tag bad">Missing: ${escapeHtml(s)}</span>`).join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <a href="${escapeHtml(applyHref)}" target="_blank" rel="noopener" style="text-decoration:none;"><button type="button" class="secondary" style="margin-top:6px;">Open Application Link</button></a>
          ${j.notificationUrl && j.notificationUrl !== applyHref ? `<a href="${escapeHtml(j.notificationUrl)}" target="_blank" rel="noopener" style="text-decoration:none;"><button type="button" class="secondary" style="margin-top:6px;">View Notification</button></a>` : ''}
          <button type="button" style="margin-top:6px;" onclick="useDiscoveredJob(${realIdx})">Tailor Resume</button>
          <button type="button" class="secondary" style="margin-top:6px;padding:6px 10px;font-size:12px;" onclick="sendJobFeedback(${realIdx}, 'great')">Relevant (ML+)</button>
          <button type="button" class="secondary" style="margin-top:6px;padding:6px 10px;font-size:12px;" onclick="sendJobFeedback(${realIdx}, 'bad')">Not Fit (ML-)</button>
        </div>
      </div>
    `;
  }).join('');

  observeReveals(listEl);
}

async function sendJobFeedback(idx, label) {
  const j = discoveredJobs[idx];
  if (!j) return;
  try {
    const res = await fetch(API_BASE + '/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobKey: j.id || j.applyUrl || j.title,
        jobTitle: j.title,
        company: j.company,
        sourceType: j.sourceType,
        label,
        heuristicScore: j.fitScore,
        features: j.mlFeatures || {},
      }),
    });
    if (!res.ok) throw new Error('Feedback save failed');
    showToast(`Saved "${label}" label + ML features to database!`);
  } catch (e) {
    showToast('Feedback error: ' + e.message);
  }
}

async function useDiscoveredJob(idx) {
  const j = discoveredJobs[idx];
  if (!j) return;
  document.getElementById('jdUrl').value = j.jdUrl || '';
  document.getElementById('applyUrl').value = j.applyUrl || j.jdUrl || '';
  document.getElementById('company').value = j.company || '';
  document.getElementById('title').value = j.title || '';
  document.getElementById('jdText').value = j.jdText || '';
  document.getElementById('jdUrl').scrollIntoView({ behavior: 'smooth', block: 'center' });
  await tailorJob();
}

async function runRagIndex() {
  const out = document.getElementById('ragQueryOutput');
  out.textContent = 'Indexing resume chunks into RAG vector store...';
  try {
    const res = await fetch(API_BASE + '/api/rag/index', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'RAG index failed');
    out.textContent = `Indexed ${data.indexedCount} vector chunks using ${data.provider} (${data.model}).`;
    showToast(`RAG indexed ${data.indexedCount} chunks!`);
    refreshStatus();
  } catch (e) {
    out.textContent = 'Error: ' + e.message;
  }
}

async function runRagQuery() {
  const q = (document.getElementById('ragQueryInput').value || '').trim();
  const out = document.getElementById('ragQueryOutput');
  if (!q) {
    out.textContent = 'Enter a question or skill query first.';
    return;
  }
  out.textContent = 'Retrieving relevant chunks & generating grounded answer...';
  try {
    const res = await fetch(API_BASE + '/api/rag/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, topK: 5 })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'RAG query failed');
    const cites = (data.retrieved?.results || [])
      .map(r => `[${r.section} • ${Math.round(r.similarity * 100)}%]`)
      .join(' ');
    out.textContent = `${data.answer}\n\nRetrieved Chunks (${data.retrieved?.provider}): ${cites}`;
  } catch (e) {
    out.textContent = 'Error: ' + e.message;
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

runSplash();
observeReveals(document);
refreshStatus();
loadCachedDiscoveries();
