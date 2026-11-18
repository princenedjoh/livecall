/**
 * The slice of `react-native-callkeep` this package uses. Depending on this
 * interface (not the library) keeps the orchestration testable without a device.
 */

export type CallKeepEventName =
  | 'answerCall'
  | 'endCall'
  | 'didActivateAudioSession'
  | 'didDeactivateAudioSession'
  | 'didDisplayIncomingCall'
  | 'didPerformSetMutedCallAction'
  | 'didReceiveStartCallAction'
  | 'didResetProvider';

export interface CallKeepEventPayloads {
  answerCall: { callUUID: string };
  endCall: { callUUID: string };
  didActivateAudioSession: undefined;
  didDeactivateAudioSession: undefined;
  didDisplayIncomingCall: { error?: string; errorCode?: string; callUUID: string };
  didPerformSetMutedCallAction: { muted: boolean; callUUID: string };
  didReceiveStartCallAction: { handle: string; callUUID?: string; name?: string };
  didResetProvider: undefined;
}

/** Native events that fired before JavaScript was ready (e.g. answered from the lock screen). */
export interface InitialEvent {
  name: string;
  data: any;
}

export interface CallKeepLike {
  displayIncomingCall(uuid: string, handle: string, name?: string, handleType?: 'generic', hasVideo?: boolean): void;
  startCall(uuid: string, handle: string, name?: string, handleType?: 'generic', hasVideo?: boolean): void;
  reportConnectingOutgoingCallWithUUID(uuid: string): void;
  reportConnectedOutgoingCallWithUUID(uuid: string): void;
  reportEndCallWithUUID(uuid: string, reason: number): void;
  endCall(uuid: string): void;
  setCurrentCallActive(uuid: string): void;
  setMutedCall(uuid: string, muted: boolean): void;
  getInitialEvents(): Promise<InitialEvent[]>;
  clearInitialEvents(): void;
  addEventListener<E extends CallKeepEventName>(
    type: E,
    handler: (payload: CallKeepEventPayloads[E]) => void,
  ): { remove(): void };
}

/** Values of CallKeep's END_CALL_REASONS (also what CXCallEndedReason maps to). */
export const END_REASON = {
  FAILED: 1,
  REMOTE_ENDED: 2,
  UNANSWERED: 3,
  ANSWERED_ELSEWHERE: 4,
  DECLINED_ELSEWHERE: 5,
  MISSED: 6,
} as const;

/** Native event names as they appear inside `getInitialEvents()`. */
export const INITIAL_EVENT_NAMES: Record<string, CallKeepEventName> = {
  RNCallKeepPerformAnswerCallAction: 'answerCall',
  RNCallKeepPerformEndCallAction: 'endCall',
  RNCallKeepDidPerformSetMutedCallAction: 'didPerformSetMutedCallAction',
  RNCallKeepDidReceiveStartCallAction: 'didReceiveStartCallAction',
  RNCallKeepDidActivateAudioSession: 'didActivateAudioSession',
  RNCallKeepDidDeactivateAudioSession: 'didDeactivateAudioSession',
  RNCallKeepProviderReset: 'didResetProvider',
};
