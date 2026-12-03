import type { Order, OrderStatus, Settings } from "../generated/prisma/client.js";

export const ORDER_STATUSES = [
  "pending",
  "pending_verification",
  "on_hold",
  "paid",
  "processing",
  "shipped",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly OrderStatus[];

export type OrderItem = {
  productId?: string;
  variantId?: string;
  name: string;
  image: string;
  price: number;
  quantity: number;
  color?: string;
  size?: string;
  brand?: string;
};

export type ShippingInfo = {
  method?: "local_pickup" | "waybill" | "stockpile" | "lagos_delivery" | string;
  fullName?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string;
  address?: string;
  city?: string;
  state?: string;
  country?: string;
  shippingFee?: number;
};

export type OrderView = Omit<Order, "items" | "shipping"> & {
  _id: string;
  items: OrderItem[];
  shipping: ShippingInfo | null;
  customerName?: string;
};

export type SettingsView = Settings & {
  payments: { paystack: boolean; bankTransfer: boolean };
};

export function parseItems(items: unknown): OrderItem[] {
  if (!Array.isArray(items)) return [];
  return items as OrderItem[];
}

export function parseShipping(shipping: unknown): ShippingInfo | null {
  if (!shipping || typeof shipping !== "object") return null;
  return shipping as ShippingInfo;
}

type OrderWithOptionalUser = Order & {
  user?: {
    name?: string | null;
    firstName?: string | null;
    lastName?: string | null;
  } | null;
};

export function toOrderView(order: OrderWithOptionalUser): OrderView {
  const { user, ...rest } = order;
  const shipping = parseShipping(order.shipping);
  const fromShipping =
    shipping?.fullName?.trim() ||
    [shipping?.firstName, shipping?.lastName].filter(Boolean).join(" ").trim();
  const fromUser =
    user?.name?.trim() ||
    [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();
  const customerName = fromShipping || fromUser || undefined;
  return {
    ...rest,
    _id: order.id,
    items: parseItems(order.items),
    shipping,
    ...(customerName ? { customerName } : {}),
  };
}

export function toSettingsView(settings: Settings): SettingsView {
  return {
    ...settings,
    payments: {
      paystack: settings.paystackEnabled,
      bankTransfer: settings.bankTransferEnabled,
    },
  };
}

