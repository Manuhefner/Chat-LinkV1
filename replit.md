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

Note: The application currently uses in-memory storage, making it suitable for development or small-scale deployments. For production use, persistent storage solutions like Redis or PostgreSQL would need to be integrated.