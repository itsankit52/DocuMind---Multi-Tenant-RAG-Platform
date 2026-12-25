const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const env = require('./config/env');
const AppError = require('./utils/AppError');
const authRoutes = require('./auth/auth.controller');
const orgRoutes = require('./organizations/org.controller');
const invitationRoutes = require('./invitations/invitation.controller');
const googleAuthRoutes = require('./auth/google.controller');
const passwordRoutes = require('./auth/password.controller');
const documentRoutes = require('./documents/document.controller');
const ragRoutes = require('./rag/rag.controller');
const conversationRoutes = require('./conversations/conversation.controller');
const authMiddleware = require('./middleware/auth');
const tenantMiddleware = require('./middleware/tenant');
const rateLimiter = require('./middleware/rate-limiter');
const { apiUserRateLimiter } = require('./middleware/user-rate-limit');
const { createErrorHandler, developmentDiagnosticsEnabled } = require('./middleware/error-handler');
const { requestContext, tagRoute, httpMetrics, metricsHandler } = require('./observability/http');
const { createHealthRouter } = require('./observability/health');

const app = express();
// Do not advertise the framework (X-Powered-By: Express).
app.disable('x-powered-by');

// Behind Nginx (production) req.ip must come from X-Forwarded-For, limited to the configured
// number of trusted hops so clients cannot spoof their address to evade rate limits.
app.set('trust proxy', env.TRUST_PROXY);

// Correlation ID (X-Request-Id) + async log context, then request metrics / access log.
// Registered first so every request — including CORS preflights and 404s — is observed.
app.use(requestContext);
app.use(httpMetrics);
// Audit SEC-06: logs once per process how many X-Forwarded-For entries arrive (counts only)
app.use(require('./middleware/proxy-hops').createProxyHopsProbe({ trustProxy: env.TRUST_PROXY }));

// Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // The API serves JSON, SSE and file downloads only: nothing it returns may run scripts or be
  // framed, and it never needs to send a Referer onward.
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// CORS Configuration
app.use(cors({
  // Comma-separated allow-list (never '*' in production; enforced in config/env.js)
  origin: env.CORS_ORIGIN.includes(',') ? env.CORS_ORIGIN.split(',').map(o => o.trim()) : env.CORS_ORIGIN,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Organization-Id', 'X-Tenant-Id', 'X-Request-Id', 'Idempotency-Key'],
  // Browsers otherwise forget a preflight after ~5 s, so nearly every cross-origin API call paid a
  // second round trip. 2 h is the longest Chrome honours; the cache is per URL and per origin.
  maxAge: 7200,
}));

// Cross-site request forgery guard. Session cookies are SameSite=None in the split-domain Render
// deployment, so a browser on another site would attach them to a form POST. Browsers always send
// Origin on cross-site POST/PUT/PATCH/DELETE: such a request is accepted only from an allowed
// frontend origin. Requests without Origin (server-to-server, CLI, tests) are unaffected.
const allowedOrigins = new Set(env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean));
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  // '*' can only be configured outside production (env.js rejects it there)
  if (origin === undefined || allowedOrigins.has(origin) || allowedOrigins.has('*')) return next();
  return next(new AppError('Cross-site request blocked.', 403));
});

app.use(express.json({ limit: '1mb' }));
// Audit BE-12: no signed cookies are used (session cookies are HttpOnly JWTs), so no secret.
app.use(cookieParser());

// Health: GET /health (Step 4 contract), /health/live, /health/ready
app.use('/health', tagRoute, createHealthRouter());

// Prometheus scrape endpoint (token or private-network only; see observability/http.js)
app.get('/metrics', metricsHandler);

const ragRateLimiter = rateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  memoryFallback: true, // Phase 5.2 (M3): keep a limit while Redis is unreachable
  // Audit BE-09: per user within the organization (was per organization: one member could use
  // up everyone's allowance)
  keyGenerator: (req) => `ratelimit:rag:${req.tenantId || 'none'}:${req.user.id}:${rateLimiter.routeKey(req)}`,
});

// Routes
// (tagRoute only records the mount path for low-cardinality metric labels)
app.use('/api/auth/google', tagRoute, googleAuthRoutes);
app.use('/api/auth', tagRoute, authRoutes);
app.use('/api/auth', tagRoute, passwordRoutes); // audit SEC-04: reset + change
// apiUserRateLimiter (audit BE-09): general per-user limit after authentication
app.use('/api/organizations', tagRoute, authMiddleware, apiUserRateLimiter, orgRoutes);
app.use('/api/invitations', tagRoute, authMiddleware, apiUserRateLimiter, invitationRoutes);
app.use('/api/documents', tagRoute, authMiddleware, apiUserRateLimiter, tenantMiddleware, documentRoutes);
app.use('/api/rag', tagRoute, authMiddleware, apiUserRateLimiter, tenantMiddleware, ragRateLimiter, ragRoutes);
app.use('/api/conversations', tagRoute, authMiddleware, apiUserRateLimiter, tenantMiddleware, conversationRoutes);

// Protected Tenant Test Endpoint (Step 4 Requirement: GET /api/test/tenant) — diagnostics only,
// never mounted in production.
if (env.NODE_ENV !== 'production') app.get('/api/test/tenant', authMiddleware, tenantMiddleware, (req, res) => {
  res.status(200).json({
    status: 'success',
    data: {
      user: {
        id: req.user.id,
        email: req.user.email,
        fullName: req.user.full_name,
      },
      tenantId: res.locals.tenantId,
      role: res.locals.userRole,
    },
  });
});

// 404 Handler — path only: the query string (e.g. ?token=…) is never reflected to the client
app.use((req, res, next) => {
  next(new AppError(`Can't find ${req.path} on this server!`, 404));
});

// Centralized Error Handler (src/middleware/error-handler.js). Detailed diagnostics only when
// the process environment explicitly sets NODE_ENV=development (read after env.js loaded
// .env) — never from the NODE_ENV default, and never from anything in a request.
app.use(createErrorHandler({ developmentDiagnostics: developmentDiagnosticsEnabled(process.env.NODE_ENV) }));

module.exports = app;

