// Drives the existing Architecture Race UI through a frozen series plan and keeps the
// original JSON/CSV exports plus a sidecar conditions journal. It changes no app code
// and computes no statistics. Usage (see docs/BENCHMARKING.md, "Automated collection"):
//   PWG_PLAYWRIGHT_MODULE=... PWG_BROWSER_EXECUTABLE=... \
//     node scripts/race-campaign.cjs <plan.json> [outputDir=local-coursework]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { fillParameters, fillControl } = require("../tests/browser/support/editor.cjs");
const { base, waitForOfflineReady } = require("../tests/browser/support/browser.cjs");

const DEBUG_PORT = Number(process.env.PWG_DEBUG_PORT || 9333);
const kbit = (value) => (value * 1000) / 8; // CDP expects bytes per second.
// Laboratory Chrome network-emulation profiles; configured values, not measured RTT.
const NETWORKS = {
  N0: { latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  N1: { latency: 100, downloadThroughput: kbit(10000), uploadThroughput: kbit(2000) },
  N2: { latency: 250, downloadThroughput: kbit(2000), uploadThroughput: kbit(500) },
};

const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};
const readSys = (file) => {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};
const powerState = () => {
  const dir = "/sys/class/power_supply";
  const supplies = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return {
    supplies: Object.fromEntries(
      supplies.map((s) => [s, readSys(path.join(dir, s, "online")) ?? readSys(path.join(dir, s, "status"))]),
    ),
    governor: readSys("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"),
    platformProfile: readSys("/sys/firmware/acpi/platform_profile"),
  };
};

