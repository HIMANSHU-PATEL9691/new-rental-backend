const Customer = require('../models/Customer');

function canAccessLifetimeValue(req) {
  const role = String(req.get('x-user-role') || req.headers['x-user-role'] || '')
    .trim()
    .toLowerCase();
  return ['admin', 'superadmin', 'super_admin'].includes(role);
}

// GET /api/customers
exports.getCustomers = async (req, res) => {
  try {
    const targetBranch = req.query.branch || 'Shop 1';
    const filter = {};
    if (targetBranch === 'Shop 1') {
      filter.$or = [{ branch: 'Shop 1' }, { branch: { $exists: false } }, { branch: null }, { branch: '' }];
    } else {
      filter.branch = targetBranch;
    }

    let query = Customer.find(filter).sort({ createdAt: -1 });
    if (!canAccessLifetimeValue(req)) {
      query = query.select('-totalSpent');
    }
    const customers = await query.lean();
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
    res.json(customer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/customers
exports.createCustomer = async (req, res) => {
  try {
    // Frontend sends name,phone,tier and optionally email - model auto-adds totalSpent=0, rentals=0, joined=now, customId
    const customer = new Customer(req.body);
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
    let query = Customer.findOneAndUpdate(
      { customId: req.params.id },
      req.body,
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
    const customer = await Customer.findOneAndDelete({ customId: req.params.id });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json({ message: 'Customer deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
