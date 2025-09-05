const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');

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

// Store for users and rooms
const users = new Map();
const rooms = new Map();

// 2FA Configuration for specific users
const twoFAUsers = ['HomeWrecker', 'Bedelaar'];
const twoFASecrets = new Map();

// Initialize 2FA secrets for required users
twoFAUsers.forEach(username => {
  if (!twoFASecrets.has(username)) {
    const secret = speakeasy.generateSecret({
      name: `PrivateChat (${username})`,
      issuer: 'Private Chat App'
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

// Serve the main page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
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

  // Handle disconnection
  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (user) {
      if (user.room) {
        const room = rooms.get(user.room);
        if (room) {
          room.users.delete(socket.id);
          socket.to(user.room).emit('userLeft', { username: user.username });
          
          // Clean up empty rooms
          if (room.users.size === 0) {
            rooms.delete(user.room);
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
  console.log(`Private Chat Server running on port ${PORT}`);
  console.log(`Access the chat at: http://localhost:${PORT}`);
});