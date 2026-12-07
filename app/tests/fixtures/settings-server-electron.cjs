const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const baseUrl = process.argv[2];
const screenshotDir = path.resolve(process.env.EVE_PHASE3_SCREENSHOT_DIR || path.join(os.tmpdir(), 'eve-phase3-settings-server-screenshots'));
if (!baseUrl) throw new Error('fixture URL is required');

const tempRoot = path.resolve(os.tmpdir());
const userData = path.resolve(tempRoot, `eve-settings-server-${process.pid}`);
const cases = [
  ['managed-ready', false, 'managed-ready.png'],
  ['managed-error', false, 'managed-error.png'],
  ['managed-ready', true, 'logs-expanded.png'],
  ['managed-long', false, 'long-strings.png'],
  ['managed-short', true, null],
  ['managed-empty', true, null],
  ['managed-log-error', true, null],
  ['managed-log-loading', true, null],
];

app.setPath('userData', userData);
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rendererLog = [];

function recordRenderer(line) {
  rendererLog.push(line);
  if (rendererLog.length > 50) rendererLog.shift();
  process.stderr.write(`${line}\n`);
}

async function queryFixtureMount(window) {
  return window.webContents.executeJavaScript(`({
    url: location.href,
    readyState: document.readyState,
    mounted: !!document.querySelector('[data-server-fixture-scroll-owner]'),
    bodyLength: document.body?.innerHTML.length ?? 0,
  })`);
}

function unmountedFixtureError(context, page) {
  return new Error(
    `Settings Server fixture is not mounted (${context}): ${JSON.stringify(page)}\n` +
    `Renderer console and load failures:\n${rendererLog.join('\n') || '(none)'}`
  );
}

async function assertFixtureMounted(window, context) {
  const page = await queryFixtureMount(window);
  if (page.mounted) return;
  throw unmountedFixtureError(context, page);
}

async function waitForFixtureMounted(window, context, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastPage = null;

  while (Date.now() < deadline) {
    try {
      lastPage = await queryFixtureMount(window);
      if (lastPage.mounted && lastPage.readyState === 'complete') return;
    } catch {
      // Renderer may still be finishing initial module evaluation.
    }
    await wait(Math.min(25, Math.max(0, deadline - Date.now())));
  }

  throw unmountedFixtureError(context, lastPage);
}

