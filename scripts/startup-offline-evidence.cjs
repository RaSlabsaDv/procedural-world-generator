// Separate startup (C1-C3) and offline-availability evidence for docs/BENCHMARKING.md
// sections 7-8. Owns its own API process (published artifacts/app) so it can restart
// or stop the server. Uses the published UI unchanged and computes no statistics.
//   PWG_PLAYWRIGHT_MODULE=... PWG_BROWSER_EXECUTABLE=... \
//     node scripts/startup-offline-evidence.cjs <startup|offline> <outputDir> [repetitions=5]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");

const REPO = path.resolve(__dirname, "..");
const PORT = Number(process.env.PWG_EVIDENCE_PORT || 8081);
process.env.PWG_BASE_URL = `http://127.0.0.1:${PORT}`;
const { fillParameters } = require("../tests/browser/support/editor.cjs");
const { base, waitForOfflineReady } = require("../tests/browser/support/browser.cjs");
const { chromium } = require(process.env.PWG_PLAYWRIGHT_MODULE || "playwright-core");

// One fixed small request for every startup observation.
const REQUEST = { width: 128, height: 128, iterations: 32, seed: 42 };
const launchOptions = {
  executablePath: process.env.PWG_BROWSER_EXECUTABLE,
  headless: true,
  args: ["--no-sandbox"],
};
const viewport = { width: 1600, height: 1050 };

let api = null;
async function startApi() {
  const started = performance.now();
  api = spawn("dotnet", [path.join(REPO, "artifacts/app/WorldGenerator.Api.dll"), "--urls", base], {
    cwd: REPO,
    env: { ...process.env, ASPNETCORE_ENVIRONMENT: "Production" },
    stdio: "ignore",
  });
  // Readiness probe: the static index document, never the generation endpoint.
  for (;;) {
    try {
      if ((await fetch(base + "/index.html", { cache: "no-store" })).ok) break;
    } catch {}
    if (performance.now() - started > 60000) throw new Error("API did not become ready");
    await new Promise((r) => setTimeout(r, 25));
  }
  return performance.now() - started;
}
async function stopApi() {
  if (!api) return;
  const exited = new Promise((r) => api.once("exit", r));
  api.kill("SIGTERM");
  await exited;
  api = null;
}

const runtimeInfo = (page) =>
  page.evaluate(async () => (await import("/wasm/world-generator-host.js")).getRuntimeInfo());

// Runs one generation through the UI and returns the app's own displayed measurements.
async function generate(page, mode, values = REQUEST) {
  const section = page.locator(`.measurement[data-mode=${mode}]`);
  const before = (await section.count()) ? await section.locator(".timings dd").allInnerTexts() : null;
  await fillParameters(page, values);
  const clicked = performance.now();
  await page.locator(`#generate-${mode}`).click();
  await page.waitForFunction(
    ([mode, before]) => {
      const status = document.querySelector(".status")?.textContent;
      if (status !== "Complete") return false;
      const dds = [...document.querySelectorAll(`.measurement[data-mode=${mode}] .timings dd`)].map((d) => d.innerText);
      return dds.length === 2 && JSON.stringify(dds) !== JSON.stringify(before);
    },
    [mode, before],
    { timeout: 300000, polling: 50 },
  );
  const clickToCompleteMs = performance.now() - clicked;
  const [computeMs, requestMs] = (await section.locator(".timings dd").allInnerTexts()).map((t) => parseFloat(t));
  const build = (await section.locator(".build-id").textContent())?.replace("Core:", "").trim();
  return { mode, seed: values.seed, computeMs, requestMs, clickToStatusCompleteMs: clickToCompleteMs, coreBuildId: build };
}

// Counts bytes actually fetched from the network (SW-served page responses excluded).
function trackTransfer(context) {
  const rows = [];
  context.on("requestfinished", async (request) => {
    const response = await request.response();
    if (!response || response.fromServiceWorker()) return;
    const sizes = await request.sizes().catch(() => null);
    rows.push({
      url: new URL(request.url()).pathname,
      byServiceWorker: !!request.serviceWorker(),
      status: response.status(),
      encoding: (await response.allHeaders())["content-encoding"] ?? null,
      bodyBytes: sizes?.responseBodySize ?? null,
      headerBytes: sizes?.responseHeadersSize ?? null,
    });
  });
  return () => ({
    requests: rows.length,
    bodyBytes: rows.reduce((s, r) => s + (r.bodyBytes ?? 0), 0),
    headerBytes: rows.reduce((s, r) => s + (r.headerBytes ?? 0), 0),
    wasmBodyBytes: rows.filter((r) => r.url.startsWith("/wasm/")).reduce((s, r) => s + (r.bodyBytes ?? 0), 0),
    rows,
  });
}

