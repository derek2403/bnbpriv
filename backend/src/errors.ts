/** A request the API turns away, with the HTTP status to answer and any extra fields for the reply body. */
export class RequestError extends Error {
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
