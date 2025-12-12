# Overview

This is a real-time private chat application built with Node.js and Socket.IO. The application allows users to create and join password-protected chat rooms for secure group conversations. Users can authenticate with a username, join private rooms using room IDs and passwords, and engage in real-time messaging with typing indicators and user presence features.

# User Preferences

Preferred communication style: Simple, everyday language.

# System Architecture

## Backend Architecture
- **Node.js Express Server**: RESTful API server handling HTTP requests and serving static files
- **Socket.IO Integration**: Real-time bidirectional communication for instant messaging, user authentication, room management, and typing indicators
- **In-Memory Data Storage**: Uses JavaScript Maps to store user sessions and room data, providing fast access but non-persistent storage
- **Event-Driven Architecture**: Socket.IO events handle user lifecycle (authenticate, join/leave rooms, messaging, typing status)

## Frontend Architecture
- **Vanilla JavaScript SPA**: Single-page application with screen-based navigation (authentication, room selection, chat interface)
- **Real-Time UI Updates**: Socket.IO client integration for instant message delivery, typing indicators, and user count updates
- **Responsive Design**: CSS-based responsive layout optimized for various screen sizes
- **State Management**: Client-side state tracking for current user, room, and typing status

## Security Model
- **Room-Based Access Control**: Password-protected rooms with server-side validation
- **CORS Configuration**: Permissive CORS settings allowing cross-origin requests
- **Session Management**: Socket-based user sessions tied to connection lifecycle

## Communication Patterns
- **WebSocket Protocol**: Primary communication via Socket.IO for real-time features
- **HTTP Fallback**: Express routes serve static assets and handle initial page loads
- **Event-Based Messaging**: Structured event system for authentication, room operations, and chat functionality

# External Dependencies

## Core Runtime Dependencies
- **Express 5.1.0**: Web application framework for Node.js
- **Socket.IO 4.8.1**: Real-time bidirectional event-based communication library
- **CORS 2.8.5**: Cross-Origin Resource Sharing middleware for Express
- **UUID 11.1.0**: RFC4122 compliant UUID generation for unique identifiers

## Development Dependencies
- **@types/node 22.13.11**: TypeScript type definitions for Node.js APIs

## Browser Dependencies
- **Socket.IO Client**: Loaded via CDN for real-time client-server communication

## Database
- **PostgreSQL with Drizzle ORM**: Full database persistence for users, rooms, messages, and memberships
- **Schema defined in**: `shared/schema.js`

## Features
- **User Profiles**: Avatar (emoji or image URL), bio, status fields stored in users table
- **Email Invites**: API endpoint ready at `/api/rooms/:roomId/invite` - invites stored in `room_invites` table
- **Real-time messaging**: Socket.IO with database persistence
- **Fully Responsive Design**: Mobile-first approach with breakpoints at 480px, 768px, and 1024px
- **Touch-Friendly UI**: All interactive elements have 44-48px minimum touch targets on mobile
- **Device Adaptation**: Coarse pointer detection for touch-friendly :active states
- **Safe Area Support**: Proper padding for notched phones (iPhone X+ style devices)

# Configured Integrations

## Stripe Donations (Configured)
- **Donation tiers**: $5, $10, $25, $50, $100, $250 + custom amounts
- **Endpoint**: POST `/api/create-donation` creates Stripe Checkout session
- **Success page**: `/donate-success.html` shows thank you message
- **API keys**: Stored in Replit Secrets (STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY)

# Pending Integrations

## SendGrid Email (Not Configured)
The email invite feature has the API endpoint ready but SendGrid is not configured. To enable email invites:
1. Set up SendGrid integration through Replit's integrations panel, OR
2. Add `SENDGRID_API_KEY` secret manually and update server.js to use it

Currently, invites are stored in the database but emails are not sent. The endpoint returns success to allow future email sending once configured.