// Navigation → offline-ready (SW control, cached catalog, initialized Local runtime).
async function openToReady(page) {
  const started = performance.now();
  await page.goto(base);
  await waitForOfflineReady(page);
  const gotoToReadyMs = performance.now() - started;
  const navigation = await page.evaluate(() => {
    const n = performance.getEntriesByType("navigation")[0];
    return n && { domContentLoadedMs: n.domContentLoadedEventEnd, loadEventEndMs: n.loadEventEnd };
  });
  return { gotoToReadyMs, navigation, runtime: await runtimeInfo(page) };
}

async function startup(out, repetitions) {
  const result = { scenarios: {}, request: REQUEST };
  result.apiStartupMs = await startApi();
  const browser = await chromium.launch(launchOptions);
  result.browser = browser.version();
  try {
    // C1: brand-new context = no HTTP cache, no SW registration, no storage.
    result.scenarios.C1 = [];
    for (let i = 0; i < repetitions; i++) {
      const context = await browser.newContext({ viewport });
      const transfer = trackTransfer(context);
      const page = await context.newPage();
      const ready = await openToReady(page);
      const first = await generate(page, "local");
      const second = await generate(page, "local");
      await page.waitForTimeout(500); // let late finished-request events settle
      result.scenarios.C1.push({ repetition: i + 1, ...ready, firstLocal: first, secondLocal: second, transfer: transfer() });
      console.log(`C1 #${i + 1}: ready ${ready.gotoToReadyMs.toFixed(0)} ms, first Local ${first.requestMs} ms`);
      await context.close();
    }

    // C2: cached assets in a persistent profile, then a fresh browser process per repetition.
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pwg-c2-"));
    {
      const context = await chromium.launchPersistentContext(profile, { ...launchOptions, viewport });
      const page = await context.newPage();
      await openToReady(page);
      await generate(page, "local");
      await context.close();
    }
    result.scenarios.C2 = [];
    for (let i = 0; i < repetitions; i++) {
      const context = await chromium.launchPersistentContext(profile, { ...launchOptions, viewport });
      const transfer = trackTransfer(context);
      const page = await context.newPage();
      const ready = await openToReady(page);
      const controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
      const first = await generate(page, "local");
      const second = await generate(page, "local");
      await page.waitForTimeout(500);
      result.scenarios.C2.push({ repetition: i + 1, controlledBeforeGeneration: controlled, ...ready, firstLocal: first, secondLocal: second, transfer: transfer() });
      console.log(`C2 #${i + 1}: ready ${ready.gotoToReadyMs.toFixed(0)} ms, init ${ready.runtime.initMs?.toFixed(0)} ms, first Local ${first.requestMs} ms`);
      await context.close();
    }
    fs.rmSync(profile, { recursive: true, force: true });

    // C3: warm, controlled page; restart the API process, then the first and second Remote call.
    result.scenarios.C3 = [];
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await openToReady(page);
    await generate(page, "remote");
    for (let i = 0; i < repetitions; i++) {
      await stopApi();
      const processStartToReadyMs = await startApi();
      const first = await generate(page, "remote");
      const second = await generate(page, "remote");
      result.scenarios.C3.push({ repetition: i + 1, processStartToReadyMs, firstRemote: first, secondRemote: second });
      console.log(`C3 #${i + 1}: API ready ${processStartToReadyMs.toFixed(0)} ms, first Remote ${first.requestMs} ms (compute ${first.computeMs})`);
    }
    await context.close();
  } finally {
    await browser.close();
    await stopApi();
  }
  return result;
}

