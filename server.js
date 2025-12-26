const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { neon } = require("@neondatabase/serverless");
const { drizzle } = require("drizzle-orm/neon-http");
const { eq, and, or, inArray, notInArray, ilike, desc } = require("drizzle-orm");
const stripe = require("stripe")(
  process.env.STRIPE_SECRET_KEY || "sk_test_YOUR_KEY_HERE",
);
const multer = require("multer");
const fs = require("fs").promises;
const { v4: uuidv4 } = require("uuid");
const sgMail = require("@sendgrid/mail");
const speakeasy = require("speakeasy");
const QRCode = require("qrcode");

// SendGrid Integration - Replit Connector
async function getSendGridClient() {
  const hostname = process.env.REPLIT_CONNECTORS_HOSTNAME;
  const xReplitToken = process.env.REPL_IDENTITY 
    ? 'repl ' + process.env.REPL_IDENTITY 
    : process.env.WEB_REPL_RENEWAL 
    ? 'depl ' + process.env.WEB_REPL_RENEWAL 
    : null;

  if (!xReplitToken || !hostname) {
    console.log('SendGrid: Replit connector not available');
    return null;
  }

  try {
    const response = await fetch(
      'https://' + hostname + '/api/v2/connection?include_secrets=true&connector_names=sendgrid',
      {
        headers: {
          'Accept': 'application/json',
          'X_REPLIT_TOKEN': xReplitToken
        }
      }
    );
    const data = await response.json();
    const connectionSettings = data.items?.[0];

    if (!connectionSettings || !connectionSettings.settings?.api_key || !connectionSettings.settings?.from_email) {
      console.log('SendGrid: Connection not configured');
      return null;
    }

    sgMail.setApiKey(connectionSettings.settings.api_key);
    return {
      client: sgMail,
      fromEmail: connectionSettings.settings.from_email
    };
  } catch (error) {
    console.error('SendGrid: Failed to get credentials', error);
    return null;
  }
}

// Import schema
const schema = require("./shared/schema");

// Initialize database
const sql = neon(process.env.DATABASE_URL);
const db = drizzle(sql, { schema });

// JWT Secret
const JWT_SECRET =
  process.env.JWT_SECRET || "your-secret-key-change-in-production";

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "public/uploads")));

// Store for active socket connections
const activeUsers = new Map(); // socketId -> { userId, username, roomId }
const activeRooms = new Map(); // roomId -> Set of socket IDs

// ==================== Rate Limiting ====================
// Rate limiter stores: Maps of userId -> { timestamps: [], resetTime: null }
const messageRateLimiter = {
  perRoom: new Map(), // key: `${userId}-${roomId}` -> { timestamps: number[] }
  overall: new Map(), // key: `${userId}` -> { timestamps: number[] }
};
const authRateLimiter = new Map(); // key: IP address -> { timestamps: number[], blockedUntil: null }

// Rate limit configurations
const RATE_LIMITS = {
  messagesPerRoom: { count: 10, windowMs: 10000 }, // 10 messages per 10 seconds per room
  messagesOverall: { count: 50, windowMs: 60000 }, // 50 messages per minute overall
  authAttempts: { count: 5, windowMs: 60000 }, // 5 attempts per minute
};

// Clean up old timestamps from rate limiter
function cleanupTimestamps(timestamps, windowMs) {
  const now = Date.now();
  return timestamps.filter(ts => now - ts < windowMs);
}

// Check if action is rate limited and return rate limit info
function checkRateLimit(key, limiterMap, limit) {
  const now = Date.now();
  let data = limiterMap.get(key);
  
  if (!data) {
    data = { timestamps: [] };
    limiterMap.set(key, data);
  }
  
  // Clean up old timestamps
  data.timestamps = cleanupTimestamps(data.timestamps, limit.windowMs);
  
  if (data.timestamps.length >= limit.count) {
    const oldestTimestamp = data.timestamps[0];
    const resetTime = oldestTimestamp + limit.windowMs;
    const retryAfter = Math.ceil((resetTime - now) / 1000);
    return { limited: true, retryAfter, resetTime };
  }
  
  return { limited: false };
}

// Record an action for rate limiting
function recordAction(key, limiterMap) {
  let data = limiterMap.get(key);
  if (!data) {
    data = { timestamps: [] };
    limiterMap.set(key, data);
  }
  data.timestamps.push(Date.now());
}

// Check message rate limits (both per-room and overall)
function checkMessageRateLimit(userId, roomId) {
  const perRoomKey = `${userId}-${roomId}`;
  
  // Check per-room limit
  const perRoomCheck = checkRateLimit(perRoomKey, messageRateLimiter.perRoom, RATE_LIMITS.messagesPerRoom);
  if (perRoomCheck.limited) {
    return { limited: true, type: 'room', retryAfter: perRoomCheck.retryAfter, resetTime: perRoomCheck.resetTime };
  }
  
  // Check overall limit
  const overallCheck = checkRateLimit(userId.toString(), messageRateLimiter.overall, RATE_LIMITS.messagesOverall);
  if (overallCheck.limited) {
    return { limited: true, type: 'overall', retryAfter: overallCheck.retryAfter, resetTime: overallCheck.resetTime };
  }
  
  return { limited: false };
}

// Record message for rate limiting
function recordMessageAction(userId, roomId) {
  const perRoomKey = `${userId}-${roomId}`;
  recordAction(perRoomKey, messageRateLimiter.perRoom);
  recordAction(userId.toString(), messageRateLimiter.overall);
}

// Express middleware for auth rate limiting
function authRateLimitMiddleware(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const rateCheck = checkRateLimit(ip, authRateLimiter, RATE_LIMITS.authAttempts);
  
  if (rateCheck.limited) {
    return res.status(429).json({ 
      error: 'Too many attempts. Please try again later.',
      retryAfter: rateCheck.retryAfter,
      resetTime: rateCheck.resetTime
    });
  }
  
  // Record this attempt
  recordAction(ip, authRateLimiter);
  next();
}

// Periodic cleanup of rate limiter data (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  
  // Cleanup per-room message rate limiter
  for (const [key, data] of messageRateLimiter.perRoom.entries()) {
    data.timestamps = cleanupTimestamps(data.timestamps, RATE_LIMITS.messagesPerRoom.windowMs);
    if (data.timestamps.length === 0) {
      messageRateLimiter.perRoom.delete(key);
    }
  }
  
  // Cleanup overall message rate limiter
  for (const [key, data] of messageRateLimiter.overall.entries()) {
    data.timestamps = cleanupTimestamps(data.timestamps, RATE_LIMITS.messagesOverall.windowMs);
    if (data.timestamps.length === 0) {
      messageRateLimiter.overall.delete(key);
    }
  }
  
  // Cleanup auth rate limiter
  for (const [key, data] of authRateLimiter.entries()) {
    data.timestamps = cleanupTimestamps(data.timestamps, RATE_LIMITS.authAttempts.windowMs);
    if (data.timestamps.length === 0) {
      authRateLimiter.delete(key);
    }
  }
}, 5 * 60 * 1000);

// Multer configuration for file uploads
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    const dir =
      file.fieldname === "video"
        ? "public/uploads/videos"
        : "public/uploads/thumbnails";
    await fs.mkdir(dir, { recursive: true }).catch((err) => {});
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${uuidv4()}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500MB limit for videos
  },
});

// Chat file upload configuration
const chatFileStorage = multer.diskStorage({
  destination: async (req, file, cb) => {
    const dir = "public/uploads/files";
    await fs.mkdir(dir, { recursive: true }).catch((err) => {});
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${uuidv4()}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const chatFileUpload = multer({
  storage: chatFileStorage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit for chat files
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml',
      'application/pdf',
      'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain', 'text/csv',
      'application/zip', 'application/x-rar-compressed'
    ];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('File type not allowed'), false);
    }
  }
});

