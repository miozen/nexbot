import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiErrorBody, ApiErrorCode, ApiSuccess } from "../../shared/api";

export class AppHttpError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: ApiErrorCode;
  public readonly retryable: boolean;

  constructor(
    status: ContentfulStatusCode,
    code: ApiErrorCode,
    message: string,
    retryable = false,
  ) {
    super(message);
    this.name = "AppHttpError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function successEnvelope<T>(data: T, requestId: string): ApiSuccess<T> {
  return {
    ok: true,
    data,
    requestId,
  };
}

export function errorEnvelope(
  code: ApiErrorCode,
  message: string,
  requestId: string,
  retryable = false,
): ApiErrorBody {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable,
      requestId,
    },
  };
}

export function jsonErrorResponse(
  c: Context,
  status: ContentfulStatusCode,
  code: ApiErrorCode,
  message: string,
  requestId: string,
  retryable = false,
): Response {
  return c.json(errorEnvelope(code, message, requestId, retryable), status);
}
