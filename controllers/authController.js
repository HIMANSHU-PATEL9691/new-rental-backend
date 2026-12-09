const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Session = require('../models/Session');
const {
  createUserSession,
  extractAuthCredentials,
  verifyToken,
  setSessionCookie,
  clearSessionCookie,
  verifyCsrfForCookieReq,
  revokeSessionByJti,
  revokeAllSessionsForUser,
  isMultiBranchRole,
} = require('../utils/authSession');

function normalizePhone(input) {
  return String(input || '').trim();
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isBcryptHash(val) {
  return typeof val === 'string' && /^\$2[aby]\$\d{2}\$/.test(val);
}

function safeTimingEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeUser(u) {
  if (!u) return null;
  const obj = typeof u.toObject === 'function' ? u.toObject() : { ...u };
  return {
    _id: obj._id,
    id: String(obj._id || obj.id || ''),
    name: obj.name,
    phone: obj.phone,
    email: obj.email,
    username: obj.username,
    role: obj.role,
    status: obj.status,
    branch: obj.branch || 'Shop 1',
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
  };
}

function getBootstrapAdmins() {
  const raw = process.env.ADMIN_BOOTSTRAP_USERS_HASHES;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function verifyAndMigrateUserPassword(user, candidatePassword) {
  const passStr = String(candidatePassword || '');
  let verified = false;
  let needsRehash = false;
  const hasLegacyFields = Boolean(user.rawPassword || user.password);

  if (isBcryptHash(user.passwordHash)) {
    verified = await bcrypt.compare(passStr, user.passwordHash);
  } else if (typeof user.passwordHash === 'string' && user.passwordHash.length > 0) {
    verified = safeTimingEqualStrings(passStr, user.passwordHash);
    if (verified) needsRehash = true;
  }

  if (!verified && typeof user.password === 'string' && user.password.length > 0) {
    verified = safeTimingEqualStrings(passStr, user.password);
    if (verified) needsRehash = true;
  }

  if (!verified) return false;

  if (needsRehash || hasLegacyFields) {
    const updateOp = {};
    if (needsRehash) {
      updateOp.$set = { passwordHash: await bcrypt.hash(passStr, 10) };
    }
    if (hasLegacyFields) {
      updateOp.$unset = { rawPassword: 1, password: 1 };
    }
    await User.updateOne({ _id: user._id }, updateOp);
  }

  return true;
}

// POST /api/auth/signup
exports.signup = async (req, res) => {
  try {
    const { name, phone, password, role, email, username, branch = 'Shop 1' } = req.body || {};

    if (!name || !phone || !password) {
      return res.status(400).json({ error: 'name, phone, and password are required' });
    }
    if (String(password).length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters long' });
    }

    const normalizedPhone = normalizePhone(phone);

    const existingByPhone = await User.findOne({ phone: normalizedPhone }).lean();
    if (existingByPhone) {
      return res.status(409).json({ error: 'An account with this phone already exists' });
    }

    if (email) {
      const normalizedEmail = String(email).trim().toLowerCase();
      const existingByEmail = await User.findOne({ email: normalizedEmail }).lean();
      if (existingByEmail) {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }
    }

    if (username) {
      const cleanUsername = String(username).trim().toLowerCase();
      const existingByUsername = await User.findOne({ username: new RegExp(`^${escapeRegex(cleanUsername)}$`, 'i') }).lean();
      if (existingByUsername) {
        return res.status(409).json({ error: 'An account with this username already exists' });
      }
    }

    const passwordHash = await bcrypt.hash(String(password), 10);

    // Public self-signup is restricted to staff roles and always requires admin approval.
    const safeRole = role === 'reception' ? 'reception' : 'employee';

    const user = new User({
      name: String(name).trim(),
      phone: normalizedPhone,
      email: email ? String(email).trim().toLowerCase() : undefined,
      username: username ? String(username).trim() : undefined,
      passwordHash,
      role: safeRole,
      status: 'pending',
      branch: branch || 'Shop 1',
    });

    await user.save();

    res.status(201).json(sanitizeUser(user));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// POST /api/auth/login
exports.login = async (req, res) => {
  try {
    const { email, phone, username, identifier, password, branch } = req.body || {};
    const rawLogin = identifier || email || phone || username;

    if (!rawLogin || !password) {
      return res.status(400).json({ error: 'Login identifier and password are required' });
    }

    const cleanLogin = String(rawLogin).trim();
    const lowerLogin = cleanLogin.toLowerCase();

    const orConditions = [];
    if (email) orConditions.push({ email: String(email).trim().toLowerCase() });
    if (phone) orConditions.push({ phone: normalizePhone(phone) });
    if (username) orConditions.push({ username: new RegExp(`^${escapeRegex(String(username).trim())}$`, 'i') });
    if (orConditions.length === 0) {
      orConditions.push({ email: lowerLogin });
      orConditions.push({ phone: cleanLogin });
      orConditions.push({ username: new RegExp(`^${escapeRegex(cleanLogin)}$`, 'i') });
    }

    const user = await User.findOne({ $or: orConditions }).select('+passwordHash +rawPassword +password');

    if (user) {
      if (user.status === 'pending') {
        return res.status(403).json({ error: 'Your account is pending admin approval.' });
      }
      if (user.status !== 'active') {
        return res.status(403).json({ error: 'Your account is disabled.' });
      }

      const ok = await verifyAndMigrateUserPassword(user, password);
      if (!ok) {
        return res.status(401).json({ error: 'Invalid credentials or account not found.' });
      }

      const userRole = String(user.role || 'employee').trim().toLowerCase();
      if (!isMultiBranchRole(userRole) && branch && user.branch && branch !== user.branch) {
        return res.status(403).json({
          error: 'Correct the shop name. You are not able to access the other shop.',
        });
      }

      const effectiveBranch = isMultiBranchRole(userRole)
        ? (branch || user.branch || 'Shop 1')
        : (user.branch || 'Shop 1');

      const session = await createUserSession({
        userId: String(user._id),
        name: user.name,
        role: userRole,
        branch: effectiveBranch,
        isBootstrap: false,
      });

      setSessionCookie(req, res, session.token, undefined, session.csrfToken);

      const safeUser = { ...sanitizeUser(user), branch: effectiveBranch };
      return res.json({
        ...safeUser,
        token: session.token,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
        user: safeUser,
      });
    }

    // Bootstrap hashed admin check (used only when no DB user matched and configured in server env)
    const bootstrapAdmins = getBootstrapAdmins();
    for (const entry of bootstrapAdmins) {
      const usernames = Array.isArray(entry.usernames) ? entry.usernames.map((u) => String(u).trim().toLowerCase()) : [];
      if (!usernames.includes(lowerLogin)) continue;

      const hashes = Array.isArray(entry.passwordHashes) ? entry.passwordHashes : [];
      let hashMatched = false;
      for (const h of hashes) {
        if (isBcryptHash(h) && (await bcrypt.compare(String(password), h))) {
          hashMatched = true;
          break;
        }
      }
      if (!hashMatched) {
        return res.status(401).json({ error: 'Invalid credentials or account not found.' });
      }

      const effectiveBranch = branch || entry.defaultBranch || 'Shop 1';
      const displayName = `Admin (${effectiveBranch})`;
      const bootstrapId = `bootstrap:${entry.id || usernames[0]}`;
      const session = await createUserSession({
        userId: bootstrapId,
        name: displayName,
        role: 'admin',
        branch: effectiveBranch,
        isBootstrap: true,
      });

      setSessionCookie(req, res, session.token, undefined, session.csrfToken);

      const safeUser = {
        _id: bootstrapId,
        id: bootstrapId,
        name: displayName,
        username: usernames[0],
        role: 'admin',
        status: 'active',
        branch: effectiveBranch,
      };
      return res.json({
        ...safeUser,
        token: session.token,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
        user: safeUser,
      });
    }

    return res.status(401).json({ error: 'Invalid credentials or account not found.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// POST /api/auth/logout
exports.logout = async (req, res) => {
  try {
    const creds = extractAuthCredentials(req);
    if (creds.token) {
      const verified = verifyToken(creds.token);
      if (verified?.payload?.jti) {
        if (creds.source === 'cookie') {
          const session = await Session.findOne({ jti: verified.payload.jti }).lean();
          if (session && !verifyCsrfForCookieReq(req, session)) {
            return res.status(403).json({ error: 'CSRF validation failed' });
          }
        }
        await revokeSessionByJti(verified.payload.jti);
      }
    }
    clearSessionCookie(req, res);
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    clearSessionCookie(req, res);
    res.json({ message: 'Logged out' });
  }
};

// GET /api/auth/me
exports.me = async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return res.json({ user: req.user });
};

// GET /api/auth/users (Admin only)
exports.getUsers = async (req, res) => {
  try {
    const { branch } = req.query;
    const query = {};
    if (branch) {
      if (branch === 'Shop 1') {
        query.$or = [{ branch: 'Shop 1' }, { branch: { $exists: false } }, { branch: null }, { branch: '' }];
      } else {
        query.branch = branch;
      }
    }
    const users = await User.find(query)
      .select('-passwordHash -rawPassword -password -__v')
      .sort({ createdAt: -1 })
      .lean();
    res.json(users.map(sanitizeUser));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// PUT /api/auth/users/:identifier/status (Admin only)
exports.updateUserStatus = async (req, res) => {
  try {
    const { identifier } = req.params;
    const { status } = req.body || {};

    if (!['pending', 'active', 'disabled'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const cleanId = String(identifier || '').trim();
    const query = cleanId.match(/^[0-9a-fA-F]{24}$/)
      ? { _id: cleanId }
      : { $or: [{ phone: normalizePhone(cleanId) }, { email: cleanId.toLowerCase() }] };

    const user = await User.findOneAndUpdate(
      query,
      { $set: { status }, $unset: { rawPassword: 1, password: 1 } },
      { new: true }
    ).select('-passwordHash -rawPassword -password');

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (status !== 'active') {
      await revokeAllSessionsForUser(user._id);
    }

    res.json({ message: 'Status updated successfully', user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// PUT /api/auth/users/:identifier/password (Admin only)
exports.updateUserPassword = async (req, res) => {
  try {
    const { identifier } = req.params;
    const { password } = req.body || {};

    if (!password || !String(password).trim()) {
      return res.status(400).json({ error: 'New password is required' });
    }

    const cleanId = String(identifier || '').trim();
    const query = cleanId.match(/^[0-9a-fA-F]{24}$/)
      ? { _id: cleanId }
      : { $or: [{ phone: normalizePhone(cleanId) }, { email: cleanId.toLowerCase() }] };

    const newPasswordStr = String(password).trim();
    const passwordHash = await bcrypt.hash(newPasswordStr, 10);

    const user = await User.findOneAndUpdate(
      query,
      { $set: { passwordHash }, $unset: { rawPassword: 1, password: 1 } },
      { new: true }
    ).select('-passwordHash -rawPassword -password');

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    await revokeAllSessionsForUser(user._id);

    res.json({ message: 'Password updated successfully', user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// DELETE /api/auth/users/:identifier (Admin only)
exports.deleteUser = async (req, res) => {
  try {
    const { identifier } = req.params;
    const cleanId = String(identifier || '').trim();
    const query = cleanId.match(/^[0-9a-fA-F]{24}$/)
      ? { _id: cleanId }
      : { $or: [{ phone: normalizePhone(cleanId) }, { email: cleanId.toLowerCase() }] };

    const user = await User.findOneAndDelete(query);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    await revokeAllSessionsForUser(user._id);

    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