// ==================== Authentication Endpoints ====================

// Register endpoint
app.post("/api/auth/register", authRateLimitMiddleware, async (req, res) => {
  try {
    const { username, email, password, displayName } = req.body;

    // Validate input
    if (!username || !email || !password) {
      return res
        .status(400)
        .json({ error: "Username, email and password are required" });
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Invalid email format" });
    }

    // Check if user exists (by username or email)
    const existingUser = await db
      .select()
      .from(schema.users)
      .where(or(
        eq(schema.users.username, username),
        eq(schema.users.email, email)
      ))
      .limit(1);

    if (existingUser.length > 0) {
      if (existingUser[0].email === email) {
        return res.status(409).json({ error: "Email already registered" });
      }
      return res.status(409).json({ error: "Username already exists" });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const [newUser] = await db
      .insert(schema.users)
      .values({
        username,
        email,
        password: hashedPassword,
        displayName: displayName || username,
        isCreator: false,
      })
      .returning();

    // Generate JWT token
    const token = jwt.sign(
      { userId: newUser.id, username: newUser.username },
      JWT_SECRET,
      { expiresIn: "7d" },
    );

    res.json({
      success: true,
      user: {
        id: newUser.id,
        username: newUser.username,
        displayName: newUser.displayName,
        isCreator: newUser.isCreator,
      },
      token,
    });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(500).json({ error: "Failed to register user" });
  }
});

// Login endpoint
app.post("/api/auth/login", authRateLimitMiddleware, async (req, res) => {
  try {
    const { username, password, twoFactorCode } = req.body;

    // Validate input
    if (!username || !password) {
      return res
        .status(400)
        .json({ error: "Username and password are required" });
    }

    // Find user
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, username))
      .limit(1);

    if (!user) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password);
    if (!isValidPassword) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Check if 2FA is enabled
    if (user.twoFactorEnabled && user.twoFactorSecret) {
      if (!twoFactorCode) {
        return res.status(200).json({
          requires2FA: true,
          message: "Two-factor authentication code required",
        });
      }

      // Verify the 2FA code
      const verified = speakeasy.totp.verify({
        secret: user.twoFactorSecret,
        encoding: "base32",
        token: twoFactorCode,
        window: 1,
      });

      if (!verified) {
        return res.status(401).json({ error: "Invalid 2FA code" });
      }
    }

    // Generate JWT token
    const token = jwt.sign(
      { userId: user.id, username: user.username },
      JWT_SECRET,
      { expiresIn: "7d" },
    );

    res.json({
      success: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        isCreator: user.isCreator,
      },
      token,
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Failed to login" });
  }
});

// Verify token endpoint
app.get("/api/auth/verify", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "No token provided" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Get updated user info
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      valid: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        isCreator: user.isCreator,
      },
    });
  } catch (error) {
    res.status(401).json({ valid: false, error: "Invalid token" });
  }
});

// ==================== Two-Factor Authentication Endpoints ====================

// Setup 2FA - generates secret and QR code
app.post("/api/auth/2fa/setup", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    // Get user
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // Generate a new secret
    const secret = speakeasy.generateSecret({
      name: `Chat-Link:${user.username}`,
      issuer: "Chat-Link",
    });

    // Store the secret temporarily (not enabled until verified)
    await db
      .update(schema.users)
      .set({ twoFactorSecret: secret.base32 })
      .where(eq(schema.users.id, decoded.userId));

    // Generate QR code as data URL
    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);

    res.json({
      success: true,
      secret: secret.base32,
      qrCode: qrCodeUrl,
      otpauthUrl: secret.otpauth_url,
    });
  } catch (error) {
    console.error("2FA setup error:", error);
    res.status(500).json({ error: "Failed to setup 2FA" });
  }
});

// Verify 2FA code and enable 2FA
app.post("/api/auth/2fa/verify", async (req, res) => {
  try {
    const { code } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!code) {
      return res.status(400).json({ error: "Verification code required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    // Get user with secret
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    if (!user.twoFactorSecret) {
      return res.status(400).json({ error: "2FA setup not initiated. Please setup 2FA first." });
    }

    // Verify the code
    const verified = speakeasy.totp.verify({
      secret: user.twoFactorSecret,
      encoding: "base32",
      token: code,
      window: 1,
    });

    if (!verified) {
      return res.status(400).json({ error: "Invalid verification code" });
    }

    // Enable 2FA
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, decoded.userId));

    res.json({
      success: true,
      message: "Two-factor authentication enabled successfully",
    });
  } catch (error) {
    console.error("2FA verify error:", error);
    res.status(500).json({ error: "Failed to verify 2FA" });
  }
});

// Disable 2FA
app.post("/api/auth/2fa/disable", async (req, res) => {
  try {
    const { password } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!password) {
      return res.status(400).json({ error: "Password required to disable 2FA" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    // Get user
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password);
    if (!isValidPassword) {
      return res.status(401).json({ error: "Invalid password" });
    }

    // Disable 2FA and clear secret
    await db
      .update(schema.users)
      .set({ 
        twoFactorEnabled: false,
        twoFactorSecret: null,
      })
      .where(eq(schema.users.id, decoded.userId));

    res.json({
      success: true,
      message: "Two-factor authentication disabled",
    });
  } catch (error) {
    console.error("2FA disable error:", error);
    res.status(500).json({ error: "Failed to disable 2FA" });
  }
});

// Get 2FA status
app.get("/api/auth/2fa/status", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const [user] = await db
      .select({
        twoFactorEnabled: schema.users.twoFactorEnabled,
      })
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      enabled: user.twoFactorEnabled || false,
    });
  } catch (error) {
    console.error("2FA status error:", error);
    res.status(500).json({ error: "Failed to get 2FA status" });
  }
});

// ==================== Profile Management Endpoints ====================

// Get user profile
app.get("/api/profile", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const [user] = await db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        email: schema.users.email,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
        bio: schema.users.bio,
        status: schema.users.status,
        isCreator: schema.users.isCreator,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json(user);
  } catch (error) {
    console.error("Get profile error:", error);
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});

// Update user profile
app.put("/api/profile", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const { displayName, avatar, bio, status } = req.body;

    // Validate status
    const validStatuses = ["online", "away", "busy", "offline"];
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }

    // Update user profile
    const [updatedUser] = await db
      .update(schema.users)
      .set({
        displayName: displayName || undefined,
        avatar: avatar || undefined,
        bio: bio !== undefined ? bio : undefined,
        status: status || undefined,
      })
      .where(eq(schema.users.id, decoded.userId))
      .returning({
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
        bio: schema.users.bio,
        status: schema.users.status,
      });

    if (!updatedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      success: true,
      user: updatedUser,
    });
  } catch (error) {
    console.error("Update profile error:", error);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// Get another user's public profile
app.get("/api/profile/:userId", async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);

    const [user] = await db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
        bio: schema.users.bio,
        status: schema.users.status,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json(user);
  } catch (error) {
    console.error("Get public profile error:", error);
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});

// ==================== User Blocking Endpoints ====================

// Block a user
app.post("/api/users/:userId/block", async (req, res) => {
  try {
    const blockedId = parseInt(req.params.userId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    if (decoded.userId === blockedId) {
      return res.status(400).json({ error: "Cannot block yourself" });
    }

    // Check if user exists
    const [targetUser] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, blockedId))
      .limit(1);

    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }

    // Check if already blocked
    const [existingBlock] = await db
      .select()
      .from(schema.blockedUsers)
      .where(
        and(
          eq(schema.blockedUsers.blockerId, decoded.userId),
          eq(schema.blockedUsers.blockedId, blockedId)
        )
      )
      .limit(1);

    if (existingBlock) {
      return res.status(400).json({ error: "User already blocked" });
    }

    // Create block
    await db.insert(schema.blockedUsers).values({
      blockerId: decoded.userId,
      blockedId: blockedId,
    });

    res.json({ success: true, message: "User blocked successfully" });
  } catch (error) {
    console.error("Block user error:", error);
    res.status(500).json({ error: "Failed to block user" });
  }
});

