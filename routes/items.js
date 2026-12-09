const express = require('express');
const itemController = require('../controllers/itemController');
const multer = require('multer');

const router = express.Router();

// Multer configuration for file uploads
const upload = multer({
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
        file.mimetype === 'application/vnd.ms-excel' ||
        file.mimetype === 'text/csv' ||
        file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel (.xlsx, .xls) or CSV files are allowed'));
    }
  }
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

const authenticate = require('../middlewares/authenticate');
const requireAdmin = require('../middlewares/requireAdmin');

router.use(authenticate);

router.get('/', itemController.getItems);


// Admin/Reception (plus employee POST item): add/update inventory
router.post('/', requireAdmin, itemController.createItem);
router.post('/upload-excel', requireAdmin, upload.single('excelFile'), itemController.uploadExcel);
router.post('/upload-image', imageUpload.single('image'), itemController.uploadImage);

router.get('/:id', itemController.getItem);
router.patch('/:id', requireAdmin, itemController.updateItem);
router.delete('/:id', requireAdmin, itemController.deleteItem);


module.exports = router;
