<script lang="ts">
  import { onMount } from 'svelte';
  import TitleBar from './components/TitleBar.svelte';
  import Toasts from './components/Toasts.svelte';
  import ModelProgressBanner from './components/ModelProgressBanner.svelte';
  import ReleaseUpdateNotice from './components/ReleaseUpdateNotice.svelte';
  import LaunchIntro from './components/LaunchIntro.svelte';
  import HistoryView from './views/HistoryView.svelte';
  import InsightsView from './views/InsightsView.svelte';
  import SettingsView from './views/SettingsView.svelte';
  import HomeView from './views/HomeView.svelte';
  import SetupView from './views/SetupView.svelte';
  import { disposeServerStatus, initializeServerStatus, serverStatusState } from './server-status';
  import { initializeRecordingRendererState } from './recording-renderer-state';
  import { hasVisibleNavigationBlocker } from './navigation-shortcuts';
  import { toast } from '$lib/toast.svelte';
  import type { ReleaseUpdateNotice as ReleaseNotice } from '$shared/release-update';
  import { markLaunchIntroSeen, shouldShowLaunchIntro } from './launch-intro';
  import type { Settings } from '$shared/types';

  type PrimaryView = 'home' | 'insights' | 'history' | 'settings';
  type View = PrimaryView | 'test' | 'setup';

  const loadLab = __EVE_DEV_LAB__ ? () => import('./views/TestView.svelte') : null;

  let activeView = $state<View>('home');
  let visited = $state<Record<PrimaryView, boolean>>({
    home: true,
    insights: false,
    history: false,
    settings: false,
  });
  let testVisited = $state(false);
  let appearance = $state<Settings['appearance']>('dark');
  // Raw: SetupView passes parts of this to main, and Electron cannot copy a $state proxy.
  let appSettings = $state.raw<Settings | null>(null);
  let setupVisitId = $state<number | null>(null);
  let engineRequest = $state(0);
  let openingSetup = false;
  const appLifetime = new AbortController();
  let releaseNotice = $state<ReleaseNotice | null>(null);
  let releaseNoticeRevision = 0;
  let introVisible = $state(shouldShowLaunchIntro());
  let introReplayed = $state(false);
  let introGeneration = $state(0);
  let navElement: HTMLElement | null = null;
  let indicator = $state({ left: 0, width: 0 });
  let serverSnapshot = $derived($serverStatusState);
  let progressPercent = $derived(serverSnapshot.state?.modelDownload?.progress_percent);
  let modelName = $derived(serverSnapshot.state?.modelDownload?.model ?? serverSnapshot.state?.engineStatus?.info?.model);

  const primaryTabs: Array<{ id: PrimaryView; label: string }> = [
    { id: 'home', label: 'home' },
    { id: 'insights', label: 'insights' },
    { id: 'history', label: 'history' },
    { id: 'settings', label: 'settings' },
  ];

  function updateIndicator(): void {
    if (!navElement || activeView === 'test') return;
    const button = navElement.querySelector<HTMLButtonElement>(`[data-view="${activeView}"]`);
    if (!button) return;
    indicator = { left: button.offsetLeft + 15, width: Math.max(0, button.offsetWidth - 30) };
  }

  function selectView(candidate: PrimaryView): void {
    visited[candidate] = true;
    activeView = candidate;
    requestAnimationFrame(updateIndicator);
  }

  function applyAppSettings(settings: Settings): void {
    const firstSettings = appSettings === null;
    appSettings = settings;
    appearance = settings.appearance;
    if (firstSettings && settings.firstRunCompleted === false) void openSetup();
  }

  async function openSetup(): Promise<void> {
    if (appLifetime.signal.aborted || openingSetup || setupVisitId !== null) return;
    openingSetup = true;
    try {
      const visitId = await window.murmurMain.enterSetup();
      if (appLifetime.signal.aborted) {
        await window.murmurMain.setupAction('leave', visitId);
        return;
      }
      setupVisitId = visitId;
      activeView = 'setup';
    } catch {
      if (!appLifetime.signal.aborted) toast('Eve could not open setup. Try again in Settings.', 'error');
    } finally {
      openingSetup = false;
    }
  }

  function closeSetup(destination: 'home' | 'settings'): void {
    if (destination === 'settings') engineRequest += 1;
    // SetupView's teardown also sends leave; a repeated leave is ignored.
    if (setupVisitId !== null) void window.murmurMain.setupAction('leave', setupVisitId).catch(() => {});
    setupVisitId = null;
    selectView(destination);
  }

  function completeIntro(): void {
    introVisible = false;
    introReplayed = false;
    markLaunchIntroSeen();
  }

  function replayIntro(): void {
    selectView('home');
    introReplayed = true;
    introGeneration += 1;
    introVisible = true;
  }

  function openReleasePage(url: string): void {
    void window.murmurMain.openReleasePage(url).catch(() => {});
  }

  function dismissReleaseNotice(version: string): void {
    releaseNoticeRevision += 1;
    releaseNotice = null;
    void window.murmurMain.dismissReleaseUpdate(version).catch(() => {
      toast('Eve could not dismiss the update notice', 'error');
    });
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable
      || target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]') !== null;
  }

  function hasOpenMenuOrDialog(): boolean {
    return hasVisibleNavigationBlocker(
      document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"], [role="listbox"]'),
      (element) => {
        const style = window.getComputedStyle(element);
        const bounds = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && bounds.width > 0 && bounds.height > 0;
      }
    );
  }

  function handleGlobalShortcut(event: KeyboardEvent): void {
    if (activeView === 'setup') return;
    if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isEditableTarget(event.target) || hasOpenMenuOrDialog()) return;

    const next = primaryTabs.find((tab, index) => event.key === String(index + 1))?.id;
    if (next) {
      if (introVisible) return;
      event.preventDefault();
      selectView(next);
      return;
    }

    if (loadLab && event.key === '0') {
      event.preventDefault();
      testVisited = true;
      activeView = 'test';
    }
  }

  onMount(() => {
    initializeServerStatus();
    const stopRecording = initializeRecordingRendererState();
    let settingsRevision = 0;
    const stopSettings = window.murmurMain.onSettingsChanged((settings) => {
      settingsRevision += 1;
      applyAppSettings(settings);
    });
    const stopRetentionPruned = window.murmurMain.onHistoryRetentionPruned((result) => {
      if (result.deletedCount > 0) {
        window.dispatchEvent(new CustomEvent('history-delete-committed', { detail: { ids: result.deletedIds, deleted: true } }));
      }
    });
    const stopReleaseNotice = window.murmurMain.onReleaseUpdateNotice((notice) => {
      releaseNoticeRevision += 1;
      releaseNotice = notice;
    });
    const resizeObserver = new ResizeObserver(updateIndicator);
    if (navElement) resizeObserver.observe(navElement);
    window.addEventListener('resize', updateIndicator);
    window.addEventListener('keydown', handleGlobalShortcut);
    requestAnimationFrame(updateIndicator);

    void window.murmurMain.getSettings().then((settings) => {
      if (settingsRevision === 0) applyAppSettings(settings);
    }).catch(() => {
      // Dark mode is the persisted default when settings cannot be read.
    });
    void window.murmurMain.getReleaseUpdateNotice().then((notice) => {
      if (releaseNoticeRevision === 0) releaseNotice = notice;
    }).catch(() => {
      // Release update checks fail silently.
    });

    return () => {
      appLifetime.abort();
      if (setupVisitId !== null) void window.murmurMain.setupAction('leave', setupVisitId).catch(() => {});
      stopRecording();
      stopSettings();
      stopRetentionPruned();
      stopReleaseNotice();
      disposeServerStatus();
      resizeObserver.disconnect();
      window.removeEventListener('resize', updateIndicator);
      window.removeEventListener('keydown', handleGlobalShortcut);
    };
  });
