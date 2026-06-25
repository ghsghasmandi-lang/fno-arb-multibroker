const express = require("express");
const bcrypt = require("bcryptjs");
const db = require("../db/pool");
const { signToken } = require("../middleware/auth");

const router = express.Router();

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

router.post("/signup", async (req, res) => {
  const { email, password } = req.body || {};

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Valid email is required" });
  }
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }

  try {
    const existing = await db.query("SELECT id FROM users WHERE email = $1", [email.toLowerCase()]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "An account with this email already exists" });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await db.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id",
      [email.toLowerCase(), passwordHash]
    );
    const userId = result.rows[0].id;

    // Create default settings row for this user.
    await db.query("INSERT INTO user_settings (user_id) VALUES ($1)", [userId]);

    const token = signToken(userId);
    res.status(201).json({ token, user: { id: userId, email: email.toLowerCase() } });
  } catch (err) {
    console.error("[auth] signup failed:", err.message);
    res.status(500).json({ error: "Signup failed. Please try again." });
  }
});

router.post("/login", async (req, res) => {
  const { email, password } = req.body || {};

  if (!isValidEmail(email) || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  try {
    const result = await db.query("SELECT id, password_hash FROM users WHERE email = $1", [
      email.toLowerCase(),
    ]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const user = result.rows[0];
    const matches = await bcrypt.compare(password, user.password_hash);
    if (!matches) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const token = signToken(user.id);
    res.json({ token, user: { id: user.id, email: email.toLowerCase() } });
  } catch (err) {
    console.error("[auth] login failed:", err.message);
    res.status(500).json({ error: "Login failed. Please try again." });
  }
});

module.exports = router;
