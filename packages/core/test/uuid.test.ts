import { describe, expect, it } from 'vitest';
import { callIdToUuid } from '../src';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('callIdToUuid', () => {
  it('passes real UUIDs through, lower-cased', () => {
    const id = '3F2504E0-4F89-41D3-9A0C-0305E82C3301';
    expect(callIdToUuid(id)).toBe(id.toLowerCase());
    expect(callIdToUuid(id.toLowerCase())).toBe(id.toLowerCase());
  });

  it('maps any other id to a well-formed v4-shaped UUID', () => {
    for (const id of ['call-0001', 'x', 'a'.repeat(128), 'héllo wörld', '', '0', 'client-id-0001']) {
      expect(callIdToUuid(id)).toMatch(V4);
    }
  });

  it('is deterministic, so server push payloads and the app agree', () => {
    expect(callIdToUuid('call-0001')).toBe(callIdToUuid('call-0001'));
    // Pinned values: changing the algorithm would break already-deployed native code.
    expect(callIdToUuid('call-0001')).toMatchInlineSnapshot(`"35c1658f-e0ef-4159-bf48-e9486a669d9e"`);
  });

  it('gives different ids different UUIDs (no collisions across many near-identical ids)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) seen.add(callIdToUuid(`call-${i}`));
    expect(seen.size).toBe(20_000);
  });
});
