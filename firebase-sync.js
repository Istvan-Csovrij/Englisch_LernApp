// ============================================================
// Firebase Cloud Sync Module (v44 - Firebase Hosting Auto-Init)
// Automatische Synchronisation von Lernstand & Chat-Verläufen
// über Firebase Authentication (Google) & Cloud Firestore
// ============================================================
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut as firebaseSignOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

const HOSTING_URL = 'https://englisch-lernapp-sync.web.app';

const VALID_SCENARIOS = new Set([
  'beginner', 'free', 'standup', 'interview', 'support',
  'architecture', 'smalltalk', 'travel', 'economics', 'quiz'
]);
const MAX_MESSAGES_PER_DIALOG = 120;

function getOrCreateDeviceId() {
  try {
    let id = localStorage.getItem('fiae_device_id');
    if (id && id.length <= 90) return id;
    id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('fiae_device_id', id);
    return id;
  } catch (e) {
    return 'dev_' + Math.random().toString(36).slice(2, 10);
  }
}

function sanitizeForFirestore(value, depth = 0) {
  if (depth > 8 || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return null;
  }
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Set) {
    return Array.from(value).map((item) => sanitizeForFirestore(item, depth + 1));
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sanitizeForFirestore(item, depth + 1)));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[key] = sanitizeForFirestore(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function sanitizeMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const clean = {
    type: msg.type === 'user' ? 'user' : 'partner',
    sender: msg.sender ? String(msg.sender).slice(0, 100) : '',
    text: msg.text ? String(msg.text) : '',
    textEn: msg.textEn ? String(msg.textEn) : '',
    textDe: msg.textDe ? String(msg.textDe) : ''
  };
  if (msg.id) clean.id = String(msg.id).slice(0, 120);
  if (msg.practiceSentence) clean.practiceSentence = String(msg.practiceSentence);
  if (Array.isArray(msg.suggestions)) {
    clean.suggestions = msg.suggestions.filter((s) => typeof s === 'string').slice(0, 6);
  }
  if (msg.analysis && typeof msg.analysis === 'object') {
    clean.analysis = sanitizeForFirestore(msg.analysis);
  } else if (msg.analysis === null) {
    clean.analysis = null;
  }
  return clean;
}

function sanitizeEngineState(rawState) {
  const s = (rawState && typeof rawState === 'object') ? rawState : {};
  let usedKeys = [];
  if (s.usedResponseKeys instanceof Set) {
    usedKeys = Array.from(s.usedResponseKeys).map(String);
  } else if (Array.isArray(s.usedResponseKeys)) {
    usedKeys = s.usedResponseKeys.map(String);
  }
  return {
    turnCount: Math.max(0, Math.floor(Number(s.turnCount) || 0)),
    lastPartnerReplyId: s.lastPartnerReplyId ? String(s.lastPartnerReplyId) : null,
    lastPartnerEn: s.lastPartnerEn ? String(s.lastPartnerEn) : '',
    lastPartnerQuestionType: s.lastPartnerQuestionType ? String(s.lastPartnerQuestionType) : null,
    topicSuggestionIndex: Math.max(0, Math.floor(Number(s.topicSuggestionIndex) || 0)),
    usedResponseKeys: Array.from(new Set(usedKeys)).slice(-200)
  };
}

function formatAuthErrorDe(err) {
  const code = (err && err.code) ? String(err.code) : '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Anmeldefenster wurde geschlossen.';
  }
  if (code === 'auth/unauthorized-domain') {
    return `Diese Domain (${window.location.hostname || 'aktuell'}) muss in den Firebase Authentication Einstellungen ("Authorized domains") freigeschaltet werden.`;
  }
  if (code === 'auth/network-request-failed') {
    return 'Keine Internetverbindung für Google-Anmeldung.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Google-Anmeldung ist im Firebase-Projekt noch nicht aktiviert.';
  }
  return (err && err.message) ? err.message : 'Unbekannter Anmeldefehler.';
}

const deviceId = getOrCreateDeviceId();
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

