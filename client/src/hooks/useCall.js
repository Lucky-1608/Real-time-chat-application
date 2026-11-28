import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api/client.js';

export function useCall({ socket, activeRoomId, currentUser }) {
  const [inCall, setInCall] = useState(false);
  const [callRoomId, setCallRoomId] = useState(null);
  const [localStream, setLocalStream] = useState(null);
  const [remotePeers, setRemotePeers] = useState([]); // [{ userId, username, stream }]
  const [incomingCallByRoom, setIncomingCallByRoom] = useState({}); // { [roomId]: { userId, username, video } }
  const [micMuted, setMicMuted] = useState(false);
  const [videoEnabled, setVideoEnabled] = useState(false);
  const [callError, setCallError] = useState('');

  const pcsRef = useRef(new Map());
  const localStreamRef = useRef(null);
  const iceServersRef = useRef([{ urls: ['stun:stun.l.google.com:19302'] }]);
  const callRoomIdRef = useRef(null);
  callRoomIdRef.current = callRoomId;

  const closePeer = useCallback((peerId) => {
    const pc = pcsRef.current.get(peerId);
    if (pc) {
      pc.close();
      pcsRef.current.delete(peerId);
    }
    setRemotePeers((prev) => prev.filter((p) => p.userId !== peerId));
  }, []);

  const endCall = useCallback(() => {
    const roomToLeave = callRoomIdRef.current;
    if (socket && roomToLeave) {
      socket.emit('call:leave', { roomId: roomToLeave }, () => {});
    }
    for (const pc of pcsRef.current.values()) {
      pc.close();
    }
    pcsRef.current.clear();

    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) {
        track.stop();
      }
      localStreamRef.current = null;
    }

    setLocalStream(null);
    setRemotePeers([]);
    setInCall(false);
    setCallRoomId(null);
    setMicMuted(false);
    setVideoEnabled(false);
    setCallError('');
  }, [socket]);

  const createPeerConnection = useCallback(
    (peerId, peerUsername, roomId) => {
      if (pcsRef.current.has(peerId)) {
        return pcsRef.current.get(peerId);
      }

      const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
      pcsRef.current.set(peerId, pc);

      if (localStreamRef.current) {
        for (const track of localStreamRef.current.getTracks()) {
          pc.addTrack(track, localStreamRef.current);
        }
      }

      pc.onicecandidate = (e) => {
        if (e.candidate && socket) {
          socket.emit(
            'call:ice',
            {
              roomId,
              targetUserId: peerId,
              candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate,
            },
            () => {}
          );
        }
      };

      pc.ontrack = (e) => {
        const [stream] = e.streams;
        if (!stream) return;
        setRemotePeers((prev) => {
          const exists = prev.some((p) => p.userId === peerId);
          if (exists) {
            return prev.map((p) => (p.userId === peerId ? { ...p, stream } : p));
          }
          return [...prev, { userId: peerId, username: peerUsername || 'Peer', stream }];
        });
      };

      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) {
          closePeer(peerId);
        }
      };

      return pc;
    },
    [socket, closePeer]
  );

  const startCall = useCallback(
    async ({ video = false } = {}) => {
      if (!socket || !activeRoomId) return;
      setCallError('');

      try {
        const iceRes = await apiFetch('/api/v1/calls/ice-servers').catch(() => null);
        if (iceRes?.iceServers?.length) {
          iceServersRef.current = iceRes.iceServers;
        }

        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('Browser mediaDevices API is unavailable (requires HTTPS or localhost).');
        }

        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video });
        localStreamRef.current = stream;
        setLocalStream(stream);
        setVideoEnabled(video);
        setMicMuted(false);

        const joinRes = await new Promise((resolve) => {
          socket.emit('call:join', { roomId: activeRoomId, video }, resolve);
        });

        if (!joinRes?.ok) {
          throw new Error(joinRes?.error || 'Failed to join call');
        }

        setInCall(true);
        setCallRoomId(activeRoomId);
        setIncomingCallByRoom((prev) => {
          const next = { ...prev };
          delete next[activeRoomId];
          return next;
        });

        const others = (joinRes.participants || []).filter((p) => p.userId !== currentUser?.id);
        for (const peer of others) {
          const pc = createPeerConnection(peer.userId, peer.username, activeRoomId);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          socket.emit(
            'call:offer',
            {
              roomId: activeRoomId,
              targetUserId: peer.userId,
              sdp: { type: offer.type, sdp: offer.sdp },
            },
            () => {}
          );
        }
      } catch (err) {
        if (localStreamRef.current) {
          for (const track of localStreamRef.current.getTracks()) track.stop();
          localStreamRef.current = null;
        }
        setLocalStream(null);
        setInCall(false);
        setCallRoomId(null);
        setCallError(err.message || 'Could not start call');
      }
    },
    [socket, activeRoomId, currentUser?.id, createPeerConnection]
  );

  const toggleMute = useCallback(() => {
    if (!localStreamRef.current) return;
    const nextMuted = !micMuted;
    for (const track of localStreamRef.current.getAudioTracks()) {
      track.enabled = !nextMuted;
    }
    setMicMuted(nextMuted);
  }, [micMuted]);

  const toggleVideo = useCallback(() => {
    if (!localStreamRef.current) return;
    const videoTracks = localStreamRef.current.getVideoTracks();
    if (videoTracks.length === 0) return;
    const nextEnabled = !videoEnabled;
    for (const track of videoTracks) {
      track.enabled = nextEnabled;
    }
    setVideoEnabled(nextEnabled);
  }, [videoEnabled]);

  useEffect(() => {
    if (!socket) return undefined;

    const handleJoined = ({ roomId, userId, username, video }) => {
      if (userId === currentUser?.id) return;
      if (callRoomIdRef.current !== roomId) {
        setIncomingCallByRoom((prev) => ({
          ...prev,
          [roomId]: { userId, username, video },
        }));
      }
    };

    const handleLeft = ({ roomId, userId }) => {
      setIncomingCallByRoom((prev) => {
        if (!prev[roomId] || prev[roomId].userId !== userId) return prev;
        const next = { ...prev };
        delete next[roomId];
        return next;
      });
      if (callRoomIdRef.current === roomId) {
        closePeer(userId);
      }
    };

    const handleOffer = async ({ roomId, fromUserId, fromUsername, sdp }) => {
      if (callRoomIdRef.current !== roomId || !sdp) return;
      try {
        const pc = createPeerConnection(fromUserId, fromUsername, roomId);
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit(
          'call:answer',
          {
            roomId,
            targetUserId: fromUserId,
            sdp: { type: answer.type, sdp: answer.sdp },
          },
          () => {}
        );
      } catch {
        // Ignore transient SDP negotiation error
      }
    };

    const handleAnswer = async ({ roomId, fromUserId, sdp }) => {
      if (callRoomIdRef.current !== roomId || !sdp) return;
      const pc = pcsRef.current.get(fromUserId);
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp)).catch(() => {});
      }
    };

    const handleIce = async ({ roomId, fromUserId, candidate }) => {
      if (callRoomIdRef.current !== roomId || !candidate) return;
      const pc = pcsRef.current.get(fromUserId);
      if (pc) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
    };

    socket.on('call:participant_joined', handleJoined);
    socket.on('call:participant_left', handleLeft);
    socket.on('call:offer', handleOffer);
    socket.on('call:answer', handleAnswer);
    socket.on('call:ice', handleIce);

    return () => {
      socket.off('call:participant_joined', handleJoined);
      socket.off('call:participant_left', handleLeft);
      socket.off('call:offer', handleOffer);
      socket.off('call:answer', handleAnswer);
      socket.off('call:ice', handleIce);
    };
  }, [socket, currentUser?.id, closePeer, createPeerConnection]);

  useEffect(() => {
    const pcs = pcsRef.current;
    return () => {
      for (const pc of pcs.values()) pc.close();
      pcs.clear();
      if (localStreamRef.current) {
        for (const t of localStreamRef.current.getTracks()) t.stop();
      }
    };
  }, []);

  return {
    inCall,
    callRoomId,
    localStream,
    remotePeers,
    incomingCall: activeRoomId ? incomingCallByRoom[activeRoomId] || null : null,
    micMuted,
    videoEnabled,
    callError,
    startCall,
    endCall,
    toggleMute,
    toggleVideo,
    dismissError: () => setCallError(''),
  };
}