async function waitForLogsSettled(window, state, logsExpanded, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const settled = await window.webContents.executeJavaScript(`(() => {
      if (${JSON.stringify(!logsExpanded)}) {
        // Collapsed: no loading row is rendered, so wait on the count badge leaving 'Loading'.
        const count = document.querySelector('[data-server-logs-count]')?.textContent?.trim();
        if (${JSON.stringify(state)} === 'managed-log-loading') return count === 'Loading';
        return !!count && count !== 'Loading';
      }
      const toggle = document.querySelector('[data-server-logs-toggle]');
      if (toggle?.getAttribute('aria-expanded') !== 'true') return false;
      if (${JSON.stringify(state)} === 'managed-log-loading') {
        return !!document.querySelector('[data-server-logs-loading]');
      }
      return !document.querySelector('[data-server-logs-loading]');
    })()`);
    if (settled) return;
    await wait(Math.min(20, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`Settings Server logs did not settle for state ${state} within ${timeoutMs}ms.`);
}

async function waitForViewport(window, expectedWidth, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let actualWidth = null;

  while (Date.now() < deadline) {
    const queryTimeoutMs = Math.min(500, deadline - Date.now());
    let queryTimer;
    try {
      actualWidth = await Promise.race([
        window.webContents.executeJavaScript('window.innerWidth'),
        new Promise((_, reject) => {
          queryTimer = setTimeout(
            () => reject(new Error('Renderer viewport query timed out')),
            queryTimeoutMs
          );
        }),
      ]);
    } catch {
      // The renderer may still be applying the resize.
    } finally {
      clearTimeout(queryTimer);
    }

    if (actualWidth === expectedWidth) return;
    await wait(Math.min(20, Math.max(0, deadline - Date.now())));
  }

  throw new Error(
    `Renderer viewport did not reach ${expectedWidth}px within ${timeoutMs}ms (last observed ${actualWidth}px).`
  );
}

function fixtureUrl(state) {
  return `${baseUrl}?${new URLSearchParams({ state })}`;
}

async function loadFixture(window, state, logsExpanded) {
  await window.webContents.setZoomFactor(1);
  await window.loadURL(fixtureUrl(state));
  await waitForFixtureMounted(window, `load ${state}`);
  if (logsExpanded) {
    await window.webContents.executeJavaScript(`document.querySelector('[data-server-logs-toggle]')?.click()`);
  }
  await waitForLogsSettled(window, state, logsExpanded);
}

async function measure(window, state, logsExpanded, zoom) {
  await window.webContents.setZoomFactor(zoom);
  await wait(80);
  window.focus();
  window.webContents.focus();
  await assertFixtureMounted(window, `measure ${state} logsExpanded=${logsExpanded} zoom=${zoom}`);
  const serialized = JSON.stringify({ state, logsExpanded, zoom });
  return window.webContents.executeJavaScript(`(() => {
    const meta = ${serialized};
    const owner = document.querySelector('[data-server-fixture-scroll-owner]');
    const main = document.querySelector('[data-server-fixture-main]');
    const serverView = document.querySelector('[data-server-view]');
    const sections = [...document.querySelectorAll('section[aria-labelledby]')];
    const headingIds = sections.map((section) => section.getAttribute('aria-labelledby'));
    const headings = headingIds.map((headingId) => headingId ? document.getElementById(headingId) : null);
    const logsToggle = document.querySelector('[data-server-logs-toggle]');
    const logPanelId = logsToggle?.getAttribute('aria-controls');
    const logPanel = logPanelId ? document.getElementById(logPanelId) : null;
    const logOutput = document.querySelector('[data-server-log-output]');
    const logState = document.querySelector('[data-server-logs-state]');
    const logCopy = document.querySelector('[data-server-logs-copy]');
    const retryLogs = document.querySelector('[data-server-logs-error] button');
    const controls = [...document.querySelectorAll('[data-server-mode-surface] button, [data-server-mode-surface] input, [data-server-health-surface] button, [data-server-diagnostics-surface] button, [data-server-logs-surface] button')].filter((control) => control.offsetParent !== null);
    const focusTarget = meta.logsExpanded ? (logOutput ?? logsToggle ?? controls[0]) : (logsToggle ?? controls[0]);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    focusTarget?.focus({ preventScroll: true, focusVisible: true });
    const focusStyle = focusTarget ? getComputedStyle(focusTarget) : null;
    const focusContainer = focusTarget?.closest('[data-server-logs-surface]');
    const focusContainerStyle = focusContainer ? getComputedStyle(focusContainer) : null;
    const rect = (element) => element ? (() => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }; })() : null;
    const ownerRect = rect(owner);
    const ownerBox = owner?.getBoundingClientRect();
    const controlBounds = controls.map((control) => {
      const box = control.getBoundingClientRect();
      return { tag: control.tagName, text: control.textContent?.trim().slice(0, 30), left: box.left, right: box.right };
    });
    const controlsContained = ownerBox ? controlBounds.every((box) => box.left >= ownerBox.left - 1 && box.right <= ownerBox.right + 1) : false;
    const scrollersOutsideLogs = [...document.querySelectorAll('*')].filter((element) => {
      return getComputedStyle(element).overflowY === 'auto' && !element.matches('[data-server-log-output]');
    });
    return {
      ...meta,
      viewport: { width: innerWidth, height: innerHeight },
      owner: owner ? { overflowY: getComputedStyle(owner).overflowY, clientHeight: owner.clientHeight, scrollHeight: owner.scrollHeight, scrollWidth: owner.scrollWidth, clientWidth: owner.clientWidth, rect: ownerRect } : null,
      main: rect(main),
      serverView: rect(serverView),
      document: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
      controlsContained,
      controlBounds,
      controlCount: controls.length,
      focus: focusStyle ? { focused: document.activeElement === focusTarget, focusVisible: focusTarget.matches(':focus-visible'), outlineWidth: focusStyle.outlineWidth, boxShadow: focusStyle.boxShadow, containerBoxShadow: focusContainerStyle?.boxShadow ?? 'none' } : null,
      headingAssociation: sections.length > 0 && headings.every((heading, index) => !!heading && heading.id === headingIds[index]),
      headingIdsUnique: headingIds.every(Boolean) && new Set(headingIds).size === headingIds.length,
      headingLevels: [...document.querySelectorAll('h1, h2, h3')].map((heading) => Number(heading.tagName.slice(1))),
      serverSubsectionCount: serverView?.querySelectorAll('[data-server-section]').length ?? 0,
      status: document.querySelector('[data-server-status]')?.textContent?.trim() ?? '',
      healthStatusBounds: rect(document.querySelector('[data-server-status]')),
      healthActionsBounds: rect(document.querySelector('[data-server-health-actions]')),
      diagnosticsBounds: rect(document.querySelector('[data-server-diagnostics-surface]')),
      diagnosticsCopyBounds: rect(document.querySelector('[data-server-diagnostics-copy]')),
      healthActionStyles: [...document.querySelectorAll('[data-server-health-actions] button')].map((button) => ({ color: getComputedStyle(button).color, background: getComputedStyle(button).backgroundColor, width: button.getBoundingClientRect().width })),
      healthButtonsDisabled: [...document.querySelectorAll('[data-server-health-surface] button')].map((button) => button.disabled),
      autoStartDisabled: document.querySelector('[data-server-management-surface] [role="switch"]')?.disabled ?? false,
      logsAssociation: !!logsToggle && !!logPanel && logsToggle.getAttribute('aria-controls') === logPanel.id,
      logsExpanded: logPanel ? !logPanel.hidden : false,
      logsScroller: logOutput ? { overflowY: getComputedStyle(logOutput).overflowY, overscrollBehaviorY: getComputedStyle(logOutput).overscrollBehaviorY, clientHeight: logOutput.clientHeight, scrollHeight: logOutput.scrollHeight, tabIndex: logOutput.tabIndex, role: logOutput.getAttribute('role'), ariaLabel: logOutput.getAttribute('aria-label') } : null,
      logState: logState?.getAttribute('data-server-logs-state') ?? (logOutput && logPanel && !logPanel.hidden ? 'ready' : null),
      logStateRole: logState?.getAttribute('role') ?? null,
      logStateLive: logState?.getAttribute('aria-live') ?? null,
      logBodySize: logOutput?.getAttribute('data-log-size') ?? null,
      logEmpty: !!document.querySelector('[data-server-logs-empty]'),
      logError: !!document.querySelector('[data-server-logs-error]'),
      logRetryVisible: !!retryLogs && retryLogs.offsetParent !== null,
      logCopyDisabled: logCopy?.disabled ?? null,
      privacyWarning: !!document.querySelector('[data-server-logs-privacy]'),
      scrollersOutsideLogs: scrollersOutsideLogs.length,
    };
  })()`);
}

async function capture(window, state, logsExpanded, filename) {
  await window.webContents.setZoomFactor(1);
  await window.setContentSize(960, 900);
  await wait(120);
  if (logsExpanded) {
    await window.webContents.executeJavaScript(`document.querySelector('[data-server-logs-surface]')?.scrollIntoView({ block: 'start' })`);
    await wait(120);
  }
  fs.mkdirSync(screenshotDir, { recursive: true });
  const image = await window.webContents.capturePage(undefined, { stayHidden: true });
  const target = path.resolve(screenshotDir, filename);
  fs.writeFileSync(target, image.toPNG());
  return target;
}

async function main() {
  let window = null;
  const measurements = [];
  const screenshots = [];
  const lightMeasurements = [];
  await app.whenReady();
  try {
    window = new BrowserWindow({
      width: 960,
      height: 900,
      show: false,
      frame: false,
      resizable: false,
      backgroundColor: '#08090a',
      webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
    });
    window.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
      recordRenderer(`renderer console ${level} ${sourceId}:${line}: ${message}`);
    });
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      recordRenderer(`renderer load failed ${errorCode} ${errorDescription} ${validatedURL}`);
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      recordRenderer(`renderer process gone reason=${details.reason} exitCode=${details.exitCode}`);
    });
    await wait(500);

    for (const [state, logsExpanded, filename] of cases) {
      await loadFixture(window, state, logsExpanded);
      if (filename) screenshots.push(await capture(window, state, logsExpanded, filename));

      for (const [width, height] of [[960, 900], [320, 700]]) {
        await window.webContents.setZoomFactor(1);
        await window.setContentSize(width, height);
        await waitForViewport(window, width);
        for (const zoom of [1, 1.5, 2]) {
          measurements.push(await measure(window, state, logsExpanded, zoom));
        }
      }
    }
    for (const [width, height] of [[600, 900], [400, 600]]) {
      await window.webContents.setZoomFactor(1);
      await window.setContentSize(width, height);
      await loadFixture(window, 'managed-ready', false);
      lightMeasurements.push(await window.webContents.executeJavaScript(`(() => {
        const root = document.querySelector('[data-server-fixture-main]').parentElement;
        root.classList.add('eve-shell--light');
        root.style.backgroundColor = 'var(--bg)';
        return {
          background: getComputedStyle(root).backgroundColor,
          label: getComputedStyle(document.querySelector('[data-server-logs-toggle] span:first-child')).color,
          values: Array.from(document.querySelectorAll('[data-server-health-details] dd')).map(e => getComputedStyle(e).color)
        };
      })()`));
    }
  } finally {
    if (window && !window.isDestroyed()) await window.close();
  }

  process.stdout.write(JSON.stringify({ measurements, lightMeasurements, screenshots, userDataPath: userData }));
  app.quit();
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  app.exit(1);
});
