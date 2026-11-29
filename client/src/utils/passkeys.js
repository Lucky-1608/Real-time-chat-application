import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

export async function registerPasskey({ apiFetch, stepUpToken, nickname = 'Passkey' }) {
  const { options } = await apiFetch('/api/v1/auth/passkeys/register/options', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const response = await startRegistration({ optionsJSON: options });
  return apiFetch('/api/v1/auth/passkeys/register/verify', {
    method: 'POST',
    headers: stepUpToken ? { 'X-Step-Up-Token': stepUpToken } : {},
    body: JSON.stringify({ response, nickname }),
  });
}

export async function loginWithPasskey({ apiFetch }) {
  const { options } = await apiFetch('/api/v1/auth/passkeys/login/options', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const response = await startAuthentication({ optionsJSON: options });
  return apiFetch('/api/v1/auth/passkeys/login/verify', {
    method: 'POST',
    body: JSON.stringify({ response }),
  });
}