// Unblock a user
app.delete("/api/users/:userId/block", async (req, res) => {
  try {
    const blockedId = parseInt(req.params.userId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    // Delete block
    const result = await db
      .delete(schema.blockedUsers)
      .where(
        and(
          eq(schema.blockedUsers.blockerId, decoded.userId),
          eq(schema.blockedUsers.blockedId, blockedId)
        )
      )
      .returning();

    if (result.length === 0) {
      return res.status(404).json({ error: "Block not found" });
    }

    res.json({ success: true, message: "User unblocked successfully" });
  } catch (error) {
    console.error("Unblock user error:", error);
    res.status(500).json({ error: "Failed to unblock user" });
  }
});

// Get list of blocked users
app.get("/api/users/blocked", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const blockedUsers = await db
      .select({
        id: schema.blockedUsers.id,
        blockedId: schema.blockedUsers.blockedId,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
        createdAt: schema.blockedUsers.createdAt,
      })
      .from(schema.blockedUsers)
      .innerJoin(schema.users, eq(schema.blockedUsers.blockedId, schema.users.id))
      .where(eq(schema.blockedUsers.blockerId, decoded.userId));

    res.json(blockedUsers);
  } catch (error) {
    console.error("Get blocked users error:", error);
    res.status(500).json({ error: "Failed to fetch blocked users" });
  }
});

// Check if a user is blocked
app.get("/api/users/:userId/blocked", async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const [block] = await db
      .select()
      .from(schema.blockedUsers)
      .where(
        and(
          eq(schema.blockedUsers.blockerId, decoded.userId),
          eq(schema.blockedUsers.blockedId, userId)
        )
      )
      .limit(1);

    res.json({ blocked: !!block });
  } catch (error) {
    console.error("Check blocked user error:", error);
    res.status(500).json({ error: "Failed to check blocked status" });
  }
});

// ==================== User Reporting Endpoints ====================

// Report a user
app.post("/api/users/:userId/report", async (req, res) => {
  try {
    const reportedId = parseInt(req.params.userId);
    const { reason } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: "Report reason is required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    if (decoded.userId === reportedId) {
      return res.status(400).json({ error: "Cannot report yourself" });
    }

    // Check if user exists
    const [targetUser] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, reportedId))
      .limit(1);

    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }

    // Create report
    await db.insert(schema.reports).values({
      reporterId: decoded.userId,
      reportedId: reportedId,
      reason: reason.trim(),
      status: "pending",
    });

    res.json({ success: true, message: "Report submitted successfully" });
  } catch (error) {
    console.error("Report user error:", error);
    res.status(500).json({ error: "Failed to submit report" });
  }
});

// ==================== Admin Middleware ====================

const adminMiddleware = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    
    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }
    
    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    
    const [user] = await db
      .select({ isAdmin: schema.users.isAdmin })
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);
    
    if (!user || !user.isAdmin) {
      return res.status(403).json({ error: "Admin access required" });
    }
    
    req.userId = decoded.userId;
    next();
  } catch (error) {
    console.error("Admin middleware error:", error);
    res.status(500).json({ error: "Authentication failed" });
  }
};

// ==================== Admin Endpoints ====================

// Get admin stats
app.get("/api/admin/stats", adminMiddleware, async (req, res) => {
  try {
    const { count } = require("drizzle-orm");
    
    const [userStats] = await db.select({ total: count() }).from(schema.users);
    const [onlineUsers] = await db.select({ total: count() })
      .from(schema.users)
      .where(eq(schema.users.status, "online"));
    const [roomStats] = await db.select({ total: count() }).from(schema.rooms);
    const [messageStats] = await db.select({ total: count() }).from(schema.messages);
    
    res.json({
      totalUsers: userStats?.total || 0,
      activeUsers: onlineUsers?.total || 0,
      totalRooms: roomStats?.total || 0,
      totalMessages: messageStats?.total || 0,
    });
  } catch (error) {
    console.error("Admin stats error:", error);
    res.status(500).json({ error: "Failed to fetch stats" });
  }
});

// Get all users (admin only)
app.get("/api/admin/users", adminMiddleware, async (req, res) => {
  try {
    const users = await db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        email: schema.users.email,
        displayName: schema.users.displayName,
        status: schema.users.status,
        isCreator: schema.users.isCreator,
        isAdmin: schema.users.isAdmin,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .orderBy(schema.users.id);
    
    res.json(users);
  } catch (error) {
    console.error("Admin get users error:", error);
    res.status(500).json({ error: "Failed to fetch users" });
  }
});

// Delete user (admin only)
app.delete("/api/admin/users/:userId", adminMiddleware, async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    
    if (userId === req.userId) {
      return res.status(400).json({ error: "Cannot delete your own account" });
    }
    
    // Delete user's messages first
    await db.delete(schema.messages).where(eq(schema.messages.userId, userId));
    
    // Delete user's room memberships
    await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.userId, userId));
    
    // Delete user's read receipts
    await db.delete(schema.readReceipts).where(eq(schema.readReceipts.userId, userId));
    
    // Delete user's room invites
    await db.delete(schema.roomInvites).where(eq(schema.roomInvites.inviterId, userId));
    
    // Delete rooms owned by user
    const userRooms = await db.select({ id: schema.rooms.id })
      .from(schema.rooms)
      .where(eq(schema.rooms.ownerId, userId));
    
    for (const room of userRooms) {
      await db.delete(schema.messages).where(eq(schema.messages.roomId, room.id));
      await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.roomId, room.id));
      await db.delete(schema.roomInvites).where(eq(schema.roomInvites.roomId, room.id));
    }
    await db.delete(schema.rooms).where(eq(schema.rooms.ownerId, userId));
    
    // Finally delete the user
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    
    res.json({ success: true, message: "User deleted successfully" });
  } catch (error) {
    console.error("Admin delete user error:", error);
    res.status(500).json({ error: "Failed to delete user" });
  }
});

// Get all rooms (admin only)
app.get("/api/admin/rooms", adminMiddleware, async (req, res) => {
  try {
    const rooms = await db
      .select({
        id: schema.rooms.id,
        name: schema.rooms.name,
        description: schema.rooms.description,
        isPublic: schema.rooms.isPublic,
        ownerId: schema.rooms.ownerId,
        createdAt: schema.rooms.createdAt,
        memberCount: db.$count(
          schema.roomMemberships,
          eq(schema.roomMemberships.roomId, schema.rooms.id),
        ),
      })
      .from(schema.rooms)
      .orderBy(schema.rooms.id);
    
    res.json(rooms);
  } catch (error) {
    console.error("Admin get rooms error:", error);
    res.status(500).json({ error: "Failed to fetch rooms" });
  }
});

// Delete room (admin only)
app.delete("/api/admin/rooms/:roomId", adminMiddleware, async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    
    // Delete all messages in the room
    await db.delete(schema.messages).where(eq(schema.messages.roomId, roomId));
    
    // Delete all memberships
    await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.roomId, roomId));
    
    // Delete all invites for this room
    await db.delete(schema.roomInvites).where(eq(schema.roomInvites.roomId, roomId));
    
    // Delete the room
    await db.delete(schema.rooms).where(eq(schema.rooms.id, roomId));
    
    res.json({ success: true, message: "Room deleted successfully" });
  } catch (error) {
    console.error("Admin delete room error:", error);
    res.status(500).json({ error: "Failed to delete room" });
  }
});

