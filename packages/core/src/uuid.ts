const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Small deterministic 32-bit hash (cyrb128 style) so any string can be spread over 128 bits. */
function hash128(input: string): number[] {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

/**
 * CallKit and Android's ConnectionService identify calls by UUID, but call ids are
 * whatever your app chose. This maps any call id to a stable UUID: a call id that is
 * already a UUID is returned as is (lower-cased); anything else is hashed.
 *
 * The server includes this value in push payloads and the native iOS side reports the
 * incoming call with it, so both sides must use this exact function.
 */
export function callIdToUuid(callId: string): string {
  if (UUID_RE.test(callId)) return callId.toLowerCase();
  const words = hash128(callId);
  const hex = words.map((w) => w.toString(16).padStart(8, '0')).join('');
  // Stamp version 4 and the RFC 4122 variant so strict parsers accept it.
  const v = '4' + hex.slice(13, 16);
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${v}-${variant}-${hex.slice(20, 32)}`;
}
