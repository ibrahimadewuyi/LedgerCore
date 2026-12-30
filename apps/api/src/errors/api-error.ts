/** A refusal with its own status and code. The message is sent to the caller, so it never repeats their input. */
export class ApiError extends Error {
  override name = 'ApiError';
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
