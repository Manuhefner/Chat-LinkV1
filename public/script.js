const socket = io();

// DOM elements
const authScreen = document.getElementById('authScreen');
const roomScreen = document.getElementById('roomScreen');
const chatScreen = document.getElementById('chatScreen');
const statusMessage = document.getElementById('statusMessage');

const authForm = document.getElementById('authForm');
const usernameInput = document.getElementById('usernameInput');

const roomForm = document.getElementById('roomForm');
const roomIdInput = document.getElementById('roomIdInput');
const roomPasswordInput = document.getElementById('roomPasswordInput');

const messageForm = document.getElementById('messageForm');
const messageInput = document.getElementById('messageInput');
const messagesContainer = document.getElementById('messages');
const typingIndicator = document.getElementById('typingIndicator');
const roomTitle = document.getElementById('roomTitle');
const userCount = document.getElementById('userCount');
const leaveRoomBtn = document.getElementById('leaveRoomBtn');

// State
let currentUser = null;
let currentRoom = null;
let typingTimeout = null;
let isTyping = false;

// Show status message
function showStatus(message, isSuccess = false) {
    statusMessage.textContent = message;
    statusMessage.className = `status-message ${isSuccess ? 'success' : ''}`;
    statusMessage.classList.remove('hidden');
    
    setTimeout(() => {
        statusMessage.classList.add('hidden');
    }, 3000);
}

// Switch between screens
function showScreen(screen) {
    authScreen.classList.add('hidden');
    roomScreen.classList.add('hidden');
    chatScreen.classList.add('hidden');
    screen.classList.remove('hidden');
}

// Authentication
authForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const username = usernameInput.value.trim();
    
    if (username.length < 2) {
        showStatus('Username must be at least 2 characters long');
        return;
    }
    
    socket.emit('authenticate', { username });
});

// Room joining
roomForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const roomId = roomIdInput.value.trim();
    const password = roomPasswordInput.value;
    
    if (roomId.length < 3) {
        showStatus('Room ID must be at least 3 characters long');
        return;
    }
    
    if (password.length < 1) {
        showStatus('Password is required');
        return;
    }
    
    socket.emit('joinRoom', { roomId, password });
});

// Message sending
messageForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = messageInput.value.trim();
    
    if (text.length === 0) return;
    
    socket.emit('sendMessage', { text });
    messageInput.value = '';
    
    // Stop typing indicator
    if (isTyping) {
        socket.emit('stopTyping');
        isTyping = false;
    }
});

// Typing indicator
messageInput.addEventListener('input', () => {
    if (!isTyping) {
        socket.emit('typing');
        isTyping = true;
    }
    
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
        socket.emit('stopTyping');
        isTyping = false;
    }, 1000);
});

// Leave room
leaveRoomBtn.addEventListener('click', () => {
    currentRoom = null;
    showScreen(roomScreen);
    roomIdInput.value = '';
    roomPasswordInput.value = '';
    messagesContainer.innerHTML = '';
});

// Add message to chat
function addMessage(message, isOwn = false, isSystem = false) {
    const messageDiv = document.createElement('div');
    
    if (isSystem) {
        messageDiv.className = 'system-message';
        messageDiv.textContent = message;
    } else {
        messageDiv.className = `message ${isOwn ? 'own' : 'other'}`;
        
        const headerDiv = document.createElement('div');
        headerDiv.className = 'message-header';
        headerDiv.textContent = `${message.username} • ${new Date(message.timestamp).toLocaleTimeString()}`;
        
        const textDiv = document.createElement('div');
        textDiv.className = 'message-text';
        textDiv.textContent = message.text;
        
        messageDiv.appendChild(headerDiv);
        messageDiv.appendChild(textDiv);
    }
    
    messagesContainer.appendChild(messageDiv);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

// Socket event handlers
socket.on('authenticated', (data) => {
    currentUser = data;
    showStatus(`Welcome, ${data.username}!`, true);
    showScreen(roomScreen);
});

socket.on('roomJoined', (data) => {
    currentRoom = data;
    roomTitle.textContent = `Room: ${data.roomId}`;
    userCount.textContent = `${data.users.length} user${data.users.length !== 1 ? 's' : ''}`;
    
    messagesContainer.innerHTML = '';
    
    // Load message history
    data.messages.forEach(message => {
        addMessage(message, message.username === currentUser.username);
    });
    
    showStatus(`Joined room: ${data.roomId}`, true);
    showScreen(chatScreen);
    messageInput.focus();
});

socket.on('newMessage', (message) => {
    addMessage(message, message.username === currentUser.username);
});

socket.on('userJoined', (data) => {
    addMessage(`${data.username} joined the room`, false, true);
    if (currentRoom) {
        currentRoom.users.push(data.username);
        userCount.textContent = `${currentRoom.users.length} user${currentRoom.users.length !== 1 ? 's' : ''}`;
    }
});

socket.on('userLeft', (data) => {
    addMessage(`${data.username} left the room`, false, true);
    if (currentRoom) {
        currentRoom.users = currentRoom.users.filter(user => user !== data.username);
        userCount.textContent = `${currentRoom.users.length} user${currentRoom.users.length !== 1 ? 's' : ''}`;
    }
});

socket.on('userTyping', (data) => {
    typingIndicator.textContent = `${data.username} is typing...`;
    typingIndicator.classList.remove('hidden');
});

socket.on('userStoppedTyping', (data) => {
    typingIndicator.classList.add('hidden');
});

socket.on('error', (message) => {
    showStatus(message);
});

socket.on('disconnect', () => {
    showStatus('Disconnected from server');
    showScreen(authScreen);
    currentUser = null;
    currentRoom = null;
});

// Focus username input on page load
usernameInput.focus();