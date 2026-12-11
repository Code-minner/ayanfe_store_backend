import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { getStoreSettings, getStoreSettingsView } from "../services/settings.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import {
  requireAuth,
  requireAdmin,
  requireStaff,
  isStaffRole,
  canApprovePayments,
} from "../middleware/auth.js";
import checkoutRoutes from "./checkout.routes.js";
import { makeDocNumber, renderPrintDocument } from "../services/documents.js";
import { allocateInvoiceNumber } from "../services/orderNumbers.js";
import { sendOrderStatusEmail } from "../services/mail.js";
import { ORDER_STATUSES, toOrderView } from "../types/order.js";
import {
  deductStockForOrderOnce,
  restoreStockForOrderOnce,
} from "../services/inventory.js";

const router = Router();

router.use(checkoutRoutes);

router.get(
  "/mine",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orders = await prisma.order.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: "desc" },
    });
    res.json({ orders: orders.map(toOrderView) });
  })
);

router.get(
  "/print",
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const type = z.enum(["invoice", "waybill"]).parse(req.query.type ?? "invoice");
    const methodFilter = z
      .enum(["local_pickup", "waybill", "stockpile", "lagos_delivery", "all"])
      .optional()
      .parse(typeof req.query.method === "string" ? req.query.method : "all");
    const ids = String(req.query.ids ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const fromRaw = typeof req.query.from === "string" ? req.query.from : "";
    const toRaw = typeof req.query.to === "string" ? req.query.to : "";
    const from = fromRaw ? new Date(fromRaw) : null;
    const to = toRaw ? new Date(toRaw) : null;
    if (fromRaw && (!from || Number.isNaN(from.getTime()))) {
      throw new AppError(400, "Invalid from date");
    }
    if (toRaw && (!to || Number.isNaN(to.getTime()))) {
      throw new AppError(400, "Invalid to date");
    }
    if (to) to.setHours(23, 59, 59, 999);

    if (!ids.length && !from && !to) {
      throw new AppError(400, "Select order ids or a date range (from / to)");
    }

    const where: Prisma.OrderWhereInput = {};
    if (ids.length) {
      where.id = { in: ids };
    } else {
      if (from || to) {
        where.createdAt = {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        };
      }
    }

    // Filter by fulfillment so staff can print only local pickup, waybill, etc.
    const effectiveMethod =
      methodFilter && methodFilter !== "all"
        ? methodFilter
        : type === "waybill"
          ? "waybill"
          : null;
    if (effectiveMethod) {
      if (effectiveMethod === "waybill") {
        where.OR = [
          { shipping: { path: ["method"], equals: "waybill" } },
          { waybillNumber: { not: null } },
        ];
      } else {
        where.shipping = { path: ["method"], equals: effectiveMethod };
      }
    }

    const orders = await prisma.order.findMany({
      where,
      orderBy: { createdAt: "asc" },
      take: 5000,
    });
    if (orders.length === 0) throw new AppError(404, "No orders found for print");

    const updated = [];
    for (const order of orders) {
      const data: { invoiceNumber?: string; waybillNumber?: string } = {};
      if (!order.invoiceNumber) data.invoiceNumber = await allocateInvoiceNumber();
      if (type === "waybill" && !order.waybillNumber) data.waybillNumber = makeDocNumber("WB");
      updated.push(
        Object.keys(data).length
          ? await prisma.order.update({ where: { id: order.id }, data })
          : order
      );
    }

    const settings = await getStoreSettingsView();
    const html = renderPrintDocument(updated.map(toOrderView), settings, type);
    res.type("html").send(html);
  })
);

router.get(
  "/",
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const statusRaw =
      typeof req.query.status === "string" && req.query.status !== "all"
        ? req.query.status
        : "";
    // Support one status or comma-separated list (e.g. pending,pending_verification).
    const statusList = statusRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => z.enum(ORDER_STATUSES).parse(s));

    const limitRaw = Number(req.query.limit);
    const take =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), 10000)
        : 5000;

    const where =
      statusList.length === 1
        ? { status: statusList[0] }
        : statusList.length > 1
          ? { status: { in: statusList } }
          : {};

    const orders = await prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take,
      include: {
        user: { select: { name: true, firstName: true, lastName: true } },
      },
    });
    res.json({ orders: orders.map(toOrderView), totalReturned: orders.length });
  })
);

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findUnique({
      where: { id: String(req.params.id) },
      include: {
        user: { select: { name: true, firstName: true, lastName: true } },
      },
    });
    if (!order) throw new AppError(404, "Order not found");
    if (!isStaffRole(req.user!.role) && order.userId !== req.user!.id) {
      throw new AppError(403, "Not allowed");
    }
    res.json({ order: toOrderView(order) });
  })
);

/** Same print HTML as admin invoices, for the buying customer. */
router.get(
  "/:id/invoice",
  requireAuth,
  asyncHandler(async (req, res) => {
    let order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new AppError(404, "Order not found");
    if (!isStaffRole(req.user!.role) && order.userId !== req.user!.id) {
      throw new AppError(403, "Not allowed");
    }
    if (!order.invoiceNumber) {
      order = await prisma.order.update({
        where: { id: order.id },
        data: { invoiceNumber: await allocateInvoiceNumber() },
      });
    }
    const settings = await getStoreSettingsView();
    const html = renderPrintDocument([toOrderView(order)], settings, "invoice");
    res.type("html").send(html);
  })
);

router.patch(
  "/:id/status",
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const status = z.enum(ORDER_STATUSES).parse(req.body.status);
    if (
      (status === "paid" || status === "failed") &&
      !canApprovePayments(req.user!.role)
    ) {
      throw new AppError(
        403,
        "Only an Accountant or Super Admin can approve or reject payments"
      );
    }
    const existing = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!existing) throw new AppError(404, "Order not found");

    const previous = existing.status;
    const order = await prisma.order.update({
      where: { id: existing.id },
      data: {
        status,
        invoiceNumber: existing.invoiceNumber ?? (await allocateInvoiceNumber()),
        waybillNumber:
          status === "shipped"
            ? existing.waybillNumber ?? makeDocNumber("WB")
            : existing.waybillNumber,
      },
    });

    // Bank transfer orders already deducted at placement; stockDeducted makes this a no-op.
    if (status === "paid") {
      void deductStockForOrderOnce(order.id).catch((err) =>
        console.error("stock decrement failed", err)
      );
    } else if (status === "cancelled" || status === "failed") {
      void restoreStockForOrderOnce(order.id).catch((err) =>
        console.error("stock restore failed", err)
      );
    }

    const view = toOrderView(order);
    void sendOrderStatusEmail(view, previous).catch((err) =>
      console.error("status email failed", err)
    );

    res.json({ order: view });
  })
);

router.patch(
  "/:id/shipping",
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const shipping = z
      .object({
        method: z.enum(["local_pickup", "waybill", "stockpile", "lagos_delivery"]).optional(),
        fullName: z.string().optional(),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        phone: z.string().optional(),
        email: z.string().optional(),
        address: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        country: z.string().optional(),
        shippingFee: z.number().optional(),
      })
      .parse(req.body);

    try {
      const order = await prisma.order.update({
        where: { id: String(req.params.id) },
        data: { shipping: shipping as Prisma.InputJsonValue },
      });
      res.json({ order: toOrderView(order) });
    } catch {
      throw new AppError(404, "Order not found");
    }
  })
);

export default router;

