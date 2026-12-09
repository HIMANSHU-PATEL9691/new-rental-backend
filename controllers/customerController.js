const Customer = require('../models/Customer');
const { isAdminRole, isMultiBranchRole, resolveAuthorizedBranch, isSameBranchValue } = require('../utils/authSession');

function canAccessLifetimeValue(req) {
  return Boolean(req.user && isAdminRole(req.user.role));
}

// GET /api/customers
exports.getCustomers = async (req, res) => {
  try {
    const branchAuth = resolveAuthorizedBranch(req.user, req.query.branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const targetBranch = branchAuth.branch;
    const filter = {};
    if (targetBranch === 'Shop 1') {
      filter.$or = [{ branch: 'Shop 1' }, { branch: { $exists: false } }, { branch: null }, { branch: '' }];
    } else {
      filter.branch = targetBranch;
    }

    const customerSelect = canAccessLifetimeValue(req) ? '-__v' : '-__v -totalSpent';
    const customers = await Customer.find(filter)
      .select(customerSelect)
      .sort({ createdAt: -1 })
      .batchSize(5000)
      .lean();
    res.json(customers);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/customers/:id
exports.getCustomer = async (req, res) => {
  try {
    let query = Customer.findOne({ customId: req.params.id });
    if (!canAccessLifetimeValue(req)) {
      query = query.select('-totalSpent');
    }
    const customer = await query.lean();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    if (!isMultiBranchRole(req.user?.role) && !isSameBranchValue(customer.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    res.json(customer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/customers
exports.createCustomer = async (req, res) => {
  try {
    const branchAuth = resolveAuthorizedBranch(req.user, req.body?.branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const customer = new Customer({ ...req.body, branch: branchAuth.branch });
    await customer.save();
    const result = customer.toObject();
    if (!canAccessLifetimeValue(req)) {
      delete result.totalSpent;
    }
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// PATCH /api/customers/:id
exports.updateCustomer = async (req, res) => {
  try {
    const existing = await Customer.findOne({ customId: req.params.id }).lean();
    if (!existing) return res.status(404).json({ error: 'Customer not found' });
    if (!isMultiBranchRole(req.user?.role) && !isSameBranchValue(existing.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const updates = { ...req.body };
    if (updates.branch !== undefined) {
      const branchAuth = resolveAuthorizedBranch(req.user, updates.branch);
      if (!branchAuth.allowed) {
        return res.status(403).json({ error: 'Branch access denied' });
      }
      updates.branch = branchAuth.branch;
    }

    let query = Customer.findOneAndUpdate(
      { customId: req.params.id },
      updates,
      { new: true }
    );
    if (!canAccessLifetimeValue(req)) {
      query = query.select('-totalSpent');
    }
    const customer = await query.lean();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(customer);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// DELETE /api/customers/:id
exports.deleteCustomer = async (req, res) => {
  try {
    const existing = await Customer.findOne({ customId: req.params.id }).lean();
    if (!existing) return res.status(404).json({ error: 'Customer not found' });
    if (!isMultiBranchRole(req.user?.role) && !isSameBranchValue(existing.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    await Customer.findOneAndDelete({ customId: req.params.id });
    res.json({ message: 'Customer deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
