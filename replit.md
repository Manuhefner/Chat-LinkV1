# Overview

ChatLink NextGenAI is a premium real-time private chat application built with Node.js and Socket.IO, featuring a high-end glassmorphism UI design. The application allows users to create and join password-protected chat rooms for secure group conversations with enterprise-level features including 2FA, admin dashboard, message reactions, file sharing, and more.

# User Preferences

Preferred communication style: Simple, everyday language.
Design preference: Premium, high-end aesthetic with glassmorphism, floating particles, neon glow effects, and smooth animations.
Color scheme: Black, red (#ff0000), and white (NextGenAI branding)

# System Architecture

## Backend Architecture
- **Node.js Express Server**: RESTful API server handling HTTP requests and serving static files
- **Socket.IO Integration**: Real-time bidirectional communication for instant messaging, user authentication, room management, typing indicators, reactions, and status updates
- **PostgreSQL Database**: Full persistence with Drizzle ORM for users, rooms, messages, memberships, reactions, read receipts, blocked users, reports, and invites
- **Event-Driven Architecture**: Socket.IO events handle user lifecycle (authenticate, join/leave rooms, messaging, typing status, reactions, pinning)
- **Rate Limiting**: In-memory rate limiter for spam protection (10 messages/10s per room, 50/min overall, 5 auth attempts/min)

## Frontend Architecture
- **Vanilla JavaScript SPA**: Single-page application with screen-based navigation
- **Premium UI Design**: Glassmorphism effects, floating particles, animated gradient orbs, neon glows, and smooth entrance animations
- **Real-Time UI Updates**: Socket.IO client for instant message delivery, typing indicators, reactions, read receipts, and status updates
- **Responsive Design**: Mobile-first with breakpoints at 360px, 480px, 768px, and 1024px
- **State Management**: Client-side state tracking for user, room, typing, and UI state

## Security Model
- **JWT Authentication**: Token-based authentication with 7-day expiry
- **Two-Factor Authentication**: TOTP-based 2FA using speakeasy with QR code setup
- **Password Hashing**: bcryptjs for secure password storage
- **Room-Based Access Control**: Password-protected rooms with server-side validation
- **User Blocking**: Users can block others to filter messages
- **Rate Limiting**: Protection against spam and brute force attacks
- **Admin Controls**: Admin-only dashboard for user/room management

## Communication Patterns
- **WebSocket Protocol**: Primary communication via Socket.IO for all real-time features
- **HTTP REST API**: Express routes for authentication, profile, rooms, files, admin operations
- **Event-Based Messaging**: Structured socket events for chat, reactions, pins, status, roles

# Database Schema

## Tables (shared/schema.js)
- **users**: id, username, email, password, displayName, avatar, bio, status, isCreator, isAdmin, twoFactorSecret, twoFactorEnabled, createdAt
- **rooms**: id, name, password, isPublic, description, ownerId, createdAt
- **messages**: id, content, roomId, userId, timestamp, isPinned, pinnedAt, pinnedBy
- **roomMemberships**: id, userId, roomId, role (owner/moderator/member), lastActive, joinedAt
- **roomInvites**: id, roomId, inviterId, email, token, status, expiresAt, createdAt
- **readReceipts**: id, messageId, userId, readAt
- **reactions**: id, messageId, userId, emoji, createdAt
- **blockedUsers**: id, blockerId, blockedId, createdAt
- **reports**: id, reporterId, reportedId, reason, status, createdAt

# Features

## Core Chat Features
- **Real-time Messaging**: Instant message delivery with Socket.IO
- **Message Reactions**: 8 emoji reactions (👍❤️😂😮😢🎉🔥👏) with toggle and counts
- **Read Receipts**: Double checkmarks showing when messages are seen
- **Message Pinning**: Pin important messages to a collapsible section
- **Message Search**: Full-text search with highlighted results
- **File Sharing**: Upload images and files (10MB limit) with inline previews
- **Typing Indicators**: Real-time typing status

## User Features
- **User Profiles**: Avatar (emoji or image URL), bio, status fields
- **Online Status**: Real-time online/away/busy/offline indicators with glowing badges
- **Two-Factor Authentication**: TOTP-based 2FA with QR code setup
- **User Blocking**: Block users to filter their messages
- **User Reporting**: Report users with reason tracking

## Room Features
- **Password Protection**: Optional password-protected private rooms
- **User Roles**: Owner, Moderator, Member with permission hierarchy
- **Role Management**: Owners can promote/demote members
- **Kick Members**: Owners/moderators can kick members
- **Email Invites**: Send room invitations via SendGrid

## Admin Features
- **Admin Dashboard**: /admin.html with user and room management
- **Statistics**: Total users, active users, rooms, messages
- **User Management**: View, search, delete users
- **Room Management**: View, search, delete rooms

## UI/UX Features
- **Premium Design**: Glassmorphism, floating particles, neon glows
- **Video Backgrounds**: Looping video with overlay effects
- **Responsive Design**: Full mobile optimization with touch-friendly targets
- **Smooth Animations**: Entrance animations, hover effects, transitions

# Configured Integrations

## Stripe Donations (Active)
- **Donation tiers**: $5, $10, $25, $50, $100, $250 + custom amounts
- **Endpoint**: POST `/api/create-donation` creates Stripe Checkout session
- **Success page**: `/donate-success.html` with celebration effects
- **API keys**: Stored in Replit Secrets

## SendGrid Email (Active)
- **Room Invites**: Sends branded HTML email invitations
- **Integration**: Uses Replit Connector for API key management
- **Endpoint**: POST `/api/rooms/invite`

# External Dependencies

## Core Runtime Dependencies
- Express 5.1.0, Socket.IO 4.8.1, CORS, UUID
- bcryptjs, jsonwebtoken (auth)
- speakeasy, qrcode (2FA)
- @sendgrid/mail (emails)
- stripe (donations)
- multer (file uploads)
- drizzle-orm, @neondatabase/serverless (database)

# File Structure

```
/
├── server.js              # Main Express/Socket.IO server
├── shared/
│   └── schema.js          # Drizzle ORM database schema
├── public/
│   ├── index.html         # Landing page
│   ├── login.html         # Login/Register page
│   ├── chat.html          # Main chat interface
│   ├── admin.html         # Admin dashboard
│   ├── donate.html        # Stripe donation page
│   ├── donate-success.html# Donation success page
│   ├── video-chat.html    # WebRTC video chat
│   └── uploads/           # User uploaded files
│       └── files/         # Chat file attachments
└── replit.md              # This file
```