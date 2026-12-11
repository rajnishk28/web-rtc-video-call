import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { Server } from 'socket.io'
import { serverConfig } from '../config/index.js'
import logger from '../utils/logger.js'

let io

// In-memory room state: roomId -> Set<socketId>
const rooms = new Map()
// Room credentials: roomId -> { salt, hash }. Set by the room's creator and
// dropped when the room becomes empty.
const roomSecrets = new Map()
// Failed password attempts per client IP: ip -> { count, resetAt }
const failedAttempts = new Map()
// Reverse index for O(1) cleanup on disconnect: socketId -> roomId
const socketRoom = new Map()

const MAX_PARTICIPANTS = 2
const MAX_ROOM_ID_LENGTH = 64
const MIN_PASSWORD_LENGTH = 4
const MAX_PASSWORD_LENGTH = 128
const MAX_FAILED_ATTEMPTS = 10
const FAILED_ATTEMPT_WINDOW_MS = 10 * 60 * 1000

const normalizeRoomId = (roomId) => {
  if (typeof roomId !== 'string') return null
  const id = roomId.trim()
  return id.length > 0 && id.length <= MAX_ROOM_ID_LENGTH ? id : null
}

const isValidPassword = (password) =>
  typeof password === 'string' &&
  password.length >= MIN_PASSWORD_LENGTH &&
  password.length <= MAX_PASSWORD_LENGTH

const hashPassword = (password, salt) => scryptSync(password, salt, 32)

const createSecret = (password) => {
  const salt = randomBytes(16)
  return { salt, hash: hashPassword(password, salt) }
}

const verifySecret = (secret, password) =>
  Boolean(secret) && timingSafeEqual(secret.hash, hashPassword(password, secret.salt))

// Nginx overwrites X-Real-IP with the connecting address, so clients cannot
// spoof it; fall back to the socket address when running without the proxy.
const clientIp = (socket) => {
  const realIp = socket.handshake.headers['x-real-ip']
  if (typeof realIp === 'string' && realIp.length > 0) return realIp
  return socket.handshake.address
}

const isLockedOut = (ip) => {
  const entry = failedAttempts.get(ip)
  if (!entry) return false
  if (Date.now() > entry.resetAt) {
    failedAttempts.delete(ip)
    return false
  }
  return entry.count >= MAX_FAILED_ATTEMPTS
}

const recordFailedAttempt = (ip) => {
  const now = Date.now()
  const entry = failedAttempts.get(ip)
  if (!entry || now > entry.resetAt) {
    failedAttempts.set(ip, { count: 1, resetAt: now + FAILED_ATTEMPT_WINDOW_MS })
  } else {
    entry.count += 1
  }
}

// Periodically drop expired attempt records so the map cannot grow unbounded.
setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of failedAttempts) {
    if (now > entry.resetAt) failedAttempts.delete(ip)
  }
}, FAILED_ATTEMPT_WINDOW_MS).unref()

const areRoommates = (fromId, toId) => {
  const roomId = socketRoom.get(fromId)
  if (!roomId || typeof toId !== 'string') return false
  const participants = rooms.get(roomId)
  return Boolean(participants && participants.has(toId))
}

/**
 * Remove a socket from the given room, notify any remaining peer(s) that the
 * socket left, and delete the room once it becomes empty.
 * @param {import('socket.io').Socket} socket
 * @param {string} roomId
 */
const removeSocketFromRoom = (socket, roomId) => {
  const participants = rooms.get(roomId)
  if (!participants || !participants.has(socket.id)) return

  participants.delete(socket.id)
  socketRoom.delete(socket.id)

  if (participants.size > 0) {
    for (const peerId of participants) {
      io.to(peerId).emit('peer-left', { peerId: socket.id })
    }
  } else {
    rooms.delete(roomId)
    roomSecrets.delete(roomId)
  }
}

const relaySignaling = (event, socket, payload, payloadKey) => {
  if (!payload || typeof payload !== 'object') return

  const { to } = payload
  const value = payload[payloadKey]
  if (typeof to !== 'string' || !to || value === undefined || value === null) {
    return
  }
  if (!areRoommates(socket.id, to)) return

  io.to(to).emit(event, { from: socket.id, [payloadKey]: value })
}

/**
 * Initialize Socket.IO on the existing HTTP server for WebRTC signaling.
 * @param {import('http').Server} httpServer
 * @param {import('express').Express} app - used to expose io via app locals
 */
