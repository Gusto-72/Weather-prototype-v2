// Shared across every page: weather tags, formatting helpers, auth state,
// and the like/comment interactions used by both the map popups (index.html)
// and the full photo view (photo.html).

const TAGS = [
  { key: 'sun',    label: 'Clear/sun', color: '#E8975A', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>' },
  { key: 'cloud',  label: 'Cloudy', color: '#5D7A94', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 18H6a4 4 0 1 1 .6-7.96A5 5 0 0 1 17 12a3.5 3.5 0 0 1 0 6Z"/></svg>' },
  { key: 'rain',   label: 'Rain', color: '#2E6F9E', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 15H6a4 4 0 1 1 .6-7.96A5 5 0 0 1 17 9a3.5 3.5 0 0 1 0 6Z"/><path d="M8 19l-1 2M12 19l-1 2M16 19l-1 2"/></svg>' },
  { key: 'storm',  label: 'Storm', color: '#6B5B95', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 13H6a4 4 0 1 1 .6-7.96A5 5 0 0 1 17 7a3.5 3.5 0 0 1 0 6Z"/><path d="M13 13l-3 5h3l-2 4"/></svg>' },
  { key: 'snow',   label: 'Snow', color: '#7FA8C9', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M4.5 6.5l15 11M19.5 6.5l-15 11"/></svg>' },
  { key: 'fog',    label: 'Fog', color: '#95A9B8', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 8h16M2 12h20M4 16h16"/></svg>' },
];

function tagMeta(key) {
  return TAGS.find(t => t.key === key) || TAGS[1];
}

function timeAgo(dateStr) {
  const diff = (Date.now() - new Date(dateStr).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  return Math.floor(diff / 86400) + 'd ago';
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// --- Auth state (shared across pages via localStorage) ---

function getToken() { return localStorage.getItem('squallcast_token'); }
function getStoredUser() {
  try { return JSON.parse(localStorage.getItem('squallcast_user') || 'null'); }
  catch (_) { return null; }
}
function setAuth(token, user) {
  localStorage.setItem('squallcast_token', token);
  localStorage.setItem('squallcast_user', JSON.stringify(user));
}
function clearAuth() {
  localStorage.removeItem('squallcast_token');
  localStorage.removeItem('squallcast_user');
}
function authHeaders() {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
function avatarInnerHtml(user) {
  if (user.avatar_filename) {
    return `<img src="/uploads/${user.avatar_filename}" alt="${escapeHtml(user.username)}" class="avatar-img" />`;
  }
  const initial = (user.username || '?').charAt(0).toUpperCase();
  return `<span class="avatar-initial">${escapeHtml(initial)}</span>`;
}

// Turns the plain #authToggle button into an avatar that opens a small
// dropdown ("View profile" / "Log out") — built dynamically here rather
// than in each page's own HTML, since every page shares the same
// #authToggle placeholder.
function renderAccountMenu(btn, user) {
  btn.className = 'avatar-btn';
  btn.innerHTML = avatarInnerHtml(user);
  btn.onclick = (e) => {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  };

  let dropdown = document.getElementById('accountDropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.id = 'accountDropdown';
    dropdown.className = 'account-dropdown';
    dropdown.innerHTML = `
      <a href="/profile">View profile</a>
      <button type="button" id="logoutMenuBtn">Log out</button>
    `;
    btn.insertAdjacentElement('afterend', dropdown);
    document.addEventListener('click', () => dropdown.classList.remove('open'));
    dropdown.querySelector('#logoutMenuBtn').addEventListener('click', () => {
      clearAuth();
      location.href = '/';
    });
  }
}

// Wires the header's login/account button on every page. If requireAuth is
// true and nobody's logged in, redirects straight to /login (remembering
// where to come back to) instead of rendering the page — call this first and
// skip the rest of the page's own script when it returns false.
function initAuthNav(requireAuth) {
  const user = getStoredUser();
  if (requireAuth && !user) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    return false;
  }
  const btn = document.getElementById('authToggle');
  if (btn) {
    if (user) {
      renderAccountMenu(btn, user);
    } else {
      btn.className = 'header-btn';
      btn.textContent = 'Log in';
      btn.onclick = () => { location.href = `/login?next=${encodeURIComponent(location.pathname)}`; };
    }
  }
  return true;
}

// EXIF-based authenticity badge — only meaningful for reports with a photo.
// 'verified' means the photo's own timestamp and/or GPS data checked out
// against the claim; 'unverified' means neither was present in the photo's
// metadata to check (common — many phones/browsers strip it), not that
// anything looked wrong. Reports that failed the check outright are
// rejected at submission time, so that state never reaches here.
function authenticityBadgeHtml(r) {
  if (!r.image_filename || !r.authenticity_status) return '';
  const verified = r.authenticity_status === 'verified';
  return `<span class="authenticity-badge ${verified ? 'verified' : 'unverified'}">${verified ? '✅ Verified' : '⚠️ Unverified'}</span>`;
}

// --- Flag-report modal ---
// A single overlay dialog injected into <body> on first use and reused for
// every flag button on the page (map popups only ever show one at a time,
// and /photo has just one report), rather than the browser's native prompt().

let flagModalEl = null;
let flagModalContext = null; // { reportId, onDone }

function ensureFlagModal() {
  if (flagModalEl) return flagModalEl;
  flagModalEl = document.createElement('div');
  flagModalEl.className = 'modal-overlay';
  flagModalEl.innerHTML = `
    <div class="modal-box">
      <h3>Report this post</h3>
      <p class="modal-hint">Let us know if this looks faked — a photo of a photo, wrong location, anything that doesn't add up. Optional.</p>
      <textarea id="flagReasonInput" rows="3" maxlength="240" placeholder="Why are you reporting this? (optional)"></textarea>
      <div class="modal-actions">
        <button type="button" class="cancel-link" id="flagModalCancel">Cancel</button>
        <button type="button" class="submit-btn modal-submit-btn" id="flagModalSubmit">Submit report</button>
      </div>
    </div>
  `;
  document.body.appendChild(flagModalEl);
  flagModalEl.addEventListener('click', (e) => { if (e.target === flagModalEl) closeFlagModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && flagModalEl.classList.contains('open')) closeFlagModal(); });
  flagModalEl.querySelector('#flagModalCancel').addEventListener('click', closeFlagModal);
  flagModalEl.querySelector('#flagModalSubmit').addEventListener('click', submitFlagModal);
  return flagModalEl;
}

function closeFlagModal() {
  if (flagModalEl) flagModalEl.classList.remove('open');
  flagModalContext = null;
}

function openFlagModal(reportId, onDone) {
  const modal = ensureFlagModal();
  flagModalContext = { reportId, onDone };
  const submitBtn = modal.querySelector('#flagModalSubmit');
  submitBtn.disabled = false;
  submitBtn.textContent = 'Submit report';
  modal.querySelector('#flagReasonInput').value = '';
  modal.classList.add('open');
  modal.querySelector('#flagReasonInput').focus();
}

async function submitFlagModal() {
  if (!flagModalContext) return;
  const { reportId, onDone } = flagModalContext;
  const modal = flagModalEl;
  const reasonInput = modal.querySelector('#flagReasonInput');
  const submitBtn = modal.querySelector('#flagModalSubmit');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Submitting…';
  try {
    const res = await fetch(`/api/reports/${reportId}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ reason: reasonInput.value.trim() }),
    });
    if (res.status === 401) {
      clearAuth();
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    if (res.ok) {
      closeFlagModal();
      if (onDone) onDone();
    } else {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit report';
    }
  } catch (err) {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit report';
  }
}

// --- Report detail markup + like/comment wiring ---
// Shared by the map popup (index.html) and the full photo page (photo.html).

function buildDetailHtml(r) {
  const meta = tagMeta(r.weather_tag);
  const img = r.image_filename ? `<img src="/uploads/${r.image_filename}" alt="${meta.label}" class="detail-img" />` : '';
  return `
    ${img}
    <span class="popup-tag">${meta.label}</span>
    ${authenticityBadgeHtml(r)}
    <div class="note">${r.note ? escapeHtml(r.note) : '<i>No note added</i>'}</div>
    <div class="popup-meta">${escapeHtml(r.reporter_name)} · ${timeAgo(r.created_at)} · ${r.points} pts</div>
    <div class="popup-actions">
      <button class="like-btn" data-action="like"><span class="like-icon">♡</span> <span class="like-count">${r.likes}</span></button>
      <button class="flag-btn" data-action="flag" type="button">🚩 Report</button>
    </div>
    <div class="comment-list" data-comments>Loading comments…</div>
    <form class="comment-form" data-comment-form>
      <input type="text" placeholder="Add a comment" required maxlength="240" />
      <button type="submit">Send</button>
    </form>
  `;
}

async function wireInteractions(container, reportId) {
  if (!container) return;

  const likeBtn = container.querySelector('[data-action="like"]');
  function setLikedState(liked) {
    likeBtn.disabled = !!liked;
    likeBtn.classList.toggle('liked', !!liked);
    likeBtn.querySelector('.like-icon').textContent = liked ? '♥' : '♡';
  }

  likeBtn.addEventListener('click', async () => {
    if (!getStoredUser()) {
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    likeBtn.disabled = true;
    try {
      const res = await fetch(`/api/reports/${reportId}/like`, { method: 'POST', headers: authHeaders() });
      if (res.status === 401) {
        clearAuth();
        location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
        return;
      }
      if (res.ok) {
        const data = await res.json();
        likeBtn.querySelector('.like-count').textContent = data.likes;
        setLikedState(true);
      } else {
        likeBtn.disabled = false;
      }
    } catch (err) {
      likeBtn.disabled = false;
    }
  });

  const flagBtn = container.querySelector('[data-action="flag"]');
  function setFlaggedState(flagged) {
    flagBtn.disabled = !!flagged;
    flagBtn.textContent = flagged ? '🚩 Reported' : '🚩 Report';
  }

  flagBtn.addEventListener('click', () => {
    if (!getStoredUser()) {
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    openFlagModal(reportId, () => setFlaggedState(true));
  });

  const commentsBox = container.querySelector('[data-comments]');
  async function refreshComments() {
    const res = await fetch(`/api/reports/${reportId}`, { headers: authHeaders() });
    const data = await res.json();
    setLikedState(data.liked_by_me);
    setFlaggedState(data.flagged_by_me);
    if (data.comments.length === 0) {
      commentsBox.innerHTML = '<i style="color:var(--mist);font-size:0.78rem;">No comments yet</i>';
    } else {
      commentsBox.innerHTML = data.comments.map(c =>
        `<div class="comment-item"><b>${escapeHtml(c.author_name)}:</b> ${escapeHtml(c.text)}</div>`
      ).join('');
    }
  }
  refreshComments();

  const form = container.querySelector('[data-comment-form]');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = form.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    const loggedInUser = getStoredUser();
    const authorName = (loggedInUser && loggedInUser.username) || localStorage.getItem('squallcast_name') || 'Anonymous';
    const res = await fetch(`/api/reports/${reportId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, author_name: authorName })
    });
    if (res.ok) {
      input.value = '';
      refreshComments();
    }
  });
}
