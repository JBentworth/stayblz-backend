export function periodStart(when = new Date()): string {
  return `${when.getUTCFullYear()}-${String(when.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export function periodLabel(when = new Date()): string {
  return when.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
