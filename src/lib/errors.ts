/** An error the caller should see, with the status code to send. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: unknown,
    /** A stable name for a result the screen handles, such as a sale that needs approval. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, issues?: unknown) =>
  new HttpError(400, message, issues);
export const unauthorized = (message = "Sign in to continue.") =>
  new HttpError(401, message);
export const forbidden = (message = "Your role cannot do this.") =>
  new HttpError(403, message);
export const notFound = (message = "Not found.") => new HttpError(404, message);
export const conflict = (message: string) => new HttpError(409, message);
/** The sale is valid, but a manager has to allow it before anything is saved. */
export const needsApproval = (message: string) =>
  new HttpError(409, message, undefined, "approval");
export const tooManyAttempts = (message: string) => new HttpError(429, message);