// ==================== Room Management Endpoints ====================

// Create room endpoint
app.post("/api/rooms/create", async (req, res) => {
  try {
    const { name, password, isPublic, description } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if room name exists
    const existingRoom = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.name, name))
      .limit(1);

    if (existingRoom.length > 0) {
      return res.status(409).json({ error: "Room name already exists" });
    }

    // Hash room password if provided
    const hashedPassword = password ? await bcrypt.hash(password, 10) : null;

    // Create room
    const [newRoom] = await db
      .insert(schema.rooms)
      .values({
        name,
        password: hashedPassword,
        isPublic: isPublic !== false,
        ownerId: decoded.userId,
        description,
      })
      .returning();

    // Add creator as owner member
    await db.insert(schema.roomMemberships).values({
      userId: decoded.userId,
      roomId: newRoom.id,
      role: 'owner',
    });

    res.json({
      success: true,
      room: {
        id: newRoom.id,
        name: newRoom.name,
        isPublic: newRoom.isPublic,
        description: newRoom.description,
      },
    });
  } catch (error) {
    console.error("Room creation error:", error);
    res.status(500).json({ error: "Failed to create room" });
  }
});

// Get public rooms
app.get("/api/rooms/public", async (req, res) => {
  try {
    const publicRooms = await db
      .select({
        id: schema.rooms.id,
        name: schema.rooms.name,
        description: schema.rooms.description,
        memberCount: db.$count(
          schema.roomMemberships,
          eq(schema.roomMemberships.roomId, schema.rooms.id),
        ),
      })
      .from(schema.rooms)
      .where(eq(schema.rooms.isPublic, true));

    res.json(publicRooms);
  } catch (error) {
    console.error("Error fetching public rooms:", error);
    res.status(500).json({ error: "Failed to fetch rooms" });
  }
});

// Join room endpoint
app.post("/api/rooms/join", async (req, res) => {
  try {
    const { roomName, roomPassword } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Find room
    const [room] = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.name, roomName))
      .limit(1);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    // Check room password if required
    if (room.password) {
      if (!roomPassword) {
        return res.status(401).json({ error: "Room password required" });
      }
      const isValidPassword = await bcrypt.compare(roomPassword, room.password);
      if (!isValidPassword) {
        return res.status(401).json({ error: "Invalid room password" });
      }
    }

    // Add user to room if not already a member
    const existingMembership = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, room.id),
        ),
      )
      .limit(1);

    if (existingMembership.length === 0) {
      await db.insert(schema.roomMemberships).values({
        userId: decoded.userId,
        roomId: room.id,
      });
    } else {
      // Update last active
      await db
        .update(schema.roomMemberships)
        .set({ lastActive: new Date() })
        .where(
          and(
            eq(schema.roomMemberships.userId, decoded.userId),
            eq(schema.roomMemberships.roomId, room.id),
          ),
        );
    }

    res.json({
      success: true,
      room: {
        id: room.id,
        name: room.name,
        description: room.description,
      },
    });
  } catch (error) {
    console.error("Room join error:", error);
    res.status(500).json({ error: "Failed to join room" });
  }
});

// Get user's rooms
app.get("/api/rooms/my-rooms", async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    const userRooms = await db
      .select({
        id: schema.rooms.id,
        name: schema.rooms.name,
        description: schema.rooms.description,
        isPublic: schema.rooms.isPublic,
        lastActive: schema.roomMemberships.lastActive,
      })
      .from(schema.roomMemberships)
      .innerJoin(
        schema.rooms,
        eq(schema.roomMemberships.roomId, schema.rooms.id),
      )
      .where(eq(schema.roomMemberships.userId, decoded.userId))
      .orderBy(schema.roomMemberships.lastActive);

    res.json(userRooms);
  } catch (error) {
    console.error("Error fetching user rooms:", error);
    res.status(500).json({ error: "Failed to fetch rooms" });
  }
});

// Get room info
app.get("/api/rooms/:roomId/info", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Get room details
    const [room] = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.id, roomId))
      .limit(1);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    // Check membership
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    res.json({
      id: room.id,
      name: room.name,
      description: room.description,
      isPublic: room.isPublic,
      ownerId: room.ownerId,
      createdAt: room.createdAt,
      userRole: membership.role,
    });
  } catch (error) {
    console.error("Get room info error:", error);
    res.status(500).json({ error: "Failed to fetch room info" });
  }
});

// Delete room (owner only)
app.delete("/api/rooms/:roomId", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is owner
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership || membership.role !== 'owner') {
      return res.status(403).json({ error: "Only room owner can delete the room" });
    }

    // Delete all messages in the room
    await db.delete(schema.messages).where(eq(schema.messages.roomId, roomId));
    
    // Delete all memberships
    await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.roomId, roomId));
    
    // Delete all invites for this room
    await db.delete(schema.roomInvites).where(eq(schema.roomInvites.roomId, roomId));
    
    // Delete the room
    await db.delete(schema.rooms).where(eq(schema.rooms.id, roomId));

    // Notify all connected users in the room
    io.to(`room_${roomId}`).emit("room_deleted", { roomId });

    res.json({ success: true, message: "Room deleted successfully" });
  } catch (error) {
    console.error("Delete room error:", error);
    res.status(500).json({ error: "Failed to delete room" });
  }
});

