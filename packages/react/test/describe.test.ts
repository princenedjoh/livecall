import { initialCallState, type CallEndReason, type CallErrorCode, type CallState } from '@princenedjoh/livecall-core';
import { describe, expect, it } from 'vitest';
import { defaultLabels, describeCall, isCallLive } from '../src/describe';

const call = (over: Partial<CallState>): CallState => ({
  ...initialCallState,
  callId: 'c1',
  direction: 'outgoing',
  media: 'audio',
  peer: { id: 'u1', name: 'Ada' },
  ...over,
});

describe('describeCall', () => {
  it('is empty when idle', () => {
    expect(describeCall(initialCallState)).toEqual({ title: '', status: '', tone: 'neutral' });
  });

  it('describes each live stage with the peer name', () => {
    expect(describeCall(call({ status: 'outgoing' }))).toEqual({ title: 'Ada', status: 'Calling…', tone: 'progress' });
    expect(describeCall(call({ status: 'incoming', direction: 'incoming' })).status).toBe('Incoming voice call');
    expect(describeCall(call({ status: 'incoming', direction: 'incoming', media: 'video' })).status).toBe('Incoming video call');
    expect(describeCall(call({ status: 'connecting' })).tone).toBe('progress');
    expect(describeCall(call({ status: 'active' })).tone).toBe('success');
    expect(describeCall(call({ status: 'reconnecting' }))).toMatchObject({ status: 'Reconnecting…', tone: 'warning' });
  });

  it('falls back to the id, then to a placeholder, when there is no name', () => {
    expect(describeCall(call({ status: 'active', peer: { id: 'u9' } })).title).toBe('u9');
    expect(describeCall(call({ status: 'active', peer: null })).title).toBe('Unknown');
  });

  it('has text for every end reason', () => {
    const reasons: CallEndReason[] = [
      'local-hangup', 'remote-hangup', 'declined', 'cancelled', 'missed',
      'timeout', 'busy', 'answered-elsewhere', 'connection-failed',
    ];
    for (const endReason of reasons) {
      const d = describeCall(call({ status: 'ended', endReason }));
      expect(d.status, endReason).not.toBe('');
    }
  });

  it('tells apart who declined', () => {
    expect(describeCall(call({ status: 'ended', endReason: 'declined', direction: 'outgoing' })).status).toBe('Declined');
    expect(describeCall(call({ status: 'ended', endReason: 'declined', direction: 'incoming' })).status).toBe('Call declined');
  });

  it('explains how to fix a permission problem', () => {
    const d = describeCall(call({ status: 'ended', endReason: 'connection-failed', errorCode: 'permission-denied' }));
    expect(d).toMatchObject({ status: 'Microphone access denied', tone: 'error' });
    expect(d.detail).toMatch(/settings/i);
  });

  it('has text for every error code, with a safe default', () => {
    const codes: Array<CallErrorCode | null> = [
      'busy', 'invalid-state', 'disposed', 'signaling-failed', 'transport-failed',
      'permission-denied', 'device-not-found', 'token-failed', null,
    ];
    for (const errorCode of codes) {
      const d = describeCall(call({ status: 'ended', endReason: 'connection-failed', errorCode }));
      expect(d.tone).toBe('error');
      expect(d.status).not.toBe('');
    }
    expect(describeCall(call({ status: 'ended', endReason: 'connection-failed', errorCode: null })).status).toBe('Connection lost');
  });

  it('labels can be overridden (translation)', () => {
    const d = describeCall(call({ status: 'outgoing' }), { outgoing: 'Appel en cours…' });
    expect(d.status).toBe('Appel en cours…');
    expect(describeCall(call({ status: 'connecting' }), { outgoing: 'x' }).status).toBe(defaultLabels.connecting);
  });

  it('isCallLive is true only between ringing and the end', () => {
    expect(isCallLive(initialCallState)).toBe(false);
    for (const status of ['outgoing', 'incoming', 'connecting', 'active', 'reconnecting'] as const) {
      expect(isCallLive(call({ status }))).toBe(true);
    }
    expect(isCallLive(call({ status: 'ended' }))).toBe(false);
  });
});
