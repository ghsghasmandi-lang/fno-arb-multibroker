/**
 * App-level authentication (separate from broker authentication).
 * Users sign up / log in to YOUR app with email+password, get a JWT,
 * and send it as "Authorization: Bearer <token>" on every API call.
 * That JWT is what the Android app stores and reuses.
 */
const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = "30d"; // long-lived so the Android app stays logged in

if (!JWT_SECRET) {
  console.error(
    "[auth] JWT_SECRET is not set. Generate one with: " +
    "node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
  );
}

function signToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

/**
 * Express middleware: verifies the Bearer token and attaches req.userId.
 * Responds 401 if missing/invalid so route handlers can assume req.userId
 * is always present.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ error: "Missing or malformed Authorization header" });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.userId;
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

module.exports = { signToken, requireAuth };
