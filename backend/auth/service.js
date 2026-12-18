import crypto from 'node:crypto';
import { getConfig } from '../config.js';
import {
  consumeOtpChallenge,
  createOtpChallenge,
  createSession,
  deleteSession,
  findSessionUser,
  getLatestOtpChallenge,
  incrementOtpAttempts,
  upsertUserByGmail,
  upsertUserByPhone,
} from '../db/repositories.js';

export const SESSION_COOKIE_NAME = 'volatile_session';

export function hashSecretValue(value) {
  const secret = getConfig().auth.secret;
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function normalizeEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    throw new Error('Enter a valid Gmail or email address.');
  }
  return clean;
}

export function normalizePhone(phone) {
  const raw = String(phone || '').trim().replace(/[\s\-().]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(raw)) return raw;
  if (/^[6-9]\d{9}$/.test(raw)) return `+91${raw}`;
  if (/^0[6-9]\d{9}$/.test(raw)) return `+91${raw.slice(1)}`;
  throw new Error('Enter a valid mobile number (e.g. +919876543210 or 10-digit Indian mobile).');
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

export function extractSessionToken(req) {
  const auth = req.headers?.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers?.cookie || '');
  return cookies[SESSION_COOKIE_NAME] || '';
}

export function makeSessionCookie(token, maxAgeSeconds = 60 * 60 * 24 * 30) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export async function issueSessionForUser(user) {
  const cfg = getConfig();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const ttlMs = (cfg.auth.sessionTtlDays || 30) * 24 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  await createSession({ userId: user.id, tokenHash, expiresAt });
  return { token: rawToken, expiresAt, user };
}

export async function authenticateRequest(req) {
  const token = extractSessionToken(req);
  if (!token) return null;
  return findSessionUser(hashToken(token));
}

export async function logoutRequest(req) {
  const token = extractSessionToken(req);
  if (token) {
    await deleteSession(hashToken(token));
  }
}

async function deliverOtp({ channel, target, code }) {
  const cfg = getConfig();

  if (channel === 'sms' && cfg.auth.twilioAccountSid && cfg.auth.twilioAuthToken && cfg.auth.twilioFromNumber) {
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.auth.twilioAccountSid)}/Messages.json`;
    const body = new URLSearchParams({
      To: target,
      From: cfg.auth.twilioFromNumber,
      Body: `Your Volatile verification code is ${code}. Valid for 10 minutes.`,
    });
    const authHeader = Buffer.from(`${cfg.auth.twilioAccountSid}:${cfg.auth.twilioAuthToken}`).toString('base64');
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`SMS delivery failed (${res.status}): ${text}`);
    }
    return { delivery: 'twilio-sms' };
  }

  if (channel === 'email' && cfg.auth.resendApiKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.auth.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: cfg.auth.otpFromEmail,
        to: [target],
        subject: 'Your Volatile Sign-In OTP Code',
        text: `Your Volatile 6-digit verification code is: ${code}\n\nThis code expires in 10 minutes.`,
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Email OTP delivery failed (${res.status}): ${text}`);
    }
    return { delivery: 'resend-email' };
  }

  if (process.env.NODE_ENV === 'production' && cfg.auth.otpDeliveryMode === 'strict') {
    throw new Error(
      channel === 'sms'
        ? 'SMS provider not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER in .env.'
        : 'Email provider not configured. Set RESEND_API_KEY in .env.'
    );
  }

  console.log(`[Volatile OTP Dev] ${channel.toUpperCase()} code for ${target}: ${code}`);
  return { delivery: 'local-dev', devOtp: code };
}

