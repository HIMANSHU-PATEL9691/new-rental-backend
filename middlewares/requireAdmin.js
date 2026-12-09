const { isAdminRole, isMultiBranchRole } = require('../utils/authSession');

const ALLOWED_EMPLOYEE_RENTAL_PATCH_KEYS = new Set([
  'remarkCompleted',
  'remarkConfirmedBy',
  'fittingCompleted',
  'fittingCompletedBy',
  'drycleanCompleted',
  'drycleanCompletedBy',
  'status',
  'advance',
  'securityReturned',
  'securityReturnedAt',
  'returnedAt',
  'billSecurityAmount',
  'securityAmount',
]);

function requireAdmin(req, res, next) {
  try {
    if (!req.user || !req.user.role) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const role = String(req.user.role).trim().toLowerCase();
    const updateKeys = Object.keys(req.body || {});

    const isEmployeeRentalPatch =
      role === 'employee' &&
      req.method === 'PATCH' &&
      req.originalUrl.startsWith('/api/rentals') &&
      updateKeys.length > 0 &&
      updateKeys.every((key) => ALLOWED_EMPLOYEE_RENTAL_PATCH_KEYS.has(key));

    const canUserAddInventory =
      ['employee', 'reception'].includes(role) &&
      req.method === 'POST' &&
      (req.originalUrl.startsWith('/api/items') && !req.originalUrl.startsWith('/api/items/upload-excel'));

    if (isEmployeeRentalPatch || canUserAddInventory) {
      return next();
    }

    if (!isMultiBranchRole(role)) {
      return res.status(403).json({ error: 'Admin or Reception access required' });
    }

    next();
  } catch (err) {
    return res.status(403).json({ error: 'Forbidden' });
  }
}

function requireStrictAdmin(req, res, next) {
  if (!req.user || !req.user.role) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (!isAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'Admin only' });
  }
  return next();
}

requireAdmin.strictAdmin = requireStrictAdmin;
requireAdmin.ALLOWED_EMPLOYEE_RENTAL_PATCH_KEYS = ALLOWED_EMPLOYEE_RENTAL_PATCH_KEYS;

module.exports = requireAdmin;
