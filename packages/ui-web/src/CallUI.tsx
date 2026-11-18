import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CallAudio,
  LocalVideo,
  RemoteVideo,
  describeCall,
  formatDuration,
  useCall,
  useCallControls,
  useCallMedia,
  useCallTimer,
  type CallLabels,
  type CallParty,
} from '@princenedjoh/livecall-react';
import { FlipIcon, HangupIcon, MicIcon, MicOffIcon, PhoneIcon, VideoIcon, VideoOffIcon } from './icons';
import { CALL_CSS } from './styles';
import { useRingtone } from './useRingtone';

export interface UILabels {
  accept: string;
  decline: string;
  cancel: string;
  hangup: string;
  mute: string;
  cameraOff: string;
  flipCamera: string;
  dismiss: string;
  enableAudio: string;
  poorConnection: string;
}

export const defaultUILabels: UILabels = {
  accept: 'Accept',
  decline: 'Decline',
  cancel: 'Cancel',
  hangup: 'End call',
  mute: 'Mute microphone',
  cameraOff: 'Turn off camera',
  flipCamera: 'Switch camera',
  dismiss: 'Close',
  enableAudio: 'Tap to enable audio',
  poorConnection: 'Poor connection',
};

export interface CallUIProps {
  /** Status wording (translate or reword). */
  labels?: Partial<CallLabels>;
  /** Button and banner wording. */
  uiLabels?: Partial<UILabels>;
  className?: string;
  /** Render inside its parent instead of covering the whole page. */
  inline?: boolean;
  /** Set false to supply your own stylesheet instead of the built-in one. */
  injectStyles?: boolean;
  /** Played in a loop while a call is ringing in. */
  ringtoneSrc?: string;
  /** Played in a loop while your outgoing call is ringing. */
  ringbackSrc?: string;
  renderAvatar?(peer: CallParty | null): ReactNode;
  /** Show the "call ended" screen (with the reason). Default true. */
  showEnded?: boolean;
}

function DefaultAvatar({ peer }: { peer: CallParty | null }) {
  if (peer?.avatarUrl) return <img src={peer.avatarUrl} alt="" />;
  const initial = (peer?.name ?? peer?.id ?? '?').trim().charAt(0).toUpperCase() || '?';
  return <span aria-hidden>{initial}</span>;
}

interface ButtonProps {
  label: string;
  onClick(): void;
  icon: ReactNode;
  variant?: 'accept' | 'danger';
  pressed?: boolean;
  /** Show the label under the button, not only to screen readers. */
  showLabel?: boolean;
}

function ControlButton({ label, onClick, icon, variant, pressed, showLabel }: ButtonProps) {
  const button = (
    <button
      type="button"
      className="lc-btn"
      data-variant={variant}
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {icon}
    </button>
  );
  return showLabel ? (
    <span className="lc-label">
      {button}
      <span aria-hidden>{label}</span>
    </span>
  ) : (
    button
  );
}

