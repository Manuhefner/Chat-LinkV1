#!/usr/bin/env node

const { Pool } = require('@neondatabase/serverless');
const { drizzle } = require('drizzle-orm/neon-serverless');
const { eq } = require('drizzle-orm');
const bcrypt = require('bcryptjs');
const readline = require('readline');
const schema = require('./shared/schema');

// Initialize database
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

function prompt(question) {
  return new Promise((resolve) => {
    rl.question(question, resolve);
  });
}

async function main() {
  console.log('\n🔧 Admin Console for Secure Chat\n');
  console.log('Available commands:');
  console.log('1. Create User');
  console.log('2. List Users');
  console.log('3. Delete User');
  console.log('4. Create Room');
  console.log('5. List Rooms');
  console.log('6. Delete Room');
  console.log('7. Make User Creator');
  console.log('8. Reset User Password');
  console.log('9. Exit\n');

  while (true) {
    const choice = await prompt('Enter command (1-9): ');
    
    switch (choice.trim()) {
      case '1':
        await createUser();
        break;
      case '2':
        await listUsers();
        break;
      case '3':
        await deleteUser();
        break;
      case '4':
        await createRoom();
        break;
      case '5':
        await listRooms();
        break;
      case '6':
        await deleteRoom();
        break;
      case '7':
        await makeCreator();
        break;
      case '8':
        await resetPassword();
        break;
      case '9':
        console.log('Goodbye!');
        rl.close();
        process.exit(0);
      default:
        console.log('Invalid choice. Please try again.');
    }
  }
}

async function createUser() {
  const username = await prompt('Username: ');
  const password = await prompt('Password: ');
  const displayName = await prompt('Display Name (optional): ');
  const isCreator = (await prompt('Is content creator? (y/n): ')).toLowerCase() === 'y';
  
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const [user] = await db.insert(schema.users).values({
      username,
      password: hashedPassword,
      displayName: displayName || username,
      isCreator
    }).returning();
    
    console.log(`✅ User created: ${user.username} (ID: ${user.id})`);
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function listUsers() {
  try {
    const users = await db.select().from(schema.users);
    console.log('\n📋 Users:');
    users.forEach(user => {
      console.log(`- ${user.username} (${user.displayName}) - ID: ${user.id}${user.isCreator ? ' [CREATOR]' : ''}`);
    });
    console.log();
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function deleteUser() {
  const username = await prompt('Username to delete: ');
  
  try {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.username, username));
    if (!user) {
      console.log('❌ User not found');
      return;
    }
    
    const confirm = await prompt(`Are you sure you want to delete ${username}? (y/n): `);
    if (confirm.toLowerCase() === 'y') {
      // Delete user's messages first
      await db.delete(schema.messages).where(eq(schema.messages.userId, user.id));
      // Delete user's room memberships
      await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.userId, user.id));
      // Delete user
      await db.delete(schema.users).where(eq(schema.users.id, user.id));
      console.log(`✅ User ${username} deleted`);
    }
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function createRoom() {
  const name = await prompt('Room name: ');
  const description = await prompt('Description (optional): ');
  const isPublic = (await prompt('Public room? (y/n): ')).toLowerCase() === 'y';
  const password = !isPublic ? await prompt('Room password: ') : null;
  const ownerUsername = await prompt('Owner username: ');
  
  try {
    const [owner] = await db.select().from(schema.users).where(eq(schema.users.username, ownerUsername));
    if (!owner) {
      console.log('❌ Owner not found');
      return;
    }
    
    const hashedPassword = password ? await bcrypt.hash(password, 10) : null;
    const [room] = await db.insert(schema.rooms).values({
      name,
      description,
      isPublic,
      password: hashedPassword,
      ownerId: owner.id
    }).returning();
    
    console.log(`✅ Room created: ${room.name} (ID: ${room.id})`);
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function listRooms() {
  try {
    const rooms = await db.select({
      id: schema.rooms.id,
      name: schema.rooms.name,
      description: schema.rooms.description,
      isPublic: schema.rooms.isPublic,
      ownerName: schema.users.username
    })
    .from(schema.rooms)
    .leftJoin(schema.users, eq(schema.rooms.ownerId, schema.users.id));
    
    console.log('\n📋 Rooms:');
    rooms.forEach(room => {
      console.log(`- ${room.name} (ID: ${room.id}) - ${room.isPublic ? 'PUBLIC' : 'PRIVATE'} - Owner: ${room.ownerName || 'None'}`);
      if (room.description) {
        console.log(`  Description: ${room.description}`);
      }
    });
    console.log();
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function deleteRoom() {
  const name = await prompt('Room name to delete: ');
  
  try {
    const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.name, name));
    if (!room) {
      console.log('❌ Room not found');
      return;
    }
    
    const confirm = await prompt(`Are you sure you want to delete ${name}? (y/n): `);
    if (confirm.toLowerCase() === 'y') {
      // Delete messages in room
      await db.delete(schema.messages).where(eq(schema.messages.roomId, room.id));
      // Delete room memberships
      await db.delete(schema.roomMemberships).where(eq(schema.roomMemberships.roomId, room.id));
      // Delete room
      await db.delete(schema.rooms).where(eq(schema.rooms.id, room.id));
      console.log(`✅ Room ${name} deleted`);
    }
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function makeCreator() {
  const username = await prompt('Username to make creator: ');
  
  try {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.username, username));
    if (!user) {
      console.log('❌ User not found');
      return;
    }
    
    await db.update(schema.users)
      .set({ isCreator: true })
      .where(eq(schema.users.id, user.id));
    
    console.log(`✅ ${username} is now a content creator`);
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

async function resetPassword() {
  const username = await prompt('Username to reset password: ');
  const newPassword = await prompt('New password: ');
  
  try {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.username, username));
    if (!user) {
      console.log('❌ User not found');
      return;
    }
    
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await db.update(schema.users)
      .set({ password: hashedPassword })
      .where(eq(schema.users.id, user.id));
    
    console.log(`✅ Password reset for ${username}`);
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
  }
}

// Run the admin console
main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});