const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_test_YOUR_KEY_HERE');
const multer = require('multer');
const fs = require('fs').promises;
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads')));

// Multer configuration for file uploads
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    const dir = file.fieldname === 'video' ? 'public/uploads/videos' : 'public/uploads/thumbnails';
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${uuidv4()}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 500 * 1024 * 1024 // 500MB limit for videos
  },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'video') {
      const allowedTypes = /mp4|webm|ogg|mov/;
      const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
      if (extname) {
        return cb(null, true);
      }
      cb(new Error('Only video files are allowed'));
    } else if (file.fieldname === 'thumbnail') {
      const allowedTypes = /jpeg|jpg|png|gif/;
      const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
      if (extname) {
        return cb(null, true);
      }
      cb(new Error('Only image files are allowed for thumbnails'));
    }
    cb(null, true);
  }
});

// Store for users and rooms
const users = new Map();
const rooms = new Map();
const activeCalls = new Map(); // Track active video calls in rooms

// Video content storage
const videos = new Map();
const userPurchases = new Map();
const contentCreators = new Set(['HomeWrecker', 'Bedelaar']); // Content creators can upload

// 2FA Configuration for specific users
const twoFAUsers = ['HomeWrecker', 'Bedelaar'];
const twoFASecrets = new Map();

// Initialize 2FA secrets for required users
twoFAUsers.forEach(username => {
  if (!twoFASecrets.has(username)) {
    const secret = speakeasy.generateSecret({
      name: `PrivateChat (${username})`,
      issuer: 'Chat With me if you wanna see...'
    });
    twoFASecrets.set(username, secret);
    console.log(`2FA secret generated for ${username}`);
  }
});

// API endpoint to get 2FA QR code for setup
app.get('/api/2fa/setup/:username', async (req, res) => {
  const username = req.params.username;
  
  if (!twoFAUsers.includes(username)) {
    return res.status(404).json({ error: 'User not configured for 2FA' });
  }

  const secret = twoFASecrets.get(username);
  if (!secret) {
    return res.status(500).json({ error: '2FA secret not found' });
  }

  try {
    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);
    res.json({
      qrCode: qrCodeUrl,
      manualEntryKey: secret.base32
    });
  } catch (error) {
    console.error('Error generating QR code:', error);
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Health check endpoint for deployment platforms
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Serve the main page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Serve videos page
app.get('/videos', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'videos.html'));
});

// Make Stripe key available to frontend
app.get('/api/stripe-key', (req, res) => {
  res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || 'pk_test_YOUR_KEY_HERE' });
});

// Get user information
app.get('/api/user/:username', (req, res) => {
  const username = req.params.username;
  const purchases = userPurchases.get(username) || [];
  
  res.json({
    username,
    isCreator: contentCreators.has(username),
    purchasedVideos: purchases
  });
});

// Get all videos
app.get('/api/videos', (req, res) => {
  const videoList = Array.from(videos.values()).map(video => ({
    ...video,
    url: video.type === 'teaser' ? `/uploads/videos/${video.filename}` : null,
    preview: video.type === 'premium' ? `/uploads/videos/${video.filename}` : null // Short preview for premium
  }));
  res.json(videoList);
});

// Get video URL for purchased content
app.get('/api/videos/:id/url', (req, res) => {
  const videoId = req.params.id;
  const userId = req.query.user;
  
  const video = videos.get(videoId);
  if (!video) {
    return res.status(404).json({ error: 'Video not found' });
  }
  
  // Check if video is free or user has purchased it
  if (video.type === 'teaser') {
    res.json({ url: `/uploads/videos/${video.filename}` });
  } else {
    const purchases = userPurchases.get(userId) || [];
    if (purchases.includes(videoId)) {
      res.json({ url: `/uploads/videos/${video.filename}` });
    } else {
      res.status(403).json({ error: 'Video not purchased' });
    }
  }
});

// Upload video (creators only)
app.post('/api/upload-video', upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'thumbnail', maxCount: 1 }
]), async (req, res) => {
  try {
    const { title, description, price, type, uploadedBy } = req.body;
    
    // Check if user is a content creator
    if (!contentCreators.has(uploadedBy)) {
      return res.status(403).json({ error: 'Not authorized to upload videos' });
    }
    
    const videoFile = req.files['video'][0];
    const thumbnailFile = req.files['thumbnail'] ? req.files['thumbnail'][0] : null;
    
    const videoId = uuidv4();
    const videoData = {
      id: videoId,
      title,
      description,
      price: parseFloat(price),
      type, // 'teaser' or 'premium'
      filename: videoFile.filename,
      thumbnail: thumbnailFile ? `/uploads/thumbnails/${thumbnailFile.filename}` : null,
      uploadedBy,
      uploadedAt: new Date().toISOString(),
      views: 0
    };
    
    videos.set(videoId, videoData);
    
    res.json({ success: true, video: videoData });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Failed to upload video' });
  }
});

