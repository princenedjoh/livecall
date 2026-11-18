import { useEffect, useRef, type CSSProperties, type VideoHTMLAttributes } from 'react';
import type { Track } from 'livekit-client';
import { useCallMedia } from './hooks';

export interface VideoTrackViewProps
  extends Omit<VideoHTMLAttributes<HTMLVideoElement>, 'ref' | 'autoPlay' | 'muted'> {
  track: Track | null;
  /** Mirror horizontally. Use for your own camera preview. */
  mirror?: boolean;
}

/** Renders a LiveKit video track. Always muted: sound comes from <CallAudio />. */
export function VideoTrackView({ track, mirror, style, ...rest }: VideoTrackViewProps) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !track) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

  const merged: CSSProperties = { objectFit: 'cover', ...style, ...(mirror ? { transform: 'scaleX(-1)' } : null) };
  return <video ref={ref} autoPlay playsInline muted style={merged} {...rest} />;
}

/** The other person's camera. Renders nothing while their camera is off. */
export function RemoteVideo(props: Omit<VideoTrackViewProps, 'track' | 'mirror'>) {
  const { remote } = useCallMedia();
  if (!remote.cameraEnabled || !remote.videoTrack) return null;
  return <VideoTrackView track={remote.videoTrack} {...props} />;
}

/** Your own camera preview, mirrored. Renders nothing while your camera is off. */
export function LocalVideo(props: Omit<VideoTrackViewProps, 'track' | 'mirror'>) {
  const { cameraEnabled, localVideoTrack } = useCallMedia();
  if (!cameraEnabled || !localVideoTrack) return null;
  return <VideoTrackView track={localVideoTrack} mirror {...props} />;
}

/**
 * Plays the other person's voice. Mount it once anywhere inside the call UI;
 * without it a call connects but is silent in browsers.
 */
export function CallAudio() {
  const { remote } = useCallMedia();
  const ref = useRef<HTMLAudioElement>(null);
  const track = remote.audioTrack;

  useEffect(() => {
    const el = ref.current;
    if (!el || !track) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

  return <audio ref={ref} autoPlay style={{ display: 'none' }} />;
}
