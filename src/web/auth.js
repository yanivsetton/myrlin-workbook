/**
 * Authentication module for Claude Workspace Manager Web API.
 * Uses a simple in-memory token approach with Bearer token auth.
 *
 * - POST /api/auth/login - Validates password, returns a Bearer token
 * - POST /api/auth/logout - Invalidates the token
 * - GET  /api/auth/check - Validates current token
 *
 * Protected routes use the requireAuth middleware which checks
 * the Authorization: Bearer <token> header.
 *
 * Password is loaded from (in priority order):
 *   1. CWM_PASSWORD environment variable
 *   2. ~/.myrlin/config.json (persists across npx updates/reinstalls)
 *   3. ./state/config.json (local project config)
 *   4. Auto-generated on first run (saved to both locations)
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ─── Configuration ─────────────────────────────────────────
const TOKEN_BYTE_LENGTH = 32;
const STARTUP_TOKEN_TTL_MS = 60 * 1000; // 60 seconds
const HOME_CONFIG_DIR = path.join(os.homedir(), '.myrlin');
const HOME_CONFIG_FILE = path.join(HOME_CONFIG_DIR, 'config.json');
const LOCAL_CONFIG_DIR = path.join(__dirname, '..', '..', 'state');
const LOCAL_CONFIG_FILE = path.join(LOCAL_CONFIG_DIR, 'config.json');

// ─── Rate Limiting ─────────────────────────────────────────
// Simple in-memory rate limiter: max 5 login attempts per IP per 60 seconds
const LOGIN_RATE_LIMIT = 5;
const LOGIN_RATE_WINDOW_MS = 60 * 1000; // 1 minute
const loginAttempts = new Map(); // IP -> { count, resetAt }

/**
 * Check if a login attempt from this IP should be rate-limited.
 * @param {string} ip - Client IP address
 * @returns {{ limited: boolean, retryAfter: number }} limited flag and seconds until window resets
 */
function isRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);

  if (!entry || now > entry.resetAt) {
    // Window expired or new IP, start fresh
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_RATE_WINDOW_MS });
    return { limited: false, retryAfter: 0 };
  }

  entry.count++;
  const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
  if (entry.count > LOGIN_RATE_LIMIT) {
    return { limited: true, retryAfter };
  }
  return { limited: false, retryAfter: 0 };
}

// Clean up stale rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) {
      loginAttempts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref();

// ─── Password Management ──────────────────────────────────

/**
 * Read password from a config file, returns null if not found.
 * @param {string} filePath - Path to config.json
 * @returns {string|null}
 */
function readPasswordFromFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const config = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (config.password && typeof config.password === 'string') {
        return config.password;
      }
    }
  } catch (_) {
    // Corrupted config - skip
  }
  return null;
}

/**
 * Save password to a config file (merges with existing keys).
 * @param {string} dir - Config directory path
 * @param {string} filePath - Config file path
 * @param {string} password - Password to save
 */
function savePasswordToFile(dir, filePath, password) {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const config = {};
    try {
      if (fs.existsSync(filePath)) {
        Object.assign(config, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
      }
    } catch (_) {}
    config.password = password;
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf-8');
  } catch (err) {
    // Non-fatal: password still works in memory for this session
  }
}

/**
 * Load or generate the auth password.
 * Priority: env var > ~/.myrlin/config.json > ./state/config.json > auto-generate.
 * When auto-generating, saves to both ~/.myrlin/ and ./state/ so the password
 * persists across npx cache clears and project reinstalls.
 * @returns {string}
 */
