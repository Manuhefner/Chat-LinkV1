const socket = io();

// DOM elements
const authScreen = document.getElementById('authScreen');
const twoFAScreen = document.getElementById('twoFAScreen');
const roomScreen = document.getElementById('roomScreen');
const chatScreen = document.getElementById('chatScreen');
const statusMessage = document.getElementById('statusMessage');

const authForm = document.getElementById('authForm');
const usernameInput = document.getElementById('usernameInput');

const twoFAForm = document.getElementById('twoFAForm');
const twoFAInput = document.getElementById('twoFAInput');
const qrSetup = document.getElementById('qrSetup');
const qrCodeImage = document.getElementById('qrCodeImage');
const manualKey = document.getElementById('manualKey');
const showQRBtn = document.getElementById('showQRBtn');
const backToAuthBtn = document.getElementById('backToAuthBtn');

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

// Video call elements
const startVideoBtn = document.getElementById('startVideoBtn');
const videoCallSection = document.getElementById('videoCallSection');
const localVideo = document.getElementById('localVideo');
const remoteVideos = document.getElementById('remoteVideos');
const muteBtn = document.getElementById('muteBtn');
const videoToggleBtn = document.getElementById('videoToggleBtn');
const endCallBtn = document.getElementById('endCallBtn');
const callStatus = document.getElementById('callStatus');

// State
let currentUser = null;
let currentRoom = null;
let typingTimeout = null;
let isTyping = false;
let pendingUsername = null;

// Video call state
let localStream = null;
let isInCall = false;
let isMuted = false;
let isVideoEnabled = true;
let peerConnections = new Map(); // Store connections for each remote user
const iceConfiguration = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ]
};

// Show status message
function showStatus(message, isSuccess = false) {
    statusMessage.textContent = message;
    statusMessage.className = `status-message ${isSuccess ? 'success' : ''}`;
    statusMessage.classList.remove('hidden');
    
    setTimeout(() => {
        statusMessage.classList.add('hidden');
    }, 3000);
}

// Video call functions
async function startVideoCall() {
    try {
        localStream = await navigator.mediaDevices.getUserMedia({ 
            video: true, 
            audio: true 
        });
        
        localVideo.srcObject = localStream;
        isInCall = true;
        isVideoEnabled = true;
        isMuted = false;
        
        videoCallSection.classList.remove('hidden');
        startVideoBtn.textContent = '📹 Join Call';
        startVideoBtn.disabled = true;
        
        socket.emit('startVideoCall');
        showStatus('Video call started!', true);
        
    } catch (error) {
        console.error('Error accessing media devices:', error);
        showStatus('Unable to access camera/microphone. Please check permissions.');
    }
}

async function joinVideoCall() {
    try {
        localStream = await navigator.mediaDevices.getUserMedia({ 
            video: true, 
            audio: true 
        });
        
        localVideo.srcObject = localStream;
        isInCall = true;
        isVideoEnabled = true;
        isMuted = false;
        
        videoCallSection.classList.remove('hidden');
        startVideoBtn.textContent = '📹 In Call';
        startVideoBtn.disabled = true;
        
        socket.emit('joinVideoCall');
        showStatus('Joined video call!', true);
        
    } catch (error) {
        console.error('Error accessing media devices:', error);
        showStatus('Unable to access camera/microphone. Please check permissions.');
    }
}

function endVideoCall() {
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
        localStream = null;
    }
    
    localVideo.srcObject = null;
    
    // Close all peer connections
    peerConnections.forEach((pc, socketId) => {
        pc.close();
    });
    peerConnections.clear();
    
    // Clear remote videos
    remoteVideos.innerHTML = '';
    
    isInCall = false;
    videoCallSection.classList.add('hidden');
    startVideoBtn.textContent = '📹 Start Video';
    startVideoBtn.disabled = false;
    
    socket.emit('leaveVideoCall');
    showStatus('Left video call', true);
}

function toggleMute() {
    if (localStream) {
        const audioTrack = localStream.getAudioTracks()[0];
        if (audioTrack) {
            audioTrack.enabled = !audioTrack.enabled;
            isMuted = !audioTrack.enabled;
            muteBtn.textContent = isMuted ? '🔇 Unmute' : '🎤 Mute';
            muteBtn.classList.toggle('muted', isMuted);
        }
    }
}

