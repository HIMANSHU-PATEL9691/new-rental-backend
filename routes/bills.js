const express = require('express');
const billController = require('../controllers/billController');
const authenticate = require('../middlewares/authenticate');

const router = express.Router();

router.use(authenticate);

router.get('/next', billController.getNextBillNo);

module.exports = router;
