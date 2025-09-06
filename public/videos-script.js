// Initialize Stripe (fetch key from server)
let stripe;
fetch('/api/stripe-key')
  .then(res => res.json())
  .then(data => {
    stripe = Stripe(data.publishableKey);
  })
  .catch(err => console.error('Error loading Stripe:', err));
let elements;
let paymentIntentClientSecret;

// Socket connection
const socket = io();

// DOM Elements
const teaserGrid = document.getElementById('teaserGrid');
const premiumGrid = document.getElementById('premiumGrid');
const uploadBtn = document.getElementById('uploadBtn');
const chatBtn = document.getElementById('chatBtn');
const logoutBtn = document.getElementById('logoutBtn');
const uploadModal = document.getElementById('uploadModal');
const videoModal = document.getElementById('videoModal');
const paymentModal = document.getElementById('paymentModal');
const uploadForm = document.getElementById('uploadForm');
const statusMessage = document.getElementById('statusMessage');

// User state
let currentUser = null;
let isCreator = false;
let purchasedVideos = [];

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
    checkAuthentication();
    loadVideos();
    setupEventListeners();
});

// Check authentication
function checkAuthentication() {
    const user = localStorage.getItem('chatUsername');
    if (!user) {
        window.location.href = '/';
        return;
    }
    currentUser = user;
    
    // Check if user is a content creator
    fetch(`/api/user/${user}`)
        .then(res => res.json())
        .then(data => {
            isCreator = data.isCreator || false;
            if (isCreator) {
                uploadBtn.classList.remove('hidden');
            }
            purchasedVideos = data.purchasedVideos || [];
        })
        .catch(err => console.error('Error fetching user data:', err));
}

// Setup event listeners
function setupEventListeners() {
    uploadBtn.addEventListener('click', () => openModal(uploadModal));
    chatBtn.addEventListener('click', () => window.location.href = '/');
    logoutBtn.addEventListener('click', logout);
    
    // Modal close buttons
    document.querySelectorAll('.close-modal').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const modal = e.target.closest('.modal');
            closeModal(modal);
        });
    });
    
    // Upload form
    uploadForm.addEventListener('submit', handleUpload);
    
    // File input changes
    document.getElementById('videoFile').addEventListener('change', (e) => {
        const label = e.target.nextElementSibling;
        const fileName = e.target.files[0]?.name || 'Choose Video File';
        label.querySelector('span').textContent = `📹 ${fileName}`;
    });
    
    document.getElementById('thumbnailFile').addEventListener('change', (e) => {
        const label = e.target.nextElementSibling;
        const fileName = e.target.files[0]?.name || 'Choose Thumbnail';
        label.querySelector('span').textContent = `🖼️ ${fileName}`;
    });
}

// Load videos
async function loadVideos() {
    try {
        const response = await fetch('/api/videos');
        const videos = await response.json();
        
        // Separate teasers and premium videos
        const teasers = videos.filter(v => v.type === 'teaser');
        const premium = videos.filter(v => v.type === 'premium');
        
        // Display videos
        displayTeasers(teasers);
        displayPremiumVideos(premium);
    } catch (error) {
        console.error('Error loading videos:', error);
        showStatus('Failed to load videos', false);
    }
}

// Display teaser videos
function displayTeasers(videos) {
    teaserGrid.innerHTML = '';
    
    if (videos.length === 0) {
        teaserGrid.innerHTML = '<p class="no-content">No teasers available yet</p>';
        return;
    }
    
    videos.forEach(video => {
        const card = createVideoCard(video, false);
        teaserGrid.appendChild(card);
    });
}

// Display premium videos
function displayPremiumVideos(videos) {
    premiumGrid.innerHTML = '';
    
    if (videos.length === 0) {
        premiumGrid.innerHTML = '<p class="no-content">No premium content available yet</p>';
        return;
    }
    
    videos.forEach(video => {
        const isPurchased = purchasedVideos.includes(video.id);
        const card = createVideoCard(video, !isPurchased);
        premiumGrid.appendChild(card);
    });
}