export const initializeSocket = (httpServer, app) => {
  io = new Server(httpServer, {
    cors: {
      origin: serverConfig.clientOrigin,
      methods: ['GET', 'POST'],
    },
  })

  io.on('connection', (socket) => {
    logger.info(`Client connected: ${socket.id}`)

    // --- 1:1 call signaling ------------------------------------------------

    // Create a new room or join an existing one (max 2 participants).
    // Payload: { roomId, password }. The first participant sets the room's
    // password; later participants must supply the same password.
    socket.on('create-or-join', (payload) => {
      if (!payload || typeof payload !== 'object') {
        socket.emit('join-error', { code: 'invalid-request', message: 'Invalid join request.' })
        return
      }
      const id = normalizeRoomId(payload.roomId)
      const { password } = payload
      if (!id) {
        socket.emit('join-error', {
          code: 'invalid-room',
          message: `Room name must be 1-${MAX_ROOM_ID_LENGTH} characters.`,
        })
        return
      }
      if (!isValidPassword(password)) {
        socket.emit('join-error', {
          code: 'invalid-password',
          message: `Password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters.`,
        })
        return
      }

      const ip = clientIp(socket)
      if (isLockedOut(ip)) {
        socket.emit('join-error', {
          code: 'too-many-attempts',
          message: 'Too many wrong passwords. Try again in a few minutes.',
        })
        logger.warn(`${socket.id} (${ip}) locked out of room joins`)
        return
      }

      const currentRoom = socketRoom.get(socket.id)
      if (currentRoom === id) {
        // Re-entrant join of the same room must not look like a second peer.
        return
      }

      let participants = rooms.get(id)
      const isNewRoom = !participants || participants.size === 0

      if (!isNewRoom && !verifySecret(roomSecrets.get(id), password)) {
        recordFailedAttempt(ip)
        socket.emit('join-error', {
          code: 'wrong-password',
          message: 'Incorrect password for this room.',
        })
        logger.warn(`${socket.id} gave a wrong password for room ${id}`)
        return
      }

      if (!isNewRoom && participants.size >= MAX_PARTICIPANTS) {
        socket.emit('room-full', id)
        logger.warn(`Room ${id} is full; ${socket.id} rejected`)
        return
      }

      if (currentRoom) {
        removeSocketFromRoom(socket, currentRoom)
        logger.info(`${socket.id} left room ${currentRoom} to join ${id}`)
      }

      if (isNewRoom) {
        participants = new Set([socket.id])
        rooms.set(id, participants)
        roomSecrets.set(id, createSecret(password))
        socketRoom.set(socket.id, id)
        socket.emit('created', id)
        logger.info(`Room ${id} created by ${socket.id}`)
        return
      }

      const [existingPeer] = participants
      participants.add(socket.id)
      socketRoom.set(socket.id, id)
      socket.emit('joined', id)
      io.to(existingPeer).emit('peer-joined', { peerId: socket.id })
      socket.emit('ready', { peers: Array.from(participants) })
      logger.info(`${socket.id} joined room ${id}`)
    })

    // Relay an SDP offer to the target peer.
    socket.on('offer', (payload) => {
      relaySignaling('offer', socket, payload, 'description')
    })

    // Relay an SDP answer to the target peer.
    socket.on('answer', (payload) => {
      relaySignaling('answer', socket, payload, 'description')
    })

    // Relay an ICE candidate to the target peer.
    socket.on('ice-candidate', (payload) => {
      relaySignaling('ice-candidate', socket, payload, 'candidate')
    })

    // Share microphone and camera state with the other participant.
    socket.on('peer-state', (payload) => {
      if (!payload || typeof payload !== 'object') return
      const { to, muted, cameraOff, screenSharing = false, screenStreamId = null } = payload
      if (typeof to !== 'string' || !areRoommates(socket.id, to)) return
      if (typeof muted !== 'boolean' || typeof cameraOff !== 'boolean' || typeof screenSharing !== 'boolean') return
      if (screenStreamId !== null && typeof screenStreamId !== 'string') return
      io.to(to).emit('peer-state', { from: socket.id, muted, cameraOff, screenSharing, screenStreamId })
    })

    // Voluntarily leave a room.
    socket.on('leave-room', (roomId) => {
      const id = normalizeRoomId(roomId) || socketRoom.get(socket.id)
      if (!id) return
      removeSocketFromRoom(socket, id)
      logger.info(`${socket.id} left room ${id}`)
    })

    // Abrupt disconnect: clean up any room the socket was in.
    socket.on('disconnect', () => {
      const currentRoom = socketRoom.get(socket.id)
      if (currentRoom) {
        removeSocketFromRoom(socket, currentRoom)
      }
      logger.info(`Client disconnected: ${socket.id}`)
    })
  })

  // Expose io for use elsewhere in the app
  app.locals.io = io

  return io
}

export const getIo = () => io
