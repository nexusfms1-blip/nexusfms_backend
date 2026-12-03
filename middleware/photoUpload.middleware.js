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

// Image & Document MIME Filter (supports mobile camera formats + extension fallback)
const imageOnlyFilter = (req, file, cb) => {
  const mime = (file.mimetype || '').toLowerCase();
  const ext = path.extname(file.originalname || '').toLowerCase();
  const allowedExts = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif', '.pdf'];

  if (mime.startsWith('image/') || mime === 'application/pdf' || allowedExts.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid file type '${file.mimetype}'. Only JPEG, PNG, WEBP, HEIC images, and PDF documents are allowed.`), false);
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