// Create video card
function createVideoCard(video, isLocked) {
    const card = document.createElement('div');
    card.className = `video-card ${isLocked ? 'locked' : ''}`;
    
    // Format duration
    const duration = formatDuration(video.duration || 0);
    
    card.innerHTML = `
        <div class="video-thumbnail-container">
            <img src="${video.thumbnail || '/api/placeholder/300/200'}" alt="${video.title}" class="video-thumbnail">
            ${video.preview ? `<video src="${video.preview}" class="video-preview" muted loop></video>` : ''}
            ${video.type === 'premium' ? '<span class="premium-badge">Premium</span>' : ''}
            <span class="duration-badge">${duration}</span>
        </div>
        <div class="video-info">
            <h3 class="video-title">${video.title}</h3>
            <p class="video-description">${video.description}</p>
            <div class="video-meta">
                <span class="video-views">👁️ ${video.views || 0} views</span>
                ${video.type === 'premium' ? `<span class="video-price">$${video.price}</span>` : ''}
            </div>
        </div>
        ${isLocked ? `
            <div class="locked-overlay">
                <span class="lock-icon">🔒</span>
                <button class="unlock-btn" data-video-id="${video.id}">Unlock for $${video.price}</button>
            </div>
        ` : ''}
    `;
    
    // Add hover effect for preview
    if (video.preview) {
        const preview = card.querySelector('.video-preview');
        card.addEventListener('mouseenter', () => {
            preview.play().catch(() => {});
        });
        card.addEventListener('mouseleave', () => {
            preview.pause();
            preview.currentTime = 0;
        });
    }
    
    // Add click handler
    if (isLocked) {
        const unlockBtn = card.querySelector('.unlock-btn');
        unlockBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openPaymentModal(video);
        });
    } else {
        card.addEventListener('click', () => openVideoPlayer(video));
    }
    
    return card;
}

// Format duration
function formatDuration(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// Open video player
async function openVideoPlayer(video) {
    const modal = videoModal;
    const videoElement = document.getElementById('modalVideo');
    const title = document.getElementById('modalVideoTitle');
    const description = document.getElementById('modalVideoDescription');
    
    title.textContent = video.title;
    description.textContent = video.description;
    
    // Get video URL (handles both free and purchased videos)
    try {
        const response = await fetch(`/api/videos/${video.id}/url?user=${currentUser}`);
        if (response.ok) {
            const data = await response.json();
            videoElement.src = data.url;
            
            // Track view
            fetch(`/api/videos/${video.id}/view`, { method: 'POST' });
            
            openModal(modal);
        } else {
            showStatus('Unable to load video. Please try again.', false);
        }
    } catch (error) {
        console.error('Error loading video:', error);
        showStatus('Failed to load video', false);
    }
}

// Open payment modal
async function openPaymentModal(video) {
    const modal = paymentModal;
    document.getElementById('paymentTitle').textContent = video.title;
    document.getElementById('paymentPrice').textContent = `$${video.price}`;
    document.getElementById('paymentDescription').textContent = video.description;
    
    // Create payment intent
    try {
        const response = await fetch('/api/create-payment-intent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                amount: video.price,
                videoId: video.id,
                userId: currentUser
            })
        });
        
        const data = await response.json();
        paymentIntentClientSecret = data.clientSecret;
        
        // Setup Stripe Elements
        elements = stripe.elements({ clientSecret: paymentIntentClientSecret });
        const cardElement = elements.create('card', {
            style: {
                base: {
                    color: '#32325d',
                    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                    fontSmoothing: 'antialiased',
                    fontSize: '16px',
                    '::placeholder': {
                        color: '#aab7c4'
                    }
                },
                invalid: {
                    color: '#fa755a',
                    iconColor: '#fa755a'
                }
            }
        });
        
        cardElement.mount('#card-element');
        
        // Handle payment submission
        const submitButton = document.getElementById('submitPayment');
        submitButton.onclick = async () => {
            setLoading(true);
            
            const { error } = await stripe.confirmCardPayment(paymentIntentClientSecret, {
                payment_method: {
                    card: cardElement,
                    billing_details: {
                        name: currentUser
                    }
                }
            });
            
            if (error) {
                showCardError(error.message);
                setLoading(false);
            } else {
                // Payment successful
                purchasedVideos.push(video.id);
                closeModal(modal);
                showStatus('Payment successful! You can now watch the video.', true);
                loadVideos(); // Reload to update UI
                
                // Open the video
                setTimeout(() => openVideoPlayer(video), 1000);
            }
        };
        
        cardElement.on('change', ({error}) => {
            showCardError(error ? error.message : '');
        });
        
    } catch (error) {
        console.error('Error setting up payment:', error);
        showStatus('Failed to setup payment. Please try again.', false);
        return;
    }
    
    openModal(modal);
}

