import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { db } from '../db.ts';
import { getSupabaseAdminClient, isSupabasePrimaryActive } from './supabase.ts';

export interface VideoRoomTicketPayload {
  roomId: string;
  appointmentId: string;
  businessId: string;
  role: 'customer' | 'technician';
  displayName: string;
  recordingConsent: boolean;
  exp: number;
}

export interface VideoIceConfig {
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  infrastructure: {
    signalingTransport: 'websocket';
    signalingPath: '/ws/video';
    stunConfigured: boolean;
    turnConfigured: boolean;
    recordingDefaultOff: true;
    costMode: 'free_webrtc_stun' | 'custom_turn_configured';
    limitationsNote: string;
  };
}

let ephemeralVideoSecret: Buffer | null = null;

function getVideoTicketKey(): Buffer {
  const seed =
    (process.env.FOLIO_VIDEO_SECRET || '').trim() ||
    (process.env.FOLIO_SESSION_SECRET || '').trim() ||
    (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (seed) {
    return crypto.createHmac('sha256', seed).update('folio-video-room-ticket-v1').digest();
  }
  if (!ephemeralVideoSecret) {
    ephemeralVideoSecret = crypto.randomBytes(32);
  }
  return ephemeralVideoSecret;
}

export function issueVideoRoomTicket(payload: Omit<VideoRoomTicketPayload, 'exp'>, ttlMinutes = 120): string {
  const full: VideoRoomTicketPayload = {
    ...payload,
    exp: Date.now() + ttlMinutes * 60 * 1000,
  };
  const key = getVideoTicketKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(full), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `fvt.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function verifyVideoRoomTicket(ticket: string): VideoRoomTicketPayload | null {
  if (!ticket || !ticket.startsWith('fvt.')) return null;
  const parts = ticket.split('.');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const key = getVideoTicketKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decoded = JSON.parse(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    ) as Partial<VideoRoomTicketPayload>;
    if (
      !decoded.roomId ||
      !decoded.appointmentId ||
      !decoded.businessId ||
      (decoded.role !== 'customer' && decoded.role !== 'technician') ||
      !decoded.displayName ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    if (decoded.exp <= Date.now()) return null;
    return {
      roomId: decoded.roomId,
      appointmentId: decoded.appointmentId,
      businessId: decoded.businessId,
      role: decoded.role,
      displayName: decoded.displayName,
      recordingConsent: Boolean(decoded.recordingConsent),
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export function getVideoIceConfig(): VideoIceConfig {
  const iceServers: VideoIceConfig['iceServers'] = [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
        'stun:stun2.l.google.com:19302',
      ],
    },
  ];

  const turnUrl = (process.env.TURN_SERVER_URL || '').trim();
  const turnUser = (process.env.TURN_USERNAME || '').trim();
  const turnCred = (process.env.TURN_CREDENTIAL || '').trim();
  const turnConfigured = Boolean(turnUrl);

  if (turnConfigured) {
    iceServers.push({
      urls: turnUrl,
      ...(turnUser ? { username: turnUser } : {}),
      ...(turnCred ? { credential: turnCred } : {}),
    });
  }

  return {
    iceServers,
    infrastructure: {
      signalingTransport: 'websocket',
      signalingPath: '/ws/video',
      stunConfigured: true,
      turnConfigured,
      recordingDefaultOff: true,
      costMode: turnConfigured ? 'custom_turn_configured' : 'free_webrtc_stun',
      limitationsNote: turnConfigured
        ? 'Live WebRTC signaling with STUN and configured TURN relay.'
        : 'Uses free browser WebRTC + WebSocket signaling + public Google STUN servers (₹0). Peer-to-peer calls work across standard Wi-Fi and mobile networks; restrictive corporate or symmetric carrier NAT firewalls may require adding a free self-hosted Coturn or TURN relay server via TURN_SERVER_URL.',
    },
  };
}

interface RoomPeer {
  ws: WebSocket;
  role: 'customer' | 'technician';
  displayName: string;
  joinedAt: string;
}

const activeRooms = new Map<string, Map<string, RoomPeer>>();

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachVideoSignaling(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws/video') {
        return;
      }

      const ticket = url.searchParams.get('ticket') || '';
      const claims = verifyVideoRoomTicket(ticket);
      if (!claims) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, claims);
      });
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket, _req: unknown, claims: VideoRoomTicketPayload) => {
    const roomKey = `${claims.businessId}:${claims.roomId}`;
    let room = activeRooms.get(roomKey);
    if (!room) {
      room = new Map();
      activeRooms.set(roomKey, room);
    }

    // Replace existing socket for the same participant role if reconnecting
    const existing = room.get(claims.role);
    if (existing && existing.ws !== ws) {
      try {
        existing.ws.close(1000, 'Reconnected from another tab');
      } catch {
        // ignore
      }
    }

    const peer: RoomPeer = {
      ws,
      role: claims.role,
      displayName: claims.displayName,
      joinedAt: new Date().toISOString(),
    };
    room.set(claims.role, peer);

    const participantList = Array.from(room.values()).map((p) => ({
      role: p.role,
      displayName: p.displayName,
      joinedAt: p.joinedAt,
    }));

    const otherPeers = Array.from(room.values())
      .filter((p) => p.role !== claims.role)
      .map((p) => ({
        role: p.role,
        displayName: p.displayName,
        joinedAt: p.joinedAt,
      }));

    // Send room state to joining peer
    sendJson(ws, {
      type: 'room-state',
      roomId: claims.roomId,
      selfRole: claims.role,
      recordingAllowed: false,
      peers: otherPeers,
      participants: participantList,
    });

    // Notify other participant in room
    for (const [role, other] of room.entries()) {
      if (role !== claims.role) {
        sendJson(other.ws, {
          type: 'peer-joined',
          role: claims.role,
          displayName: claims.displayName,
          joinedAt: peer.joinedAt,
          participants: participantList,
        });
      }
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        const msgType = typeof msg.type === 'string' ? msg.type : '';
        const currentRoom = activeRooms.get(roomKey);
        if (!currentRoom) return;

        if (msgType === 'offer' || msgType === 'answer' || msgType === 'ice-candidate') {
          for (const [role, other] of currentRoom.entries()) {
            if (role !== claims.role) {
              sendJson(other.ws, {
                type: msgType,
                fromRole: claims.role,
                fromName: claims.displayName,
                sdp: msg.sdp,
                candidate: msg.candidate,
                payload: msg.payload ?? msg.sdp ?? msg.candidate,
              });
            }
          }
          return;
        }

        if (msgType === 'chat') {
          const text = typeof msg.message === 'string' ? msg.message.trim().slice(0, 1000) : '';
          if (!text) return;
          const msgId = crypto.randomUUID();
          const createdAt = new Date().toISOString();
          const chatEvent = {
            type: 'chat',
            id: msgId,
            senderRole: claims.role,
            senderName: claims.displayName,
            message: text,
            createdAt,
          };

          // Persist in-call chat non-blockingly for consultation history
          if (isSupabasePrimaryActive()) {
            const admin = getSupabaseAdminClient();
            if (admin) {
              void admin.from('video_call_messages').insert({
                id: msgId,
                business_id: claims.businessId,
                appointment_id: claims.appointmentId,
                sender_role: claims.role,
                sender_name: claims.displayName,
                message: text,
                created_at: createdAt,
              });
            }
          } else {
            try {
              db.prepare(
                `INSERT INTO video_call_messages (id, business_id, appointment_id, sender_role, sender_name, message, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
              ).run(msgId, claims.businessId, claims.appointmentId, claims.role, claims.displayName, text, createdAt);
            } catch {
              // Ignore non-fatal chat persistence errors
            }
          }

          for (const other of currentRoom.values()) {
            sendJson(other.ws, chatEvent);
          }
          return;
        }

        if (msgType === 'end-call') {
          for (const [role, other] of currentRoom.entries()) {
            if (role !== claims.role) {
              sendJson(other.ws, {
                type: 'call-ended',
                endedByRole: claims.role,
                endedByName: claims.displayName,
              });
            }
          }
          return;
        }

        if (msgType === 'ping') {
          sendJson(ws, { type: 'pong', ts: Date.now() });
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('close', () => {
      const currentRoom = activeRooms.get(roomKey);
      if (!currentRoom) return;
      const stored = currentRoom.get(claims.role);
      if (stored && stored.ws === ws) {
        currentRoom.delete(claims.role);
        for (const other of currentRoom.values()) {
          sendJson(other.ws, {
            type: 'peer-left',
            role: claims.role,
            displayName: claims.displayName,
          });
        }
        if (currentRoom.size === 0) {
          activeRooms.delete(roomKey);
        }
      }
    });
  });

  // Keep WebSocket signaling connections alive behind reverse proxies (e.g. Render idle timeout)
  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.ping();
        } catch {
          // Ignore broken pipe; close event handles cleanup
        }
      }
    }
  }, 25_000);
  heartbeatInterval.unref();

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  return wss;
}