// Track video view
app.post('/api/videos/:id/view', (req, res) => {
  const videoId = req.params.id;
  const video = videos.get(videoId);
  
  if (video) {
    video.views = (video.views || 0) + 1;
    videos.set(videoId, video);
  }
  
  res.json({ success: true });
});

// Create payment intent for video purchase
app.post('/api/create-payment-intent', async (req, res) => {
  try {
    const { amount, videoId, userId } = req.body;
    
    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(amount * 100), // Convert to cents
      currency: 'usd',
      metadata: {
        videoId,
        userId
      }
    });
    
    res.json({ clientSecret: paymentIntent.client_secret });
  } catch (error) {
    console.error('Payment intent error:', error);
    res.status(500).json({ error: 'Failed to create payment intent' });
  }
});

// Webhook to handle successful payments
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
  
  let event;
  
  try {
    if (endpointSecret) {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } else {
      // For testing without webhook secret
      event = JSON.parse(req.body.toString());
    }
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  
  // Handle the event
  if (event.type === 'payment_intent.succeeded') {
    const paymentIntent = event.data.object;
    const { videoId, userId } = paymentIntent.metadata;
    
    // Record the purchase
    const purchases = userPurchases.get(userId) || [];
    if (!purchases.includes(videoId)) {
      purchases.push(videoId);
      userPurchases.set(userId, purchases);
    }
    
    console.log(`User ${userId} purchased video ${videoId}`);
  }
  
  res.json({ received: true });
});

