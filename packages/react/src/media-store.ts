import { initialMediaState, type LiveKitTransport, type MediaState } from '@princenedjoh/livecall-livekit';

/**
 * Holds the transport of the current call and re-exposes its media state as a
 * stable external store, so hooks never have to know when a call's transport changes.
 */
export class MediaStore {
  private transport: LiveKitTransport | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();

  setTransport(next: LiveKitTransport | null): void {
    if (next === this.transport) return;
    this.unsubscribe?.();
    this.transport = next;
    this.unsubscribe = next ? next.subscribeMedia(() => this.notify()) : null;
    this.notify();
  }

  getTransport = (): LiveKitTransport | null => this.transport;

  getSnapshot = (): MediaState => this.transport?.getMediaState() ?? initialMediaState;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }
}
