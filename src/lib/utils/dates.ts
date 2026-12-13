export function formatDisplayDateTime(iso: string | null | undefined): string {
  if (!iso) {
    return "Not scheduled";
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "Not scheduled";
  }

  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatDisplayDate(iso: string | null | undefined): string {
  if (!iso) {
    return "—";
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }

  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  const pad = (num: number) => String(num).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function isFollowUpDue(
  iso: string | null | undefined,
  status: string,
  referenceNow: Date = new Date()
): boolean {
  if (!iso || status === "won" || status === "lost") {
    return false;
  }

  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) {
    return false;
  }

  const endOfToday = new Date(referenceNow);
  endOfToday.setHours(23, 59, 59, 999);
  return ms <= endOfToday.getTime();
}