function loadPassword() {
  // 1. Environment variable (highest priority, always wins)
  if (process.env.CWM_PASSWORD) {
    return process.env.CWM_PASSWORD;
  }

  // 2. Home directory config (~/.myrlin/config.json), persists across reinstalls
  const homePassword = readPasswordFromFile(HOME_CONFIG_FILE);
  if (homePassword) {
    // Also sync to local config so it's visible in the project
    savePasswordToFile(LOCAL_CONFIG_DIR, LOCAL_CONFIG_FILE, homePassword);
    return homePassword;
  }

  // 3. Local project config (./state/config.json)
  const localPassword = readPasswordFromFile(LOCAL_CONFIG_FILE);
  if (localPassword) {
    // Promote to home config for persistence across reinstalls
    savePasswordToFile(HOME_CONFIG_DIR, HOME_CONFIG_FILE, localPassword);
    return localPassword;
  }

  // 4. Auto-generate and save to both locations
  const generated = crypto.randomBytes(16).toString('base64url');
  savePasswordToFile(HOME_CONFIG_DIR, HOME_CONFIG_FILE, generated);
  savePasswordToFile(LOCAL_CONFIG_DIR, LOCAL_CONFIG_FILE, generated);

  console.log('');
  console.log('══════════════════════════════════════════════════');
  console.log('  Workbook auto-generated password: ' + generated);
  console.log('  Saved to: ~/.myrlin/config.json');
  console.log('  Set CWM_PASSWORD env var to override.');
  console.log('══════════════════════════════════════════════════');
  console.log('');

  return generated;
}

const AUTH_PASSWORD = loadPassword();

// In-memory set of valid tokens. Tokens survive for the lifetime of
// the server process. Device tokens are reloaded from disk on startup
// via reloadTokensFromStore() so paired devices survive restarts.
const activeTokens = new Set();

// Store getter for device activity tracking (set via setStoreGetter)
let _getStore = null;

// Debounce lastSeenAt updates: at most once per 60 seconds per device
const _lastSeenTimers = new Map();
const LAST_SEEN_DEBOUNCE_MS = 60 * 1000;

// ─── One-Time Startup Tokens ──────────────────────────────
// Map of token → { createdAt, used }. Single-use, short-lived tokens
// embedded in the startup URL so the browser can auto-login without
// exposing the actual password.
const startupTokens = new Map();

/**
 * Generate a one-time startup token for URL-based auto-login.
 * The token is single-use and expires after STARTUP_TOKEN_TTL_MS.
 * @returns {string} The generated token
 */
function generateStartupToken() {
  const token = crypto.randomBytes(TOKEN_BYTE_LENGTH).toString('hex');
  startupTokens.set(token, { createdAt: Date.now(), used: false });
  return token;
}

// Clean up expired/used startup tokens every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of startupTokens) {
    if (entry.used || now - entry.createdAt > STARTUP_TOKEN_TTL_MS) {
      startupTokens.delete(token);
    }
  }
}, 5 * 60 * 1000).unref();

// ─── Helpers ───────────────────────────────────────────────

/**
 * Generate a cryptographically random hex token.
 * @returns {string} 64-character hex string
 */
function generateToken() {
  return crypto.randomBytes(TOKEN_BYTE_LENGTH).toString('hex');
}

/**
 * Extract the Bearer token from an Authorization header value.
 * Returns null if the header is missing or malformed.
 * @param {string|undefined} headerValue - The raw Authorization header
 * @returns {string|null}
 */
function extractBearerToken(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const parts = headerValue.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return null;
  return parts[1];
}

// ─── Middleware ─────────────────────────────────────────────

/**
 * Express middleware that requires a valid Bearer token.
 * Responds with 401 if the token is missing or invalid.
 */
function requireAuth(req, res, next) {
  const token = extractBearerToken(req.headers.authorization);

  if (!token || !activeTokens.has(token)) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      code: 401,
      message: 'Valid Bearer token required. POST /api/auth/login to authenticate.',
      retryable: false,
    });
  }

  // Attach token to request for downstream use (e.g. logout)
  req.authToken = token;

  // Track device activity (debounced, updates lastSeenAt)
  if (_getStore) {
    trackDeviceActivity(token, _getStore);
  }

  next();
}

// ─── Route Setup ───────────────────────────────────────────

/**
 * Mount authentication routes on the Express app.
 * These routes are NOT protected by requireAuth - they are public.
 *
 * @param {import('express').Express} app - The Express application
 */
