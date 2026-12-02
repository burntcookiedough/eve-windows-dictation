import type { MurmurMainAPI } from '../main/preload/main.js';
import type { MurmurAPI } from '../main/preload/overlay.js';

declare global {
  interface Window {
    murmurMain: MurmurMainAPI;
    murmur: MurmurAPI;
  }
}

export {};
