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
const activeCalls = new Map(); // Track active video calls in rooms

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