const {
  pgTable,
  serial,
  text,
  timestamp,
  boolean,
  integer,
  uniqueIndex,
  primaryKey,
} = require("drizzle-orm/pg-core");
const { createInsertSchema } = require("drizzle-zod");
const { z } = require("zod");
const { relations } = require("drizzle-orm");

// Users table
const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  email: text("email").unique(),
  password: text("password").notNull(),
  displayName: text("display_name"),
  avatar: text("avatar"), // Avatar URL or base64 data
  bio: text("bio"), // User bio/about
  status: text("status").default("online"), // online, away, busy, offline
  isCreator: boolean("is_creator").default(false),
  isAdmin: boolean("is_admin").default(false),
  twoFactorSecret: text("two_factor_secret"), // 2FA secret for TOTP
  twoFactorEnabled: boolean("two_factor_enabled").default(false), // Whether 2FA is enabled
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  usernameIdx: uniqueIndex("username_idx").on(table.username),
  emailIdx: uniqueIndex("email_idx").on(table.email),
}));

// Rooms table
const rooms = pgTable("rooms", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  password: text("password"), // Password for room access (null for public rooms)
  isPublic: boolean("is_public").default(true),
  ownerId: integer("owner_id").references(() => users.id),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  nameIdx: uniqueIndex("room_name_idx").on(table.name),
}));

// Room memberships table (which users are in which rooms)
const roomMemberships = pgTable("room_memberships", {
  userId: integer("user_id").notNull().references(() => users.id),
  roomId: integer("room_id").notNull().references(() => rooms.id),
  role: text("role").default("member").notNull(), // 'owner', 'moderator', 'member'
  joinedAt: timestamp("joined_at").defaultNow(),
  lastActive: timestamp("last_active").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.roomId] }),
}));

// Messages table (for chat history)
const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  roomId: integer("room_id").notNull().references(() => rooms.id),
  userId: integer("user_id").notNull().references(() => users.id),
  content: text("content").notNull(),
  timestamp: timestamp("timestamp").defaultNow(),
  isPinned: boolean("is_pinned").default(false),
  pinnedAt: timestamp("pinned_at"),
  pinnedBy: integer("pinned_by").references(() => users.id),
});

// Room invites table (for email invitations)
const roomInvites = pgTable("room_invites", {
  id: serial("id").primaryKey(),
  roomId: integer("room_id").notNull().references(() => rooms.id),
  inviterId: integer("inviter_id").notNull().references(() => users.id),
  email: text("email").notNull(),
  token: text("token").notNull().unique(),
  status: text("status").default("pending"), // pending, accepted, expired
  createdAt: timestamp("created_at").defaultNow(),
  expiresAt: timestamp("expires_at"),
});

// Read receipts table (tracks when users read messages)
const readReceipts = pgTable("read_receipts", {
  id: serial("id").primaryKey(),
  messageId: integer("message_id").notNull().references(() => messages.id),
  userId: integer("user_id").notNull().references(() => users.id),
  readAt: timestamp("read_at").defaultNow(),
});

