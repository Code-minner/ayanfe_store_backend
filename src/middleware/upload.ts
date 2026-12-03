import multer from "multer";
import { AppError } from "../utils/AppError.js";

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

const RECEIPT_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/gif",
  "application/pdf",
]);

const RECEIPT_EXTENSIONS = /\.(png|jpe?g|webp|heic|heif|gif|pdf)$/i;

function imageFilter(
  _req: Express.Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) {
  const ok = IMAGE_MIME_TYPES.has((file.mimetype || "").toLowerCase());
  if (!ok) return cb(new AppError(400, "Only PNG, JPG, or WEBP images are allowed"));
  cb(null, true);
}

function receiptFilter(
  _req: Express.Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) {
  const mime = (file.mimetype || "").toLowerCase();
  const okMime = RECEIPT_MIME_TYPES.has(mime);
  // Mobile browsers / in-app WebViews sometimes send empty or octet-stream MIME types.
  const okFallbackExt =
    (!mime || mime === "application/octet-stream") &&
    RECEIPT_EXTENSIONS.test(file.originalname || "");
  if (!okMime && !okFallbackExt) {
    return cb(
      new AppError(400, "Only PNG, JPG, WEBP, HEIC, or PDF receipts are allowed")
    );
  }
  cb(null, true);
}

const memory = multer({
  storage: multer.memoryStorage(),
  fileFilter: imageFilter,
  limits: { fileSize: 3 * 1024 * 1024 },
});

const receiptMemory = multer({
  storage: multer.memoryStorage(),
  fileFilter: receiptFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

export const uploadReceipt = receiptMemory.single("receipt");
export const uploadAvatar = memory.single("avatar");
export const uploadProductImage = memory.single("image");
export const uploadProductImages = memory.array("images", 8);
