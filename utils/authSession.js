const crypto = require('crypto');
const Session = require('../models/Session');

const COOKIE_NAME = 'ss_auth_token';
const CSRF_COOKIE_NAME = 'ss_csrf_token';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);
const MULTI_BRANCH_ROLES = new Set(['admin', 'superadmin', 'super_admin', 'reception']);
const ALL_STAFF_ROLES = new Set(['admin', 'superadmin', 'super_admin', 'reception', 'employee']);

let ephemeralRuntimeSecret = null;

function getTokenSecret() {
  const configured = process.env.AUTH_TOKEN_SECRET || process.env.JWT_SECRET;
  if (configured && configured.trim().length >= 16) {
    return configured.trim();
  }
  if (!ephemeralRuntimeSecret) {
    ephemeralRuntimeSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralRuntimeSecret;
}

function getSessionTtlMs() {
  const parsed = Number(process.env.SESSION_TTL_MS);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_SESSION_TTL_MS;
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str || '').length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signToken(payload, secret = getTokenSecret()) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

function verifyToken(token, secret = getTokenSecret()) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  if (!headerB64 || !bodyB64 || !sigB64) return null;

  const data = `${headerB64}.${bodyB64}`;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(headerB64));
    if (!header || header.alg !== 'HS256' || (header.typ && header.typ !== 'JWT')) return null;
    const payload = JSON.parse(base64UrlDecode(bodyB64));
    if (!payload || !payload.jti || !payload.sub || !payload.role) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return { expired: true, payload };
    }
    return { valid: true, payload };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function extractAuthCredentials(req) {
  const authHeader = req.get('authorization') || req.headers?.authorization || '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      return { token, source: 'bearer' };
    }
  }
  const cookies = parseCookies(req.headers?.cookie);
  if (cookies[COOKIE_NAME]) {
    return { token: cookies[COOKIE_NAME], source: 'cookie', csrfCookie: cookies[CSRF_COOKIE_NAME] || '' };
  }
  return { token: null, source: 'none' };
}

function extractTokenFromReq(req) {
  return extractAuthCredentials(req).token;
}

function isRequestHttps(req) {
  if (req && req.secure) return true;
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xfProto === 'https';
}

function getCookieAttributes(req, maxAgeSec) {
  const isHttps = isRequestHttps(req);
  const useCrossSite = process.env.CROSS_SITE_COOKIES === 'true' && isHttps;
  const sameSite = useCrossSite ? 'None' : 'Lax';
  const secureFlag = isHttps || process.env.NODE_ENV === 'production';
  return { sameSite, secureFlag, maxAgeSec };
}

