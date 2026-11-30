<script lang="ts">
  import type { ReleaseUpdateNotice } from '$shared/release-update';

  interface Props {
    notice: ReleaseUpdateNotice | null;
    visible?: boolean;
    onOpenRelease: (url: string) => void;
    onDismiss: (version: string) => void;
  }

  let { notice, visible = true, onOpenRelease, onDismiss }: Props = $props();

  function handleOpen(event: MouseEvent): void {
    if (!notice) return;
    event.preventDefault();
    onOpenRelease(notice.releaseUrl);
  }
</script>

{#if visible && notice}
  <section
    class="app-status-banner app-release-banner"
    data-status-region="release-update"
    data-release-update-notice
    aria-label={`Eve v${notice.version} update available`}
  >
    <span class="app-status-banner__dot" aria-hidden="true"></span>
    <span>Eve v{notice.version} is available</span>
    <span class="app-status-banner__spacer"></span>
    <a
      href={notice.releaseUrl}
      target="_blank"
      rel="noreferrer"
      onclick={handleOpen}
      data-release-update-link
    >
      view release
    </a>
    <button
      type="button"
      onclick={() => onDismiss(notice.version)}
      aria-label={`Dismiss Eve v${notice.version} update notice`}
      data-release-update-dismiss
    >
      dismiss
    </button>
  </section>
{/if}
