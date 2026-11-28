import { useEffect, useRef } from 'react';

function MediaStreamView({ stream, muted = false, label, isVideo }) {
  const mediaRef = useRef(null);

  useEffect(() => {
    if (mediaRef.current && stream) {
      mediaRef.current.srcObject = stream;
    }
  }, [stream]);

  return (
    <div
      style={{
        background: '#1e293b',
        border: '1px solid #334155',
        borderRadius: '8px',
        padding: '0.5rem',
        minWidth: '150px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: '0.35rem',
      }}
    >
      {isVideo ? (
        <video
          ref={mediaRef}
          autoPlay
          playsInline
          muted={muted}
          style={{
            width: '180px',
            height: '110px',
            objectFit: 'cover',
            borderRadius: '6px',
            background: '#0f172a',
          }}
        />
      ) : (
        <>
          <audio ref={mediaRef} autoPlay muted={muted} />
          <div
            style={{
              width: '48px',
              height: '48px',
              borderRadius: '9999px',
              background: '#0369a1',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 700,
              fontSize: '1.1rem',
            }}
          >
            {(label || '?').slice(0, 1).toUpperCase()}
          </div>
        </>
      )}
      <span style={{ fontSize: '0.78rem', color: '#e2e8f0' }}>{label}</span>
    </div>
  );
}

export default function CallPanel({
  inCall,
  incomingCall,
  localStream,
  remotePeers,
  micMuted,
  videoEnabled,
  callError,
  roomLabel,
  currentUsername,
  onJoinAudio,
  onJoinVideo,
  onEndCall,
  onToggleMute,
  onToggleVideo,
  onDismissError,
}) {
  if (!inCall && !incomingCall && !callError) return null;

  return (
    <section
      role="region"
      aria-label="Voice and video call"
      style={{
        background: '#0f172a',
        color: '#f8fafc',
        borderBottom: '1px solid #334155',
        padding: '0.65rem 1rem',
      }}
    >
      {callError && (
        <div
          role="alert"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            background: 'rgba(153, 27, 27, 0.35)',
            border: '1px solid #ef4444',
            borderRadius: '6px',
            padding: '0.4rem 0.65rem',
            marginBottom: inCall || incomingCall ? '0.5rem' : 0,
            fontSize: '0.82rem',
          }}
        >
          <span>Call error: {callError}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label="Dismiss call error"
            style={{ background: 'transparent', color: '#f8fafc', border: 'none', cursor: 'pointer' }}
          >
            ×
          </button>
        </div>
      )}

      {!inCall && incomingCall && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
          <span style={{ fontSize: '0.85rem' }}>
            📞 <strong>{incomingCall.username}</strong> started a{' '}
            {incomingCall.video ? 'video' : 'voice'} call in {roomLabel}
          </span>
          <div style={{ display: 'flex', gap: '0.45rem' }}>
            <button
              type="button"
              onClick={onJoinAudio}
              style={{
                background: '#047857',
                color: '#ffffff',
                border: 'none',
                borderRadius: '6px',
                padding: '0.3rem 0.7rem',
                fontSize: '0.8rem',
                cursor: 'pointer',
              }}
            >
              Join Audio
            </button>
            <button
              type="button"
              onClick={onJoinVideo}
              style={{
                background: '#0369a1',
                color: '#ffffff',
                border: 'none',
                borderRadius: '6px',
                padding: '0.3rem 0.7rem',
                fontSize: '0.8rem',
                cursor: 'pointer',
              }}
            >
              Join Video
            </button>
          </div>
        </div>
      )}

      {inCall && (
        <div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '0.5rem',
              flexWrap: 'wrap',
              gap: '0.5rem',
            }}
          >
            <span style={{ fontSize: '0.85rem', fontWeight: 600, color: '#7dd3fc' }}>
              In call ({roomLabel}) — {1 + remotePeers.length} participant(s)
            </span>
            <div style={{ display: 'flex', gap: '0.45rem' }}>
              <button
                type="button"
                onClick={onToggleMute}
                style={{
                  background: micMuted ? '#b45309' : '#1e293b',
                  color: '#f8fafc',
                  border: '1px solid #475569',
                  borderRadius: '6px',
                  padding: '0.3rem 0.65rem',
                  fontSize: '0.8rem',
                  cursor: 'pointer',
                }}
              >
                {micMuted ? 'Unmute Mic' : 'Mute Mic'}
              </button>
              {localStream?.getVideoTracks().length > 0 && (
                <button
                  type="button"
                  onClick={onToggleVideo}
                  style={{
                    background: videoEnabled ? '#1e293b' : '#475569',
                    color: '#f8fafc',
                    border: '1px solid #475569',
                    borderRadius: '6px',
                    padding: '0.3rem 0.65rem',
                    fontSize: '0.8rem',
                    cursor: 'pointer',
                  }}
                >
                  {videoEnabled ? 'Camera Off' : 'Camera On'}
                </button>
              )}
              <button
                type="button"
                onClick={onEndCall}
                style={{
                  background: '#991b1b',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '6px',
                  padding: '0.3rem 0.75rem',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                End Call
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
            {localStream && (
              <MediaStreamView
                stream={localStream}
                muted
                label={`${currentUsername || 'You'} (You)`}
                isVideo={videoEnabled && localStream.getVideoTracks().length > 0}
              />
            )}
            {remotePeers.map((peer) => (
              <MediaStreamView
                key={peer.userId}
                stream={peer.stream}
                label={peer.username}
                isVideo={peer.stream?.getVideoTracks().length > 0}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
