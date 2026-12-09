const express = require('express');
const rentalController = require('../controllers/rentalController');
const authenticate = require('../middlewares/authenticate');
const requireAdmin = require('../middlewares/requireAdmin');

const router = express.Router();

router.use(authenticate);

router.get('/', rentalController.getRentals);
router.get('/summary', rentalController.getRentalsSummary);

// Admin/Reception create/delete; Role-checked updates
router.post('/', requireAdmin, rentalController.createRental);
router.get('/bill/:billNo', rentalController.getRentalsByBill);
router.get('/:id', rentalController.getRental);
router.patch('/:id', requireAdmin, rentalController.updateRental);
router.delete('/:id', requireAdmin, rentalController.deleteRental);

module.exports = router;
