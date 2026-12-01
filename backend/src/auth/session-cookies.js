/**
 * The application session: HttpOnly accessToken / refreshToken cookies.
 *
 * SameSite: controlled by COOKIE_SAME_SITE (default 'Strict').
 *   - 'Strict': use when frontend and API share the same eTLD+1 (e.g. custom domain on Render,
 *     or Docker Compose with Nginx). Best CSRF protection.
 *   - 'None': required when frontend and API are on different eTLD+1 origins (e.g. the default
 *     *.onrender.com subdomains, which are each their own public suffix). Requires HTTPS
 *     (Secure=true), which is enforced in production automatically.
 *   - 'Lax': intermediate; suitable for same-site navigations. Rarely needed.
 *
 * Both cookies are shared by password login and Google sign-in.
 */

const env = require('../config/env');

const ACCESS_MAX_AGE_MS = 15 * 60 * 1000;
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function setSessionCookies(res, tokens) {
  const isProduction = env.NODE_ENV === 'production';
  const sameSite = env.COOKIE_SAME_SITE || 'Strict';
  // SameSite=None requires Secure=true; browsers silently reject None without Secure.
  const secure = isProduction || sameSite === 'None';
  const base = { httpOnly: true, secure, sameSite };
  res.cookie('accessToken', tokens.accessToken, { ...base, maxAge: ACCESS_MAX_AGE_MS });
  res.cookie('refreshToken', tokens.refreshToken, { ...base, maxAge: REFRESH_MAX_AGE_MS });
}

module.exports = { setSessionCookies };