export async function requestOtp({ channel, target }) {
  const cleanChannel = String(channel || '').toLowerCase();
  if (!['email', 'sms'].includes(cleanChannel)) {
    throw new Error('OTP channel must be "email" or "sms".');
  }
  const normalizedTarget = cleanChannel === 'email' ? normalizeEmail(target) : normalizePhone(target);
  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = hashSecretValue(`${cleanChannel}:${normalizedTarget}:${code}`);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await createOtpChallenge({
    channel: cleanChannel,
    target: normalizedTarget,
    codeHash,
    expiresAt,
  });

  const deliveryInfo = await deliverOtp({ channel: cleanChannel, target: normalizedTarget, code });
  return {
    sent: true,
    channel: cleanChannel,
    target: normalizedTarget,
    expiresAt,
    ...deliveryInfo,
  };
}

export async function verifyOtp({ channel, target, code, fullName = '' }) {
  const cleanChannel = String(channel || '').toLowerCase();
  if (!['email', 'sms'].includes(cleanChannel)) {
    throw new Error('OTP channel must be "email" or "sms".');
  }
  const normalizedTarget = cleanChannel === 'email' ? normalizeEmail(target) : normalizePhone(target);
  const cleanCode = String(code || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    throw new Error('Enter the 6-digit OTP code.');
  }

  const challenge = await getLatestOtpChallenge({ channel: cleanChannel, target: normalizedTarget });
  if (!challenge) {
    throw new Error('No active OTP challenge found. Request a new OTP.');
  }
  if (new Date(challenge.expires_at).getTime() <= Date.now()) {
    await consumeOtpChallenge(challenge.id);
    throw new Error('OTP expired. Request a new code.');
  }
  if (Number(challenge.attempts) >= 5) {
    await consumeOtpChallenge(challenge.id);
    throw new Error('Too many failed attempts. Request a new OTP.');
  }

  const expectedHash = hashSecretValue(`${cleanChannel}:${normalizedTarget}:${cleanCode}`);
  const a = Buffer.from(challenge.code_hash, 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!valid) {
    await incrementOtpAttempts(challenge.id);
    throw new Error('Invalid OTP code.');
  }

  await consumeOtpChallenge(challenge.id);

  const user =
    cleanChannel === 'email'
      ? await upsertUserByGmail({ email: normalizedTarget, fullName })
      : await upsertUserByPhone({ phone: normalizedTarget, fullName });

  return issueSessionForUser(user);
}

export function buildGoogleOAuthUrl({ origin, state }) {
  const cfg = getConfig();
  if (!cfg.auth.googleClientId) {
    throw new Error('GOOGLE_CLIENT_ID is not configured in .env. Use Gmail + OTP sign-in or add Google OAuth keys.');
  }
  const redirectUri = cfg.auth.googleRedirectUri || `${origin}/api/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: cfg.auth.googleClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    access_type: 'offline',
    prompt: 'select_account',
    state: state || crypto.randomBytes(16).toString('hex'),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function loginWithGoogleTokenInfo(idToken) {
  const cfg = getConfig();
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) {
    throw new Error('Failed to verify Google ID token.');
  }
  const info = await res.json();
  if (cfg.auth.googleClientId && info.aud !== cfg.auth.googleClientId) {
    throw new Error('Google token audience mismatch.');
  }
  if (!info.email || info.email_verified !== 'true') {
    throw new Error('Google account email is not verified.');
  }
  const user = await upsertUserByGmail({
    email: info.email,
    fullName: info.name || '',
    googleSub: info.sub || null,
  });
  return issueSessionForUser(user);
}

export async function exchangeGoogleOAuthCode({ code, origin }) {
  const cfg = getConfig();
  if (!cfg.auth.googleClientId || !cfg.auth.googleClientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required for Google OAuth callback.');
  }
  const redirectUri = cfg.auth.googleRedirectUri || `${origin}/api/auth/google/callback`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.auth.googleClientId,
      client_secret: cfg.auth.googleClientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google token exchange failed: ${errText}`);
  }
  const tokens = await res.json();
  if (!tokens.id_token) {
    throw new Error('Google did not return an id_token.');
  }
  return loginWithGoogleTokenInfo(tokens.id_token);
}
