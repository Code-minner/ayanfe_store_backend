import multer from "multer";
import { AppError } from "../utils/AppError.js";

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

const RECEIPT_EXTENSIONS =
  /\.(png|jpe?g|jfif|webp|heic|heif|gif|bmp|tif|tiff|avif|svg|pdf)$/i;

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
  const name = file.originalname || "";
  // Accept every image/* (phones send many variants), PDF, or unknown MIME with an image/pdf extension.
  const okMime =
    mime.startsWith("image/") ||
    mime === "application/pdf" ||
    mime === "application/x-pdf";
  const okFallbackExt =
    (!mime ||
      mime === "application/octet-stream" ||
      mime === "binary/octet-stream" ||
      mime === "application/force-download") &&
    RECEIPT_EXTENSIONS.test(name);
  // Some Android WebViews label screenshots oddly but keep a real image extension.
  const okExtAsImage = RECEIPT_EXTENSIONS.test(name);
  if (!okMime && !okFallbackExt && !okExtAsImage) {
    return cb(
      new AppError(400, "Please upload an image or PDF of your payment receipt.")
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
