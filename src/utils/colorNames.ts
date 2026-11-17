/** Preset hex → readable name (matches admin color buttons). */
const KNOWN_COLOR_NAMES: Record<string, string> = {
  "#111111": "Black",
  "#000000": "Black",
  "#ffffff": "White",
  "#c9a227": "Gold",
  "#c0c0c0": "Silver",
  "#f9a8d4": "Pink",
  "#8b5e3c": "Brown",
  "#dc2626": "Red",
  "#2563eb": "Blue",
  "#4b0a6b": "Purple",
};

function isColorHex(value: string) {
  return /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value.trim());
}

/** Readable color for invoices, emails, and receipts. */
export function colorDisplayName(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "Color";
  if (!isColorHex(trimmed)) return trimmed;
  return KNOWN_COLOR_NAMES[trimmed.toLowerCase()] ?? trimmed.toUpperCase();
}
