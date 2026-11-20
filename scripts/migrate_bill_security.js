const mongoose = require('mongoose');
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const Rental = require('../models/Rental');

async function migrate() {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('[DB] Connected to MongoDB Atlas');

    // Group all rentals by billNo
    const bills = await Rental.aggregate([
      { $match: { billNo: { $exists: true, $ne: '' } } },
      {
        $group: {
          _id: '$billNo',
          count: { $sum: 1 },
          totalSecurity: { $sum: '$securityAmount' },
          maxBillSec: { $max: '$billSecurityAmount' }
        }
      },
      { $match: { count: { $gt: 1 } } }
    ]);

    console.log(`Found ${bills.length} multi-item bill(s):`, bills);

    for (const bill of bills) {
      const billNo = bill._id;
      const totalSec = Math.max(bill.totalSecurity || 0, bill.maxBillSec || 0);
      if (totalSec > 0) {
        const rentals = await Rental.find({ billNo });
        const allPending = rentals.every(r => r.status !== 'returned');
        if (allPending) {
          await Rental.updateMany(
            { billNo },
            { $set: { billSecurityAmount: totalSec, securityAmount: 0 } }
          );
          console.log(`Updated bill ${billNo}: billSecurityAmount=${totalSec}, securityAmount=0`);
        }
      }
    }

    const updated = await Rental.find({});
    console.log('All rentals after migration:');
    updated.forEach(u => {
      console.log({
        id: u.customId,
        billNo: u.billNo,
        itemNo: u.itemNo,
        total: u.total,
        securityAmount: u.securityAmount,
        billSecurityAmount: u.billSecurityAmount,
        status: u.status,
        securityReturned: u.securityReturned
      });
    });

    process.exit(0);
  } catch (err) {
    console.error('Migration error:', err);
    process.exit(1);
  }
}

migrate();