function toggleVideo() {
    if (localStream) {
        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) {
            videoTrack.enabled = !videoTrack.enabled;
            isVideoEnabled = videoTrack.enabled;
            videoToggleBtn.textContent = isVideoEnabled ? '📹 Video' : '🔳 Video Off';
        }
    }
}

// WebRTC peer connection functions
async function createPeerConnection(remoteSocketId, isInitiator = false) {
    const peerConnection = new RTCPeerConnection(iceConfiguration);
    
    // Add local stream to peer connection
    if (localStream) {
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });
    }
    
    // Handle remote stream
    peerConnection.ontrack = (event) => {
        const remoteStream = event.streams[0];
        addRemoteVideo(remoteSocketId, remoteStream);
    };
    
    // Handle ICE candidates
    peerConnection.onicecandidate = (event) => {
        if (event.candidate) {
            socket.emit('webrtc-ice-candidate', {
                target: remoteSocketId,
                candidate: event.candidate
            });
        }
    };
    
    // Handle connection state changes
    peerConnection.onconnectionstatechange = () => {
        console.log(`Connection state with ${remoteSocketId}: ${peerConnection.connectionState}`);
        if (peerConnection.connectionState === 'disconnected' || 
            peerConnection.connectionState === 'failed') {
            removeRemoteVideo(remoteSocketId);
        }
    };
    
    peerConnections.set(remoteSocketId, peerConnection);
    
    // If initiator, create and send offer
    if (isInitiator) {
        try {
            const offer = await peerConnection.createOffer();
            await peerConnection.setLocalDescription(offer);
            
            socket.emit('webrtc-offer', {
                target: remoteSocketId,
                offer: offer
            });
        } catch (error) {
            console.error('Error creating offer:', error);
        }
    }
    
    return peerConnection;
}

function addRemoteVideo(socketId, stream) {
    // Remove existing video if any
    removeRemoteVideo(socketId);
    
    const remoteVideoContainer = document.createElement('div');
    remoteVideoContainer.className = 'remote-video-container';
    remoteVideoContainer.id = `remote-${socketId}`;
    
    const remoteVideo = document.createElement('video');
    remoteVideo.className = 'remote-video';
    remoteVideo.autoplay = true;
    remoteVideo.playsinline = true;
    remoteVideo.srcObject = stream;
    
    const username = 'Remote User'; // Will be updated with actual username from server events
    const label = document.createElement('span');
    label.className = 'video-label';
    label.textContent = username;
    
    remoteVideoContainer.appendChild(remoteVideo);
    remoteVideoContainer.appendChild(label);
    remoteVideos.appendChild(remoteVideoContainer);
}

function removeRemoteVideo(socketId) {
    const existingVideo = document.getElementById(`remote-${socketId}`);
    if (existingVideo) {
        existingVideo.remove();
    }
}

async function handleOffer(offer, callerSocketId) {
    try {
        const peerConnection = await createPeerConnection(callerSocketId, false);
        await peerConnection.setRemoteDescription(offer);
        
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);
        
        socket.emit('webrtc-answer', {
            target: callerSocketId,
            answer: answer
        });
    } catch (error) {
        console.error('Error handling offer:', error);
    }
}

async function handleAnswer(answer, answererSocketId) {
    try {
        const peerConnection = peerConnections.get(answererSocketId);
        if (peerConnection) {
            await peerConnection.setRemoteDescription(answer);
        }
    } catch (error) {
        console.error('Error handling answer:', error);
    }
}

async function handleIceCandidate(candidate, senderSocketId) {
    try {
        const peerConnection = peerConnections.get(senderSocketId);
        if (peerConnection) {
            await peerConnection.addIceCandidate(candidate);
        }
    } catch (error) {
        console.error('Error handling ICE candidate:', error);
    }
}