</script>

<div class="eve-shell" class:eve-shell--light={appearance === 'light'} class:app-shell--booting={introVisible}>
  <div class="eve-shell__body" aria-hidden={introVisible} inert={introVisible}>
    <TitleBar />

    <ModelProgressBanner
      visible={activeView === 'history' || activeView === 'insights'}
      onNavigate={() => selectView('settings')}
    />
    <ReleaseUpdateNotice
      notice={releaseNotice}
      visible={!introVisible && activeView !== 'setup'}
      onOpenRelease={openReleasePage}
      onDismiss={dismissReleaseNotice}
    />
    <p class="sr-only" aria-live="polite" aria-atomic="true">{serverSnapshot.announcement}</p>

    <main id="main-content" class="app-pages" tabindex="-1">
      {#if activeView === 'setup' && appSettings && setupVisitId !== null && !introVisible}
        <div class="app-page-layer app-page-layer--active">
          <SetupView settings={appSettings} visitId={setupVisitId} onClose={closeSetup} />
        </div>
      {/if}

      {#if visited.home}
        <div
          class="app-page-layer"
          class:app-page-layer--active={activeView === 'home'}
          aria-hidden={activeView !== 'home'}
          inert={activeView !== 'home'}
        >
          <HomeView onNavigate={selectView} />
        </div>
      {/if}

      {#if visited.insights}
        <div
          class="app-page-layer"
          class:app-page-layer--active={activeView === 'insights'}
          aria-hidden={activeView !== 'insights'}
          inert={activeView !== 'insights'}
        >
          <InsightsView />
        </div>
      {/if}

      {#if visited.history}
        <div
          class="app-page-layer"
          class:app-page-layer--active={activeView === 'history'}
          aria-hidden={activeView !== 'history'}
          inert={activeView !== 'history'}
        >
          <HistoryView />
        </div>
      {/if}

      {#if visited.settings}
        <div
          class="app-page-layer"
          class:app-page-layer--active={activeView === 'settings'}
          aria-hidden={activeView !== 'settings'}
          inert={activeView !== 'settings'}
        >
          <SettingsView onReplayIntro={replayIntro} onRunSetup={appSettings ? openSetup : undefined} {engineRequest} />
        </div>
      {/if}

      {#if loadLab && testVisited}
        <div
          class="app-page-layer"
          class:app-page-layer--active={activeView === 'test'}
          aria-hidden={activeView !== 'test'}
          inert={activeView !== 'test'}
        >
          {#await loadLab() then { default: TestView }}
            <TestView />
          {/await}
        </div>
      {/if}
    </main>

    <nav class="app-nav" aria-label="Main navigation" bind:this={navElement} style:display={activeView === 'setup' ? 'none' : undefined}>
      {#each primaryTabs as tab (tab.id)}
        <button
          class="app-nav__item"
          type="button"
          data-view={tab.id}
          onclick={() => selectView(tab.id)}
          aria-current={activeView === tab.id ? 'page' : undefined}
        >
          {tab.label}
        </button>
      {/each}
      <span class="app-nav__indicator" aria-hidden="true" style={`left:${indicator.left}px;width:${indicator.width}px`}></span>
    </nav>

    <Toasts />
  </div>

  {#if introVisible}
    {#key introGeneration}
      <LaunchIntro
        phase={serverSnapshot.phase}
        modelName={modelName}
        progressPercent={progressPercent}
        replay={introReplayed}
        onComplete={completeIntro}
      />
    {/key}
  {/if}
</div>