// Change member role (owner/moderator can change roles)
app.post("/api/rooms/:roomId/members/:userId/role", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const targetUserId = parseInt(req.params.userId);
    const { role } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const validRoles = ['owner', 'moderator', 'member'];
    if (!role || !validRoles.includes(role)) {
      return res.status(400).json({ error: "Invalid role. Must be 'owner', 'moderator', or 'member'" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check requester's membership and role
    const [requesterMembership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!requesterMembership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Only owner can promote to moderator or owner
    if (role === 'owner' || role === 'moderator') {
      if (requesterMembership.role !== 'owner') {
        return res.status(403).json({ error: "Only room owner can promote members" });
      }
    }

    // Only owner/moderator can change roles
    if (requesterMembership.role !== 'owner' && requesterMembership.role !== 'moderator') {
      return res.status(403).json({ error: "Only owners and moderators can change roles" });
    }

    // Check target user's membership
    const [targetMembership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, targetUserId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!targetMembership) {
      return res.status(404).json({ error: "Target user is not a member of this room" });
    }

    // Can't change owner's role (except by themselves)
    if (targetMembership.role === 'owner' && decoded.userId !== targetUserId) {
      return res.status(403).json({ error: "Cannot change owner's role" });
    }

    // Update role
    await db
      .update(schema.roomMemberships)
      .set({ role })
      .where(
        and(
          eq(schema.roomMemberships.userId, targetUserId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      );

    // Notify room of role change
    io.to(`room_${roomId}`).emit("role_changed", {
      userId: targetUserId,
      role,
    });

    res.json({ success: true, message: "Role updated successfully" });
  } catch (error) {
    console.error("Change role error:", error);
    res.status(500).json({ error: "Failed to change role" });
  }
});

// Kick member from room (owner/moderator only)
app.post("/api/rooms/:roomId/members/:userId/kick", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const targetUserId = parseInt(req.params.userId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check requester's membership and role
    const [requesterMembership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!requesterMembership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    if (requesterMembership.role !== 'owner' && requesterMembership.role !== 'moderator') {
      return res.status(403).json({ error: "Only owners and moderators can kick members" });
    }

    // Check target user's membership
    const [targetMembership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, targetUserId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!targetMembership) {
      return res.status(404).json({ error: "Target user is not a member of this room" });
    }

    // Can't kick the owner
    if (targetMembership.role === 'owner') {
      return res.status(403).json({ error: "Cannot kick the room owner" });
    }

    // Moderators can't kick other moderators
    if (requesterMembership.role === 'moderator' && targetMembership.role === 'moderator') {
      return res.status(403).json({ error: "Moderators cannot kick other moderators" });
    }

    // Remove membership
    await db
      .delete(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, targetUserId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      );

    // Notify the kicked user
    io.to(`room_${roomId}`).emit("member_kicked", {
      userId: targetUserId,
    });

    res.json({ success: true, message: "Member kicked successfully" });
  } catch (error) {
    console.error("Kick member error:", error);
    res.status(500).json({ error: "Failed to kick member" });
  }
});

// Get room messages
app.get("/api/rooms/:roomId/messages", async (req, res) => {
  try {
    const { roomId } = req.params;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is member of room
    const membership = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, parseInt(roomId)),
        ),
      )
      .limit(1);

    if (membership.length === 0) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Get blocked user IDs for filtering
    const blockedUserRows = await db
      .select({ blockedId: schema.blockedUsers.blockedId })
      .from(schema.blockedUsers)
      .where(eq(schema.blockedUsers.blockerId, decoded.userId));
    
    const blockedUserIds = blockedUserRows.map(row => row.blockedId);

    // Get recent messages (excluding messages from blocked users)
    let messagesQuery = db
      .select({
        id: schema.messages.id,
        content: schema.messages.content,
        timestamp: schema.messages.timestamp,
        userId: schema.messages.userId,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
      })
      .from(schema.messages)
      .innerJoin(schema.users, eq(schema.messages.userId, schema.users.id))
      .orderBy(schema.messages.timestamp)
      .limit(100);

    let messages;
    if (blockedUserIds.length > 0) {
      messages = await messagesQuery.where(
        and(
          eq(schema.messages.roomId, parseInt(roomId)),
          notInArray(schema.messages.userId, blockedUserIds)
        )
      );
    } else {
      messages = await messagesQuery.where(eq(schema.messages.roomId, parseInt(roomId)));
    }

    const messagesWithReceipts = await Promise.all(
      messages.map(async (msg) => {
        const receipts = await db
          .select({
            username: schema.users.username,
            displayName: schema.users.displayName,
            readAt: schema.readReceipts.readAt,
          })
          .from(schema.readReceipts)
          .innerJoin(schema.users, eq(schema.readReceipts.userId, schema.users.id))
          .where(eq(schema.readReceipts.messageId, msg.id));
        
        const reactionRows = await db
          .select({
            emoji: schema.reactions.emoji,
            userId: schema.reactions.userId,
            username: schema.users.username,
          })
          .from(schema.reactions)
          .innerJoin(schema.users, eq(schema.reactions.userId, schema.users.id))
          .where(eq(schema.reactions.messageId, msg.id));

        const reactionCounts = {};
        reactionRows.forEach((r) => {
          if (!reactionCounts[r.emoji]) {
            reactionCounts[r.emoji] = { count: 0, users: [] };
          }
          reactionCounts[r.emoji].count++;
          reactionCounts[r.emoji].users.push({ userId: r.userId, username: r.username });
        });

        return {
          ...msg,
          readReceipts: receipts,
          reactions: reactionCounts,
        };
      })
    );

    res.json(messagesWithReceipts);
  } catch (error) {
    console.error("Error fetching messages:", error);
    res.status(500).json({ error: "Failed to fetch messages" });
  }
});

// Search room messages
app.get("/api/rooms/:roomId/messages/search", async (req, res) => {
  try {
    const { roomId } = req.params;
    const { q } = req.query;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!q || q.trim().length === 0) {
      return res.status(400).json({ error: "Search query is required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is member of room
    const membership = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, parseInt(roomId)),
        ),
      )
      .limit(1);

    if (membership.length === 0) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Get blocked user IDs for filtering
    const blockedUserRows = await db
      .select({ blockedId: schema.blockedUsers.blockedId })
      .from(schema.blockedUsers)
      .where(eq(schema.blockedUsers.blockerId, decoded.userId));
    
    const blockedUserIds = blockedUserRows.map(row => row.blockedId);

    // Search messages using ILIKE
    const searchPattern = `%${q.trim()}%`;
    
    let searchResults;
    if (blockedUserIds.length > 0) {
      searchResults = await db
        .select({
          id: schema.messages.id,
          content: schema.messages.content,
          timestamp: schema.messages.timestamp,
          userId: schema.messages.userId,
          username: schema.users.username,
          displayName: schema.users.displayName,
          avatar: schema.users.avatar,
        })
        .from(schema.messages)
        .innerJoin(schema.users, eq(schema.messages.userId, schema.users.id))
        .where(
          and(
            eq(schema.messages.roomId, parseInt(roomId)),
            ilike(schema.messages.content, searchPattern),
            notInArray(schema.messages.userId, blockedUserIds)
          )
        )
        .orderBy(desc(schema.messages.timestamp))
        .limit(50);
    } else {
      searchResults = await db
        .select({
          id: schema.messages.id,
          content: schema.messages.content,
          timestamp: schema.messages.timestamp,
          userId: schema.messages.userId,
          username: schema.users.username,
          displayName: schema.users.displayName,
          avatar: schema.users.avatar,
        })
        .from(schema.messages)
        .innerJoin(schema.users, eq(schema.messages.userId, schema.users.id))
        .where(
          and(
            eq(schema.messages.roomId, parseInt(roomId)),
            ilike(schema.messages.content, searchPattern)
          )
        )
        .orderBy(desc(schema.messages.timestamp))
        .limit(50);
    }

    res.json(searchResults);
  } catch (error) {
    console.error("Error searching messages:", error);
    res.status(500).json({ error: "Failed to search messages" });
  }
});

// ==================== Message Pinning Endpoints ====================

// Get pinned messages for a room
app.get("/api/rooms/:roomId/messages/pinned", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is member of room
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Get pinned messages
    const pinnedMessages = await db
      .select({
        id: schema.messages.id,
        content: schema.messages.content,
        timestamp: schema.messages.timestamp,
        userId: schema.messages.userId,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
        isPinned: schema.messages.isPinned,
        pinnedAt: schema.messages.pinnedAt,
        pinnedBy: schema.messages.pinnedBy,
      })
      .from(schema.messages)
      .innerJoin(schema.users, eq(schema.messages.userId, schema.users.id))
      .where(
        and(
          eq(schema.messages.roomId, roomId),
          eq(schema.messages.isPinned, true)
        )
      )
      .orderBy(desc(schema.messages.pinnedAt));

    res.json(pinnedMessages);
  } catch (error) {
    console.error("Error fetching pinned messages:", error);
    res.status(500).json({ error: "Failed to fetch pinned messages" });
  }
});

// Pin a message
app.post("/api/rooms/:roomId/messages/:messageId/pin", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const messageId = parseInt(req.params.messageId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is member of room
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Check if message exists and belongs to the room
    const [message] = await db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.id, messageId),
          eq(schema.messages.roomId, roomId)
        )
      )
      .limit(1);

    if (!message) {
      return res.status(404).json({ error: "Message not found" });
    }

    if (message.isPinned) {
      return res.status(400).json({ error: "Message is already pinned" });
    }

    // Pin the message
    const [pinnedMessage] = await db
      .update(schema.messages)
      .set({
        isPinned: true,
        pinnedAt: new Date(),
        pinnedBy: decoded.userId,
      })
      .where(eq(schema.messages.id, messageId))
      .returning();

    // Get user info for the response
    const [messageUser] = await db
      .select({
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
      })
      .from(schema.users)
      .where(eq(schema.users.id, message.userId))
      .limit(1);

    const [pinnerUser] = await db
      .select({
        username: schema.users.username,
        displayName: schema.users.displayName,
      })
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    const responseData = {
      ...pinnedMessage,
      username: messageUser?.username,
      displayName: messageUser?.displayName,
      avatar: messageUser?.avatar,
      pinnedByUsername: pinnerUser?.username,
      pinnedByDisplayName: pinnerUser?.displayName,
    };

    // Broadcast to room via socket
    io.to(`room_${roomId}`).emit("message_pinned", responseData);

    res.json({ success: true, message: responseData });
  } catch (error) {
    console.error("Error pinning message:", error);
    res.status(500).json({ error: "Failed to pin message" });
  }
});

