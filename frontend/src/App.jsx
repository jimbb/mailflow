import { useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useStore } from './store/index.js';
import { api } from './utils/api.js';
import { startBootPrefetch, takeBootPrefetch, discardBootPrefetch } from './utils/bootPrefetch.js';
import {
  clearLocalCache,
  listCacheKeyForState,
  loadBootSnapshot,
  readCachedBootUser,
  saveCachedBootUser,
} from './utils/localCache.js';
import { readViewSnapshot } from './utils/viewSession.js';
import { bodyCache } from './utils/bodyCache.js';
import { applyTheme, getInitialTheme } from './themes.js';
import { applyFontSet, effectiveFontSet } from './fonts.js'; // still used for the instant localStorage apply on mount
import { applyLayout } from './layouts.js';
import LoginPage from './components/LoginPage.jsx';
import MailApp from './components/MailApp.jsx';
import LockScreen from './components/LockScreen.jsx';

const REVERIFY_RETRY_MS = [3000, 8000, 15000, 30000];

function readInitialBootUser() {
  try {
    const params = new URLSearchParams(window.location.search);
    if ((params.get('oauth_success') || params.get('oauth_error')) && window.opener) return null;
    return readCachedBootUser();
  } catch {
    return null;
  }
}

export default function App() {
  // When a valid unlocked boot user is cached locally, seed the store before subscribing so
  // MailApp renders on frame 1 from IndexedDB while /api/auth/me validates in parallel.
  const bootUserRef = useRef(undefined);
  if (bootUserRef.current === undefined) {
    const candidate = !useStore.getState().user && !useStore.getState().isLocked
      ? readInitialBootUser()
      : null;
    bootUserRef.current = candidate;
    if (candidate) {
      startBootPrefetch();
      useStore.setState({ user: candidate });
    }
  }

  const { user, setUser, loadPreferences, isLocked, setLocked, lockScreen } = useStore();
  const [checking, setChecking] = useState(() => !bootUserRef.current);

  // Register service worker on first mount — independent of auth state.
  // Handles Web Push and app-shell caching for fast PWA launches.
  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch((err) =>
        console.warn('Service worker registration failed:', err)
      );
    }
  }, []);

  useEffect(() => {
    const onExpired = () => { clearLocalCache(); setUser(null); setLocked(false); };
    const onLocked = () => { clearLocalCache(); setLocked(true); };
    window.addEventListener('mailflow:session_expired', onExpired);
    window.addEventListener('mailflow:locked', onLocked);
    return () => {
      window.removeEventListener('mailflow:session_expired', onExpired);
      window.removeEventListener('mailflow:locked', onLocked);
    };
  }, [setUser, setLocked]);

  useEffect(() => {
    // Apply localStorage immediately so there's no flash while we check auth
    const bootTheme = localStorage.getItem('mailflow_theme') || getInitialTheme();
    applyTheme(bootTheme);
    applyFontSet(effectiveFontSet(bootTheme, localStorage.getItem('mailflow_font') || 'default'));
    const savedListWidth = Number(localStorage.getItem('mailflow_list_width')) || undefined;
    applyLayout(localStorage.getItem('mailflow_layout') || 'comfortable', savedListWidth);

    // Handle OAuth popup callback
    const params = new URLSearchParams(window.location.search);
    const oauthSuccess = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    if ((oauthSuccess || oauthError) && window.opener) {
      const opener = window.opener;
      // The details (how the first connection went, or which address was signed in instead)
      // are kept in the session rather than the URL; fetch them once and hand them over.
      const details = params.get('oauth_result') ? api.oauthResult().catch(() => null) : Promise.resolve(null);
      details.then((result) => {
        if (oauthSuccess) {
          opener.postMessage({
            type: 'oauth_success', provider: oauthSuccess,
            accountId: result?.accountId, email: result?.email,
            connection: result?.connection, code: result?.code, detail: result?.error,
          }, window.location.origin);
        } else {
          opener.postMessage({
            type: 'oauth_error', error: oauthError, signedInAs: result?.signedInAs, expected: result?.expected,
          }, window.location.origin);
        }
        window.close();
      });
      return;
    }

    let cancelled = false;
    let retryTimer = null;
    let retryAttempt = 0;

    // Hydrate cached accounts, folders, unread counts, active list, and recent bodies from
    // IndexedDB in parallel with auth verification so cold PWA launches paint real content
    // without waiting on network / server round trips.
    const cachedUser = bootUserRef.current;
    if (cachedUser && localStorage.getItem('mailflow_locked') !== '1') {
      const st = useStore.getState();
      const viewSnap = readViewSnapshot(cachedUser.id, {
        selectedAccountId: st.selectedAccountId,
        selectedFolder: st.selectedFolder,
      });
      loadBootSnapshot(cachedUser.id, {
        listKey: listCacheKeyForState(st),
        preferredBodyIds: viewSnap?.selectedMessageId ? [viewSnap.selectedMessageId] : [],
      }).then((snapshot) => {
        if (cancelled || !snapshot) return;
        const cur = useStore.getState();
        if (cur.isLocked || cur.user?.id !== cachedUser.id) return;
        cur.hydrateFromCache(cachedUser.id, snapshot);
        if (snapshot.warmBodies?.length) bodyCache.warm(snapshot.warmBodies, cachedUser.id);
      }).catch(() => {});
    }

    // The preferences and accounts are asked for now too, not one after another (bootPrefetch.js).
    // Not while this browser is locked: nothing behind the lock is fetched before the unlock.
    if (localStorage.getItem('mailflow_locked') !== '1') startBootPrefetch();

    const applyAuthenticated = async (data, { fromRetry = false } = {}) => {
      if (cancelled) return;
      // Skip loading prefs while locked: the API is 423'd until unlock (#235).
      if (data.user?.locked) {
        clearLocalCache();
        discardBootPrefetch();
        setUser(data.user);
        setLocked(true);
        return;
      }
      // Locked in this browser but not on the server: the lock request never got there
      // (the network was still down when auto-lock fired, or the backend was restarting).
      // Send it again rather than let a reload lift the lock without the PIN.
      if (localStorage.getItem('mailflow_locked') === '1') {
        clearLocalCache();
        discardBootPrefetch();
        setUser(data.user);
        lockScreen();
        return;
      }
      saveCachedBootUser(data.user);
      setUser(data.user);
      // Load server preferences after confirming auth — overwrites localStorage so
      // settings survive cache clears and stay consistent across devices.
      await loadPreferences(takeBootPrefetch('preferences'));
      if (!cancelled && fromRetry) {
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        window.dispatchEvent(new CustomEvent('mailflow:counts_refresh'));
      }
    };

    const scheduleReverify = () => {
      if (cancelled || retryTimer) return;
      const delay = REVERIFY_RETRY_MS[Math.min(retryAttempt++, REVERIFY_RETRY_MS.length - 1)];
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (cancelled || useStore.getState().isLocked || !useStore.getState().user) return;
        api.me()
          .then((data) => applyAuthenticated(data, { fromRetry: true }))
          .catch((err) => {
            if (cancelled) return;
            if (err?.status === 401) {
              clearLocalCache();
              setUser(null);
              setLocked(false);
            } else {
              scheduleReverify();
            }
          });
      }, delay);
    };

    const onOnline = () => {
      if (!retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = null;
      retryAttempt = 0;
      if (cancelled || useStore.getState().isLocked || !useStore.getState().user) return;
      api.me()
        .then((data) => applyAuthenticated(data, { fromRetry: true }))
        .catch((err) => {
          if (cancelled) return;
          if (err?.status === 401) {
            clearLocalCache();
            setUser(null);
            setLocked(false);
          } else {
            scheduleReverify();
          }
        });
    };
    window.addEventListener('online', onOnline);

    api.me()
      .then((data) => applyAuthenticated(data))
      .catch((err) => {
        if (cancelled) return;
        discardBootPrefetch();
        const urlParams = new URLSearchParams(window.location.search);
        const m = urlParams.get('m');
        if (m) sessionStorage.setItem('mailflow_deep_link_id', m);
        const resetToken = urlParams.get('reset_token');
        if (resetToken) sessionStorage.setItem('mailflow_reset_token', resetToken);

        // If we booted optimistically from a cached unlocked session and /me only failed due
        // to a transient network/gateway outage (e.g. phone waking before VPN reconnects), keep
        // the cached mailbox readable and re-verify in the background. A 401 always signs out.
        if (cachedUser && err?.status !== 401 && localStorage.getItem('mailflow_locked') !== '1' && !useStore.getState().isLocked) {
          scheduleReverify();
          return;
        }
        if (err?.status === 401) clearLocalCache();
        setUser(null);
        // Clear any stale client lock so a locked session that has since expired
        // doesn't strand the user back on the lock screen after they re-login (#235).
        // Only a 401 means that: a 5xx or a network error says nothing about the lock,
        // and clearing it then would let the next load in without the PIN.
        if (err?.status === 401) setLocked(false);
      })
      .finally(() => { if (!cancelled) setChecking(false); });

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
    };
  }, [loadPreferences, setUser, setLocked, lockScreen]);

  if (checking) {
    return (
      <div style={{
        height: 'var(--app-height, 100svh)', display: 'flex', alignItems: 'center',
        justifyContent: 'center', background: 'var(--bg-primary)'
      }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
          <div style={{
            width: 40, height: 40, borderRadius: '50%',
            border: '2px solid var(--border)',
            borderTopColor: 'var(--accent)',
            animation: 'spin 0.8s linear infinite'
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      </div>
    );
  }

  return (
    <Routes>
      <Route path="/login" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
      <Route path="/register" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
      <Route path="/*" element={user ? (isLocked ? <LockScreen /> : <MailApp />) : <Navigate to="/login" replace />} />
    </Routes>
  );
}
