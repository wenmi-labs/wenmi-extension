const APP_URL = 'https://wenmi.app';
const API_URL = 'https://api.wenmi.app';
const REFRESH_KEY = 'latticeRefreshToken'; // Preserve sessions from earlier releases.
const SESSION_KEY = 'wenmiAccessSession';
const ERROR_KEY = 'wenmiConnectionError';

let connectionFlight;
let refreshFlight;

async function requestTokens(path, body) {
  const response = await fetch(API_URL + path, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'Could not reach Wenmi. Please try again.');
    error.status = response.status;
    throw error;
  }
  if (!data.accessToken || !data.refreshToken || !Number.isFinite(data.expiresIn)) {
    throw new Error('Wenmi returned an incomplete session. Please try again.');
  }
  return data;
}

async function storeTokens(result) {
  await chrome.storage.local.set({ [REFRESH_KEY]: result.refreshToken });
  await chrome.storage.session.set({
    [SESSION_KEY]: {
      accessToken: result.accessToken,
      expiresAt: Date.now() + result.expiresIn * 1000,
    },
  });
  await chrome.storage.session.remove(ERROR_KEY);
  return result.accessToken;
}

async function connectAccount() {
  const state = crypto.randomUUID();
  const verifier = [...crypto.getRandomValues(new Uint8Array(32))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const redirectUri = chrome.identity.getRedirectURL('lattice');
  const url = new URL(APP_URL + '/extension/connect');
  url.search = new URLSearchParams({
    redirect_uri: redirectUri, state, code_challenge: challenge,
  }).toString();
  const callback = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
  if (!callback) throw new Error('Sign-in was cancelled. Please try again.');
  const target = new URL(callback);
  const expected = new URL(redirectUri);
  if (target.origin !== expected.origin || target.pathname !== expected.pathname ||
      target.searchParams.get('state') !== state) {
    throw new Error('Invalid Wenmi authorization callback. Please try again.');
  }
  const code = target.searchParams.get('code');
  if (!code) throw new Error('Wenmi did not authorize the extension. Please try again.');
  return storeTokens(await requestTokens('/auth/extension/token', { code, codeVerifier: verifier }));
}

function connect() {
  if (!connectionFlight) {
    connectionFlight = (async () => {
      await chrome.storage.session.remove(ERROR_KEY);
      await refreshFlight?.catch(() => {});
      return connectAccount();
    })().catch(async error => {
      await chrome.storage.session.set({ [ERROR_KEY]: error.message });
      throw error;
    }).finally(() => { connectionFlight = undefined; });
  }
  return connectionFlight;
}

async function refreshSession(rejectedToken) {
  const { [SESSION_KEY]: session } = await chrome.storage.session.get(SESSION_KEY);
  if (session && session.expiresAt > Date.now() + 30_000 && session.accessToken !== rejectedToken) {
    return session.accessToken;
  }
  const { [REFRESH_KEY]: refreshToken } = await chrome.storage.local.get(REFRESH_KEY);
  if (!refreshToken) return null;
  try {
    return await storeTokens(await requestTokens('/auth/extension/refresh', { refreshToken }));
  } catch (error) {
    // A network failure or server outage must not discard a still-valid refresh token.
    if (error.status !== 401) throw error;
    await chrome.storage.local.remove(REFRESH_KEY);
    await chrome.storage.session.remove(SESSION_KEY);
    return null;
  }
}

function getSession(rejectedToken) {
  if (connectionFlight) return connectionFlight;
  if (!refreshFlight) {
    refreshFlight = refreshSession(rejectedToken).finally(() => { refreshFlight = undefined; });
  }
  // A concurrent read may have returned the token the API just rejected.
  // Wait for that read to finish, then perform one forced rotation.
  return refreshFlight.then(accessToken =>
    rejectedToken && accessToken === rejectedToken ? getSession(rejectedToken) : accessToken
  );
}

// The popup is disposable: it can disappear as soon as the login window opens.
// Keep the complete PKCE exchange and refresh-token rotation in this worker.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  if (!['connect', 'session', 'refresh'].includes(message.type)) return;
  (async () => {
    const accessToken = message.type === 'connect'
      ? await connect()
      : await getSession(message.type === 'refresh' ? message.rejectedToken : undefined);
    const { [ERROR_KEY]: error } = await chrome.storage.session.get(ERROR_KEY);
    return { accessToken, error: accessToken ? undefined : error };
  })().then(sendResponse, error => sendResponse({ error: error.message }));
  return true;
});
