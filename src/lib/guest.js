export function encodeGuestPayload(name, phone, note) {
  const cleanName = (name || "").trim();
  const cleanPhone = (phone || "").trim();
  const cleanNote = (note || "").trim();
  if (!cleanNote) {
    return cleanPhone ? (cleanName + " | " + cleanPhone) : cleanName;
  }
  return JSON.stringify({ name: cleanName, phone: cleanPhone, note: cleanNote });
}

export function parseGuestPayload(rawNote) {
  const str = String(rawNote || "").trim();
  if (str.startsWith("{") && str.endsWith("}")) {
    try {
      const parsed = JSON.parse(str);
      return {
        name: String(parsed.name || "").trim(),
        phone: String(parsed.phone || "").trim(),
        note: String(parsed.note || "").trim()
      };
    } catch (_) {}
  }
  const idx = str.lastIndexOf(" | ");
  if (idx === -1) return { name: str, phone: "", note: "" };
  return {
    name: str.slice(0, idx).trim(),
    phone: str.slice(idx + 3).trim(),
    note: ""
  };
}
