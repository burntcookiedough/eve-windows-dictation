<script lang="ts">
  import type { CactusMotionState } from '../recording-renderer-state';

  interface Props {
    class?: string;
    state?: CactusMotionState;
    level?: number;
    draw?: boolean;
    homeTarget?: boolean;
    /** Adds the closed happy eyes and spark strokes; small marks stay a plain silhouette. */
    mascot?: boolean;
  }

  let {
    class: className = '',
    state = 'idle',
    level = 0,
    draw = false,
    homeTarget = false,
    mascot = false,
  }: Props = $props();

  let normalizedLevel = $derived(Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0);
</script>

<svg
  class="cactus {className} cactus--{state} {draw ? 'cactus--draw' : ''} {mascot ? 'cactus--mascot' : ''}"
  style="--lvl:{normalizedLevel}"
  viewBox={mascot ? '22 -8 200 250' : '22 16 200 226'}
  data-home-cactus={homeTarget ? 'true' : undefined}
  aria-hidden="true"
  focusable="false"
>
  <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
    <path class="c-armL" pathLength="1" d="M100 172 H84 Q46 172 46 138 V102" stroke-width="40" />
    <path class="c-armR" pathLength="1" d="M140 182 H164 Q200 182 200 152 V124" stroke-width="36" />
  </g>
  <path
    class="c-trunk"
    fill="currentColor"
    d="M72 72 A50 50 0 0 1 172 72 C172 140 160 190 157 228 Q156 238 146 238 H98 Q88 238 87 228 C84 190 72 140 72 72 Z"
  />
  {#if mascot}
    <g class="c-face" fill="none" stroke-width="6" stroke-linecap="round">
      <path d="M100 91 Q110 80 120 91" />
      <path d="M136 87 Q146 76 156 87" />
    </g>
    <g class="c-sparks" fill="none" stroke="currentColor" stroke-width="5.5" stroke-linecap="round">
      <path d="M171 13 L179 1" />
      <path d="M182 25 L196 15" />
      <path d="M188 37 L204 34" />
    </g>
  {/if}
</svg>
