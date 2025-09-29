import {
  pgTable,
  serial,
  text,
  timestamp,
  boolean,
  integer,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { relations } from "drizzle-orm";

// Users table
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  displayName: text("display_name"),
  isCreator: boolean("is_creator").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  usernameIdx: uniqueIndex("username_idx").on(table.username),
}));

// Rooms table
export const rooms = pgTable("rooms", {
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
export const roomMemberships = pgTable("room_memberships", {
  userId: integer("user_id").notNull().references(() => users.id),
  roomId: integer("room_id").notNull().references(() => rooms.id),
  joinedAt: timestamp("joined_at").defaultNow(),
  lastActive: timestamp("last_active").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.roomId] }),
}));

// Messages table (for chat history)
export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  roomId: integer("room_id").notNull().references(() => rooms.id),
  userId: integer("user_id").notNull().references(() => users.id),
  content: text("content").notNull(),
  timestamp: timestamp("timestamp").defaultNow(),
});

// Define relations
export const usersRelations = relations(users, ({ many }) => ({
  ownedRooms: many(rooms),
  memberships: many(roomMemberships),
  messages: many(messages),
}));

export const roomsRelations = relations(rooms, ({ one, many }) => ({
  owner: one(users, {
    fields: [rooms.ownerId],
    references: [users.id],
  }),
  memberships: many(roomMemberships),
  messages: many(messages),
}));

export const roomMembershipsRelations = relations(roomMemberships, ({ one }) => ({
  user: one(users, {
    fields: [roomMemberships.userId],
    references: [users.id],
  }),
  room: one(rooms, {
    fields: [roomMemberships.roomId],
    references: [rooms.id],
  }),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  user: one(users, {
    fields: [messages.userId],
    references: [users.id],
  }),
  room: one(rooms, {
    fields: [messages.roomId],
    references: [rooms.id],
  }),
}));

// Insert schemas
export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});
export const insertRoomSchema = createInsertSchema(rooms).omit({
  id: true,
  createdAt: true,
});
export const insertRoomMembershipSchema = createInsertSchema(roomMemberships).omit({
  joinedAt: true,
  lastActive: true,
});
export const insertMessageSchema = createInsertSchema(messages).omit({
  id: true,
  timestamp: true,
});

// Types
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type Room = typeof rooms.$inferSelect;
export type InsertRoom = z.infer<typeof insertRoomSchema>;
export type RoomMembership = typeof roomMemberships.$inferSelect;
export type InsertRoomMembership = z.infer<typeof insertRoomMembershipSchema>;
export type Message = typeof messages.$inferSelect;
export type InsertMessage = z.infer<typeof insertMessageSchema>;