async function offline(out) {
  const steps = [];
  const shots = path.join(out, "screenshots");
  fs.mkdirSync(shots, { recursive: true });
  const step = async (name, fn, page) => {
    const entry = { step: name, utc: new Date().toISOString() };
    try {
      entry.detail = await fn();
      entry.pass = true;
    } catch (error) {
      entry.pass = false;
      entry.error = String(error?.message ?? error);
    }
    if (page) {
      entry.screenshot = `screenshots/${steps.length + 1}-${name}.png`;
      await page.screenshot({ path: path.join(out, entry.screenshot) }).catch(() => {});
    }
    steps.push(entry);
    console.log(`${entry.pass ? "PASS" : "FAIL"} ${name}`);
    return entry;
  };
  await startApi();
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const apiCalls = [];
  context.on("request", (r) => {
    if (r.url().includes("/api/")) apiCalls.push({ url: r.url(), byServiceWorker: !!r.serviceWorker(), utc: new Date().toISOString() });
  });
  try {
    await step("1-online-prepare", async () => {
      const ready = await openToReady(page);
      return { ...ready, local: await generate(page, "local", { ...REQUEST, seed: 100 }), remote: await generate(page, "remote", { ...REQUEST, seed: 101 }) };
    }, page);
    await step("2-cache-inventory", async () => {
      const inventory = await page.evaluate(async () => {
        const names = await caches.keys();
        const urls = [];
        for (const n of names) for (const r of await (await caches.open(n)).keys()) urls.push(new URL(r.url).pathname);
        return {
          caches: names.length,
          entries: urls.length,
          wasmEntries: urls.filter((u) => u.startsWith("/wasm/")).length,
          apiEntries: urls.filter((u) => u.startsWith("/api/")),
          catalog: document.querySelector('meta[name="worldgen-offline-catalog"]')?.getAttribute("content") ?? null,
          controlled: !!navigator.serviceWorker.controller,
        };
      });
      if (!inventory.controlled || inventory.wasmEntries === 0 || inventory.apiEntries.length) throw new Error(JSON.stringify(inventory));
      return inventory;
    });
    await step("3-network-off-and-server-stopped-reload", async () => {
      await stopApi();
      await context.setOffline(true);
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForOfflineReady(page);
      return { serverRunning: false, browserOffline: true, runtime: await runtimeInfo(page) };
    }, page);
    await step("4-offline-local-new-seed-777", async () => {
      const calls = apiCalls.length;
      const result = await generate(page, "local", { ...REQUEST, seed: 777 });
      if (apiCalls.length !== calls) throw new Error("Local generation issued an API request");
      return result;
    }, page);
    const tab = await context.newPage();
    await step("5-offline-new-tab-local-seed-1001", async () => {
      const ready = await openToReady(tab);
      if (ready.runtime.initCount !== 1) throw new Error("Runtime not freshly initialized in new tab");
      return { ...ready, local: await generate(tab, "local", { ...REQUEST, seed: 1001 }) };
    }, tab);
    await step("6-offline-remote-fails-clearly", async () => {
      const localBefore = await tab.locator(".measurement[data-mode=local] .timings dd").allInnerTexts();
      await fillParameters(tab, { ...REQUEST, seed: 1002 });
      await tab.locator("#generate-remote").click();
      const alert = tab.locator('[role="alert"]').first();
      await alert.waitFor({ timeout: 60000 });
      const text = await alert.innerText();
      const remoteSections = await tab.locator(".measurement[data-mode=remote]").count();
      const localAfter = await tab.locator(".measurement[data-mode=local] .timings dd").allInnerTexts();
      if (remoteSections !== 0) throw new Error("A Remote result was displayed while offline");
      if (JSON.stringify(localBefore) !== JSON.stringify(localAfter)) throw new Error("Local result changed: possible fallback");
      return { alert: text, remoteResultShown: false, localFallback: false };
    }, tab);
    await step("7-restore-and-remote-recovers", async () => {
      await startApi();
      await context.setOffline(false);
      return await generate(tab, "remote", { ...REQUEST, seed: 1003 });
    }, tab);
  } finally {
    await browser.close();
    await stopApi();
  }
  return { browser: browser.version(), steps, apiRequestsObserved: apiCalls, allPassed: steps.every((s) => s.pass) };
}

(async () => {
  const [mode, outArg, reps] = process.argv.slice(2);
  if (!["startup", "offline"].includes(mode) || !outArg) throw new Error("Usage: <startup|offline> <outputDir> [repetitions]");
  const out = path.resolve(outArg);
  fs.mkdirSync(out, { recursive: true });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
  const recordedUtc = new Date().toISOString();
  const body = mode === "startup" ? await startup(out, Number(reps || 5)) : await offline(out);
  const file = path.join(out, `${mode}-${recordedUtc.slice(0, 10)}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({ mode, recordedUtc, gitHead: head, base, cpu: os.cpus()[0]?.model, os: `${os.type()} ${os.release()}`, ...body }, null, 2),
  );
  console.log("Saved", file);
})().catch(async (error) => {
  console.error(error);
  await stopApi().catch(() => {});
  process.exit(1);
});
