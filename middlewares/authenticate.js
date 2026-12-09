const User = require('../models/User');
const Session = require('../models/Session');
const { extractAuthCredentials, verifyToken, verifyCsrfForCookieReq, isStaffRole } = require('../utils/authSession');

module.exports = async function authenticate(req, res, next) {
  try {
    const creds = extractAuthCredentials(req);
    const token = creds.token;
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const verified = verifyToken(token);
    if (!verified) {
      return res.status(401).json({ error: 'Invalid authentication token' });
    }
    if (verified.expired) {
      return res.status(401).json({ error: 'Session expired. Please login again.' });
    }

    const { payload } = verified;
    const session = await Session.findOne({ jti: payload.jti })
      .select('jti csrfToken userId name role branch isBootstrap revokedAt expiresAt')
      .lean();
    if (!session || session.revokedAt || new Date(session.expiresAt).getTime() <= Date.now()) {
      return res.status(401).json({ error: 'Session is invalid or has been logged out.' });
    }

    if (creds.source === 'cookie' && !verifyCsrfForCookieReq(req, session)) {
      return res.status(403).json({ error: 'CSRF validation failed for cookie session.' });
    }

    if (!session.isBootstrap) {
      const dbUser = await User.findById(session.userId)
        .select('name role branch phone email status')
        .lean();
      if (!dbUser || dbUser.status !== 'active') {
        return res.status(401).json({ error: 'User account is inactive or no longer exists.' });
      }
      const role = String(dbUser.role || '').trim().toLowerCase();
      if (!isStaffRole(role)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      req.user = {
        id: String(dbUser._id),
        name: dbUser.name,
        role,
        branch: dbUser.branch || 'Shop 1',
        phone: dbUser.phone,
        email: dbUser.email,
        jti: session.jti,
        expiresAt: session.expiresAt,
        isBootstrap: false,
      };
    } else {
      const role = String(session.role || '').trim().toLowerCase();
      if (!isStaffRole(role)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      req.user = {
        id: String(session.userId),
        name: session.name,
        role,
        branch: session.branch || 'Shop 1',
        jti: session.jti,
        expiresAt: session.expiresAt,
        isBootstrap: true,
      };
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Authentication failed' });
  }
};