function setSessionCookie(req, res, token, ttlMs = getSessionTtlMs(), csrfToken = '') {
  const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000));
  const { sameSite, secureFlag } = getCookieAttributes(req, maxAgeSec);

  const authAttrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
    `SameSite=${sameSite}`,
  ];
  if (secureFlag) authAttrs.push('Secure');

  const cookiesToSet = [authAttrs.join('; ')];
  if (csrfToken) {
    const csrfAttrs = [
      `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
      'Path=/',
      `Max-Age=${maxAgeSec}`,
      `SameSite=${sameSite}`,
    ];
    if (secureFlag) csrfAttrs.push('Secure');
    cookiesToSet.push(csrfAttrs.join('; '));
  }
  res.setHeader('Set-Cookie', cookiesToSet);
}

function clearSessionCookie(req, res) {
  const { sameSite, secureFlag } = getCookieAttributes(req, 0);
  const buildCleared = (name, httpOnly) => {
    const attrs = [
      `${name}=`,
      'Path=/',
      ...(httpOnly ? ['HttpOnly'] : []),
      'Max-Age=0',
      `SameSite=${sameSite}`,
      ...(secureFlag ? ['Secure'] : []),
    ];
    return attrs.join('; ');
  };
  res.setHeader('Set-Cookie', [
    buildCleared(COOKIE_NAME, true),
    buildCleared(CSRF_COOKIE_NAME, false),
  ]);
}

function isAllowedCorsOrigin(origin, requestHost = '') {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.host.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();

    if (requestHost && host === String(requestHost).toLowerCase()) {
      return true;
    }

    const configured = String(process.env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (configured.includes(origin.toLowerCase()) || configured.includes(host)) {
      return true;
    }

    if (process.env.NODE_ENV !== 'production' && (hostname === 'localhost' || hostname === '127.0.0.1')) {
      return true;
    }

    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return Boolean(process.env.ALLOW_LOCALHOST_CORS !== 'false' && process.env.NODE_ENV !== 'production');
    }

    return false;
  } catch {
    return false;
  }
}

function verifyCsrfForCookieReq(req, session) {
  const method = String(req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;

  const headerToken = String(req.get('x-csrf-token') || req.headers?.['x-csrf-token'] || '').trim();
  const expectedToken = String(session?.csrfToken || '').trim();
  if (!headerToken || !expectedToken) return false;

  const a = Buffer.from(headerToken, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  const origin = req.get('origin');
  if (origin && !isAllowedCorsOrigin(origin, req.get('host'))) {
    return false;
  }
  return true;
}

async function createUserSession({ userId, name, role, branch = 'Shop 1', isBootstrap = false, ttlMs = getSessionTtlMs() }) {
  const jti = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + ttlMs);
  const iatSec = Math.floor(nowMs / 1000);
  const expSec = Math.floor(expiresAt.getTime() / 1000);

  await Session.create({
    jti,
    csrfToken,
    userId: String(userId),
    name: String(name),
    role: String(role).toLowerCase(),
    branch: branch || 'Shop 1',
    isBootstrap: Boolean(isBootstrap),
    expiresAt,
  });

  const token = signToken({
    sub: String(userId),
    jti,
    name: String(name),
    role: String(role).toLowerCase(),
    branch: branch || 'Shop 1',
    isBootstrap: Boolean(isBootstrap),
    iat: iatSec,
    exp: expSec,
  });

  return { token, csrfToken, jti, expiresAt: expiresAt.toISOString() };
}

async function revokeSessionByJti(jti) {
  if (!jti) return;
  await Session.updateOne({ jti, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

async function revokeAllSessionsForUser(userId) {
  if (!userId) return;
  await Session.updateMany({ userId: String(userId), revokedAt: null }, { $set: { revokedAt: new Date() } });
}

function isAdminRole(role) {
  return ADMIN_ROLES.has(String(role || '').trim().toLowerCase());
}

function isMultiBranchRole(role) {
  return MULTI_BRANCH_ROLES.has(String(role || '').trim().toLowerCase());
}

function isStaffRole(role) {
  return ALL_STAFF_ROLES.has(String(role || '').trim().toLowerCase());
}

function resolveAuthorizedBranch(user, requestedBranch) {
  const cleanRequested = requestedBranch ? String(requestedBranch).trim() : '';
  const userBranch = (user && user.branch ? String(user.branch).trim() : '') || 'Shop 1';

  if (user && isMultiBranchRole(user.role)) {
    return { allowed: true, branch: cleanRequested || userBranch || 'Shop 1' };
  }

  if (cleanRequested && cleanRequested !== userBranch) {
    return { allowed: false, branch: userBranch };
  }
  return { allowed: true, branch: userBranch };
}

function isSameBranchValue(docBranch, authorizedBranch) {
  const normalizedDoc = docBranch && String(docBranch).trim() ? String(docBranch).trim() : 'Shop 1';
  const normalizedTarget = authorizedBranch && String(authorizedBranch).trim() ? String(authorizedBranch).trim() : 'Shop 1';
  return normalizedDoc === normalizedTarget;
}

module.exports = {
  COOKIE_NAME,
  CSRF_COOKIE_NAME,
  ADMIN_ROLES,
  MULTI_BRANCH_ROLES,
  ALL_STAFF_ROLES,
  getSessionTtlMs,
  signToken,
  verifyToken,
  extractAuthCredentials,
  extractTokenFromReq,
  setSessionCookie,
  clearSessionCookie,
  isAllowedCorsOrigin,
  verifyCsrfForCookieReq,
  createUserSession,
  revokeSessionByJti,
  revokeAllSessionsForUser,
  isAdminRole,
  isMultiBranchRole,
  isStaffRole,
  resolveAuthorizedBranch,
  isSameBranchValue,
};
