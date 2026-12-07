const { app, BrowserWindow } = require('electron');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const userDataPath = join(tmpdir(), `eve-setup-${process.pid}`);
app.setPath('userData', userDataPath);
app.commandLine.appendSwitch('disable-gpu');

async function run() {
  await app.whenReady();
  const window = new BrowserWindow({ width: 400, height: 600, show: false, frame: false, webPreferences: { backgroundThrottling: false } });
  try {
    await window.loadURL(process.argv[2]);
    const evaluate = code => window.webContents.executeJavaScript(code);
    const waitFor = async (code) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await evaluate(code);
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`Setup fixture did not reach ${code}`);
    };
    const button = (label) => `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
    const click = async label => {
      await waitFor(`(${button(label)}) && !(${button(label)}).disabled`);
      await evaluate(`(${button(label)}).click()`);
    };
    await waitFor('!!document.querySelector("[data-primary-page=setup] progress")');
    const progress = await evaluate('document.querySelector("[data-primary-page=setup] progress").value');
    const waitsForModel = await evaluate(`(${button('Try dictation')}).disabled`);
    await click('Check microphone');
    const silentHint = await waitFor('document.querySelector("[data-primary-page=setup] [role=status]")?.textContent.includes("unmuted")');
    await evaluate('window.setupFixture.speak()');
    const level = await waitFor('document.querySelector("meter")?.value');
    await evaluate('window.setupFixture.modelReady()');
    await click('Try dictation');
    const hotkey = await waitFor('document.querySelector("[data-primary-page=setup] kbd")?.textContent');
    const micReleased = await evaluate('window.setupFixture.micReleased()');
    const waitsForResult = await evaluate(`(${button('Done')}).disabled`);
    await evaluate('window.setupFixture.practiceResult()');
    const result = await waitFor('document.querySelector("[data-primary-page=setup] .sentence")?.textContent');
    await click('Done');
    await waitFor('!document.querySelector("[data-primary-page=setup]")');
    const loaded = once(window.webContents, 'did-finish-load');
    window.webContents.reload();
    await loaded;
    await waitFor('!!document.querySelector("[data-primary-page=home]")');
    const dismissed = await evaluate('!document.querySelector("[data-primary-page=setup]")');
    await evaluate('document.querySelector("[data-view=settings]").click()');
    await click('Run setup again');
    const reopened = await waitFor('!!document.querySelector("[data-primary-page=setup]")');
    await evaluate('window.setupFixture.modelFailed()');
    await click('Open speech settings');
    const recoveryFocused = await waitFor('document.activeElement?.id === "settings-engine"');
    process.stdout.write(JSON.stringify({ userDataPath, progress, waitsForModel, silentHint, level, hotkey, micReleased, waitsForResult, result, dismissed, reopened, recoveryFocused }));
  } finally {
    window.destroy();
  }
  app.quit();
}

run().catch(error => { process.stderr.write(`${error.stack}\n`); app.exit(1); });