// Handle video upload
async function handleUpload(e) {
    e.preventDefault();
    
    const formData = new FormData();
    formData.append('title', document.getElementById('videoTitle').value);
    formData.append('description', document.getElementById('videoDescription').value);
    formData.append('price', document.getElementById('videoPrice').value);
    formData.append('type', document.getElementById('videoType').value);
    formData.append('video', document.getElementById('videoFile').files[0]);
    
    const thumbnailFile = document.getElementById('thumbnailFile').files[0];
    if (thumbnailFile) {
        formData.append('thumbnail', thumbnailFile);
    }
    
    formData.append('uploadedBy', currentUser);
    
    // Show progress
    const progressBar = document.getElementById('uploadProgress');
    const progressFill = progressBar.querySelector('.progress-fill');
    const progressText = progressBar.querySelector('.progress-text');
    progressBar.classList.remove('hidden');
    
    try {
        const xhr = new XMLHttpRequest();
        
        xhr.upload.addEventListener('progress', (e) => {
            if (e.lengthComputable) {
                const percentComplete = (e.loaded / e.total) * 100;
                progressFill.style.width = percentComplete + '%';
                progressText.textContent = Math.round(percentComplete) + '%';
            }
        });
        
        xhr.addEventListener('load', () => {
            if (xhr.status === 200) {
                showStatus('Video uploaded successfully!', true);
                closeModal(uploadModal);
                uploadForm.reset();
                loadVideos();
            } else {
                showStatus('Upload failed. Please try again.', false);
            }
            progressBar.classList.add('hidden');
        });
        
        xhr.addEventListener('error', () => {
            showStatus('Upload failed. Please try again.', false);
            progressBar.classList.add('hidden');
        });
        
        xhr.open('POST', '/api/upload-video');
        xhr.send(formData);
        
    } catch (error) {
        console.error('Upload error:', error);
        showStatus('Upload failed. Please try again.', false);
        progressBar.classList.add('hidden');
    }
}

// Modal functions
function openModal(modal) {
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
}

function closeModal(modal) {
    modal.classList.add('hidden');
    document.body.style.overflow = 'auto';
    
    // Clean up video if closing video modal
    if (modal === videoModal) {
        const video = document.getElementById('modalVideo');
        video.pause();
        video.src = '';
    }
    
    // Clean up Stripe elements if closing payment modal
    if (modal === paymentModal && elements) {
        elements.getElement('card').unmount();
        elements = null;
    }
}

// Show card error
function showCardError(error) {
    const errorElement = document.getElementById('card-errors');
    errorElement.textContent = error;
}

// Set loading state
function setLoading(isLoading) {
    const button = document.getElementById('submitPayment');
    const buttonText = document.getElementById('button-text');
    const spinner = document.getElementById('spinner');
    
    if (isLoading) {
        button.disabled = true;
        buttonText.textContent = 'Processing...';
        spinner.classList.remove('hidden');
    } else {
        button.disabled = false;
        buttonText.textContent = 'Pay Now';
        spinner.classList.add('hidden');
    }
}

// Show status message
function showStatus(message, isSuccess = true) {
    statusMessage.textContent = message;
    statusMessage.className = `status-message ${isSuccess ? 'success' : 'error'}`;
    statusMessage.classList.remove('hidden');
    
    setTimeout(() => {
        statusMessage.classList.add('hidden');
    }, 5000);
}

// Logout
function logout() {
    localStorage.removeItem('chatUsername');
    window.location.href = '/';
}