// Switch between screens
function showScreen(screen) {
    authScreen.classList.add('hidden');
    twoFAScreen.classList.add('hidden');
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
    
    pendingUsername = username;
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

// 2FA form submission
twoFAForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const twoFAToken = twoFAInput.value.trim();
    
    if (twoFAToken.length !== 6 || !/^\d{6}$/.test(twoFAToken)) {
        showStatus('Please enter a 6-digit numeric code');
        return;
    }
    
    socket.emit('authenticate', { 
        username: pendingUsername, 
        twoFAToken: twoFAToken 
    });
});

// Fetch and show QR code
async function loadQRCode(username) {
    try {
        const response = await fetch(`/api/2fa/setup/${username}`);
        const data = await response.json();
        
        if (response.ok) {
            qrCodeImage.src = data.qrCode;
            manualKey.textContent = data.manualEntryKey;
            qrSetup.classList.remove('hidden');
        } else {
            showStatus('Failed to load 2FA setup: ' + data.error);
        }
    } catch (error) {
        showStatus('Error loading 2FA setup');
        console.error(error);
    }
}

// Show QR button handler
showQRBtn.addEventListener('click', () => {
    if (pendingUsername) {
        loadQRCode(pendingUsername);
    }
});

// Back to auth button handler
backToAuthBtn.addEventListener('click', () => {
    showScreen(authScreen);
    twoFAInput.value = '';
    qrSetup.classList.add('hidden');
    pendingUsername = null;
});

// Video call event handlers
startVideoBtn.addEventListener('click', () => {
    if (!isInCall) {
        startVideoCall();
    } else {
        joinVideoCall();
    }
});

muteBtn.addEventListener('click', toggleMute);
videoToggleBtn.addEventListener('click', toggleVideo);
endCallBtn.addEventListener('click', endVideoCall);

// Leave room
leaveRoomBtn.addEventListener('click', () => {
    if (isInCall) {
        endVideoCall();
    }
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
socket.on('require2FA', (data) => {
    showScreen(twoFAScreen);
    showStatus('This account requires two-factor authentication');
    twoFAInput.focus();
});

socket.on('authenticated', (data) => {
    currentUser = data;
    showStatus(`Welcome, ${data.username}!`, true);
    showScreen(roomScreen);
    // Reset 2FA form
    twoFAInput.value = '';
    qrSetup.classList.add('hidden');
    pendingUsername = null;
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

// Video call socket events
socket.on('videoCallStarted', (data) => {
    showStatus(`${data.startedBy} started a video call`, true);
    if (!isInCall) {
        startVideoBtn.textContent = '📹 Join Call';
        startVideoBtn.disabled = false;
    }
});

socket.on('userJoinedCall', async (data) => {
    showStatus(`${data.username} joined the call`, true);
    if (isInCall && localStream) {
        // Create peer connection for new participant
        await createPeerConnection(data.socketId, true);
    }
});

socket.on('callParticipants', async (data) => {
    // Connect to existing participants
    for (const participant of data.participants) {
        if (isInCall && localStream) {
            await createPeerConnection(participant.socketId, true);
        }
    }
});

socket.on('userLeftCall', (data) => {
    showStatus(`${data.username} left the call`);
    removeRemoteVideo(data.socketId);
    
    const peerConnection = peerConnections.get(data.socketId);
    if (peerConnection) {
        peerConnection.close();
        peerConnections.delete(data.socketId);
    }
});

socket.on('videoCallEnded', () => {
    showStatus('Video call ended');
    endVideoCall();
});

// WebRTC signaling events
socket.on('webrtc-offer', async (data) => {
    if (isInCall) {
        await handleOffer(data.offer, data.caller);
    }
});

socket.on('webrtc-answer', async (data) => {
    if (isInCall) {
        await handleAnswer(data.answer, data.answerer);
    }
});

socket.on('webrtc-ice-candidate', async (data) => {
    if (isInCall) {
        await handleIceCandidate(data.candidate, data.sender);
    }
});

socket.on('disconnect', () => {
    showStatus('Disconnected from server');
    if (isInCall) {
        endVideoCall();
    }
    showScreen(authScreen);
    currentUser = null;
    currentRoom = null;
});

// Focus username input on page load
usernameInput.focus();