// Socket.IO connection handling
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // Handle user authentication
  socket.on('authenticate', (userData) => {
    const username = userData.username;
    
    // Check if user requires 2FA
    if (twoFAUsers.includes(username)) {
      if (!userData.twoFAToken) {
        socket.emit('require2FA', { username });
        return;
      }
      
      // Verify 2FA token
      const secret = twoFASecrets.get(username);
      if (!secret) {
        socket.emit('error', '2FA configuration error');
        return;
      }
      
      const verified = speakeasy.totp.verify({
        secret: secret.base32,
        encoding: 'base32',
        token: userData.twoFAToken,
        window: 1
      });
      
      if (!verified) {
        socket.emit('error', 'Invalid 2FA code');
        return;
      }
    }
    
    const user = {
      id: socket.id,
      username: username,
      room: null
    };
    users.set(socket.id, user);
    socket.emit('authenticated', { userId: socket.id, username: username });
    console.log(`User ${username} authenticated with ID: ${socket.id}`);
  });

  // Handle joining a room
  socket.on('joinRoom', (roomData) => {
    const user = users.get(socket.id);
    if (!user) {
      socket.emit('error', 'Please authenticate first');
      return;
    }

    const roomId = roomData.roomId;
    const roomPassword = roomData.password;

    // Create room if it doesn't exist
    if (!rooms.has(roomId)) {
      rooms.set(roomId, {
        id: roomId,
        password: roomPassword,
        users: new Set(),
        messages: []
      });
    }

    const room = rooms.get(roomId);

    // Check password for existing rooms
    if (room.password !== roomPassword) {
      socket.emit('error', 'Incorrect room password');
      return;
    }

    // Leave previous room if any
    if (user.room) {
      socket.leave(user.room);
      const prevRoom = rooms.get(user.room);
      if (prevRoom) {
        prevRoom.users.delete(socket.id);
        socket.to(user.room).emit('userLeft', { username: user.username });
      }
    }

    // Join new room
    socket.join(roomId);
    user.room = roomId;
    room.users.add(socket.id);

    // Send room history to the user
    socket.emit('roomJoined', {
      roomId: roomId,
      messages: room.messages,
      users: Array.from(room.users).map(id => users.get(id)?.username).filter(Boolean)
    });

    // Notify others in the room
    socket.to(roomId).emit('userJoined', { username: user.username });
    console.log(`User ${user.username} joined room: ${roomId}`);
  });

  // Handle sending messages
  socket.on('sendMessage', (messageData) => {
    const user = users.get(socket.id);
    if (!user || !user.room) {
      socket.emit('error', 'Please join a room first');
      return;
    }

    const message = {
      id: uuidv4(),
      username: user.username,
      text: messageData.text,
      timestamp: new Date().toISOString()
    };

    const room = rooms.get(user.room);
    if (room) {
      room.messages.push(message);
      // Keep only last 100 messages
      if (room.messages.length > 100) {
        room.messages = room.messages.slice(-100);
      }
    }

    // Send message to all users in the room
    io.to(user.room).emit('newMessage', message);
    console.log(`Message sent in room ${user.room} by ${user.username}: ${messageData.text}`);
  });

  // Handle typing indicators
  socket.on('typing', () => {
    const user = users.get(socket.id);
    if (user && user.room) {
      socket.to(user.room).emit('userTyping', { username: user.username });
    }
  });

  socket.on('stopTyping', () => {
    const user = users.get(socket.id);
    if (user && user.room) {
      socket.to(user.room).emit('userStoppedTyping', { username: user.username });
    }
  });

  // Video call signaling handlers
  socket.on('startVideoCall', () => {
    const user = users.get(socket.id);
    if (!user || !user.room) {
      socket.emit('error', 'Please join a room first');
      return;
    }

    const roomId = user.room;
    if (!activeCalls.has(roomId)) {
      activeCalls.set(roomId, {
        roomId: roomId,
        participants: new Set(),
        startedBy: user.username,
        startedAt: new Date().toISOString()
      });
    }

    const call = activeCalls.get(roomId);
    call.participants.add(socket.id);

    // Notify all users in the room about the video call
    io.to(roomId).emit('videoCallStarted', {
      startedBy: user.username,
      participants: Array.from(call.participants).map(id => users.get(id)?.username).filter(Boolean)
    });

    console.log(`Video call started in room ${roomId} by ${user.username}`);
  });

  socket.on('joinVideoCall', () => {
    const user = users.get(socket.id);
    if (!user || !user.room) {
      socket.emit('error', 'Please join a room first');
      return;
    }

    const roomId = user.room;
    const call = activeCalls.get(roomId);
    if (!call) {
      socket.emit('error', 'No active video call in this room');
      return;
    }

    call.participants.add(socket.id);
    
    // Notify existing participants about new joiner
    socket.to(roomId).emit('userJoinedCall', { username: user.username, socketId: socket.id });
    
    // Send current participants to the new joiner
    socket.emit('callParticipants', {
      participants: Array.from(call.participants)
        .filter(id => id !== socket.id)
        .map(id => ({ socketId: id, username: users.get(id)?.username }))
        .filter(p => p.username)
    });

    console.log(`${user.username} joined video call in room ${roomId}`);
  });

  socket.on('leaveVideoCall', () => {
    const user = users.get(socket.id);
    if (!user || !user.room) return;

    const roomId = user.room;
    const call = activeCalls.get(roomId);
    if (call) {
      call.participants.delete(socket.id);
      socket.to(roomId).emit('userLeftCall', { username: user.username, socketId: socket.id });

      // End call if no participants left
      if (call.participants.size === 0) {
        activeCalls.delete(roomId);
        io.to(roomId).emit('videoCallEnded');
        console.log(`Video call ended in room ${roomId} (no participants)`);
      }
    }
  });

  // WebRTC signaling (with room validation)
  socket.on('webrtc-offer', (data) => {
    const user = users.get(socket.id);
    const targetUser = users.get(data.target);
    
    // Validate both users are in the same room and in an active call
    if (user && targetUser && user.room === targetUser.room && user.room) {
      const call = activeCalls.get(user.room);
      if (call && call.participants.has(socket.id) && call.participants.has(data.target)) {
        socket.to(data.target).emit('webrtc-offer', {
          offer: data.offer,
          caller: socket.id
        });
      }
    }
  });

  socket.on('webrtc-answer', (data) => {
    const user = users.get(socket.id);
    const targetUser = users.get(data.target);
    
    // Validate both users are in the same room and in an active call
    if (user && targetUser && user.room === targetUser.room && user.room) {
      const call = activeCalls.get(user.room);
      if (call && call.participants.has(socket.id) && call.participants.has(data.target)) {
        socket.to(data.target).emit('webrtc-answer', {
          answer: data.answer,
          answerer: socket.id
        });
      }
    }
  });

  socket.on('webrtc-ice-candidate', (data) => {
    const user = users.get(socket.id);
    const targetUser = users.get(data.target);
    
    // Validate both users are in the same room and in an active call
    if (user && targetUser && user.room === targetUser.room && user.room) {
      const call = activeCalls.get(user.room);
      if (call && call.participants.has(socket.id) && call.participants.has(data.target)) {
        socket.to(data.target).emit('webrtc-ice-candidate', {
          candidate: data.candidate,
          sender: socket.id
        });
      }
    }
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (user) {
      if (user.room) {
        const room = rooms.get(user.room);
        if (room) {
          room.users.delete(socket.id);
          socket.to(user.room).emit('userLeft', { username: user.username });
          
          // Clean up video call if user was participating
          const call = activeCalls.get(user.room);
          if (call && call.participants.has(socket.id)) {
            call.participants.delete(socket.id);
            socket.to(user.room).emit('userLeftCall', { username: user.username, socketId: socket.id });
            
            // End call if no participants left
            if (call.participants.size === 0) {
              activeCalls.delete(user.room);
              socket.to(user.room).emit('videoCallEnded');
              console.log(`Video call ended in room ${user.room} (user disconnected)`);
            }
          }
          
          // Clean up empty rooms
          if (room.users.size === 0) {
            rooms.delete(user.room);
            activeCalls.delete(user.room); // Also clean up any call data
            console.log(`Room ${user.room} deleted (empty)`);
          }
        }
      }
      users.delete(socket.id);
      console.log(`User ${user.username} disconnected`);
    }
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Chat With me if you wanna see... Server running on port ${PORT}`);
  console.log(`Access the chat at: http://localhost:${PORT}`);
});