function setupAuth(app) {
  /**
   * POST /api/auth/login
   * Body: { password: string }
   * Returns: { success: true, token: string } or { success: false, error: string }
   */
  app.post('/api/auth/login', (req, res) => {
    // Rate limiting
    const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
    const rateCheck = isRateLimited(clientIp);
    if (rateCheck.limited) {
      res.setHeader('Retry-After', String(rateCheck.retryAfter));
      return res.status(429).json({
        error: 'RATE_LIMITED',
        code: 429,
        message: `Too many login attempts. Try again in ${rateCheck.retryAfter} seconds.`,
        retryable: true,
      });
    }

    const { password } = req.body || {};

    if (!password || typeof password !== 'string') {
      return res.status(400).json({
        error: 'BAD_REQUEST',
        code: 400,
        message: 'Missing or invalid password field in request body.',
        retryable: false,
      });
    }

    // Constant-time comparison to mitigate timing attacks
    const passwordBuffer = Buffer.from(password, 'utf-8');
    const expectedBuffer = Buffer.from(AUTH_PASSWORD, 'utf-8');
    const isValid =
      passwordBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(passwordBuffer, expectedBuffer);

    if (!isValid) {
      return res.status(403).json({
        error: 'INVALID_PASSWORD',
        code: 403,
        message: 'Invalid password.',
        retryable: false,
      });
    }

    const token = generateToken();
    activeTokens.add(token);

    return res.json({ success: true, token });
  });

  /**
   * POST /api/auth/token-login
   * Body: { token: string }
   * Exchanges a one-time startup token for a session Bearer token.
   * The startup token must exist, not be expired (60s TTL), and not already used.
   * Returns: { success: true, token: string } or { success: false, error: string }
   */
  app.post('/api/auth/token-login', (req, res) => {
    // Rate limiting (same as login)
    const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
    const rateCheck = isRateLimited(clientIp);
    if (rateCheck.limited) {
      res.setHeader('Retry-After', String(rateCheck.retryAfter));
      return res.status(429).json({
        error: 'RATE_LIMITED',
        code: 429,
        message: `Too many login attempts. Try again in ${rateCheck.retryAfter} seconds.`,
        retryable: true,
      });
    }

    const { token: startupToken } = req.body || {};

    if (!startupToken || typeof startupToken !== 'string') {
      return res.status(400).json({
        error: 'BAD_REQUEST',
        code: 400,
        message: 'Missing or invalid token field in request body.',
        retryable: false,
      });
    }

    const entry = startupTokens.get(startupToken);
    if (!entry) {
      return res.status(403).json({
        error: 'INVALID_TOKEN',
        code: 403,
        message: 'Invalid or expired startup token.',
        retryable: false,
      });
    }

    // Check expiry
    if (Date.now() - entry.createdAt > STARTUP_TOKEN_TTL_MS) {
      startupTokens.delete(startupToken);
      return res.status(403).json({
        error: 'TOKEN_EXPIRED',
        code: 403,
        message: 'Startup token has expired.',
        retryable: false,
      });
    }

    // Check single-use
    if (entry.used) {
      return res.status(403).json({
        error: 'TOKEN_USED',
        code: 403,
        message: 'Startup token has already been used.',
        retryable: false,
      });
    }

    // Mark as used and remove from map (single-use)
    startupTokens.delete(startupToken);

    // Issue a session token
    const sessionToken = generateToken();
    activeTokens.add(sessionToken);

    return res.json({ success: true, token: sessionToken });
  });

  /**
   * POST /api/auth/logout
   * Requires Authorization: Bearer <token>
   * Removes the token from the active set.
   */
  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);

    if (token) {
      activeTokens.delete(token);
    }

    return res.json({ success: true });
  });

  /**
   * GET /api/auth/check
   * Returns whether the provided Bearer token is still valid.
   */
  app.get('/api/auth/check', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    const authenticated = !!token && activeTokens.has(token);

    return res.json({ authenticated });
  });

  /**
   * POST /api/auth/refresh
   * Exchanges a valid device Bearer token for a new one.
   * Only works for device tokens (found in pairedDevices), not browser session tokens.
   * The old token is invalidated immediately; the new token has a 90-day expiry.
   *
   * Requires: Authorization: Bearer <current-device-token>
   * Returns: { token: string, expiresAt: string, deviceId: string }
   */
  app.post('/api/auth/refresh', requireAuth, (req, res) => {
    // Rate limit refresh attempts
    const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
    const rateCheck = isRateLimited(clientIp);
    if (rateCheck.limited) {
      res.setHeader('Retry-After', String(rateCheck.retryAfter));
      return res.status(429).json({
        error: 'RATE_LIMITED',
        code: 429,
        message: `Too many requests. Try again in ${rateCheck.retryAfter} seconds.`,
        retryable: true,
      });
    }

    // Only device tokens can be refreshed, not browser session tokens
    if (!_getStore) {
      return res.status(500).json({
        error: 'SERVER_ERROR',
        code: 500,
        message: 'Store not available.',
        retryable: true,
      });
    }
    const store = _getStore();
    const device = store.findDeviceByToken(req.authToken);
    if (!device) {
      return res.status(403).json({
        error: 'DEVICE_ONLY',
        code: 403,
        message: 'Token refresh is only available for paired device tokens.',
        retryable: false,
      });
    }

    // Generate new token and swap in activeTokens
    const newToken = generateToken();
    activeTokens.delete(req.authToken);
    activeTokens.add(newToken);

    // Calculate new expiry: 90 days from now
    const newExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();

    // Persist the new token in the store
    store.refreshDeviceToken(device.deviceId, newToken, newExpiresAt);

    return res.json({
      token: newToken,
      expiresAt: newExpiresAt,
      deviceId: device.deviceId,
    });
  });
}

