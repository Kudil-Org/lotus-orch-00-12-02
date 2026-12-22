// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
export interface Config {
  endpointUrl: string;
  cognitoDomain?: string;
  cognitoAppClientId: string;
  operatorGroup?: string;
  litellmEndpoint: string;
  litellmAuthMode?: "cognito";
  litellmModel?: string;
  demo?: { customer: string; operator: string; offline: boolean };
  testMode?: boolean;
}
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
const nonce = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const redirect = () => location.origin + '/';
function issuer(config: Config) {
  if (!config.cognitoDomain || !/^[a-zA-Z0-9.-]+$/.test(config.cognitoDomain))
    throw Error('The Cognito domain is unavailable.');
  return 'https://' + config.cognitoDomain;
}
export async function signIn(config: Config) {
  const verifier = nonce(),
    state = nonce();
  const challenge = encode(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  sessionStorage.setItem('orch_login', JSON.stringify({ verifier, state }));
  const params = new URLSearchParams({
    client_id: config.cognitoAppClientId,
    redirect_uri: redirect(),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  location.assign(issuer(config) + '/oauth2/authorize?' + params);
}
export async function session(config: Config) {
  const q = new URLSearchParams(location.search);
  if (q.has('error')) {
    history.replaceState(null, '', '/');
    throw Error('Sign-in was cancelled. Please try again.');
  }
  const code = q.get('code');
  if (!code) return sessionStorage.getItem('orch_token') ?? '';
  history.replaceState(null, '', '/');
  const attempt = JSON.parse(sessionStorage.getItem('orch_login') ?? 'null');
  sessionStorage.removeItem('orch_login');
  if (!attempt?.state || attempt.state !== q.get('state'))
    throw Error('Sign-in expired. Please start again.');
  const r = await fetch(issuer(config) + '/oauth2/token', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: config.cognitoAppClientId,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirect(),
      code_verifier: attempt.verifier,
    }),
  });
  if (!r.ok) throw Error('Cognito could not finish sign-in. Please try again.');
  const { id_token } = await r.json();
  if (!id_token) throw Error('Cognito did not return an identity.');
  sessionStorage.setItem('orch_token', id_token);
  return id_token as string;
}
export function signOut(config: Config) {
  sessionStorage.removeItem('orch_token');
  if (config.cognitoDomain)
    location.assign(
      issuer(config) +
        '/logout?' +
        new URLSearchParams({ client_id: config.cognitoAppClientId, logout_uri: redirect() }),
    );
}
let initialization: Promise<{ config: Config; token: string }> | undefined;
export function initialize() {
  return (initialization ??= (async () => {
    const r = await fetch('/orch-config.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw Error('Cannot load office settings.');
    const config: Config = await r.json();
    if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      delete config.demo;
      delete config.testMode;
      if (new URL(config.endpointUrl).origin !== location.origin)
        throw Error('The office address is invalid.');
    }
    return { config, token: await session(config) };
  })());
}
