/**
 * CLI utility to create or update an active MongoDB admin account with a bcrypt-hashed password.
 * Usage:
 *   node backend/scripts/create_admin.js --name "Shop Admin" --username "Sajansagar2525" --phone "9900000001" --branch "Shop 1" --password "<password>"
 */
const path = require('path');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const User = require('../models/User');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) {
      out[k.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    }
  }
  return out;
}

(async () => {
  const args = parseArgs(process.argv);
  const username = (args.username || '').trim();
  const phone = (args.phone || '').trim();
  const password = args.password || process.env.ADMIN_PASSWORD || '';
  const name = (args.name || username || 'Admin').trim();
  const branch = (args.branch || 'Shop 1').trim();

  if (!phone || !password) {
    console.error('Usage: node backend/scripts/create_admin.js --phone <phone> --password <password> [--username <username>] [--name <name>] [--branch <Shop 1|Shop 2>]');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI);
  const passwordHash = await bcrypt.hash(String(password), 10);

  const query = username
    ? { $or: [{ username }, { phone }] }
    : { phone };

  const existing = await User.findOne(query);
  if (existing) {
    await User.updateOne(
      { _id: existing._id },
      {
        $set: {
          name,
          phone,
          ...(username ? { username } : {}),
          passwordHash,
          role: 'admin',
          status: 'active',
          branch,
        },
        $unset: { rawPassword: 1, password: 1 },
      }
    );
    console.log(`Updated existing admin user (${existing._id}) cleanly.`);
  } else {
    const created = await User.create({
      name,
      phone,
      ...(username ? { username } : {}),
      passwordHash,
      role: 'admin',
      status: 'active',
      branch,
    });
    console.log(`Created new admin user (${created._id}) cleanly.`);
  }

  await mongoose.disconnect();
})();
