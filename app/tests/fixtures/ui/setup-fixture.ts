import { DEFAULT_SETTINGS, type ServerStatePayload, type SetupPracticeUpdate } from '$shared/types';
import { LAUNCH_INTRO_SEEN_KEY } from '../../../src/renderer/app/launch-intro';

let server: ServerStatePayload = {
  status: 'running',
  managed: true,
  engineStatus: { current: 'whisper', status: 'loading' },
  modelDownload: { model: 'small', size_gb: 0.5, status: 'downloading', phase: 'downloading', progress_percent: 48 },
};
let pushServer: (state: ServerStatePayload) => void = () => {};
let pushPractice: (id: number, update: SetupPracticeUpdate) => void = () => {};
let micStopped = false;
let usedSelectedMic = false;
let amplitude = 0;

const api: Partial<Window['murmurMain']> = {
  getSettings: async () => ({
    ...DEFAULT_SETTINGS,
    firstRunCompleted: sessionStorage.getItem('setup-completed') === 'yes',
    selectedDeviceId: 'fixture-mic',
    holdToTalk: false,
    hotkey: { ...DEFAULT_SETTINGS.hotkey, altKey: true },
  }),
  getAppVersion: async () => 'fixture',
  enterSetup: async () => 1,
  // The fixture has no context bridge, so copy the argument as the bridge would. A Proxy throws.
  getHotkeyDisplayName: async (hotkey) => structuredClone(hotkey).altKey ? 'Ctrl+Alt+Win' : 'Ctrl+Win',
  getServerStatus: async () => server,
  getServerSettings: async () => { throw new Error('No fixture server settings'); },
  getHistoryEntries: async () => ({ entries: [], hasMore: false }),
  getReleaseUpdateNotice: async () => null,
  onServerStateChange: (callback) => { pushServer = callback; return () => {}; },
  onSetupPracticeUpdate: (callback) => { pushPractice = callback; return () => { pushPractice = () => {}; }; },
  setupAction: async (action) => {
    if (action === 'complete') sessionStorage.setItem('setup-completed', 'yes');
  },
};

window.murmurMain = new Proxy(api, {
  get(target, key) {
    if (key in target) return target[key as keyof typeof target];
    return String(key).startsWith('on') ? () => () => {} : async () => null;
  },
}) as Window['murmurMain'];

Object.defineProperty(navigator, 'mediaDevices', {
  value: {
    enumerateDevices: async () => [],
    getUserMedia: async ({ audio }: MediaStreamConstraints) => {
      if (typeof audio === 'object') usedSelectedMic = (audio.deviceId as ConstrainDOMStringParameters)?.exact === 'fixture-mic';
      micStopped = false;
      return { getTracks: () => [{ stop: () => { micStopped = true; } }] };
    },
  },
});
Object.defineProperty(window, 'AudioContext', {
  value: class {
    createAnalyser() {
      return { fftSize: 16, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(amplitude) };
    }
    createMediaStreamSource() { return { connect: () => {} }; }
    async resume() {}
    async close() {}
  },
});

Object.assign(window, {
  setupFixture: {
    modelReady: () => {
      server = { status: 'running', managed: true, engineStatus: { current: 'whisper', status: 'ready' } };
      pushServer(server);
    },
    modelFailed: () => {
      server = { status: 'error', managed: true };
      pushServer(server);
    },
    speak: () => { amplitude = 0.1; },
    practiceResult: () => pushPractice(1, { phase: 'result', text: 'This is my first dictation.' }),
    micReleased: () => micStopped && usedSelectedMic,
  },
});
localStorage.setItem(LAUNCH_INTRO_SEEN_KEY, '1');
await import('../../../src/renderer/app/main');