let app = null;
let auth = null;
let db = null;
let hostingConfigAvailable = false;

let currentUser = null;
let syncStatus = (typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'signed_out';
let lastSyncedAt = null;
let lastError = null;
let initialized = false;

let unsubProfile = null;
let unsubDialogs = null;
let profileWriteTimer = null;
let pendingProfilePayload = null;
const dialogWriteTimers = new Map();
const pendingDialogPayloads = new Map();

let remoteHandler = null;
let pendingInitialBatch = null;

function emitStatus() {
  const snapshot = getStatus();
  try {
    window.dispatchEvent(new CustomEvent('cloudsync:status', { detail: snapshot }));
  } catch (e) {}
  return snapshot;
}

function setStatus(nextStatus, errMsg = null) {
  syncStatus = nextStatus;
  if (errMsg !== undefined) {
    lastError = errMsg;
  }
  if (nextStatus === 'synced') {
    lastSyncedAt = Date.now();
    lastError = null;
  }
  emitStatus();
}

function cleanupListeners() {
  if (unsubProfile) {
    try { unsubProfile(); } catch (e) {}
    unsubProfile = null;
  }
  if (unsubDialogs) {
    try { unsubDialogs(); } catch (e) {}
    unsubDialogs = null;
  }
  if (profileWriteTimer) {
    clearTimeout(profileWriteTimer);
    profileWriteTimer = null;
  }
  pendingProfilePayload = null;
  dialogWriteTimers.forEach((timer) => clearTimeout(timer));
  dialogWriteTimers.clear();
  pendingDialogPayloads.clear();
}

function buildProfileDoc(payload) {
  if (!currentUser) return null;
  const p = payload || {};
  const clean = {
    ownerUid: currentUser.uid,
    updatedAt: Math.max(0, Math.floor(Number(p.updatedAt) || Date.now())),
    updatedByDevice: deviceId
  };
  if (p.userName !== undefined) clean.userName = String(p.userName || '').trim().slice(0, 80);
  if (p.userXP !== undefined) clean.userXP = Math.min(10000000, Math.max(0, Math.floor(Number(p.userXP) || 0)));
  if (Array.isArray(p.masteredCards)) {
    clean.masteredCards = Array.from(new Set(p.masteredCards.map(String))).slice(0, 2000);
  }
  if (p.currentScenarioId && VALID_SCENARIOS.has(p.currentScenarioId)) {
    clean.currentScenarioId = p.currentScenarioId;
  }
  if (p.selectedAvatar !== undefined) clean.selectedAvatar = String(p.selectedAvatar || '').slice(0, 40);
  if (p.voiceProfile !== undefined) clean.voiceProfile = String(p.voiceProfile || '').slice(0, 40);
  if (p.dialogMode === 'voice' || p.dialogMode === 'text') clean.dialogMode = p.dialogMode;
  if (p.dialogMicLang === 'en-US' || p.dialogMicLang === 'de-DE') clean.dialogMicLang = p.dialogMicLang;
  if (p.economicsGrade === '11' || p.economicsGrade === '12' || p.economicsGrade === '13') {
    clean.economicsGrade = p.economicsGrade;
  }
  return clean;
}

function buildDialogDoc(scenarioId, payload) {
  if (!currentUser || !VALID_SCENARIOS.has(scenarioId)) return null;
  const p = payload || {};
  const rawMsgs = Array.isArray(p.messages) ? p.messages : [];
  const trimmedMsgs = rawMsgs.slice(-MAX_MESSAGES_PER_DIALOG).map(sanitizeMessage).filter(Boolean);
  return {
    ownerUid: currentUser.uid,
    scenarioId,
    messages: trimmedMsgs,
    engineState: sanitizeEngineState(p.engineState),
    updatedAt: Math.max(0, Math.floor(Number(p.updatedAt) || Date.now())),
    updatedByDevice: deviceId
  };
}

async function flushProfileWrite() {
  if (profileWriteTimer) {
    clearTimeout(profileWriteTimer);
    profileWriteTimer = null;
  }
  const payload = pendingProfilePayload;
  pendingProfilePayload = null;
  if (!payload || !currentUser || !db) return false;

  const docData = buildProfileDoc(payload);
  if (!docData) return false;

  setStatus('syncing');
  try {
    await setDoc(doc(db, 'users', currentUser.uid), docData, { merge: true });
    setStatus('synced');
    return true;
  } catch (err) {
    console.warn('[CloudSync] Profile write failed:', err);
    setStatus(navigator.onLine === false ? 'offline' : 'error', err.message || 'Profil-Sync fehlgeschlagen');
    return false;
  }
}

async function flushDialogWrite(scenarioId) {
  const existingTimer = dialogWriteTimers.get(scenarioId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    dialogWriteTimers.delete(scenarioId);
  }
  const payload = pendingDialogPayloads.get(scenarioId);
  pendingDialogPayloads.delete(scenarioId);
  if (!payload || !currentUser || !db || !VALID_SCENARIOS.has(scenarioId)) return false;

  const docData = buildDialogDoc(scenarioId, payload);
  if (!docData) return false;

  setStatus('syncing');
  try {
    await setDoc(doc(db, 'users', currentUser.uid, 'dialogs', scenarioId), docData);
    setStatus('synced');
    return true;
  } catch (err) {
    console.warn(`[CloudSync] Dialog write failed (${scenarioId}):`, err);
    setStatus(navigator.onLine === false ? 'offline' : 'error', err.message || 'Chat-Sync fehlgeschlagen');
    return false;
  }
}

function flushAllPendingWrites() {
  if (!currentUser) return Promise.resolve();
  const tasks = [];
  if (pendingProfilePayload) tasks.push(flushProfileWrite());
  Array.from(pendingDialogPayloads.keys()).forEach((sid) => {
    tasks.push(flushDialogWrite(sid));
  });
  return Promise.all(tasks);
}

function deliverRemotePayload(batch, meta) {
  if (typeof remoteHandler === 'function') {
    try {
      remoteHandler(batch, meta);
    } catch (err) {
      console.warn('[CloudSync] remoteHandler error:', err);
    }
  } else if (meta && meta.isInitial) {
    pendingInitialBatch = batch;
  }
}

async function startRealtimeSyncForUser(user) {
  cleanupListeners();
  setStatus('syncing');

  try {
    const profileRef = doc(db, 'users', user.uid);
    const dialogsColRef = collection(db, 'users', user.uid, 'dialogs');

    const [profileSnap, dialogsSnap] = await Promise.all([
      getDoc(profileRef),
      getDocs(dialogsColRef)
    ]);

    const profileData = profileSnap.exists() ? profileSnap.data() : null;
    const dialogsMap = {};
    dialogsSnap.forEach((d) => {
      if (VALID_SCENARIOS.has(d.id)) {
        dialogsMap[d.id] = d.data();
      }
    });

    deliverRemotePayload({ profile: profileData, dialogs: dialogsMap }, { isInitial: true });

    let skipFirstProfileSnap = true;
    unsubProfile = onSnapshot(profileRef, (snap) => {
      if (skipFirstProfileSnap) {
        skipFirstProfileSnap = false;
        return;
      }
      if (!snap.exists() || snap.metadata.hasPendingWrites) return;
      const data = snap.data();
      if (!data || data.updatedByDevice === deviceId) return;
      deliverRemotePayload({ profile: data, dialogs: null }, { isInitial: false });
      setStatus('synced');
    }, (err) => {
      console.warn('[CloudSync] Profile snapshot error:', err);
    });

    let skipFirstDialogsSnap = true;
    unsubDialogs = onSnapshot(dialogsColRef, (querySnap) => {
      if (skipFirstDialogsSnap) {
        skipFirstDialogsSnap = false;
        return;
      }
      const changedDialogs = {};
      let hasChange = false;
      querySnap.docChanges().forEach((change) => {
        if (change.type === 'added' || change.type === 'modified') {
          const d = change.doc;
          if (!VALID_SCENARIOS.has(d.id) || d.metadata.hasPendingWrites) return;
          const data = d.data();
          if (!data || data.updatedByDevice === deviceId) return;
          changedDialogs[d.id] = data;
          hasChange = true;
        }
      });
      if (hasChange) {
        deliverRemotePayload({ profile: null, dialogs: changedDialogs }, { isInitial: false });
        setStatus('synced');
      }
    }, (err) => {
      console.warn('[CloudSync] Dialogs snapshot error:', err);
    });

    setStatus('synced');
  } catch (err) {
    console.warn('[CloudSync] Initial sync error:', err);
    setStatus(navigator.onLine === false ? 'offline' : 'error', err.message || 'Synchronisation fehlgeschlagen');
  }
}

function getStatus() {
  return {
    ready: initialized,
    hostingAvailable: hostingConfigAvailable,
    hostingUrl: HOSTING_URL,
    signedIn: Boolean(currentUser),
    user: currentUser ? {
      uid: currentUser.uid,
      email: currentUser.email || '',
      displayName: currentUser.displayName || '',
      photoURL: currentUser.photoURL || ''
    } : null,
    status: syncStatus,
    lastSyncedAt,
    lastError,
    deviceId
  };
}

const CloudSync = {
  isReady: () => initialized,
  isSignedIn: () => Boolean(currentUser),
  getStatus,
  getDeviceId: () => deviceId,

  registerHandler(fn) {
    remoteHandler = (typeof fn === 'function') ? fn : null;
    if (remoteHandler && pendingInitialBatch) {
      const batch = pendingInitialBatch;
      pendingInitialBatch = null;
      remoteHandler(batch, { isInitial: true });
    }
  },

  async signInWithGoogle() {
    await initPromise;
    if (!hostingConfigAvailable || !auth) {
      const msg = lastError || `Für den Google Cloud-Sync öffne die App bitte über Firebase Hosting: ${HOSTING_URL}`;
      return { ok: false, hostingRequired: true, hostingUrl: HOSTING_URL, error: msg };
    }
    lastError = null;
    setStatus('syncing');
    try {
      const result = await signInWithPopup(auth, googleProvider);
      return { ok: true, user: result.user };
    } catch (err) {
      const code = (err && err.code) ? String(err.code) : '';
      if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
        try {
          await signInWithRedirect(auth, googleProvider);
          return { ok: true, redirected: true };
        } catch (redirectErr) {
          const msg = formatAuthErrorDe(redirectErr);
          setStatus('error', msg);
          return { ok: false, error: msg, code: redirectErr.code || '' };
        }
      }
      const msg = formatAuthErrorDe(err);
      setStatus(currentUser ? 'error' : 'signed_out', msg);
      return { ok: false, error: msg, code };
    }
  },

  async signOut() {
    await flushAllPendingWrites();
    cleanupListeners();
    if (!auth) {
      currentUser = null;
      setStatus(hostingConfigAvailable ? 'signed_out' : 'hosting_required', lastError);
      return { ok: true };
    }
    try {
      await firebaseSignOut(auth);
      currentUser = null;
      lastError = null;
      setStatus('signed_out');
      return { ok: true };
    } catch (err) {
      const msg = formatAuthErrorDe(err);
      setStatus('error', msg);
      return { ok: false, error: msg };
    }
  },

  saveProfile(payload, immediate = false) {
    if (!currentUser || !db) return Promise.resolve(false);
    pendingProfilePayload = { ...(pendingProfilePayload || {}), ...(payload || {}) };
    if (immediate) {
      return flushProfileWrite();
    }
    if (profileWriteTimer) clearTimeout(profileWriteTimer);
    profileWriteTimer = setTimeout(() => {
      flushProfileWrite();
    }, 450);
    return Promise.resolve(true);
  },

  saveDialog(scenarioId, payload, immediate = false) {
    if (!currentUser || !db || !VALID_SCENARIOS.has(scenarioId)) return Promise.resolve(false);
    pendingDialogPayloads.set(scenarioId, payload);
    if (immediate) {
      return flushDialogWrite(scenarioId);
    }
    const existing = dialogWriteTimers.get(scenarioId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      flushDialogWrite(scenarioId);
    }, 250);
    dialogWriteTimers.set(scenarioId, t);
    return Promise.resolve(true);
  },

  async syncNow(localSnapshot) {
    await initPromise;
    if (!hostingConfigAvailable || !db) {
      return { ok: false, hostingRequired: true, hostingUrl: HOSTING_URL, error: lastError || 'Cloud-Sync nur über Firebase Hosting verfügbar.' };
    }
    if (!currentUser) {
      return { ok: false, error: 'Nicht angemeldet.' };
    }
    setStatus('syncing');
    try {
      if (localSnapshot) {
        if (localSnapshot.profile) {
          pendingProfilePayload = localSnapshot.profile;
        }
        if (localSnapshot.dialogs && typeof localSnapshot.dialogs === 'object') {
          Object.keys(localSnapshot.dialogs).forEach((sid) => {
            if (VALID_SCENARIOS.has(sid)) {
              pendingDialogPayloads.set(sid, localSnapshot.dialogs[sid]);
            }
          });
        }
      }
      await flushAllPendingWrites();
      const [profileSnap, dialogsSnap] = await Promise.all([
        getDoc(doc(db, 'users', currentUser.uid)),
        getDocs(collection(db, 'users', currentUser.uid, 'dialogs'))
      ]);
      const dialogsMap = {};
      dialogsSnap.forEach((d) => {
        if (VALID_SCENARIOS.has(d.id)) dialogsMap[d.id] = d.data();
      });
      deliverRemotePayload({
        profile: profileSnap.exists() ? profileSnap.data() : null,
        dialogs: dialogsMap
      }, { isInitial: false });
      setStatus('synced');
      return { ok: true };
    } catch (err) {
      const msg = (err && err.message) ? err.message : 'Synchronisation fehlgeschlagen.';
      setStatus(navigator.onLine === false ? 'offline' : 'error', msg);
      return { ok: false, error: msg };
    }
  }
};

