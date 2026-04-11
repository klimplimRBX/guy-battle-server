"use strict";
// ── GUY BATTLE MULTIPLAYER SERVER ──────────────────────────────
// Node.js + Socket.io — deploy no Render.com
// npm install && node server.js

const express  = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');

const app  = express();
const http = createServer(app);
const io   = new Server(http, {
  cors: { origin: '*', methods: ['GET','POST'] },
  pingTimeout: 10000,
  pingInterval: 5000,
});

app.get('/', (_req, res) => res.send('Guy Battle Server OK'));

// ── IN-MEMORY STATE ────────────────────────────────────────────
const rooms      = new Map(); // code -> Room
const users      = new Map(); // socketId -> User
const nameIndex  = new Map(); // username -> socketId

function genCode() {
  let code;
  do { code = Math.random().toString(36).slice(2,8).toUpperCase(); }
  while (rooms.has(code));
  return code;
}

// ── MODE CONSTANTS ────────────────────────────────────────────
const MODE_PVP        = 'pvp';        // 2 jogadores, ambos PlayerCharacter
const MODE_DUOS_BOSS  = 'duos_boss';  // 3 jogadores: 2 duos vs 1 boss
const MAX_PLAYERS = { [MODE_PVP]: 2, [MODE_DUOS_BOSS]: 3 };

class Room {
  constructor(hostId, mode, charIndices, bossIndex, customChars) {
    this.code        = genCode();
    this.hostId      = hostId;
    this.mode        = mode;
    this.charIndices = charIndices;  // índices de CHAR_TYPES para cada slot
    this.bossIndex   = bossIndex;    // índice do char que é o boss (duos_boss)
    this.customChars = customChars || []; // dados de chars customizados
    this.players     = [hostId];
    this.maxPlayers  = MAX_PLAYERS[mode] || 2;
    this.state       = 'lobby'; // lobby | playing | ended
    this.createdAt   = Date.now();
  }

  isFull()                { return this.players.length >= this.maxPlayers; }
  indexOf(socketId)       { return this.players.indexOf(socketId); }
  othersOf(socketId)      { return this.players.filter(id => id !== socketId); }
}

// ── HELPERS ────────────────────────────────────────────────────
function getUser(socketId)   { return users.get(socketId) || null; }
function getRoom(code)       { return rooms.get(code) || null; }
function userRoom(socketId)  {
  const u = getUser(socketId);
  return u?.roomCode ? getRoom(u.roomCode) : null;
}

