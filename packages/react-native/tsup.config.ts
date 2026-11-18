import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: [
    'react',
    'react-native',
    'livekit-client',
    '@livekit/react-native',
    '@livekit/react-native-webrtc',
    '@princenedjoh/livecall-core',
    '@princenedjoh/livecall-livekit',
    '@princenedjoh/livecall-react',
  ],
});
