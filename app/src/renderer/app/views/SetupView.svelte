<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { shouldShowModelProgress } from '$shared/model-progress';
  import { getReadinessMessage, selectReadinessFailure } from '$shared/readiness-messages';
  import type { Settings, SetupPracticeUpdate } from '$shared/types';
  import ModelProgressCard from '../components/ModelProgressCard.svelte';
  import PrimaryPage from '../components/PrimaryPage.svelte';
  import SettingsSection from '../components/SettingsSection.svelte';
  import { serverStatusState } from '../server-status';
  import { checkSetupMicrophone } from '../setup-microphone';

  let { settings, visitId, onClose }: { settings: Settings; visitId: number; onClose: (destination: 'home' | 'settings') => void } = $props();
  let micController = $state<AbortController | null>(null);
  let micStatus = $state<'idle' | 'opening' | 'checking' | 'heard' | 'quiet'>('idle');
  let micLevel = $state(0);
  let micError = $state('');
  let practice = $state<SetupPracticeUpdate | null>(null);
  let hotkey = $state('');
  let pending = $state(false);
  let actionError = $state('');
  let heading: HTMLHeadingElement;
  let instructions = $state<HTMLDivElement | null>(null);
  let generation = 0;
  let disposed = false;

  let server = $derived($serverStatusState);
  let model = $derived(server.state?.modelDownload);
  // A failed download of a replacement model does not stop the working engine.
  let modelReady = $derived(server.phase === 'ready' || server.phase === 'preparing'
    || (server.state?.status === 'running' && server.state.engineStatus?.status === 'ready'));
  let needsSpeechSettings = $derived(
    server.phase === 'error' || server.phase === 'unavailable' || server.phase === 'missing' || server.phase === 'partial',
  );
  let engineFailed = $derived(practice?.phase === 'retry' && practice.reason === 'engine');
  let speechStatus = $derived(server.phase === 'error'
    ? selectReadinessFailure(server.state)?.message ?? getReadinessMessage('error')
    : getReadinessMessage(modelReady ? 'ready' : server.phase, { model: model?.model }));

  function stopMicCheck(): void {
    micController?.abort();
    micController = null;
    micLevel = 0;
    if (micStatus === 'opening' || micStatus === 'checking') micStatus = 'idle';
  }

  function stopOnHide(): void {
    if (!document.hidden) return;
    generation += 1;
    stopMicCheck();
  }

  async function startMicCheck(): Promise<void> {
    const currentGeneration = generation;
    if (hotkey) {
      pending = true;
      actionError = '';
      hotkey = '';
      practice = null;
      try {
        await window.murmurMain.setupAction('pause', visitId);
        if (generation !== currentGeneration) return;
      } catch {
        if (generation === currentGeneration) actionError = 'Eve couldn’t reopen the microphone check. Try again.';
        return;
      } finally {
        if (!disposed) pending = false;
      }
      if (!document.hasFocus()) return;
    }
    const controller = new AbortController();
    micController = controller;
    micStatus = 'opening';
    micError = '';
    try {
      await checkSetupMicrophone(settings.selectedDeviceId, controller.signal, (level, elapsedMs) => {
        micLevel = level;
        if (level >= 0.06) micStatus = 'heard';
        else if (micStatus !== 'heard') micStatus = elapsedMs >= 3000 ? 'quiet' : 'checking';
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      stopMicCheck();
      micError = getReadinessMessage(error instanceof Error ? `audio_capture_${error.name}` : 'AudioCaptureError').nextStep;
    }
  }

  async function armPractice(): Promise<void> {
    const currentGeneration = generation;
    const id = visitId;
    stopMicCheck();
    pending = true;
    actionError = '';
    try {
      const displayName = await window.murmurMain.getHotkeyDisplayName(settings.hotkey);
      if (generation !== currentGeneration) return;
      await window.murmurMain.setupAction('start', id);
      if (generation !== currentGeneration) return;
      hotkey = displayName;
      // Keyboard users land on the instructions that replaced the button.
      await tick();
      if (generation === currentGeneration) instructions?.focus();
    } catch (error) {
      console.error('Setup practice could not start:', error);
      if (generation === currentGeneration) actionError = 'Eve couldn’t start the test. Try again when Eve is ready.';
    } finally {
      if (!disposed) pending = false;
    }
  }

  async function finishSetup(): Promise<void> {
    stopMicCheck();
    pending = true;
    actionError = '';
    try {
      await window.murmurMain.setupAction('complete', visitId);
      if (!disposed) onClose('home');
    } catch {
      if (!disposed) actionError = 'Eve couldn’t save setup. Choose Done to try again.';
    } finally {
      if (!disposed) pending = false;
    }
  }

  onMount(() => {
    const id = visitId;
    heading.focus();
    const unsubscribe = window.murmurMain.onSetupPracticeUpdate((updateVisitId, update) => {
      if (updateVisitId !== id) return;
      if (update.phase === 'paused') {
        generation += 1;
        hotkey = '';
        practice = null;
      } else {
        practice = update;
      }
    });
    return () => {
      disposed = true;
      generation += 1;
      stopMicCheck();
      unsubscribe();
      void window.murmurMain.setupAction('leave', id).catch(() => {});
    };
  });
</script>

<svelte:window onblur={stopMicCheck} />
<svelte:document onvisibilitychange={stopOnHide} />

<PrimaryPage page="setup" contentClass="setup-content">
  <header>
    <h1 tabindex="-1" bind:this={heading}>Set up Eve</h1>
    <p>Get your microphone ready, then try your first dictation.</p>
  </header>

  <SettingsSection title="Speech model">
    {#if !modelReady && server.phase !== 'error' && shouldShowModelProgress(model)}
      <ModelProgressCard state={model} />
    {:else}
      <p class="status">{speechStatus.title}</p>
      {#if speechStatus.nextStep}<p>{speechStatus.nextStep}</p>{/if}
    {/if}
    {#if needsSpeechSettings || engineFailed}
      <button type="button" class="try-button" disabled={pending} onclick={() => onClose('settings')}>Open speech settings</button>
    {/if}
  </SettingsSection>

  <SettingsSection title="Microphone">
    <div class="mic-row">
      <meter min="0" max="1" value={micLevel} aria-label="Microphone input level"></meter>
      {#if micController}
        <button type="button" onclick={stopMicCheck}>Stop check</button>
      {:else}
        <button type="button" onclick={startMicCheck} disabled={pending || practice?.phase === 'starting' || practice?.phase === 'listening'}>Check microphone</button>
      {/if}
    </div>
    <p role="status">
      {#if micError}{micError}
      {:else if micStatus === 'opening'}Opening your microphone…
      {:else if micStatus === 'checking'}Say a few words to see the level move.
      {:else if micStatus === 'heard'}Your microphone picked up sound.
      {:else if micStatus === 'quiet'}Eve hasn’t heard anything yet. Check that your microphone is connected and unmuted.
      {:else}Select Check microphone, then say a few words.
      {/if}
    </p>
  </SettingsSection>

  <SettingsSection title="Try it">
    {#if hotkey}
      <div tabindex="-1" class="instructions" bind:this={instructions}>
      {#if settings.holdToTalk}
        <p>Hold <kbd>{hotkey}</kbd> until Eve is listening, say “This is my first dictation,” then let go.</p>
      {:else}
        <p>Press <kbd>{hotkey}</kbd>, wait for Eve to listen, then say “This is my first dictation.” Press <kbd>{hotkey}</kbd> again to finish.</p>
      {/if}
      </div>
      <div role="status" class="practice-result">
        {#if practice?.phase === 'result'}
          <p class="status">Eve heard</p>
          <p class="sentence">{practice.text}</p>
        {:else if practice?.phase === 'starting'}
          <p>Getting ready to listen…</p>
        {:else if practice?.phase === 'listening'}
          <p>Listening…</p>
        {:else if practice?.phase === 'retry' && practice.reason === 'engine'}
          <p>Eve’s speech engine couldn’t turn that into text. Open speech settings, or try the shortcut again.</p>
        {:else if practice?.phase === 'retry'}
          <p>Eve couldn’t turn that into text. Check your microphone and try the shortcut again.</p>
        {:else}
          <p>Your test sentence will appear here.</p>
        {/if}
      </div>
    {:else}
      <p>{modelReady ? 'Select Try dictation to practice here.' : 'You can try dictation when the speech model is ready.'}</p>
      <button type="button" class="try-button" disabled={!modelReady || pending} onclick={armPractice}>Try dictation</button>
    {/if}
  </SettingsSection>

  {#if actionError}<p role="alert" class="action-error">{actionError}</p>{/if}
  <footer>
    <button type="button" class="text-button" disabled={pending} onclick={() => onClose('home')}>Set up later</button>
    <button type="button" class="primary" disabled={practice?.phase !== 'result' || pending} onclick={finishSetup}>Done</button>
  </footer>
</PrimaryPage>

<style>
  :global(.setup-content) { padding-top: 24px; padding-bottom: 28px; }
  header { margin-bottom: 24px; }
  h1 { margin: 0 0 6px; color: var(--fg); font-size: 28px; font-weight: 500; letter-spacing: -.04em; }
  p { margin: 0 0 10px; color: var(--fg2); font-size: 13px; line-height: 1.5; }
  .status, .sentence { color: var(--fg); }
  .status { font-weight: 500; }
  .sentence { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mic-row, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .mic-row { margin-bottom: 8px; }
  meter { flex: 1; min-width: 90px; height: 12px; }
  meter::-webkit-meter-bar { border: 0; background: var(--line2); }
  meter::-webkit-meter-optimum-value { background: var(--fg2); }
  kbd { color: var(--fg); font: 12px "Geist Mono", monospace; white-space: nowrap; }
  .practice-result { padding: 10px 12px 0; margin-bottom: 12px; border: 1px solid var(--line2); border-radius: 8px; }
  .action-error { margin-top: 12px; }
  footer { justify-content: space-between; margin-top: 20px; }
  button { padding: 7px 11px; border: 1px solid var(--line2); border-radius: 6px; color: var(--fg); font-size: 12px; cursor: pointer; }
  .try-button { margin-bottom: 8px; }
  button:not(:disabled):hover { border-color: var(--fg2); }
  .primary { background: var(--fg); color: var(--bg); }
  .text-button { border-color: transparent; }
  button:disabled { opacity: .5; cursor: default; }
</style>
