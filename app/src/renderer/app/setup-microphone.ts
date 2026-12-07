/** Samples only the selected input's live level. No audio leaves this renderer. */
export async function checkSetupMicrophone(
  deviceId: string,
  signal: AbortSignal,
  onSample: (level: number, elapsedMs: number) => void,
): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: deviceId === 'default' ? true : { deviceId: { exact: deviceId } },
  });

  let context: AudioContext | undefined;
  let frame = 0;
  const stop = () => {
    signal.removeEventListener('abort', stop);
    cancelAnimationFrame(frame);
    for (const track of stream.getTracks()) track.stop();
    void context?.close().catch(() => {});
  };
  if (signal.aborted) {
    stop();
    return;
  }
  signal.addEventListener('abort', stop, { once: true });

  try {
    context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
    await context.resume();
    if (signal.aborted) return;
    const samples = new Float32Array(analyser.fftSize);
    const startedAt = performance.now();
    const sample = (now: number) => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
      onSample(Math.min(1, rms * 4), now - startedAt);
      if (!signal.aborted) frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
  } catch (error) {
    if (!signal.aborted) {
      stop();
      throw error;
    }
  }
}