// Blocked users table (user blocking functionality)
const blockedUsers = pgTable("blocked_users", {
  id: serial("id").primaryKey(),
  blockerId: integer("blocker_id").notNull().references(() => users.id),
  blockedId: integer("blocked_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
});

// Reports table (user reporting functionality)
const reports = pgTable("reports", {
  id: serial("id").primaryKey(),
  reporterId: integer("reporter_id").notNull().references(() => users.id),
  reportedId: integer("reported_id").notNull().references(() => users.id),
  reason: text("reason").notNull(),
  status: text("status").default("pending"), // pending, reviewed, resolved
  createdAt: timestamp("created_at").defaultNow(),
});

// Message reactions table
const reactions = pgTable("reactions", {
  id: serial("id").primaryKey(),
  messageId: integer("message_id").notNull().references(() => messages.id),
  userId: integer("user_id").notNull().references(() => users.id),
  emoji: text("emoji").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Define relations
const usersRelations = relations(users, ({ many }) => ({
  ownedRooms: many(rooms),
  memberships: many(roomMemberships),
  messages: many(messages),
}));

const roomsRelations = relations(rooms, ({ one, many }) => ({
  owner: one(users, {
    fields: [rooms.ownerId],
    references: [users.id],
  }),
  memberships: many(roomMemberships),
  messages: many(messages),
}));

const roomMembershipsRelations = relations(roomMemberships, ({ one }) => ({
  user: one(users, {
    fields: [roomMemberships.userId],
    references: [users.id],
  }),
  room: one(rooms, {
    fields: [roomMemberships.roomId],
    references: [rooms.id],
  }),
}));

const messagesRelations = relations(messages, ({ one }) => ({
  user: one(users, {
    fields: [messages.userId],
    references: [users.id],
  }),
  room: one(rooms, {
    fields: [messages.roomId],
    references: [rooms.id],
  }),
}));

const roomInvitesRelations = relations(roomInvites, ({ one }) => ({
  room: one(rooms, {
    fields: [roomInvites.roomId],
    references: [rooms.id],
  }),
  inviter: one(users, {
    fields: [roomInvites.inviterId],
    references: [users.id],
  }),
}));

const readReceiptsRelations = relations(readReceipts, ({ one }) => ({
  message: one(messages, {
    fields: [readReceipts.messageId],
    references: [messages.id],
  }),
  user: one(users, {
    fields: [readReceipts.userId],
    references: [users.id],
  }),
}));

const blockedUsersRelations = relations(blockedUsers, ({ one }) => ({
  blocker: one(users, {
    fields: [blockedUsers.blockerId],
    references: [users.id],
  }),
  blocked: one(users, {
    fields: [blockedUsers.blockedId],
    references: [users.id],
  }),
}));

const reportsRelations = relations(reports, ({ one }) => ({
  reporter: one(users, {
    fields: [reports.reporterId],
    references: [users.id],
  }),
  reported: one(users, {
    fields: [reports.reportedId],
    references: [users.id],
  }),
}));

const reactionsRelations = relations(reactions, ({ one }) => ({
  message: one(messages, {
    fields: [reactions.messageId],
    references: [messages.id],
  }),
  user: one(users, {
    fields: [reactions.userId],
    references: [users.id],
  }),
}));

// Insert schemas
const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});
const insertRoomSchema = createInsertSchema(rooms).omit({
  id: true,
  createdAt: true,
});
const insertRoomMembershipSchema = createInsertSchema(roomMemberships).omit({
  joinedAt: true,
  lastActive: true,
});
const insertMessageSchema = createInsertSchema(messages).omit({
  id: true,
  timestamp: true,
});
const insertRoomInviteSchema = createInsertSchema(roomInvites).omit({
  id: true,
  createdAt: true,
});
const insertReadReceiptSchema = createInsertSchema(readReceipts).omit({
  id: true,
  readAt: true,
});
const insertBlockedUserSchema = createInsertSchema(blockedUsers).omit({
  id: true,
  createdAt: true,
});
const insertReportSchema = createInsertSchema(reports).omit({
  id: true,
  createdAt: true,
});
const insertReactionSchema = createInsertSchema(reactions).omit({
  id: true,
  createdAt: true,
});

// Export everything
module.exports = {
  users,
  rooms,
  roomMemberships,
  messages,
  roomInvites,
  readReceipts,
  blockedUsers,
  reports,
  reactions,
  usersRelations,
  roomsRelations,
  roomMembershipsRelations,
  messagesRelations,
  roomInvitesRelations,
  readReceiptsRelations,
  blockedUsersRelations,
  reportsRelations,
  reactionsRelations,
  insertUserSchema,
  insertRoomSchema,
  insertRoomMembershipSchema,
  insertMessageSchema,
  insertRoomInviteSchema,
  insertReadReceiptSchema,
  insertBlockedUserSchema,
  insertReportSchema,
  insertReactionSchema
};