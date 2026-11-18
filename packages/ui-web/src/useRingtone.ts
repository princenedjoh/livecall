import { useEffect } from 'react';

/**
 * Loops `src` while `playing`. Browsers block audio until the user has interacted with the page,
 * so a refused `play()` is expected on a cold page and is ignored: the visual ring still shows.
 */
export function useRingtone(src: string | undefined, playing: boolean): void {
  useEffect(() => {
    if (!src || !playing || typeof Audio === 'undefined') return;
    const audio = new Audio(src);
    audio.loop = true;
    const started = audio.play();
    started?.catch(() => undefined);
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load?.();
    };
  }, [src, playing]);
}