// Unpin a message
app.delete("/api/rooms/:roomId/messages/:messageId/pin", async (req, res) => {
  try {
    const roomId = parseInt(req.params.roomId);
    const messageId = parseInt(req.params.messageId);
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Check if user is member of room
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Check if message exists and is pinned
    const [message] = await db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.id, messageId),
          eq(schema.messages.roomId, roomId)
        )
      )
      .limit(1);

    if (!message) {
      return res.status(404).json({ error: "Message not found" });
    }

    if (!message.isPinned) {
      return res.status(400).json({ error: "Message is not pinned" });
    }

    // Unpin the message
    await db
      .update(schema.messages)
      .set({
        isPinned: false,
        pinnedAt: null,
        pinnedBy: null,
      })
      .where(eq(schema.messages.id, messageId));

    // Broadcast to room via socket
    io.to(`room_${roomId}`).emit("message_unpinned", { messageId, roomId });

    res.json({ success: true, messageId });
  } catch (error) {
    console.error("Error unpinning message:", error);
    res.status(500).json({ error: "Failed to unpin message" });
  }
});

// ==================== Chat File Upload Endpoints ====================

// Upload file for chat
app.post("/api/rooms/:roomId/upload", chatFileUpload.single('file'), async (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    const roomId = parseInt(req.params.roomId);

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (jwtError) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    // Check if user is member of the room
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const fileUrl = `/uploads/files/${req.file.filename}`;
    const fileType = req.file.mimetype.startsWith('image/') ? 'image' : 'file';
    const originalName = req.file.originalname;

    res.json({
      success: true,
      fileUrl,
      fileType,
      fileName: originalName,
      mimeType: req.file.mimetype,
      size: req.file.size
    });
  } catch (error) {
    console.error("File upload error:", error);
    if (error.message === 'File type not allowed') {
      return res.status(400).json({ error: "File type not allowed" });
    }
    res.status(500).json({ error: "Failed to upload file" });
  }
});

// ==================== Email Invite Endpoints ====================

// Send room invite via email
app.post("/api/rooms/invite", async (req, res) => {
  try {
    const { roomId, email, message } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    // Validate email
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Valid email is required" });
    }

    // Check if user is member of the room
    const [membership] = await db
      .select()
      .from(schema.roomMemberships)
      .where(
        and(
          eq(schema.roomMemberships.userId, decoded.userId),
          eq(schema.roomMemberships.roomId, roomId),
        ),
      )
      .limit(1);

    if (!membership) {
      return res.status(403).json({ error: "Not a member of this room" });
    }

    // Get room details
    const [room] = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.id, roomId))
      .limit(1);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    // Get inviter info
    const [inviter] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, decoded.userId))
      .limit(1);

    // Generate unique invite token
    const inviteToken = uuidv4();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    // Save invite to database
    await db.insert(schema.roomInvites).values({
      roomId,
      inviterId: decoded.userId,
      email,
      token: inviteToken,
      status: "pending",
      expiresAt,
    });

    // Get the base URL for invite link
    const baseUrl = process.env.REPLIT_DEV_DOMAIN 
      ? `https://${process.env.REPLIT_DEV_DOMAIN}`
      : `https://${process.env.REPLIT_DOMAINS?.split(',')[0] || 'chatlink-nextgenai.com'}`;
    const inviteLink = `${baseUrl}/login.html?invite=${inviteToken}`;

    // Try to send email via SendGrid
    let emailSent = false;
    try {
      const sendgrid = await getSendGridClient();
      if (sendgrid) {
        const emailContent = {
          to: email,
          from: sendgrid.fromEmail,
          subject: `You're invited to join "${room.name}" on ChatLink NextGenAI`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #fff; padding: 40px; border-radius: 16px;">
              <div style="text-align: center; margin-bottom: 30px;">
                <h1 style="color: #ff0000; margin: 0;">ChatLink NextGenAI</h1>
                <p style="color: #888; margin-top: 5px;">Secure Private Messaging</p>
              </div>
              
              <div style="background: rgba(255,255,255,0.05); padding: 30px; border-radius: 12px; border: 1px solid rgba(255,0,0,0.3);">
                <h2 style="margin-top: 0; color: #fff;">You're Invited!</h2>
                <p style="color: #ccc; line-height: 1.6;">
                  <strong style="color: #ff0000;">${inviter.displayName || inviter.username}</strong> has invited you to join the chat room <strong style="color: #ff0000;">"${room.name}"</strong>.
                </p>
                ${message ? `<p style="color: #aaa; font-style: italic; border-left: 3px solid #ff0000; padding-left: 15px; margin: 20px 0;">"${message}"</p>` : ''}
                
                <div style="text-align: center; margin: 30px 0;">
                  <a href="${inviteLink}" style="display: inline-block; background: linear-gradient(135deg, #ff0000, #cc0000); color: #fff; text-decoration: none; padding: 15px 40px; border-radius: 8px; font-weight: bold; font-size: 16px;">Accept Invitation</a>
                </div>
                
                <p style="color: #888; font-size: 12px; text-align: center;">
                  This invitation expires in 7 days.<br>
                  If the button doesn't work, copy this link: ${inviteLink}
                </p>
              </div>
              
              <p style="color: #666; font-size: 11px; text-align: center; margin-top: 30px;">
                ChatLink NextGenAI - Secure Real-Time Communication<br>
                chatlink-nextgenai.com
              </p>
            </div>
          `,
          text: `You're invited to join "${room.name}" on ChatLink NextGenAI!\n\n${inviter.displayName || inviter.username} has invited you to join their chat room.\n\n${message ? `Message: "${message}"\n\n` : ''}Click here to accept: ${inviteLink}\n\nThis invitation expires in 7 days.`
        };

        await sendgrid.client.send(emailContent);
        emailSent = true;
        console.log(`Room invite email sent to ${email} for room "${room.name}"`);
      }
    } catch (emailError) {
      console.error('Failed to send invite email:', emailError);
    }

    res.json({
      success: true,
      message: emailSent 
        ? "Invitation sent successfully! They'll receive an email shortly."
        : "Invite created. Email sending is not configured, but you can share this link manually.",
      inviteToken,
      inviteLink: emailSent ? undefined : inviteLink,
    });
  } catch (error) {
    console.error("Room invite error:", error);
    res.status(500).json({ error: "Failed to send invite" });
  }
});

// Accept room invite
app.get("/api/rooms/invite/:token", async (req, res) => {
  try {
    const { token: inviteToken } = req.params;

    // Find invite
    const [invite] = await db
      .select()
      .from(schema.roomInvites)
      .where(eq(schema.roomInvites.token, inviteToken))
      .limit(1);

    if (!invite) {
      return res.status(404).json({ error: "Invite not found" });
    }

    if (invite.status !== "pending") {
      return res.status(400).json({ error: "Invite already used or expired" });
    }

    if (new Date(invite.expiresAt) < new Date()) {
      await db
        .update(schema.roomInvites)
        .set({ status: "expired" })
        .where(eq(schema.roomInvites.id, invite.id));
      return res.status(400).json({ error: "Invite has expired" });
    }

    // Get room info
    const [room] = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.id, invite.roomId))
      .limit(1);

    res.json({
      valid: true,
      roomName: room.name,
      roomDescription: room.description,
    });
  } catch (error) {
    console.error("Verify invite error:", error);
    res.status(500).json({ error: "Failed to verify invite" });
  }
});