export function CallUI(props: CallUIProps) {
  const { labels, className, inline, ringtoneSrc, ringbackSrc, renderAvatar, showEnded = true } = props;
  const ui = { ...defaultUILabels, ...props.uiLabels };
  const call = useCall();
  const { state } = call;
  const media = useCallMedia();
  const controls = useCallControls();
  const seconds = useCallTimer();
  const [actionError, setActionError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const { status } = state;
  useRingtone(ringtoneSrc, status === 'incoming');
  useRingtone(ringbackSrc, status === 'outgoing');

  useEffect(() => {
    setActionError(null);
  }, [state.callId, status]);

  // Move screen-reader focus to the ringing dialog without making Enter accept the call by accident.
  useEffect(() => {
    if (status === 'incoming') rootRef.current?.focus();
  }, [status, state.callId]);

  if (status === 'idle' || (status === 'ended' && !showEnded)) return null;

  const desc = describeCall(state, labels);
  const inCall = status === 'active' || status === 'reconnecting';
  const showRemoteVideo = inCall && media.remote.cameraEnabled && !!media.remote.videoTrack;

  const run = (fn: () => Promise<unknown>) => () => {
    setActionError(null);
    fn().catch((e: unknown) => setActionError(e instanceof Error ? e.message : String(e)));
  };

  const video = state.media === 'video';
  const poor = inCall && (media.quality === 'poor' || media.quality === 'lost');

  return (
    <div
      ref={rootRef}
      className={['lc-root', className].filter(Boolean).join(' ')}
      data-status={status}
      data-tone={desc.tone}
      data-inline={inline ? 'true' : undefined}
      role={status === 'incoming' ? 'alertdialog' : 'dialog'}
      aria-label={desc.title ? `${desc.title}. ${desc.status}` : desc.status}
      aria-modal={inline ? undefined : true}
      tabIndex={-1}
    >
      {props.injectStyles !== false && <style data-livecall dangerouslySetInnerHTML={{ __html: CALL_CSS }} />}
      <CallAudio />

      {showRemoteVideo && (
        <div className="lc-stage">
          <RemoteVideo className="lc-remote" />
          <LocalVideo className="lc-local" />
        </div>
      )}

      {inCall && (status === 'reconnecting' || poor || !controls.canPlayAudio) && (
        <div className="lc-banner" data-tone="warning">
          {status === 'reconnecting' ? (
            <span>{desc.status}</span>
          ) : poor ? (
            <span className="lc-pill">{ui.poorConnection}</span>
          ) : null}
          {!controls.canPlayAudio && (
            <button type="button" onClick={run(controls.startAudio)}>
              {ui.enableAudio}
            </button>
          )}
        </div>
      )}

      <div className="lc-center" data-over-video={showRemoteVideo ? 'true' : undefined}>
        {!showRemoteVideo && (
          <div className="lc-avatar">{renderAvatar ? renderAvatar(state.peer) : <DefaultAvatar peer={state.peer} />}</div>
        )}
        <h2 className="lc-title">{desc.title}</h2>
        <p className="lc-status" role="status" aria-live="polite">
          {status === 'active' && seconds > 0 ? <span className="lc-timer">{formatDuration(seconds)}</span> : desc.status}
        </p>
        {desc.detail && <p className="lc-detail">{desc.detail}</p>}
        {actionError && (
          <p className="lc-alert" role="alert">
            {actionError}
          </p>
        )}
      </div>

      {status === 'incoming' && (
        <div className="lc-actions-inline">
          <ControlButton showLabel variant="danger" label={ui.decline} icon={<HangupIcon />} onClick={run(call.decline)} />
          <ControlButton
            showLabel
            variant="accept"
            label={ui.accept}
            icon={video ? <VideoIcon /> : <PhoneIcon />}
            onClick={run(call.accept)}
          />
        </div>
      )}

      {(status === 'outgoing' || status === 'connecting') && (
        <div className="lc-actions-inline">
          <ControlButton
            showLabel
            variant="danger"
            label={status === 'outgoing' ? ui.cancel : ui.hangup}
            icon={<HangupIcon />}
            onClick={run(call.hangup)}
          />
        </div>
      )}

      {inCall && (
        <div className="lc-actions">
          <ControlButton
            label={ui.mute}
            pressed={!controls.micEnabled}
            icon={controls.micEnabled ? <MicIcon /> : <MicOffIcon />}
            onClick={run(controls.toggleMic)}
          />
          <ControlButton
            label={ui.cameraOff}
            pressed={!controls.cameraEnabled}
            icon={controls.cameraEnabled ? <VideoIcon /> : <VideoOffIcon />}
            onClick={run(controls.toggleCamera)}
          />
          {controls.cameraEnabled && (
            <ControlButton label={ui.flipCamera} icon={<FlipIcon />} onClick={run(controls.switchCamera)} />
          )}
          <ControlButton variant="danger" label={ui.hangup} icon={<HangupIcon />} onClick={run(call.hangup)} />
        </div>
      )}

      {status === 'ended' && (
        <div className="lc-actions-inline">
          <ControlButton showLabel label={ui.dismiss} icon={<span aria-hidden>✕</span>} onClick={() => call.reset()} />
        </div>
      )}
    </div>
  );
}
