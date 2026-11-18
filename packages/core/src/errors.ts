export type CallErrorCode =
  | 'busy'
  | 'invalid-state'
  | 'disposed'
  | 'signaling-failed'
  | 'transport-failed'
  | 'permission-denied'
  | 'device-not-found'
  | 'token-failed';

export class CallError extends Error {
  readonly code: CallErrorCode;
  override readonly cause?: unknown;

  constructor(code: CallErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'CallError';
    this.code = code;
    this.cause = cause;
  }
}

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
