import type { EmailTransport } from "../../email/client";
import type { TelegramTransport } from "../../telegram/client";

export interface AdminRouteOptions {
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
}

export function isHttpsRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveClientRateLimitKey(req: Request, scope: string): string {
  const cfIp = req.headers.get("CF-Connecting-IP")?.trim();
  const xff = req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  const ip = cfIp || xff || "unknown";
  return `auth:${scope}:${ip}`;
}

/**
 * Compute the UTC ISO timestamp corresponding to 00:00:00 of "today" in the given IANA timezone.
 * Safely falls back to UTC midnight if the timezone string is invalid.
 */
export function computeStartOfDayIsoInTimezone(
  timezone: string,
  now: Date = new Date(),
): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (type: string) =>
      Number.parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
    const localAsUtcMs = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    );
    const offsetMs = localAsUtcMs - Math.floor(now.getTime() / 1000) * 1000;
    const localMidnightAsUtcMs = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      0,
      0,
      0,
    );
    return new Date(localMidnightAsUtcMs - offsetMs).toISOString();
  } catch {
    return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
}

