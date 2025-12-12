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

// Export everything
module.exports = {
  users,
  rooms,
  roomMemberships,
  messages,
  roomInvites,
  usersRelations,
  roomsRelations,
  roomMembershipsRelations,
  messagesRelations,
  roomInvitesRelations,
  insertUserSchema,
  insertRoomSchema,
  insertRoomMembershipSchema,
  insertMessageSchema,
  insertRoomInviteSchema
};