window.CloudSync = CloudSync;

async function initFirebaseRuntime() {
  try {
    const resp = await fetch('/__/firebase/init.json', { cache: 'no-store' });
    if (!resp || !resp.ok) {
      throw new Error('Firebase Hosting config not found');
    }
    const config = await resp.json();
    if (!config || !config.apiKey || !config.projectId) {
      throw new Error('Incomplete Firebase Hosting config');
    }

    app = initializeApp(config);
    auth = getAuth(app);
    db = getFirestore(app);
    hostingConfigAvailable = true;

    getRedirectResult(auth).catch((err) => {
      if (err) {
        console.warn('[CloudSync] Redirect login warning:', err);
        lastError = formatAuthErrorDe(err);
        emitStatus();
      }
    });

    onAuthStateChanged(auth, async (user) => {
      initialized = true;
      currentUser = user || null;
      if (currentUser) {
        await startRealtimeSyncForUser(currentUser);
      } else {
        cleanupListeners();
        setStatus(navigator.onLine === false ? 'offline' : 'signed_out');
      }
    });
  } catch (err) {
    hostingConfigAvailable = false;
    initialized = true;
    const msg = `Für den Google Cloud-Sync öffne die App bitte über Firebase Hosting: ${HOSTING_URL}`;
    setStatus('hosting_required', msg);
  }
}

const initPromise = initFirebaseRuntime();

window.addEventListener('online', () => {
  if (currentUser && db && auth) {
    setStatus('syncing');
    startRealtimeSyncForUser(currentUser);
  } else if (hostingConfigAvailable) {
    setStatus('signed_out');
  } else {
    emitStatus();
  }
});

window.addEventListener('offline', () => {
  setStatus('offline');
});

window.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushAllPendingWrites();
  }
});

window.addEventListener('pagehide', () => {
  flushAllPendingWrites();
});

try {
  window.dispatchEvent(new CustomEvent('cloudsync:ready', { detail: CloudSync }));
} catch (e) {}
emitStatus();
