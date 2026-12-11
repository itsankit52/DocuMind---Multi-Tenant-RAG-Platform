class AppError extends Error {
  /**
   * @param {string} message      client-safe message
   * @param {number} statusCode   HTTP status
   * @param {string} [errorCode]  optional stable machine-readable code (e.g. ALREADY_ORGANIZATION_MEMBER),
   *                              returned to clients as `code`. Kept separate from `code`, which
   *                              holds PostgreSQL SQLSTATEs on driver errors.
   */
  constructor(message, statusCode, errorCode) {
    super(message);
    this.statusCode = statusCode;
    if (errorCode) this.errorCode = errorCode;
    this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
    this.isOperational = true;

    Error.captureStackTrace(this, this.constructor);
  }

  /**
   * Normalize an unknown error for the client. AppErrors pass through; known Postgres
   * errors map to safe 4xx messages; anything else gets the generic fallback so driver /
   * constraint text never reaches the response body.
   */
  static from(err, fallbackMessage = 'Internal server error', fallbackStatus = 500) {
    if (err instanceof AppError) return err;
    if (err && err.code === '23505') return new AppError('Resource already exists.', 409);
    if (err && err.code === '22P02') return new AppError('Invalid identifier format.', 400);
    // Audit BE-05: a value longer than its column (string_data_right_truncation)
    if (err && err.code === '22001') return new AppError('A value is too long.', 400);
    const bounded = AppError.fromDatabaseLimit(err);
    if (bounded) return bounded;
    const wrapped = new AppError(fallbackMessage, fallbackStatus);
    wrapped.cause = err;
    return wrapped;
  }

  /**
   * Phase 3.2 (H3/H4): the database bounds that replace an indefinite wait. Returns a retryable
   * client-safe AppError, or null for anything else. The SQLSTATE stays in `code` (server logs
   * only; never sent to clients) and the driver error in `cause`.
   *  - 55P03 lock_not_available (lock_timeout expired)       → 409
   *  - 57014 query_canceled (statement_timeout expired)      → 503
   *  - pg-pool "timeout exceeded when trying to connect"     → 503
   */
  static fromDatabaseLimit(err) {
    if (!err || typeof err !== 'object' || err instanceof AppError) return null;
    let mapped = null;
    if (err.code === '55P03') {
      mapped = new AppError('The resource is busy. Please retry.', 409);
    } else if (err.code === '57014') {
      mapped = new AppError('The request took too long. Please retry.', 503);
    } else if (err.message === 'timeout exceeded when trying to connect') {
      mapped = new AppError('The service is busy. Please retry shortly.', 503);
    }
    if (!mapped) return null;
    if (typeof err.code === 'string') mapped.code = err.code;
    mapped.cause = err;
    return mapped;
  }

  /** Human-readable message from a failed zod safeParse result. */
  static fromZod(zodError) {
    return new AppError(zodError.issues.map(i => i.message).join(', '), 400);
  }
}

module.exports = AppError;
