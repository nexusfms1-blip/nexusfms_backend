const path = require('path');
const fs = require('fs');
const multer = require('multer');

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Configure Storage Engine
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `proof-${uniqueSuffix}${ext}`);
  },
});

// Strict Image & Document MIME Filter (Mobile Camera Photos, HEIC, JPEG, PNG, WEBP & PDFs allowed)
const imageOnlyFilter = (req, file, cb) => {
  const allowedImageTypes = [
    'image/jpeg',
    'image/jpg',
    'image/pjpeg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif',
    'application/pdf'
  ];

  if (file.mimetype.startsWith('image/') || allowedImageTypes.includes(file.mimetype.toLowerCase())) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid file type '${file.mimetype}'. Only images and PDF documents are allowed.`), false);
  }
};

const photoUpload = multer({
  storage,
  limits: {
    fileSize: 20 * 1024 * 1024, // 20MB per photo max limit
  },
  fileFilter: imageOnlyFilter,
});

module.exports = photoUpload;
