import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { getStoreSettings } from "../services/settings.js";
import { env } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { optionalAuth } from "../middleware/auth.js";
import { uploadReceipt } from "../middleware/upload.js";
import { uploadReceiptBuffer } from "../services/cloudinary.js";
import { sendOrderPlacedEmails } from "../services/mail.js";
import { toOrderView } from "../types/order.js";
import {
  assertStockAvailable,
  decrementStockForPaidOrder,
  getStockIssues,
} from "../services/inventory.js";
import {
  HOLD_MINUTES,
  releaseHolds,
  replaceCheckoutHolds,
} from "../services/stockHolds.js";
import { shippingFeeFor, SHIPPING_METHOD_IDS } from "../services/shippingFees.js";
import {
  listUnitPrice,
  roundMoney,
  unitPriceWithBonus,
} from "../services/quantityBonus.js";
import { allocateInvoiceNumber } from "../services/orderNumbers.js";

const router = Router();

const itemSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().optional(),
  name: z.string().min(1),
  image: z.string().min(1),
  price: z.number().nonnegative(),
  quantity: z.number().int().positive().max(5000),
  color: z.string().optional(),
  size: z.string().optional(),
  brand: z.string().optional(),
});

const shippingSchema = z
  .object({
    method: z.enum(SHIPPING_METHOD_IDS).optional(),
    fullName: z.string().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.string().optional(),
  })
  .optional();

const checkoutSchema = z.object({
  email: z.string().email(),
  items: z.array(itemSchema).min(1),
  customerNote: z.string().optional(),
  shipping: shippingSchema,
});

type CheckoutItem = z.infer<typeof itemSchema>;

/**
 * Reprice lines from DB and apply product quantity bonuses.
 * Qty is summed per productId across sizes/colors. Unit price comes from
 * the variant (or base price), not the client-sent price.
 */
async function applyCatalogPricing(items: CheckoutItem[]): Promise<CheckoutItem[]> {
  const ids = [...new Set(items.map((i) => i.productId))];
  const products = await prisma.product.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      price: true,
      variants: true,
      bonusQty: true,
      bonusPercent: true,
      active: true,
    },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  const qtyByProduct = new Map<string, number>();
  for (const item of items) {
    qtyByProduct.set(
      item.productId,
      (qtyByProduct.get(item.productId) || 0) + item.quantity
    );
  }

  return items.map((item) => {
    const product = byId.get(item.productId);
    if (!product || !product.active) {
      throw new AppError(400, `Product unavailable: ${item.name}`);
    }
    const list = listUnitPrice({
      productPrice: product.price,
      variants: product.variants,
      variantId: item.variantId,
      size: item.size,
    });
    const productQty = qtyByProduct.get(item.productId) || item.quantity;
    const price = unitPriceWithBonus(
      list,
      product.bonusQty,
      product.bonusPercent,
      productQty
    );
    return { ...item, price };
  });
}

function totals(items: CheckoutItem[], shippingMethod?: string) {
  const subtotal = roundMoney(
    items.reduce((sum, i) => sum + i.price * i.quantity, 0)
  );
  const shippingFee = shippingFeeFor(shippingMethod);
  // `fee` on the order is fulfillment only. No flat checkout/service charge.
  const fee = shippingFee;
  return { subtotal, fee, shippingFee, total: roundMoney(subtotal + shippingFee) };
}

router.get(
  "/payment-config",
  asyncHandler(async (_req, res) => {
    const settings = await getStoreSettings();
    res.json({
      bank: env.bank,
      checkoutFee: 0,
      waybillFee: env.waybillFee,
      stockpileFee: env.stockpileFee,
      localPickupFee: env.localPickupFee,
      lagosDeliveryFee: env.lagosDeliveryFee,
      paystackPublicKey: settings.paystackEnabled ? env.paystackPublicKey || null : null,
      payments: {
        paystack: Boolean(settings.paystackEnabled && env.paystackSecretKey),
        bankTransfer: Boolean(settings.bankTransferEnabled),
      },
      storeName: settings.storeName,
    });
  })
);

function checkoutSessionId(req: Request) {
  const fromHeader = req.header("x-checkout-session");
  const fromBody =
    typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
  return String(fromHeader || fromBody || "").trim();
}

/** Live cart stock check so OOS items never reach payment / receipt upload. */
router.post(
  "/validate-stock",
  asyncHandler(async (req, res) => {
    const itemsRaw = Array.isArray(req.body?.items) ? req.body.items : [];
    const parsed = z.array(itemSchema).min(1).safeParse(itemsRaw);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid cart items");
    }
    const sessionId = checkoutSessionId(req);
    const issues = await getStockIssues(parsed.data, {
      exceptSessionId: sessionId || null,
    });
    res.json({
      ok: issues.length === 0,
      issues,
      message: issues[0]?.message ?? null,
    });
  })
);

/**
 * Reserve cart lines for HOLD_MINUTES while the shopper pays.
 * Other customers see those units as unavailable until the hold expires.
 */
