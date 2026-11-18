import type { ViewStyle } from 'react-native';
import type { VideoTrack } from 'livekit-client';
import { VideoView } from '@livekit/react-native';
import { useCallMedia } from '@princenedjoh/livecall-react';

export interface NativeVideoProps {
  style?: ViewStyle;
  objectFit?: 'cover' | 'contain';
  /** Android layering hint between overlapping video views; higher covers lower. */
  zOrder?: number;
}

// `VideoView` is marked deprecated upstream in favour of a component that needs
// @livekit/components-react. It is still the one that observes view size and
// visibility for adaptive streaming, so remote video does not stall. We use it on purpose.

/** The other person's camera. Renders nothing while their camera is off. */
export function RemoteVideo({ style, objectFit = 'cover', zOrder }: NativeVideoProps) {
  const { remote } = useCallMedia();
  if (!remote.cameraEnabled || !remote.videoTrack) return null;
  return (
    <VideoView
      videoTrack={remote.videoTrack as VideoTrack}
      style={style}
      objectFit={objectFit}
      zOrder={zOrder}
    />
  );
}

/** Your own camera preview, mirrored. Renders nothing while your camera is off. */
export function LocalVideo({ style, objectFit = 'cover', zOrder = 1 }: NativeVideoProps) {
  const { cameraEnabled, localVideoTrack } = useCallMedia();
  if (!cameraEnabled || !localVideoTrack) return null;
  return (
    <VideoView
      videoTrack={localVideoTrack as VideoTrack}
      style={style}
      objectFit={objectFit}
      zOrder={zOrder}
      mirror
    />
  );
}
