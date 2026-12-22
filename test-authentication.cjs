const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto, createHash } = require('node:crypto');
const manifest = require('./manifest.json');
const source = fs.readFileSync(__dirname + '/' + manifest.background.service_worker, 'utf8');
const popupUrl = 'chrome-extension://test/popup.html';
const redirect = 'https://test.chromiumapp.org/lattice';
const local = {};
const session = {};
let listener, completeLogin, challenge;
let authMode = 'valid', refreshMode = 200, connectCount = 0, tokenCount = 0;
const storage = data => ({
  get: async key => ({ [key]: data[key] }),
  set: async values => Object.assign(data, values),
  remove: async key => { delete data[key]; },
});
const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
const chrome = {
  storage: { local: storage(local), session: storage(session) },
  runtime: { id: 'test', getURL: () => popupUrl, onMessage: { addListener: callback => { listener = callback; } } },
  identity: {
    getRedirectURL: () => redirect,
    launchWebAuthFlow: async ({ url, interactive }) => {
      assert.equal(interactive, true);
      connectCount++;
      const params = new URL(url).searchParams;
      assert.equal(params.get('redirect_uri'), redirect);
      await new Promise(resolve => { completeLogin = resolve; });
      if (authMode === 'cancel') throw new Error('Sign-in cancelled');
      challenge = params.get('code_challenge');
      const state = authMode === 'invalid' ? 'wrong-state' : params.get('state');
      return redirect + '?code=fixture-code&state=' + state;
    },
  },
};
const fetch = async (url, options) => {
  assert.equal(options.credentials, 'omit');
  const body = JSON.parse(options.body);
  if (url.endsWith('/token')) {
    assert.equal(createHash('sha256').update(body.codeVerifier).digest('base64url'), challenge);
    assert.equal(body.code, 'fixture-code');
  } else if (refreshMode !== 200) {
    return reply(refreshMode, { message: 'Fixture refresh failure' });
  }
  tokenCount++;
  return reply(200, { accessToken: 'access-' + tokenCount, refreshToken: 'refresh-' + tokenCount, expiresIn: 900 });
};
function loadWorker() {
  vm.runInNewContext(source, { chrome, crypto: webcrypto, fetch, URL, URLSearchParams, TextEncoder, btoa, Date, Uint8Array, console });
}
function send(type, rejectedToken) {
  return new Promise(resolve => {
    assert.equal(listener({ type, rejectedToken }, { id: 'test', url: popupUrl }, resolve), true);
  });
}
async function waitForLogin() {
  while (!completeLogin) await new Promise(resolve => setImmediate(resolve));
  const finish = completeLogin;
  completeLogin = undefined;
  finish();
}
async function main() {
  loadWorker();
  assert.equal((await send('session')).accessToken, null);
  // A reopened popup waits on the existing background flow.
  const disconnectedPopup = send('connect');
  const reopenedPopup = send('session');
  const duplicateConnect = send('connect');
  await waitForLogin();
  assert.equal((await reopenedPopup).accessToken, 'access-1');
  await Promise.all([disconnectedPopup, duplicateConnect]);
  assert.equal(connectCount, 1);
  assert.equal(local.latticeRefreshToken, 'refresh-1');
  loadWorker();
  assert.equal((await send('session')).accessToken, 'access-1');
  assert.equal(tokenCount, 1);
  const rotations = await Promise.all([send('refresh', 'access-1'), send('refresh', 'access-1')]);
  assert.equal(rotations[0].accessToken, 'access-2');
  assert.equal(rotations[1].accessToken, 'access-2');
  assert.equal(tokenCount, 2);
  refreshMode = 503;
  assert.match((await send('refresh', 'access-2')).error, /Fixture refresh failure/);
  assert.equal(local.latticeRefreshToken, 'refresh-2');
  refreshMode = 401;
  assert.equal((await send('refresh', 'access-2')).accessToken, null);
  assert.equal(local.latticeRefreshToken, undefined);
  authMode = 'invalid';
  const invalid = send('connect');
  await waitForLogin();
  assert.match((await invalid).error, /Invalid Wenmi authorization callback/);
  assert.equal(tokenCount, 2);
  assert.match((await send('session')).error, /Invalid Wenmi authorization callback/);
  authMode = 'cancel';
  const cancelled = send('connect');
  await waitForLogin();
  assert.match((await cancelled).error, /cancelled/);
  authMode = 'valid';
  const retry = send('connect');
  await waitForLogin();
  assert.equal((await retry).accessToken, 'access-3');
  assert.equal((await send('session')).error, undefined);
  assert.equal(listener({ type: 'session' }, { id: 'different', url: popupUrl }, () => {
    throw new Error('Untrusted sender received tokens');
  }), undefined);
  console.log('PASS: PKCE, popup closure/reopen, worker restart, refresh single-flight, transient failure, expired session, invalid state, cancellation, retry, sender isolation');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
