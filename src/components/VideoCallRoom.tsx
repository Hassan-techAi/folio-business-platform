import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  MessageSquare,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  Send,
  ShieldCheck,
  Video,
  AlertTriangle,
  Wifi,
} from 'lucide-react';
import type { VideoJoinPayload } from '../lib/types';

interface ChatMessage {
  id: string;
  senderRole: 'customer' | 'technician';
  senderName: string;
  message: string;
  createdAt: string;
}

interface VideoCallRoomProps {
  session: VideoJoinPayload;
  onEndCall: () => void;
}

export function VideoCallRoom({ session, onEndCall }: VideoCallRoomProps) {
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(true);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [chatOpen, setChatOpen] = useState(true);
  const [chatInput, setChatInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>(
    (session.chatHistory || []).map((m) => ({
      id: m.id,
      senderRole: m.sender_role,
      senderName: m.sender_name,
      message: m.message,
      createdAt: m.created_at,
    }))
  );
  const [connectionStatus, setConnectionStatus] = useState<
    'initializing' | 'waiting_peer' | 'connecting' | 'connected' | 'disconnected' | 'ended'
  >('initializing');
  const [peerName, setPeerName] = useState<string>('');
  const [mediaError, setMediaError] = useState<string>('');
  const [wsError, setWsError] = useState<string>('');
  const [iceFailed, setIceFailed] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const cleanup = useCallback(() => {
    try {
      if (pcRef.current) {
        pcRef.current.onicecandidate = null;
        pcRef.current.ontrack = null;
        pcRef.current.onconnectionstatechange = null;
        pcRef.current.close();
        pcRef.current = null;
      }
      if (wsRef.current) {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.close(1000, 'Call ended');
        }
        wsRef.current = null;
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
    } catch {
      // Safe cleanup
    }
  }, []);

  const createPeerConnection = useCallback(
    (ws: WebSocket, stream: MediaStream | null) => {
      if (pcRef.current) {
        pcRef.current.close();
      }
      const pc = new RTCPeerConnection({
        iceServers: session.iceServers?.length
          ? session.iceServers
          : [{ urls: 'stun:stun.l.google.com:19302' }],
      });

      if (stream) {
        for (const track of stream.getTracks()) {
          pc.addTrack(track, stream);
        }
      }

      pc.onicecandidate = (ev) => {
        if (ev.candidate && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ice-candidate', candidate: ev.candidate.toJSON() }));
        }
      };

      pc.ontrack = (ev) => {
        if (remoteVideoRef.current && ev.streams[0]) {
          remoteVideoRef.current.srcObject = ev.streams[0];
        }
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        if (state === 'connected') {
          setIceFailed(false);
          setConnectionStatus('connected');
        } else if (state === 'connecting') {
          setConnectionStatus('connecting');
        } else if (state === 'failed') {
          setIceFailed(true);
          setConnectionStatus('disconnected');
        } else if (state === 'disconnected') {
          setConnectionStatus('disconnected');
        }
      };

      pcRef.current = pc;
      return pc;
    },
    [session.iceServers]
  );

  useEffect(() => {
    let cancelled = false;

    async function start() {
      let stream: MediaStream | null = null;
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          setMediaError(
            'Camera and microphone are unavailable in this browser context. You can still use live in-call chat.'
          );
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: true,
          });
          if (cancelled) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          localStreamRef.current = stream;
          if (localVideoRef.current) {
            localVideoRef.current.srcObject = stream;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Permission denied';
        setMediaError(
          `Camera/microphone access could not be started (${msg}). Please allow camera and microphone permissions in your browser settings, or continue using live chat.`
        );
      }

      if (cancelled) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}${session.wsPath}?ticket=${encodeURIComponent(
        session.ticket
      )}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsError('');
        setConnectionStatus('waiting_peer');
      };

      ws.onerror = () => {
        setWsError('Unable to connect to the live video signaling server. Please retry.');
      };

      ws.onclose = () => {
        if (!cancelled) {
          setConnectionStatus((prev) => (prev === 'ended' ? 'ended' : 'disconnected'));
        }
      };

      ws.onmessage = async (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.type === 'room-state') {
            const others = (msg.peers || []) as Array<{ role: string; displayName: string }>;
            if (others.length > 0) {
              setPeerName(`${others[0].displayName} (${others[0].role})`);
              setConnectionStatus('connecting');
              const pc = createPeerConnection(ws, localStreamRef.current);
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              ws.send(JSON.stringify({ type: 'offer', sdp: offer }));
            } else {
              setConnectionStatus('waiting_peer');
            }
          } else if (msg.type === 'peer-joined') {
            setPeerName(`${msg.displayName} (${msg.role})`);
            setConnectionStatus('connecting');
          } else if (msg.type === 'offer') {
            const pc = createPeerConnection(ws, localStreamRef.current);
            await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            ws.send(JSON.stringify({ type: 'answer', sdp: answer }));
          } else if (msg.type === 'answer') {
            if (pcRef.current) {
              await pcRef.current.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            }
          } else if (msg.type === 'ice-candidate') {
            if (pcRef.current && msg.candidate) {
              try {
                await pcRef.current.addIceCandidate(new RTCIceCandidate(msg.candidate));
              } catch {
                // Ignore late ICE candidates
              }
            }
          } else if (msg.type === 'chat') {
            setMessages((prev) => [
              ...prev,
              {
                id: String(msg.id || Date.now()),
                senderRole: msg.senderRole,
                senderName: msg.senderName,
                message: msg.message,
                createdAt: msg.createdAt || new Date().toISOString(),
              },
            ]);
          } else if (msg.type === 'peer-left') {
            setPeerName('');
            setConnectionStatus('waiting_peer');
            if (remoteVideoRef.current) {
              remoteVideoRef.current.srcObject = null;
            }
          } else if (msg.type === 'call-ended') {
            setConnectionStatus('ended');
            cleanup();
          }
        } catch {
          // Ignore malformed signaling messages
        }
      };
    }

    void start();

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [cleanup, createPeerConnection, session.ticket, session.wsPath, reconnectNonce]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const toggleMic = () => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !micEnabled;
    stream.getAudioTracks().forEach((t) => {
      t.enabled = next;
    });
    setMicEnabled(next);
  };

  const toggleCamera = () => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !camEnabled;
    stream.getVideoTracks().forEach((t) => {
      t.enabled = next;
    });
    setCamEnabled(next);
  };

  const switchCamera = async () => {
    if (!navigator.mediaDevices?.getUserMedia) return;
    const nextMode = facingMode === 'user' ? 'environment' : 'user';
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: nextMode },
        audio: false,
      });
      const newVideoTrack = newStream.getVideoTracks()[0];
      if (!newVideoTrack) return;

      const currentStream = localStreamRef.current;
      if (currentStream) {
        currentStream.getVideoTracks().forEach((t) => {
          t.stop();
          currentStream.removeTrack(t);
        });
        currentStream.addTrack(newVideoTrack);
      } else {
        localStreamRef.current = newStream;
      }

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = localStreamRef.current;
      }

      const sender = pcRef.current?.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(newVideoTrack);
      }

      setFacingMode(nextMode);
      setCamEnabled(true);
    } catch {
      setMediaError('Unable to switch camera on this device.');
    }
  };

  const sendChat = (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: 'chat', message: text }));
    setChatInput('');
  };

  const handleEndCall = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'end-call' }));
    }
    setConnectionStatus('ended');
    cleanup();
    onEndCall();
  };

  const statusLabel = {
    initializing: 'Setting up camera & secure room...',
    waiting_peer:
      session.role === 'customer'
        ? 'Waiting for the shop technician to join...'
        : 'Waiting for the customer to join...',
    connecting: 'Connecting live video...',
    connected: peerName ? `Connected with ${peerName}` : 'Live video connected',
    disconnected: 'Connection interrupted',
    ended: 'Consultation ended',
  }[connectionStatus];

  return (
    <div className="bg-[#1F2421] text-[#FAF8F5] rounded-xl border border-[#343C37] overflow-hidden shadow-xl">
      {/* Top Bar */}
      <div className="px-4 py-3 bg-[#171B18] border-b border-[#2D3530] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#4A5D44] flex items-center justify-center shrink-0">
            <Video className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold truncate">
              Video Consultation · {session.appointment.referenceCode}
            </p>
            <p className="text-[11px] text-[#A8B0AA] truncate">
              {session.appointment.device} · {session.appointment.date} at {session.appointment.time}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-[#C8D5C3]">
            <ShieldCheck className="w-3.5 h-3.5 text-[#8AB47D]" />
            <span>{session.recordingEnabled ? 'Recording Enabled' : 'Recording OFF (Private)'}</span>
          </span>
          <span className="text-[#5C6268]">·</span>
          <span className="inline-flex items-center gap-1.5 text-[#D8D2C8]">
            <Wifi className="w-3.5 h-3.5" />
            <span>{statusLabel}</span>
          </span>
        </div>
      </div>

      {/* Alerts */}
      {(mediaError || wsError) && (
        <div className="px-4 py-2.5 bg-[#3A2117] border-b border-[#6B351E] text-xs text-[#FAD2BE] flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#E68A5C]" />
          <span>{mediaError || wsError}</span>
        </div>
      )}

      {/* Main Split Stage */}
      <div className="grid grid-cols-1 lg:grid-cols-12 min-h-[420px]">
        {/* Video Canvas */}
        <div className={`${chatOpen ? 'lg:col-span-8' : 'lg:col-span-12'} relative bg-[#121513] flex flex-col justify-between`}>
          <div className="relative flex-1 min-h-[320px] flex items-center justify-center overflow-hidden">
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              className="w-full h-full object-cover max-h-[520px]"
            />

            {connectionStatus !== 'connected' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#121513]/80 p-6 text-center">
                <Video className="w-10 h-10 text-[#6F8268] mb-3" />
                <p className="text-sm font-medium text-[#FAF8F5]">{statusLabel}</p>
                <p className="mt-1 text-xs text-[#9EA6A0] max-w-md">
                  {iceFailed && !session.turnConfigured
                    ? 'Direct peer-to-peer video was blocked by a strict network firewall or mobile carrier NAT (STUN-only mode). Try switching to standard Wi-Fi, tap Reconnect, or continue using live in-call chat.'
                    : session.turnConfigured
                      ? 'Encrypted peer-to-peer WebRTC with STUN/TURN relay configured.'
                      : 'Encrypted peer-to-peer WebRTC via public STUN. Keep both devices on stable Wi-Fi or mobile data.'}
                </p>
                {(connectionStatus === 'disconnected' || wsError) && (
                  <button
                    type="button"
                    onClick={() => {
                      setWsError('');
                      setIceFailed(false);
                      setConnectionStatus('initializing');
                      setReconnectNonce((n) => n + 1);
                    }}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#4A5D44] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#3B4B36] cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Reconnect Call</span>
                  </button>
                )}
              </div>
            )}

            {/* Local Picture-in-Picture Preview */}
            <div className="absolute bottom-3 right-3 w-36 sm:w-44 aspect-video rounded-lg overflow-hidden border border-[#4A5D44] bg-[#1F2421] shadow-lg">
              <video
                ref={localVideoRef}
                autoPlay
                muted
                playsInline
                className={`w-full h-full object-cover ${camEnabled ? '' : 'opacity-20'}`}
              />
              <span className="absolute bottom-1 left-1.5 text-[10px] font-medium bg-[#121513]/75 px-1.5 py-0.5 rounded text-[#FAF8F5]">
                You ({session.role === 'customer' ? 'Customer' : 'Technician'})
              </span>
            </div>
          </div>

          {/* Call Controls Bar */}
          <div className="px-4 py-3 bg-[#171B18] border-t border-[#2D3530] flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={toggleMic}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium cursor-pointer transition-colors ${
                micEnabled
                  ? 'bg-[#2B332E] text-white hover:bg-[#37413B]'
                  : 'bg-[#C45A28] text-white hover:bg-[#A84A1E]'
              }`}
            >
              {micEnabled ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
              <span>{micEnabled ? 'Mute' : 'Unmute'}</span>
            </button>

            <button
              type="button"
              onClick={toggleCamera}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium cursor-pointer transition-colors ${
                camEnabled
                  ? 'bg-[#2B332E] text-white hover:bg-[#37413B]'
                  : 'bg-[#C45A28] text-white hover:bg-[#A84A1E]'
              }`}
            >
              {camEnabled ? <Camera className="w-4 h-4" /> : <CameraOff className="w-4 h-4" />}
              <span>{camEnabled ? 'Camera Off' : 'Camera On'}</span>
            </button>

            <button
              type="button"
              onClick={switchCamera}
              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium bg-[#2B332E] text-white hover:bg-[#37413B] cursor-pointer transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Switch Camera</span>
            </button>

            <button
              type="button"
              onClick={() => setChatOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium bg-[#2B332E] text-white hover:bg-[#37413B] cursor-pointer transition-colors"
            >
              <MessageSquare className="w-4 h-4" />
              <span>{chatOpen ? 'Hide Chat' : 'Show Chat'}</span>
            </button>

            <button
              type="button"
              onClick={handleEndCall}
              className="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold bg-[#B91C1C] text-white hover:bg-[#991B1B] cursor-pointer transition-colors"
            >
              <PhoneOff className="w-4 h-4" />
              <span>End Call</span>
            </button>
          </div>
        </div>

        {/* Live In-Call Chat */}
        {chatOpen && (
          <div className="lg:col-span-4 bg-[#1A1F1C] border-t lg:border-t-0 lg:border-l border-[#2D3530] flex flex-col max-h-[560px]">
            <div className="px-4 py-2.5 border-b border-[#2D3530] flex items-center justify-between">
              <p className="text-xs font-semibold text-[#FAF8F5]">Consultation Chat</p>
              <span className="text-[11px] text-[#8E9397]">{messages.length} messages</span>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2.5 min-h-[220px]">
              {messages.length === 0 ? (
                <p className="text-xs text-[#8E9397] text-center py-8">
                  Send messages, model numbers, or troubleshooting steps during the call.
                </p>
              ) : (
                messages.map((m) => {
                  const mine = m.senderRole === session.role;
                  return (
                    <div key={m.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                      <span className="text-[10px] text-[#9EA6A0] mb-0.5">{m.senderName}</span>
                      <div
                        className={`rounded-lg px-3 py-2 text-xs max-w-[85%] leading-relaxed ${
                          mine ? 'bg-[#4A5D44] text-white' : 'bg-[#2B332E] text-[#FAF8F5]'
                        }`}
                      >
                        {m.message}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={chatEndRef} />
            </div>

            <form onSubmit={sendChat} className="p-2.5 border-t border-[#2D3530] flex gap-2">
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Type a message..."
                className="flex-1 rounded-md bg-[#121513] border border-[#343C37] px-3 py-2 text-xs text-white placeholder:text-[#7E8680] focus:border-[#4A5D44] focus:outline-none"
              />
              <button
                type="submit"
                disabled={!chatInput.trim()}
                className="rounded-md bg-[#4A5D44] px-3 py-2 text-white hover:bg-[#3B4B36] disabled:opacity-40 cursor-pointer"
                aria-label="Send message"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}