// Minimal raw CDP client for the service worker target. The Angular service worker
// performs the actual API fetch, so page-level emulation does not affect Remote calls.
async function attachServiceWorker() {
  const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const target = list.find((t) => t.type === "service_worker" && t.url.startsWith(base));
  if (!target) throw new Error("Service worker target not found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let next = 0;
  const pending = new Map();
  ws.onmessage = (message) => {
    const data = JSON.parse(message.data);
    const done = pending.get(data.id);
    if (!done) return;
    pending.delete(data.id);
    data.error ? done.reject(new Error(JSON.stringify(data.error))) : done.resolve(data.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Network.enable");
  return { id: target.id, send, close: () => ws.close() };
}

async function main() {
  const [planFile, outArg] = process.argv.slice(2);
  if (!planFile) throw new Error("Usage: node scripts/race-campaign.cjs <plan.json> [outputDir]");
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const out = path.resolve(outArg || "local-coursework");
  for (const dir of ["raw", "conditions"]) fs.mkdirSync(path.join(out, dir), { recursive: true });
  for (const s of plan.series)
    if (!NETWORKS[s.network]) throw new Error(`Unknown network ${s.network} in ${s.caseId}`);

  const { chromium } = require(process.env.PWG_PLAYWRIGHT_MODULE || "playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.PWG_BROWSER_EXECUTABLE,
    headless: process.env.PWG_HEADED !== "1",
    args: ["--no-sandbox", `--remote-debugging-port=${DEBUG_PORT}`],
  });
  const session = plan.sessionId;
  const environment = {
    sessionId: session,
    recordedUtc: new Date().toISOString(),
    planFile: path.resolve(planFile),
    plan,
    networks: NETWORKS,
    networkTool: "Chrome DevTools Protocol Network.emulateNetworkConditions on page and service-worker targets",
    client: {
      cpu: os.cpus()[0]?.model,
      logicalCores: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      os: `${os.type()} ${os.release()}`,
      browser: browser.version(),
      headless: process.env.PWG_HEADED !== "1",
      node: process.version,
    },
    server: { url: base, topology: "same machine (loopback)" },
    toolchain: { dotnet: run("dotnet", ["--version"]), workloads: run("dotnet", ["workload", "list"]) },
    git: { head: run("git", ["rev-parse", "HEAD"]), status: run("git", ["status", "--porcelain"]) },
    power: powerState(),
  };
  fs.writeFileSync(path.join(out, "conditions", `environment-${session}.json`), JSON.stringify(environment, null, 2));

  const runsCsv = path.join(out, "runs.csv");
  if (!fs.existsSync(runsCsv))
    fs.writeFileSync(
      runsCsv,
      "file,experimentId,sessionId,caseId,networkProfile,seed,width,height,iterations,pairs,repeat,startedUtc,finishedUtc,status,eligibility,notesFile\n",
    );

  let sw;
  let lastExperimentId = null;
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1050 }, acceptDownloads: true });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let observed = [];
    context.on("requestfinished", async (request) => {
      if (!request.url().includes("/api/v1/terrains") || !request.serviceWorker()) return;
      const timing = request.timing();
      const sizes = await request.sizes().catch(() => null);
      observed.push({ fetchToResponseEndMs: timing.responseEnd, responseBodyBytes: sizes?.responseBodySize ?? null });
    });
    await page.goto(base);
    await waitForOfflineReady(page);
    sw = await attachServiceWorker();
    const pageCdp = await context.newCDPSession(page);
    await pageCdp.send("Network.enable");

    for (const [index, s] of plan.series.entries()) {
      const pairs = s.pairs ?? plan.pairs;
      const repeat = s.repeat ?? 1;
      const label = `${session}_${s.network}_${s.caseId}_size${s.width}x${s.height}_iter${s.iterations}_seed${s.seed}_rep${repeat}`;
      if (index > 0 && plan.cooldownSeconds) await new Promise((r) => setTimeout(r, plan.cooldownSeconds * 1000));
      console.log(`[${index + 1}/${plan.series.length}] ${label} (${pairs} pairs)`);

      const conditions = { offline: false, ...NETWORKS[s.network] };
      await pageCdp.send("Network.emulateNetworkConditions", conditions);
      await sw.send("Network.emulateNetworkConditions", conditions);

      await page.locator("#reset-parameters").click();
      await fillParameters(page, { width: s.width, height: s.height, iterations: s.iterations, seed: s.seed });
      if (!(await page.locator("#race-panel").evaluate((el) => el.open))) await page.locator("#race-heading").click();
      await fillControl(page, "#race-pairs", String(pairs));

      observed = [];
      const loadBefore = os.loadavg();
      const startedUtc = new Date().toISOString();
      await page.locator("#race-start").click();
      // The prior outcome is removed while a series is active; wait for that before the new one.
      await page.locator("#race-outcome").waitFor({ state: "detached", timeout: 60000 });
      const outcome = page.locator("#race-outcome[data-status]");
      await outcome.waitFor({ timeout: 4 * 3600 * 1000 });
      const finishedUtc = new Date().toISOString();
      const status = await outcome.getAttribute("data-status");
      const eligibility = await outcome.getAttribute("data-eligibility");

      const saved = {};
      for (const format of ["json", "csv"]) {
        const pending = page.waitForEvent("download");
        await page.locator(`#race-download-${format}`).click();
        const file = await pending;
        saved[format] = `${new Date().toISOString().slice(0, 10)}_${label}.${format}`;
        await file.saveAs(path.join(out, "raw", saved[format]));
      }
      const exported = JSON.parse(fs.readFileSync(path.join(out, "raw", saved.json), "utf8"));
      const experimentId = exported.experiment.metadata.experimentId;
      if (experimentId === lastExperimentId) throw new Error("Export did not change between series");
      lastExperimentId = experimentId;

      // Verify the configured restriction actually affected the SW fetch (sanity check only).
      const minFetch = observed.length ? Math.min(...observed.map((o) => o.fetchToResponseEndMs)) : null;
      const throttleObserved = s.network === "N0" ? null : minFetch !== null && minFetch >= NETWORKS[s.network].latency;
      const notesFile = `conditions/${experimentId}.json`;
      fs.writeFileSync(
        path.join(out, notesFile),
        JSON.stringify(
          {
            experimentId,
            sessionId: session,
            series: s,
            pairs,
            networkProfile: s.network,
            configuredConditions: conditions,
            startedUtc,
            finishedUtc,
            status,
            eligibility,
            serviceWorkerTargetUnchanged: (await attachTargetId()) === sw.id,
            loadAverageBefore: loadBefore,
            loadAverageAfter: os.loadavg(),
            power: powerState(),
            observedServiceWorkerFetches: observed,
            throttleObserved,
            pageErrors: errors.splice(0),
            exports: saved,
            note: "Observed SW fetch timings are Playwright resource timings for the network leg only; they are not computeMs/requestMs and are not pure network latency.",
          },
          null,
          2,
        ),
      );
      fs.appendFileSync(
        runsCsv,
        [saved.json, experimentId, session, s.caseId, s.network, s.seed, s.width, s.height, s.iterations, pairs, repeat, startedUtc, finishedUtc, status, eligibility, notesFile].join(",") + "\n",
      );
      console.log(`   → ${status}/${eligibility}, ${experimentId}${throttleObserved === false ? "  WARNING: throttle not observed" : ""}`);
    }
  } finally {
    sw?.close();
    await browser.close();
  }
}

async function attachTargetId() {
  const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.find((t) => t.type === "service_worker" && t.url.startsWith(base))?.id ?? null;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
