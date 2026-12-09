const jwt = require('jsonwebtoken');
const env = require('../config/env');
const userRepo = require('../repositories/user.repository');
const AppError = require('../utils/AppError');

async function authMiddleware(req, res, next) {
  let token = req.cookies && req.cookies.accessToken;

  if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return next(new AppError('You are not logged in. Please log in to continue.', 401));
  }

  try {
    // Fixed algorithm. Access tokens carry typ 'access' (older ones, valid for at most 15 minutes
    // after deploy, carry none); a refresh token is never accepted here.
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });
    if (decoded.typ !== undefined && decoded.typ !== 'access') throw new Error('wrong token type');
    if (typeof decoded.userId !== 'string') throw new Error('malformed token');
    const user = await userRepo.findById(decoded.userId);

    if (!user || user.status !== 'active') {
      return next(new AppError('The user associated with this token no longer exists or is inactive.', 401));
    }

    req.user = user;
    next();
  } catch (err) {
    // Phase 3.2: a bounded database wait (no free pooled connection, statement or lock timeout)
    // is a retryable 503/409, not a reason to log the user out.
    const limit = AppError.fromDatabaseLimit(err);
    if (limit) return next(limit);
    return next(new AppError('Invalid or expired token. Please log in again.', 401));
  }
}

module.exports = authMiddleware;
