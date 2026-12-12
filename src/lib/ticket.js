export function formatTicket(prefix, num) {
  return (prefix || "A").toUpperCase() + "-" + String(num).padStart(3, "0");
}
