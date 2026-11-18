import { startServer } from './server.js';

const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, PORT } = process.env;
if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
  console.error('Set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET (see your LiveKit project settings).');
  process.exit(1);
}

const { port } = await startServer({
  port: PORT ? Number(PORT) : 3000,
  livekit: { url: LIVEKIT_URL, apiKey: LIVEKIT_API_KEY, apiSecret: LIVEKIT_API_SECRET },
});
console.log(`livecall example server on http://localhost:${port}  (demo auth: "Authorization: Bearer <userId>")`);
