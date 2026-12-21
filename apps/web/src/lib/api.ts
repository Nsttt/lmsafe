import { ApiError, createApiClient } from "@lmsafe/shared";

/** The single API client instance. Same origin, session cookie. */
export const api = createApiClient();

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Something went wrong";
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}
