/**
 * Encrypts/decrypts sensitive strings (broker access tokens, etc.) before
 * they touch the database. Uses AES-256-GCM with a key from the
 * TOKEN_ENCRYPTION_KEY env var.
 *
 * Generate a key once with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 * and put the output in your .env / Render environment variables as
 * TOKEN_ENCRYPTION_KEY. Treat it like a password -- if it leaks, every
 * stored broker token can be decrypted; if you lose it, every stored
 * token becomes unreadable (users will just need to reconnect their
 * broker, nothing else breaks).
 */
const crypto = require("crypto");

const ALGORITHM = "aes-256-gcm";
const KEY_HEX = process.env.TOKEN_ENCRYPTION_KEY;

if (!KEY_HEX || KEY_HEX.length !== 64) {
  console.error(
    "[crypto] TOKEN_ENCRYPTION_KEY is missing or not a 64-char hex string (32 bytes). " +
    "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
  );
}

const KEY = KEY_HEX ? Buffer.from(KEY_HEX, "hex") : null;

/**
 * Returns a single string combining iv:authTag:ciphertext (all hex),
 * so it can be stored in one TEXT column.
 */
function encrypt(plaintext) {
  if (plaintext === null || plaintext === undefined) return null;
  if (!KEY) throw new Error("TOKEN_ENCRYPTION_KEY not configured");

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decrypt(stored) {
  if (stored === null || stored === undefined) return null;
  if (!KEY) throw new Error("TOKEN_ENCRYPTION_KEY not configured");

  const [ivHex, authTagHex, dataHex] = stored.split(":");
  if (!ivHex || !authTagHex || !dataHex) {
    throw new Error("Malformed encrypted value");
  }

  const decipher = crypto.createDecipheriv(ALGORITHM, KEY, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

module.exports = { encrypt, decrypt };