router.post(
  "/hold",
  asyncHandler(async (req, res) => {
    const sessionId = checkoutSessionId(req);
    if (!sessionId) throw new AppError(400, "Missing checkout session");
    const itemsRaw = Array.isArray(req.body?.items) ? req.body.items : [];
    const parsed = z.array(itemSchema).min(1).safeParse(itemsRaw);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid cart items");
    }

    const issues = await getStockIssues(parsed.data, { exceptSessionId: sessionId });
    if (issues[0]) throw new AppError(400, issues[0].message);

    const hold = await replaceCheckoutHolds(
      sessionId,
      parsed.data.map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        size: i.size,
        color: i.color,
        quantity: i.quantity,
      })),
      HOLD_MINUTES
    );

    res.json({
      ok: true,
      holdMinutes: hold.holdMinutes,
      expiresAt: hold.expiresAt.toISOString(),
      message: `Items reserved for ${HOLD_MINUTES} minutes while you complete payment.`,
    });
  })
);

router.post(
  "/bank-transfer",
  optionalAuth,
  (req, res, next) => {
    uploadReceipt(req, res, (err) => {
      if (err) return next(err instanceof Error ? err : new AppError(400, "Upload failed"));
      next();
    });
  },
  asyncHandler(async (req, res) => {
    const settings = await getStoreSettings();
    if (!settings.bankTransferEnabled) {
      throw new AppError(403, "Bank transfer is currently disabled");
    }

    let shipping = req.body.shipping;
    if (typeof shipping === "string") {
      try {
        shipping = JSON.parse(shipping);
      } catch {
        shipping = undefined;
      }
    }

    let rawItems = req.body.items;
    if (typeof rawItems === "string") {
      try {
        rawItems = JSON.parse(rawItems);
      } catch {
        throw new AppError(400, "Invalid cart items payload");
      }
    }

    const parsed = checkoutSchema.safeParse({
      email: req.body.email,
      items: rawItems,
      customerNote: req.body.customerNote,
      shipping,
    });
    if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid payload");
    if (!req.file) throw new AppError(400, "Please upload proof of payment");

    const sessionId = checkoutSessionId(req);
    await assertStockAvailable(parsed.data.items, {
      exceptSessionId: sessionId || null,
    });
    const pricedItems = await applyCatalogPricing(parsed.data.items);

    const uploaded = await uploadReceiptBuffer(req.file.buffer, req.file.originalname);
    const method = parsed.data.shipping?.method;
    const { subtotal, fee, shippingFee, total } = totals(pricedItems, method);

    const email = parsed.data.email.toLowerCase();
    let userId: string | undefined;
    if (req.user?.id) {
      const byToken = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true },
      });
      userId = byToken?.id;
    }
    if (!userId) {
      const existing = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      userId = existing?.id;
    }

    const shippingPayload = {
      ...(parsed.data.shipping ?? {}),
      method: method ?? "local_pickup",
      shippingFee,
    };

    const order = await prisma.order.create({
      data: {
        userId,
        email,
        items: pricedItems as Prisma.InputJsonValue,
        subtotal,
        fee,
        total,
        paymentMethod: "bank_transfer",
        status: "pending_verification",
        receiptUrl: uploaded.url,
        customerNote: parsed.data.customerNote,
        shipping: shippingPayload as Prisma.InputJsonValue,
        invoiceNumber: await allocateInvoiceNumber(),
      },
    });

    const view = toOrderView(order);
    // Bank transfer with receipt: treat as purchased and reduce stock now.
    void decrementStockForPaidOrder(order.items)
      .then(async () => {
        if (sessionId) await releaseHolds(sessionId);
      })
      .catch((err) => console.error("stock decrement failed", err));
    void sendOrderPlacedEmails(view).catch((err) => console.error("order email failed", err));

    res.status(201).json({ order: view });
  })
);

async function createPaystackOrder(req: Request, res: Response) {
  const settings = await getStoreSettings();
  if (!settings.paystackEnabled) {
    throw new AppError(403, "Paystack is currently disabled");
  }
  if (!env.paystackSecretKey) {
    throw new AppError(503, "Paystack is not configured on the server");
  }

  const body = checkoutSchema.parse(req.body);
  const sessionId = checkoutSessionId(req);
  await assertStockAvailable(body.items, { exceptSessionId: sessionId || null });
  // Keep / refresh the 5-minute hold until Paystack payment finishes or expires.
  if (sessionId) {
    await replaceCheckoutHolds(
      sessionId,
      body.items.map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        size: i.size,
        color: i.color,
        quantity: i.quantity,
      }))
    );
  }
  const pricedItems = await applyCatalogPricing(body.items);
  const method = body.shipping?.method;
  const { subtotal, fee, shippingFee, total } = totals(pricedItems, method);

  const shippingPayload = {
    ...(body.shipping ?? {}),
    method: method ?? "local_pickup",
    shippingFee,
  };

  const email = body.email.toLowerCase();
  let userId: string | undefined;
  if (req.user?.id) {
    const byToken = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true },
    });
    userId = byToken?.id;
  }
  if (!userId) {
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    userId = existing?.id;
  }

  const order = await prisma.order.create({
    data: {
      userId,
      email,
      items: pricedItems as Prisma.InputJsonValue,
      subtotal,
      fee,
      total,
      paymentMethod: "paystack",
      status: "pending",
      customerNote: body.customerNote,
      shipping: shippingPayload as Prisma.InputJsonValue,
      invoiceNumber: await allocateInvoiceNumber(),
    },
  });

  const view = toOrderView(order);
  void sendOrderPlacedEmails(view).catch((err) => console.error("order email failed", err));

  res.status(201).json({ order: view });
}

router.post("/paystack", optionalAuth, asyncHandler(createPaystackOrder));
router.post("/paystack/create", optionalAuth, asyncHandler(createPaystackOrder));

export default router;