/**
 * Check if a raw token string is valid (exists in activeTokens).
 * Used by SSE endpoint which can't use requireAuth middleware.
 * @param {string} token - The raw token string
 * @returns {boolean}
 */
function isValidToken(token) {
  return !!token && activeTokens.has(token);
}

/**
 * Register a new token in the active token set.
 * Used by the pairing module to add tokens generated during the pairing flow.
 * @param {string} token - The token to register
 */
function addToken(token) {
  activeTokens.add(token);
}

/**
 * Remove a token from the active token set.
 * Used when revoking a paired device.
 * @param {string} token
 */
function removeToken(token) {
  activeTokens.delete(token);
}

/**
 * Set the store getter function for device activity tracking.
 * Must be called before the server starts accepting requests.
 * @param {Function} fn - Function that returns the store instance
 */
function setStoreGetter(fn) {
  _getStore = fn;
}

/**
 * Update lastSeenAt for the device matching this token, debounced.
 * Only updates at most once per 60 seconds per device to avoid
 * excessive disk writes on every API request.
 * @param {string} token
 * @param {Function} getStoreFn
 */
function trackDeviceActivity(token, getStoreFn) {
  if (_lastSeenTimers.has(token)) return;
  _lastSeenTimers.set(token, true);
  setTimeout(() => _lastSeenTimers.delete(token), LAST_SEEN_DEBOUNCE_MS);

  const store = getStoreFn();
  const device = store.findDeviceByToken(token);
  if (device) {
    store.updatePairedDevice(device.deviceId, { lastSeenAt: new Date().toISOString() });
  }
}

/**
 * Reload valid device tokens from the store into the active token set.
 * Called on server startup to restore auth state after restart.
 * Also cleans up expired devices (> 90 days).
 * @param {Function} getStoreFn - Function that returns the store instance
 */
function reloadTokensFromStore(getStoreFn) {
  const store = getStoreFn();
  const removed = store.cleanExpiredDevices();
  if (removed > 0) {
    console.log(`[Auth] Cleaned ${removed} expired device token(s)`);
  }
  const devices = store.getPairedDevices();
  let loaded = 0;
  for (const device of devices) {
    if (device.token) {
      activeTokens.add(device.token);
      loaded++;
    }
  }
  if (loaded > 0) {
    console.log(`[Auth] Restored ${loaded} device token(s) from disk`);
  }
}

// ─── Exports ───────────────────────────────────────────────

module.exports = {
  setupAuth,
  requireAuth,
  isValidToken,
  generateStartupToken,
  generateToken,
  addToken,
  removeToken,
  isRateLimited,
  reloadTokensFromStore,
  setStoreGetter,
  _startupTokens: startupTokens,
};
