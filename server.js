const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { neon } = require("@neondatabase/serverless");
const { drizzle } = require("drizzle-orm/neon-http");
const { eq, and, or } = require("drizzle-orm");
const stripe = require("stripe")(
  process.env.STRIPE_SECRET_KEY || "sk_test_YOUR_KEY_HERE",
);
const multer = require("multer");
const fs = require("fs").promises;
const { v4: uuidv4 } = require("uuid");
const sgMail = require("@sendgrid/mail");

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

// ==================== Authentication Endpoints ====================

// Register endpoint
app.post("/api/auth/register", async (req, res) => {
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
app.post("/api/auth/login", async (req, res) => {
  try {
    const { username, password } = req.body;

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
    });
  } catch (error) {
    console.error("Get room info error:", error);
    res.status(500).json({ error: "Failed to fetch room info" });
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

    // Get recent messages
    const messages = await db
      .select({
        id: schema.messages.id,
        content: schema.messages.content,
        timestamp: schema.messages.timestamp,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatar: schema.users.avatar,
      })
      .from(schema.messages)
      .innerJoin(schema.users, eq(schema.messages.userId, schema.users.id))
      .where(eq(schema.messages.roomId, parseInt(roomId)))
      .orderBy(schema.messages.timestamp)
      .limit(100);

    res.json(messages);
  } catch (error) {
    console.error("Error fetching messages:", error);
    res.status(500).json({ error: "Failed to fetch messages" });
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

      // Store user info
      activeUsers.set(socket.id, {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        status: user.status,
      });

      socket.emit("authenticated", {
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        status: user.status,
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

      // Get room users and count
      const roomUsers = [];
      const roomSockets = activeRooms.get(roomId);
      if (roomSockets) {
        for (const socketId of roomSockets) {
          const user = activeUsers.get(socketId);
          if (user) {
            roomUsers.push({
              username: user.username,
              displayName: user.displayName,
              avatar: user.avatar,
              status: user.status,
            });
          }
        }
      }

      const userCount = roomSockets ? roomSockets.size : 0;

      // Notify room of user joined and send updated count
      io.to(`room_${roomId}`).emit("user_joined", {
        username: userInfo.username,
        displayName: userInfo.displayName,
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
      const { message } = data;
      const userInfo = activeUsers.get(socket.id);

      if (!userInfo || !userInfo.roomId) {
        socket.emit("error", { message: "Not in a room" });
        return;
      }

      // Save message to database
      const [savedMessage] = await db
        .insert(schema.messages)
        .values({
          roomId: userInfo.roomId,
          userId: userInfo.userId,
          content: message,
        })
        .returning();

      // Broadcast message to room
      io.to(`room_${userInfo.roomId}`).emit("new_message", {
        id: savedMessage.id,
        username: userInfo.username,
        displayName: userInfo.displayName,
        avatar: userInfo.avatar,
        content: message,
        timestamp: savedMessage.timestamp,
      });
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

  socket.on("disconnect", () => {
    const userInfo = activeUsers.get(socket.id);

    if (userInfo && userInfo.roomId) {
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
