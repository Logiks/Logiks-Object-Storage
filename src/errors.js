// An error that is safe to show to API clients. Anything else is reported as a generic 500.
export class AppError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}
export const badRequest = (message, code = 'InvalidRequest') => new AppError(400, code, message);
export const unauthorized = (message = 'Authentication required', code = 'Unauthorized') => new AppError(401, code, message);
export const forbidden = (message = 'Access denied', code = 'AccessDenied') => new AppError(403, code, message);
export const notFound = (what = 'Resource', code = 'NotFound') => new AppError(404, code, `${what} not found`);
export const conflict = (message, code = 'Conflict') => new AppError(409, code, message);
export const preconditionFailed = () => new AppError(412, 'PreconditionFailed', 'A precondition on the request did not hold');
export const tooLarge = (message) => new AppError(413, 'EntityTooLarge', message);
export const quotaExceeded = (message) => new AppError(403, 'QuotaExceeded', message);
export const tooManyRequests = (retryAfter) => new AppError(429, 'SlowDown', 'Rate limit exceeded', { retryAfter });