// ==================== Socket.io Chat System ====================

io.on("connection", (socket) => {
  console.log("User connected:", socket.id);

  socket.on("authenticate", async (data) => {
    try {
      const { token } = data;

      if (!token) {
        socket.emit("auth_error", { message: "No token provided" });
        return;
      }

      const decoded = jwt.verify(token, JWT_SECRET);

      // Get user info
      const [user] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, decoded.userId))
        .limit(1);

      if (!user) {
        socket.emit("auth_error", { message: "User not found" });
        return;
      }

      // Update user status to online in database
      await db
        .update(schema.users)
        .set({ status: "online" })
        .where(eq(schema.users.id, user.id));

      // Store user info
      activeUsers.set(socket.id, {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        status: "online",
      });

      socket.emit("authenticated", {
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        status: "online",
      });
    } catch (error) {
      console.error("Socket authentication error:", error);
      socket.emit("auth_error", { message: "Invalid token" });
    }
  });

  socket.on("join_room", async (data) => {
    try {
      const { roomId } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo) {
        socket.emit("error", { message: "Not authenticated" });
        return;
      }

      // Check membership
      const membership = await db
        .select()
        .from(schema.roomMemberships)
        .where(
          and(
            eq(schema.roomMemberships.userId, userInfo.userId),
            eq(schema.roomMemberships.roomId, roomId),
          ),
        )
        .limit(1);

      if (membership.length === 0) {
        socket.emit("error", { message: "Not a member of this room" });
        return;
      }

      // Leave previous room if any
      if (userInfo.roomId) {
        socket.leave(`room_${userInfo.roomId}`);
        const roomSockets = activeRooms.get(userInfo.roomId);
        if (roomSockets) {
          roomSockets.delete(socket.id);
          if (roomSockets.size === 0) {
            activeRooms.delete(userInfo.roomId);
          }
        }
      }

      // Join new room
      socket.join(`room_${roomId}`);
      userInfo.roomId = roomId;

      // Track active room
      if (!activeRooms.has(roomId)) {
        activeRooms.set(roomId, new Set());
      }
      activeRooms.get(roomId).add(socket.id);

      // Update last active
      await db
        .update(schema.roomMemberships)
        .set({ lastActive: new Date() })
        .where(
          and(
            eq(schema.roomMemberships.userId, userInfo.userId),
            eq(schema.roomMemberships.roomId, roomId),
          ),
        );

      // Get room users and count with roles
      const roomUsers = [];
      const roomSockets = activeRooms.get(roomId);
      if (roomSockets) {
        for (const socketId of roomSockets) {
          const user = activeUsers.get(socketId);
          if (user) {
            // Get user's role in this room
            const [userMembership] = await db
              .select({ role: schema.roomMemberships.role })
              .from(schema.roomMemberships)
              .where(
                and(
                  eq(schema.roomMemberships.userId, user.userId),
                  eq(schema.roomMemberships.roomId, roomId),
                ),
              )
              .limit(1);
            
            roomUsers.push({
              userId: user.userId,
              username: user.username,
              displayName: user.displayName,
              avatar: user.avatar,
              status: user.status,
              role: userMembership?.role || 'member',
            });
          }
        }
      }

      const userCount = roomSockets ? roomSockets.size : 0;

      // Get joining user's role
      const joiningUserRole = membership[0]?.role || 'member';

      // Notify room of user joined and send updated count
      io.to(`room_${roomId}`).emit("user_joined", {
        userId: userInfo.userId,
        username: userInfo.username,
        displayName: userInfo.displayName,
        avatar: userInfo.avatar,
        status: userInfo.status,
        role: joiningUserRole,
        userCount: userCount,
      });

      // Send room info and active users to joining user
      socket.emit("room_joined", {
        roomId,
        users: roomUsers,
        userCount: userCount,
      });
    } catch (error) {
      console.error("Join room error:", error);
      socket.emit("error", { message: "Failed to join room" });
    }
  });

  socket.on("send_message", async (data) => {
    try {
      const { message, fileUrl, fileType, fileName } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        socket.emit("error", { message: "Not in a room" });
        return;
      }

      // Check rate limit before processing message
      const rateCheck = checkMessageRateLimit(userInfo.userId, userInfo.roomId);
      if (rateCheck.limited) {
        const limitType = rateCheck.type === 'room' 
          ? 'You are sending messages too fast in this room' 
          : 'You have sent too many messages. Please slow down';
        socket.emit("rate_limited", {
          message: limitType,
          retryAfter: rateCheck.retryAfter,
          resetTime: rateCheck.resetTime,
          type: rateCheck.type
        });
        return;
      }

      // Record this message action for rate limiting
      recordMessageAction(userInfo.userId, userInfo.roomId);

      // Build content - include file info if present
      let content = message || '';
      if (fileUrl) {
        const fileInfo = JSON.stringify({ fileUrl, fileType, fileName });
        content = content ? `${content}\n[FILE]${fileInfo}[/FILE]` : `[FILE]${fileInfo}[/FILE]`;
      }

      // Save message to database
      const [savedMessage] = await db
        .insert(schema.messages)
        .values({
          roomId: userInfo.roomId,
          userId: userInfo.userId,
          content: content,
        })
        .returning();

      // Get users who have blocked the sender
      const usersWhoBlockedSender = await db
        .select({ blockerId: schema.blockedUsers.blockerId })
        .from(schema.blockedUsers)
        .where(eq(schema.blockedUsers.blockedId, userInfo.userId));
      
      const blockerIds = new Set(usersWhoBlockedSender.map(row => row.blockerId));

      // Broadcast message to room, excluding users who have blocked the sender
      const roomSockets = activeRooms.get(userInfo.roomId);
      if (roomSockets) {
        const messageData = {
          id: savedMessage.id,
          username: userInfo.username,
          displayName: userInfo.displayName,
          avatar: userInfo.avatar,
          userId: userInfo.userId,
          content: content,
          fileUrl: fileUrl || null,
          fileType: fileType || null,
          fileName: fileName || null,
          timestamp: savedMessage.timestamp,
        };

        for (const socketId of roomSockets) {
          const recipientInfo = activeUsers.get(socketId);
          if (recipientInfo && !blockerIds.has(recipientInfo.userId)) {
            io.to(socketId).emit("new_message", messageData);
          }
        }
      }
    } catch (error) {
      console.error("Send message error:", error);
      socket.emit("error", { message: "Failed to send message" });
    }
  });

  socket.on("user_typing", (data) => {
    try {
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        return;
      }

      // Broadcast typing indicator to room (excluding sender)
      socket.to(`room_${userInfo.roomId}`).emit("user_typing", {
        username: userInfo.username,
        displayName: userInfo.displayName,
      });
    } catch (error) {
      console.error("User typing error:", error);
    }
  });

  socket.on("user_stopped_typing", (data) => {
    try {
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        return;
      }

      // Broadcast stopped typing to room (excluding sender)
      socket.to(`room_${userInfo.roomId}`).emit("user_stopped_typing", {
        username: userInfo.username,
        displayName: userInfo.displayName,
      });
    } catch (error) {
      console.error("User stopped typing error:", error);
    }
  });

  socket.on("mark_read", async (data) => {
    try {
      const { messageIds } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !messageIds || !Array.isArray(messageIds)) {
        return;
      }

      for (const messageId of messageIds) {
        const existingReceipt = await db
          .select()
          .from(schema.readReceipts)
          .where(
            and(
              eq(schema.readReceipts.messageId, messageId),
              eq(schema.readReceipts.userId, userInfo.userId)
            )
          )
          .limit(1);

        if (existingReceipt.length === 0) {
          await db.insert(schema.readReceipts).values({
            messageId,
            userId: userInfo.userId,
          });

          const [message] = await db
            .select({
              id: schema.messages.id,
              userId: schema.messages.userId,
            })
            .from(schema.messages)
            .where(eq(schema.messages.id, messageId))
            .limit(1);

          if (message && message.userId !== userInfo.userId) {
            for (const [socketId, user] of activeUsers.entries()) {
              if (user.userId === message.userId) {
                io.to(socketId).emit("message_read", {
                  messageId,
                  readBy: userInfo.username,
                  readByDisplayName: userInfo.displayName,
                  readAt: new Date(),
                });
              }
            }
          }
        }
      }
    } catch (error) {
      console.error("Mark read error:", error);
    }
  });

  socket.on("status_change", async (data) => {
    try {
      const { status } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo) {
        socket.emit("error", { message: "Not authenticated" });
        return;
      }

      const validStatuses = ["online", "away", "busy", "offline"];
      if (!validStatuses.includes(status)) {
        socket.emit("error", { message: "Invalid status" });
        return;
      }

      // Update status in database
      await db
        .update(schema.users)
        .set({ status })
        .where(eq(schema.users.id, userInfo.userId));

      // Update local cache
      userInfo.status = status;

      // Broadcast status change to all users in the same room
      if (userInfo.roomId) {
        io.to(`room_${userInfo.roomId}`).emit("user_status_changed", {
          username: userInfo.username,
          displayName: userInfo.displayName,
          status: status,
        });
      }

      socket.emit("status_updated", { status });
    } catch (error) {
      console.error("Status change error:", error);
      socket.emit("error", { message: "Failed to update status" });
    }
  });

  socket.on("add_reaction", async (data) => {
    try {
      const { messageId, emoji } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        socket.emit("error", { message: "Not in a room" });
        return;
      }

      if (!messageId || !emoji) {
        socket.emit("error", { message: "Message ID and emoji required" });
        return;
      }

      const existingReaction = await db
        .select()
        .from(schema.reactions)
        .where(
          and(
            eq(schema.reactions.messageId, messageId),
            eq(schema.reactions.userId, userInfo.userId),
            eq(schema.reactions.emoji, emoji)
          )
        )
        .limit(1);

      if (existingReaction.length > 0) {
        await db
          .delete(schema.reactions)
          .where(eq(schema.reactions.id, existingReaction[0].id));
      } else {
        await db.insert(schema.reactions).values({
          messageId,
          userId: userInfo.userId,
          emoji,
        });
      }

      const reactions = await db
        .select({
          emoji: schema.reactions.emoji,
          userId: schema.reactions.userId,
          username: schema.users.username,
        })
        .from(schema.reactions)
        .innerJoin(schema.users, eq(schema.reactions.userId, schema.users.id))
        .where(eq(schema.reactions.messageId, messageId));

      const reactionCounts = {};
      reactions.forEach((r) => {
        if (!reactionCounts[r.emoji]) {
          reactionCounts[r.emoji] = { count: 0, users: [] };
        }
        reactionCounts[r.emoji].count++;
        reactionCounts[r.emoji].users.push({ userId: r.userId, username: r.username });
      });

      io.to(`room_${userInfo.roomId}`).emit("reaction_updated", {
        messageId,
        reactions: reactionCounts,
      });
    } catch (error) {
      console.error("Add reaction error:", error);
      socket.emit("error", { message: "Failed to add reaction" });
    }
  });

  socket.on("kick_member", async (data) => {
    try {
      const { userId: targetUserId } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        socket.emit("error", { message: "Not in a room" });
        return;
      }

      const roomId = userInfo.roomId;

      // Check requester's role
      const [requesterMembership] = await db
        .select()
        .from(schema.roomMemberships)
        .where(
          and(
            eq(schema.roomMemberships.userId, userInfo.userId),
            eq(schema.roomMemberships.roomId, roomId),
          ),
        )
        .limit(1);

      if (!requesterMembership || (requesterMembership.role !== 'owner' && requesterMembership.role !== 'moderator')) {
        socket.emit("error", { message: "Only owners and moderators can kick members" });
        return;
      }

      // Check target user's membership
      const [targetMembership] = await db
        .select()
        .from(schema.roomMemberships)
        .where(
          and(
            eq(schema.roomMemberships.userId, targetUserId),
            eq(schema.roomMemberships.roomId, roomId),
          ),
        )
        .limit(1);

      if (!targetMembership) {
        socket.emit("error", { message: "Target user is not a member of this room" });
        return;
      }

      if (targetMembership.role === 'owner') {
        socket.emit("error", { message: "Cannot kick the room owner" });
        return;
      }

      if (requesterMembership.role === 'moderator' && targetMembership.role === 'moderator') {
        socket.emit("error", { message: "Moderators cannot kick other moderators" });
        return;
      }

      // Remove membership
      await db
        .delete(schema.roomMemberships)
        .where(
          and(
            eq(schema.roomMemberships.userId, targetUserId),
            eq(schema.roomMemberships.roomId, roomId),
          ),
        );

      // Notify the room about the kicked user
      io.to(`room_${roomId}`).emit("member_kicked", {
        userId: targetUserId,
      });

    } catch (error) {
      console.error("Kick member error:", error);
      socket.emit("error", { message: "Failed to kick member" });
    }
  });

  socket.on("disconnect", async () => {
    const userInfo = activeUsers.get(socket.id);

    if (userInfo) {
      // Update user status to offline in database
      try {
        await db
          .update(schema.users)
          .set({ status: "offline" })
          .where(eq(schema.users.id, userInfo.userId));
      } catch (error) {
        console.error("Failed to update user status on disconnect:", error);
      }

      if (userInfo.roomId) {
        // Broadcast status change before user_left
        io.to(`room_${userInfo.roomId}`).emit("user_status_changed", {
          username: userInfo.username,
          displayName: userInfo.displayName,
          status: "offline",
        });

        io.to(`room_${userInfo.roomId}`).emit("user_left", {
          username: userInfo.username,
          displayName: userInfo.displayName,
        });

        const roomSockets = activeRooms.get(userInfo.roomId);
        if (roomSockets) {
          roomSockets.delete(socket.id);
          if (roomSockets.size === 0) {
            activeRooms.delete(userInfo.roomId);
          }
        }
      }
    }

    activeUsers.delete(socket.id);
    console.log("User disconnected:", socket.id);
  });
});

// ==================== Existing endpoints for videos ====================

// Get Stripe public key
app.get("/api/stripe-key", (req, res) => {
  res.json({
    publishableKey:
      process.env.STRIPE_PUBLISHABLE_KEY || "pk_test_YOUR_KEY_HERE",
  });
});

// Create Stripe Checkout Session for donations
app.post("/api/create-donation", async (req, res) => {
  try {
    const { amount } = req.body;
    
    if (!amount || amount < 1) {
      return res.status(400).json({ error: "Invalid donation amount" });
    }

    // Get the host from request for redirect URLs
    const protocol = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers.host;
    const baseUrl = `${protocol}://${host}`;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: `Chat-Link Donation - $${amount}`,
              description: 'Thank you for supporting Chat-Link by NextGenAI Technology!',
            },
            unit_amount: amount * 100, // Stripe uses cents
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      success_url: `${baseUrl}/donate-success.html?amount=${amount}`,
      cancel_url: `${baseUrl}/donate.html`,
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error('Stripe error:', error);
    res.status(500).json({ error: 'Payment processing failed' });
  }
});

// Health check
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

// Serve the main page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Start server
const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Access the chat at: http://localhost:${PORT}`);
});

module.exports = { app, server };