// ── SOCKET EVENTS ─────────────────────────────────────────────
io.on('connection', socket => {
  console.log('[+]', socket.id);

  // ── REGISTER ──────────────────────────────────────────────
  socket.on('register', ({ username }, cb) => {
    cb = cb || (() => {});
    username = (username || '').trim().slice(0, 20);
    if (username.length < 2)
      return cb({ error: 'Nome deve ter 2-20 caracteres' });

    const existingId = nameIndex.get(username);
    if (existingId && existingId !== socket.id)
      return cb({ error: 'Nome já em uso. Escolha outro.' });

    const old = getUser(socket.id);
    if (old) nameIndex.delete(old.username);

    const user = {
      socketId:       socket.id,
      username,
      friends:        old?.friends        || [],
      pendingFrom:    old?.pendingFrom     || [],  // pedidos recebidos
      pendingSent:    old?.pendingSent     || [],  // pedidos enviados
      roomCode:       old?.roomCode        || null,
    };
    users.set(socket.id, user);
    nameIndex.set(username, socket.id);
    cb({ ok: true });
    console.log(`  register: ${username} (${socket.id})`);
  });

  // ── CREATE ROOM ───────────────────────────────────────────
  socket.on('create_room', ({ mode, charIndices, bossIndex, customChars }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Registre um nome primeiro' });
    if (user.roomCode) {
      _leaveRoom(socket); // sai da sala anterior automaticamente
    }
    if (!MAX_PLAYERS[mode]) return cb({ error: 'Modo inválido' });

    const room = new Room(socket.id, mode, charIndices || [], bossIndex ?? -1, customChars || []);
    rooms.set(room.code, room);
    user.roomCode = room.code;
    socket.join(room.code);

    cb({ ok: true, code: room.code });
    console.log(`  room created: ${room.code} mode=${mode} host=${user.username}`);
  });

  // ── JOIN ROOM (por código) ────────────────────────────────
  socket.on('join_room', ({ code }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Registre um nome primeiro' });

    const room = getRoom((code || '').toUpperCase());
    if (!room)               return cb({ error: 'Sala não encontrada' });
    if (room.isFull())       return cb({ error: 'Sala cheia' });
    if (room.state !== 'lobby') return cb({ error: 'Partida já em andamento' });

    if (user.roomCode) _leaveRoom(socket);

    room.players.push(socket.id);
    user.roomCode = room.code;
    socket.join(room.code);

    const playerIndex = room.indexOf(socket.id);

    // Notifica host
    io.to(room.hostId).emit('player_joined', {
      playerIndex,
      username: user.username,
    });

    cb({
      ok:          true,
      playerIndex,
      mode:        room.mode,
      charIndices: room.charIndices,
      bossIndex:   room.bossIndex,
      customChars: room.customChars,
      hostUsername: getUser(room.hostId)?.username,
      players:     room.players.map(id => getUser(id)?.username).filter(Boolean),
    });

    if (room.isFull()) {
      io.to(room.code).emit('room_full', {
        players: room.players.map(id => getUser(id)?.username),
      });
    }

    console.log(`  join: ${user.username} -> room ${room.code} (index ${playerIndex})`);
  });

  // ── UPDATE ROOM CONFIG (host only) ───────────────────────
  socket.on('update_room', ({ mode, charIndices, bossIndex, customChars }, cb) => {
    cb = cb || (() => {});
    const room = userRoom(socket.id);
    if (!room || room.hostId !== socket.id) return cb({ error: 'Sem permissão' });

    if (mode != null && MAX_PLAYERS[mode]) {
      room.mode       = mode;
      room.maxPlayers = MAX_PLAYERS[mode];
    }
    if (charIndices  != null) room.charIndices  = charIndices;
    if (bossIndex    != null) room.bossIndex    = bossIndex;
    if (customChars  != null) room.customChars  = customChars;

    // Avisa os outros jogadores
    socket.to(room.code).emit('room_config', {
      charIndices:  room.charIndices,
      bossIndex:    room.bossIndex,
      customChars:  room.customChars,
    });
    cb({ ok: true });
  });

  // ── START GAME (host only) ────────────────────────────────
  socket.on('start_game', (_, cb) => {
    cb = cb || (() => {});
    const room = userRoom(socket.id);
    if (!room)                        return cb({ error: 'Sem sala' });
    if (room.hostId !== socket.id)    return cb({ error: 'Apenas o host pode iniciar' });
    if (room.players.length < room.maxPlayers) return cb({ error: 'Aguardando mais jogadores' });

    room.state = 'playing';
    io.to(room.code).emit('game_start', {
      mode:        room.mode,
      charIndices: room.charIndices,
      bossIndex:   room.bossIndex,
      customChars: room.customChars,
      players:     room.players.map(id => getUser(id)?.username),
    });
    cb({ ok: true });
    console.log(`  game start: room ${room.code}`);
  });

  // ── PLAYER INPUT (relay pra todos no room) ────────────────
  // Cada cliente manda seus inputs; host recebe e usa no game loop
  socket.on('player_input', (data) => {
    const user = getUser(socket.id);
    if (!user?.roomCode) return;
    const room = getRoom(user.roomCode);
    if (!room || room.state !== 'playing') return;

    const idx = room.indexOf(socket.id);
    // Só retransmite pro host (que roda a simulação)
    if (room.hostId !== socket.id) {
      io.to(room.hostId).volatile.emit('remote_input', { playerIndex: idx, ...data }); // FIX PING
    }
  });

  // ── GAME STATE (host → guests) ───────────────────────────
  // Host manda o estado completo; guests só renderizam
  socket.on('game_state', (state) => {
    const user = getUser(socket.id);
    if (!user?.roomCode) return;
    const room = getRoom(user.roomCode);
    if (!room || room.hostId !== socket.id || room.state !== 'playing') return;
    socket.volatile.to(room.code).emit('game_state', state); // FIX PING
  });

  // ── GAME OVER ────────────────────────────────────────────
  socket.on('game_over', ({ winner }) => {
    const user = getUser(socket.id);
    if (!user?.roomCode) return;
    const room = getRoom(user.roomCode);
    if (!room || room.hostId !== socket.id) return;

    room.state = 'ended';
    io.to(room.code).emit('game_over', { winner });
    console.log(`  game over: room ${room.code} winner=${winner}`);

    // Cleanup depois de 30s
    setTimeout(() => { if (rooms.has(room.code)) rooms.delete(room.code); }, 30000);
  });

  // ── FRIEND SYSTEM ─────────────────────────────────────────

  socket.on('friend_request', ({ toUsername }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Não registrado' });

    const toId = nameIndex.get(toUsername);
    if (!toId || toId === socket.id) return cb({ error: 'Usuário não encontrado' });

    const toUser = getUser(toId);
    if (!toUser) return cb({ error: 'Usuário offline' });
    if (user.friends.includes(toUsername)) return cb({ error: 'Já são amigos' });
    if (user.pendingSent.includes(toUsername)) return cb({ error: 'Pedido já enviado' });

    user.pendingSent.push(toUsername);
    toUser.pendingFrom.push(user.username);

    io.to(toId).emit('friend_request', { from: user.username });
    cb({ ok: true });
  });

  socket.on('friend_respond', ({ fromUsername, accept }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Não registrado' });

    const idx = user.pendingFrom.indexOf(fromUsername);
    if (idx === -1) return cb({ error: 'Pedido não encontrado' });

    user.pendingFrom.splice(idx, 1);

    const fromId   = nameIndex.get(fromUsername);
    const fromUser = fromId ? getUser(fromId) : null;
    if (fromUser) {
      const si = fromUser.pendingSent.indexOf(user.username);
      if (si !== -1) fromUser.pendingSent.splice(si, 1);
    }

    if (accept) {
      if (!user.friends.includes(fromUsername)) user.friends.push(fromUsername);
      if (fromUser && !fromUser.friends.includes(user.username)) fromUser.friends.push(user.username);

      if (fromId) io.to(fromId).emit('friend_accepted', { by: user.username });
    } else {
      if (fromId) io.to(fromId).emit('friend_declined', { by: user.username });
    }
    cb({ ok: true });
  });

  socket.on('friend_remove', ({ username }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Não registrado' });

    user.friends = user.friends.filter(n => n !== username);
    const otherId   = nameIndex.get(username);
    const otherUser = otherId ? getUser(otherId) : null;
    if (otherUser) otherUser.friends = otherUser.friends.filter(n => n !== user.username);

    cb({ ok: true });
  });

  socket.on('friend_invite', ({ friendUsername }, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ error: 'Não registrado' });
    if (!user.roomCode) return cb({ error: 'Crie uma sala primeiro' });
    if (!user.friends.includes(friendUsername)) return cb({ error: 'Não são amigos' });

    const friendId = nameIndex.get(friendUsername);
    if (!friendId) return cb({ error: 'Amigo offline' });

    io.to(friendId).emit('room_invite', { from: user.username, code: user.roomCode });
    cb({ ok: true });
  });

  socket.on('get_friends', (_, cb) => {
    cb = cb || (() => {});
    const user = getUser(socket.id);
    if (!user) return cb({ friends: [], pendingFrom: [], pendingSent: [] });

    cb({
      friends: user.friends.map(name => ({
        username: name,
        online:   nameIndex.has(name),
        inRoom:   !!(nameIndex.has(name) && getUser(nameIndex.get(name))?.roomCode),
      })),
      pendingFrom: user.pendingFrom,
      pendingSent: user.pendingSent,
    });
  });

  // ── LEAVE / DISCONNECT ────────────────────────────────────
  socket.on('leave_room', () => _leaveRoom(socket));

  socket.on('disconnect', () => {
    console.log('[-]', socket.id, getUser(socket.id)?.username || '');
    _leaveRoom(socket);
    const user = getUser(socket.id);
    if (user) nameIndex.delete(user.username);
    users.delete(socket.id);
  });
});

function _leaveRoom(socket) {
  const user = getUser(socket.id);
  if (!user?.roomCode) return;

  const room = getRoom(user.roomCode);
  user.roomCode = null;
  if (!room) return;

  socket.leave(room.code);
  socket.to(room.code).emit('player_left', { username: user.username });

  if (room.hostId === socket.id) {
    // Host saiu — fecha a sala
    io.to(room.code).emit('room_closed', { reason: `Host ${user.username} saiu` });
    rooms.delete(room.code);
    // Limpa roomCode dos outros jogadores
    room.players.forEach(id => {
      const u = getUser(id);
      if (u) u.roomCode = null;
    });
  } else {
    room.players = room.players.filter(id => id !== socket.id);
    if (room.state === 'playing') room.state = 'lobby'; // volta pro lobby
    io.to(room.hostId).emit('player_left', { username: user.username });
  }
}

// ── CLEANUP DE SALAS ANTIGAS (a cada 10 min) ──────────────────
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > 60 * 60 * 1000) { // 1h
      io.to(code).emit('room_closed', { reason: 'Sala expirou' });
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000);

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => console.log(`Guy Battle server listening on port ${PORT}`));
