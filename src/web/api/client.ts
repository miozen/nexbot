import type { ApiResponse } from "@shared/api";

let csrfToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function setUnauthorizedHandler(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    skipAuthRedirect?: boolean;
  } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET" && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }

  const resp = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  let parsed: ApiResponse<T> | null = null;
  try {
    parsed = (await resp.json()) as ApiResponse<T>;
  } catch {
    // non-JSON response body
  }

  if (resp.status === 401 && !options.skipAuthRedirect && onUnauthorizedCallback) {
    onUnauthorizedCallback();
  }

  if (!resp.ok || !parsed || !parsed.ok) {
    const code = parsed && !parsed.ok ? parsed.error.code : "HTTP_ERROR";
    const message =
      parsed && !parsed.ok
        ? parsed.error.message
        : `请求失败 (HTTP ${resp.status})`;
    throw new ApiClientError(resp.status, code, message);
  }

  return parsed.data;
}
