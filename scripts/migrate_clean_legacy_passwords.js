/**
 * Controlled one-time migration script to remove legacy plaintext `rawPassword` / `password`
 * fields from the `users` collection while verifying every account has a valid bcrypt hash.
 *
 * SAFETY DEFAULTS:
 *  - Runs in READ-ONLY `--dry-run` mode unless `--apply` is explicitly supplied.
 *  - Refuses to mutate any record unless `--backup <path>` has written a verified JSON backup first.
 *
 * Usage:
 *   Dry-run (default, safe): node backend/scripts/migrate_clean_legacy_passwords.js
 *   Apply with backup:       node backend/scripts/migrate_clean_legacy_passwords.js --backup ./users_backup.json --apply
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const BCRYPT_REGEX = /^\$2[aby]\$\d{2}\$.{53}$/;

function parseArgs(argv) {
  const out = { dryRun: true, apply: false, backup: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') {
      out.apply = true;
      out.dryRun = false;
    } else if (a === '--dry-run') {
      out.dryRun = true;
      out.apply = false;
    } else if (a === '--backup' && argv[i + 1]) {
      out.backup = path.resolve(process.cwd(), argv[++i]);
    }
  }
  return out;
}

async function runMigration(mongoUri, options = { dryRun: true, backup: null }) {
  await mongoose.connect(mongoUri);
  try {
    const collection = mongoose.connection.db.collection('users');
    const docs = await collection.find({}).toArray();

    const plan = [];
    for (const u of docs) {
      const hash = String(u.passwordHash || '');
      const hasValidBcrypt = BCRYPT_REGEX.test(hash) && bcrypt.getRounds(hash) >= 10;
      const legacyPlain = typeof u.password === 'string' && u.password.length > 0 ? u.password : null;
      const legacyRaw = typeof u.rawPassword === 'string' && u.rawPassword.length > 0 ? u.rawPassword : null;
      const hasLegacyFields = ('rawPassword' in u) || ('password' in u);

      let action = 'none';
      if (!hasValidBcrypt) {
        const sourcePlain = legacyPlain || (!hash.startsWith('$2') ? hash : null) || legacyRaw;
        if (!sourcePlain) {
          throw new Error(`User ${u._id} (${u.name}) lacks a valid bcrypt passwordHash and has no fallback secret to re-hash.`);
        }
        action = 'rehash_and_unset_legacy';
      } else if (hasLegacyFields) {
        action = 'unset_legacy_only';
      }

      plan.push({
        _id: u._id,
        role: u.role,
        branch: u.branch,
        hasValidBcrypt,
        hasRawPassword: 'rawPassword' in u,
        hasPasswordField: 'password' in u,
        action,
      });
    }

    const stats = {
      mode: options.apply ? 'APPLY' : 'DRY_RUN',
      totalUsers: docs.length,
      validBcryptAlready: plan.filter((p) => p.hasValidBcrypt).length,
      needRehash: plan.filter((p) => p.action === 'rehash_and_unset_legacy').length,
      needUnsetOnly: plan.filter((p) => p.action === 'unset_legacy_only').length,
      alreadyClean: plan.filter((p) => p.action === 'none').length,
      backupFile: null,
      backupSha256: null,
      modifiedCount: 0,
    };

    if (options.apply) {
      if (!options.backup) {
        throw new Error('Refusing --apply without --backup <path>. Always take a backup first.');
      }
      const backupPayload = JSON.stringify({ createdAt: new Date().toISOString(), count: docs.length, users: docs }, null, 2);
      fs.mkdirSync(path.dirname(options.backup), { recursive: true });
      fs.writeFileSync(options.backup, backupPayload, { encoding: 'utf8', mode: 0o600 });
      stats.backupFile = options.backup;
      stats.backupSha256 = crypto.createHash('sha256').update(backupPayload).digest('hex');

      for (const u of docs) {
        const entry = plan.find((p) => String(p._id) === String(u._id));
        if (!entry || entry.action === 'none') continue;

        if (entry.action === 'rehash_and_unset_legacy') {
          const sourcePlain = (typeof u.password === 'string' && u.password) || (!String(u.passwordHash || '').startsWith('$2') ? u.passwordHash : '') || u.rawPassword;
          const nextHash = await bcrypt.hash(String(sourcePlain), 10);
          await collection.updateOne({ _id: u._id }, { $set: { passwordHash: nextHash }, $unset: { rawPassword: 1, password: 1 } });
          stats.modifiedCount += 1;
        } else if (entry.action === 'unset_legacy_only') {
          await collection.updateOne({ _id: u._id }, { $unset: { rawPassword: 1, password: 1 } });
          stats.modifiedCount += 1;
        }
      }
    }

    return { stats, plan };
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv);
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is required');
    process.exit(1);
  }
  runMigration(uri, args)
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('MIGRATION_ERR:', err.message);
      process.exit(1);
    });
}

module.exports = { runMigration, BCRYPT_REGEX };
