import { useAudioOutput } from '@princenedjoh/livecall-react';

export interface UseSpeakerphone {
  speakerOn: boolean;
  /** False when the platform cannot switch between speaker and earpiece. */
  supported: boolean;
  setSpeakerOn(on: boolean): Promise<void>;
  toggle(): Promise<void>;
}

/** Loudspeaker on/off, the control every call screen has. */
export function useSpeakerphone(): UseSpeakerphone {
  const { routes, currentId, select } = useAudioOutput();
  const speaker = routes.find((r) => r.kind === 'speaker');
  const earpiece = routes.find((r) => r.kind === 'earpiece');
  const speakerOn = !!speaker && currentId === speaker.id;

  const setSpeakerOn = async (on: boolean) => {
    const target = on ? speaker : earpiece;
    if (target) await select(target.id);
  };

  return {
    speakerOn,
    supported: !!speaker && !!earpiece,
    setSpeakerOn,
    toggle: () => setSpeakerOn(!speakerOn),
  };
}
