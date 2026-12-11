"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
    SolisCloudFetcher,
    SolisApiError,
    State,
    Paths,
    contentMd5,
    httpDate,
    buildSignature,
    buildHeaders,
    classifyError,
    powerWatts,
    energyKwh,
    stringPower,
    mapDetail,
    nextDelay,
    MIN_UPDATE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    MAX_BACKOFF,
} = require("../SolisCloudFetcher");
const { resolveSecret } = require("../Poller");

const fixture = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, "fixtures", `${name}.json`))));

const KEY_ID = "1300386381676000000";
const KEY_SECRET = "test-secret-0123456789abcdef";
const NOW = 1700000000000;
const SN = "1033160000TEST01";

// A fake fetch that answers per path from fixtures and records every call
function fakeFetch(routes) {
    const calls = [];
    const fn = async (url, options) => {
        const { pathname } = new URL(url);
        calls.push({ url, pathname, options });
        const route = routes[pathname];
        if (route instanceof Error) throw route;
        if (route && route.httpStatus) {
            return { ok: false, status: route.httpStatus, json: async () => ({}) };
        }
        if (!route) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => route };
    };
    fn.calls = calls;
    return fn;
}

function makeFetcher(routes, config = {}, options = {}) {
    const fetch = fakeFetch(routes);
    const fetcher = new SolisCloudFetcher(
        { keyId: KEY_ID, keySecret: KEY_SECRET, ...config },
        { fetch, now: () => NOW, env: {}, sleep: async () => {}, callGap: 0, ...options },
    );
    const events = [];
    fetcher.on("DATA", (data) => events.push(["DATA", data]));
    fetcher.on("ERROR", (state) => events.push(["ERROR", state]));
    fetcher.error = () => {};
    fetcher.log = () => {};
    return { fetcher, fetch, events };
}

// --- signature -------------------------------------------------------------

test("Content-MD5 is base64 of the MD5 of the body", () => {
    // reference: printf '%s' '{"pageNo":1,"pageSize":20}' | openssl dgst -md5 -binary | base64
    assert.equal(contentMd5('{"pageNo":1,"pageSize":20}'), "jiion4rNY0nKP5xj4NxZ2w==");
});

test("Date header is RFC 1123 in GMT", () => {
    assert.equal(httpDate(NOW), "Tue, 14 Nov 2023 22:13:20 GMT");
});

test("signature matches a reference HMAC-SHA1 computed with openssl", () => {
    // printf 'POST\n<md5>\napplication/json\n<date>\n/v1/api/inverterList' | openssl dgst -sha1 -hmac <secret> -binary | base64
    const md5 = "jiion4rNY0nKP5xj4NxZ2w==";
    assert.equal(
        buildSignature(KEY_SECRET, md5, "Tue, 14 Nov 2023 22:13:20 GMT", Paths.inverterList),
        "LfyIbqQfkjGFzCCq/XG/cMK/bZg=",
    );
});

test("signature changes with secret, body, date and path", () => {
    const md5 = contentMd5("{}");
    const date = httpDate(NOW);
    const base = buildSignature(KEY_SECRET, md5, date, Paths.inverterDetail);
    assert.notEqual(buildSignature("other", md5, date, Paths.inverterDetail), base);
    assert.notEqual(buildSignature(KEY_SECRET, contentMd5('{"sn":"x"}'), date, Paths.inverterDetail), base);
    assert.notEqual(buildSignature(KEY_SECRET, md5, httpDate(NOW + 1000), Paths.inverterDetail), base);
    assert.notEqual(buildSignature(KEY_SECRET, md5, date, Paths.inverterList), base);
});

test("headers carry Content-MD5, Content-Type, Date and 'API keyId:sign'", () => {
    const body = '{"pageNo":1,"pageSize":20}';
    const headers = buildHeaders(Paths.inverterList, body, KEY_ID, KEY_SECRET, NOW);
    assert.equal(headers["Content-MD5"], "jiion4rNY0nKP5xj4NxZ2w==");
    assert.equal(headers["Content-Type"], "application/json");
    assert.equal(headers.Date, "Tue, 14 Nov 2023 22:13:20 GMT");
    assert.equal(headers.Authorization, `API ${KEY_ID}:LfyIbqQfkjGFzCCq/XG/cMK/bZg=`);
});

test("requests POST the exact body that was hashed, to the path that was signed", async () => {
    const { fetcher, fetch } = makeFetcher({
        [Paths.inverterList]: fixture("inverter-list"),
        [Paths.inverterDetail]: fixture("inverter-detail"),
    });
    await fetcher.poll();
    for (const call of fetch.calls) {
        assert.equal(call.options.method, "POST");
        assert.equal(call.url, `https://www.soliscloud.com:13333${call.pathname}`);
        assert.equal(call.options.headers["Content-MD5"], contentMd5(call.options.body));
        const sign = buildSignature(KEY_SECRET, contentMd5(call.options.body), httpDate(NOW), call.pathname);
        assert.equal(call.options.headers.Authorization, `API ${KEY_ID}:${sign}`);
    }
});

test("a custom baseUrl is used without a trailing slash", async () => {
    const { fetcher, fetch } = makeFetcher({ [Paths.inverterDetail]: fixture("inverter-detail") }, { inverterSn: SN, baseUrl: "https://example.test:13333/" });
    await fetcher.poll();
    assert.equal(fetch.calls[0].url, `https://example.test:13333${Paths.inverterDetail}`);
});

// --- units and mapping -------------------------------------------------------

test("power and energy units are converted to W and kWh", () => {
    assert.equal(powerWatts(6.85, "kW"), 6850);
    assert.equal(powerWatts("400", "W"), 400);
    assert.equal(powerWatts(1.5, undefined), 2);
    assert.equal(powerWatts("n/a", "W"), undefined);
    assert.equal(energyKwh(12.84, "MWh"), 12840);
    assert.equal(energyKwh(1.2, "GWh"), 1200000);
    assert.equal(energyKwh(41.3, "kWh"), 41.3);
    assert.equal(energyKwh(500, "Wh"), 0.5);
    assert.equal(energyKwh(null, "kWh"), undefined);
});

test("PV power is the sum of the string powers, negative strings ignored", () => {
    assert.equal(stringPower({ pow1: 100, pow2: "200", pow3: -5 }), 300);
    assert.equal(stringPower({}), undefined);
});

test("maps a daytime detail into Watts with EnergyMonitor signs", () => {
    const data = mapDetail(fixture("inverter-detail").data);
    assert.equal(data.inverter.inverterState, "INVERTER_ONLINE");
    assert.equal(data.inverter.pvPower, 7200);
    assert.equal(data.inverter.activePower, 6850);
    assert.equal(data.load.loadPower, 2350);
    assert.equal(data.powerMeter.activePower, 3100); // feeding into the grid: positive
    assert.equal(data.battery.batterySoc, 76);
    assert.equal(data.battery.batteryChargeDischargePower, 1200); // charging: positive
    assert.deepEqual(data.yield, { today: 41.3, cumulative: 12840 });
    assert.equal(data.deviceTime, new Date(1780308000000).toISOString());
});

test("maps a night detail: battery sign comes from the battery current", () => {
    const data = mapDetail(fixture("inverter-detail-night").data);
    assert.equal(data.inverter.pvPower, 0);
    assert.equal(data.powerMeter.activePower, -1200);
    assert.equal(data.battery.batteryChargeDischargePower, -400);
    assert.equal(data.battery.batterySoc, 31);
    assert.equal(data.yield.cumulative, 12840.5);
});

test("an already signed battery power is kept when the current is missing or zero", () => {
    assert.equal(mapDetail({ batteryPower: -300 }).battery.batteryChargeDischargePower, -300);
    assert.equal(mapDetail({ batteryPower: -300, storageBatteryCurrent: 0 }).battery.batteryChargeDischargePower, -300);
    assert.equal(mapDetail({ batteryPower: -300, storageBatteryCurrent: 1 }).battery.batteryChargeDischargePower, 300);
});

test("invertGridPower flips the grid sign", () => {
    assert.equal(mapDetail(fixture("inverter-detail").data, { invertGridPower: true }).powerMeter.activePower, -3100);
});

test("an inverter without battery or meter leaves those values undefined; PV falls back to pac", () => {
    const data = mapDetail(fixture("inverter-detail-no-battery").data);
    assert.equal(data.inverter.inverterState, "INVERTER_OFFLINE");
    assert.equal(data.inverter.pvPower, 750);
    assert.equal(data.battery.batterySoc, undefined);
    assert.equal(data.battery.batteryChargeDischargePower, undefined);
    assert.equal(data.powerMeter.activePower, undefined);
    assert.equal(data.load.loadPower, undefined);
    assert.equal(data.deviceTime, undefined);
    assert.deepEqual(data.yield, { today: 3.2, cumulative: undefined });
});

test("states: 1 online, 2 offline, 3 alarm, other unknown; empty detail is null", () => {
    assert.equal(mapDetail({ state: 3 }).inverter.inverterState, "INVERTER_ALARM");
    assert.equal(mapDetail({ state: 9 }).inverter.inverterState, "INVERTER_UNKNOWN");
    assert.equal(mapDetail({}).inverter.inverterState, undefined);
    assert.equal(mapDetail(null), null);
    assert.equal(mapDetail(undefined), null);
});

test("battery SOC is clamped to 0..100", () => {
    assert.equal(mapDetail({ batteryCapacitySoc: 104 }).battery.batterySoc, 100);
    assert.equal(mapDetail({ batteryCapacitySoc: -1 }).battery.batterySoc, 0);
});

// --- polling and error states ---------------------------------------------

test("a full poll picks the first inverter, then emits data without the keys", async () => {
    const { fetcher, fetch, events } = makeFetcher({
        [Paths.inverterList]: fixture("inverter-list"),
        [Paths.inverterDetail]: fixture("inverter-detail"),
    });
    const delay = await fetcher.poll();
    assert.equal(delay, fetcher.updateInterval);
    assert.deepEqual(fetch.calls.map((call) => call.pathname), [Paths.inverterList, Paths.inverterDetail]);
    assert.deepEqual(JSON.parse(fetch.calls[0].options.body), { pageNo: 1, pageSize: 20 });
    assert.deepEqual(JSON.parse(fetch.calls[1].options.body), { id: "1308675217947000001", sn: SN });
    assert.equal(events.length, 1);
    assert.equal(events[0][0], "DATA");
    const payload = events[0][1];
    assert.equal(payload.inverter.pvPower, 7200);
    assert.equal(payload.yield.today, 41.3);
    assert.equal(payload.lastUpdate, NOW);
    assert.equal(payload.timestamps.battery, NOW / 1000);
    const text = JSON.stringify(payload);
    assert.ok(!text.includes(KEY_SECRET), "payload must not contain the key secret");
    assert.ok(!text.includes(KEY_ID), "payload must not contain the key id");
});

test("the inverter list is read once; later rounds only fetch the detail", async () => {
    const { fetcher, fetch } = makeFetcher({
        [Paths.inverterList]: fixture("inverter-list"),
        [Paths.inverterDetail]: fixture("inverter-detail"),
    });
    await fetcher.poll();
    await fetcher.poll();
    assert.equal(fetch.calls.filter((call) => call.pathname === Paths.inverterList).length, 1);
    assert.equal(fetch.calls.filter((call) => call.pathname === Paths.inverterDetail).length, 2);
});

test("a configured inverterSn or inverterId skips the inverter list", async () => {
    const { fetcher, fetch } = makeFetcher({ [Paths.inverterDetail]: fixture("inverter-detail") }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(fetch.calls.map((call) => call.pathname), [Paths.inverterDetail]);
    assert.deepEqual(JSON.parse(fetch.calls[0].options.body), { sn: SN });

    const byId = makeFetcher({ [Paths.inverterDetail]: fixture("inverter-detail") }, { inverterId: 42 });
    await byId.fetcher.poll();
    assert.deepEqual(JSON.parse(byId.fetch.calls[0].options.body), { id: "42" });
});

test("yield is left out when showData.yield is false", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: fixture("inverter-detail") }, { inverterSn: SN, showData: { yield: false } });
    await fetcher.poll();
    assert.equal(events[0][1].yield, undefined);
});

test("calls keep the call gap: the second call waits", async () => {
    let clock = NOW;
    const waits = [];
    const { fetcher } = makeFetcher(
        { [Paths.inverterList]: fixture("inverter-list"), [Paths.inverterDetail]: fixture("inverter-detail") },
        {},
        { now: () => clock, callGap: 1000, sleep: async (ms) => { waits.push(ms); clock += ms; } },
    );
    await fetcher.poll();
    assert.deepEqual(waits, [1000]);
});

test("missing key id or secret: SOLIS_NO_API_KEY, no request, no further polling", async () => {
    for (const config of [{}, { keyId: KEY_ID }, { keySecret: KEY_SECRET }]) {
        const fetch = fakeFetch({});
        const fetcher = new SolisCloudFetcher(config, { fetch, env: {} });
        const events = [];
        fetcher.on("ERROR", (state) => events.push(state));
        assert.equal(await fetcher.poll(), null);
        assert.deepEqual(events, [State.NO_API_KEY]);
        assert.equal(fetch.calls.length, 0);
    }
});

test("a sign error is SOLIS_AUTH_ERROR with a long back-off", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: fixture("error-auth") }, { inverterSn: SN });
    const delay = await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.AUTH_ERROR]]);
    assert.equal(delay, fetcher.updateInterval * 2);
});

test("HTTP 401 and 403 are SOLIS_AUTH_ERROR", async () => {
    for (const httpStatus of [401, 403]) {
        const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: { httpStatus } }, { inverterSn: SN });
        await fetcher.poll();
        assert.deepEqual(events, [["ERROR", State.AUTH_ERROR]]);
    }
});

test("HTTP 408 (clock skew) is SOLIS_CLOCK_ERROR", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: { httpStatus: 408 } }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.CLOCK_ERROR]]);
});

test("rate limit is SOLIS_RATE_LIMITED and backs off exponentially", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: fixture("error-rate-limit") }, { inverterSn: SN });
    const first = await fetcher.poll();
    const second = await fetcher.poll();
    assert.deepEqual(events.map((event) => event[1]), [State.RATE_LIMITED, State.RATE_LIMITED]);
    assert.equal(second, first * 2);
});

test("HTTP 429 is SOLIS_RATE_LIMITED", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: { httpStatus: 429 } }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.RATE_LIMITED]]);
});

test("network failure is SOLIS_UNREACHABLE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: new TypeError("fetch failed") }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.UNREACHABLE]]);
});

test("HTTP 5xx is SOLIS_UNREACHABLE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: { httpStatus: 502 } }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.UNREACHABLE]]);
});

test("any other non-zero code is SOLIS_API_ERROR; a numeric 0 code is success", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: fixture("error-other") }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.API_ERROR]]);

    const numeric = fixture("inverter-detail");
    numeric.code = 0;
    const ok = makeFetcher({ [Paths.inverterDetail]: numeric }, { inverterSn: SN });
    await ok.fetcher.poll();
    assert.equal(ok.events[0][0], "DATA");
});

test("invalid JSON is SOLIS_API_ERROR", async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad"); } });
    const fetcher = new SolisCloudFetcher({ keyId: KEY_ID, keySecret: KEY_SECRET, inverterSn: SN }, { fetch, env: {}, callGap: 0 });
    fetcher.error = () => {};
    const events = [];
    fetcher.on("ERROR", (state) => events.push(state));
    await fetcher.poll();
    assert.deepEqual(events, [State.API_ERROR]);
});

test("an account without inverters is SOLIS_NO_DEVICE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterList]: fixture("inverter-list-empty") });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.NO_DEVICE]]);
});

test("an empty detail is SOLIS_NO_DEVICE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.inverterDetail]: { code: "0", data: null } }, { inverterSn: SN });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.NO_DEVICE]]);
});

test("recovery after an error resets the back-off", async () => {
    const routes = { [Paths.inverterDetail]: fixture("error-rate-limit") };
    const { fetcher } = makeFetcher(routes, { inverterSn: SN });
    await fetcher.poll();
    routes[Paths.inverterDetail] = fixture("inverter-detail");
    assert.equal(await fetcher.poll(), fetcher.updateInterval);
    assert.equal(fetcher.failures, 0);
});

test("error messages and logs never contain the key id or secret", async () => {
    const logged = [];
    const originals = { log: console.log, error: console.error, debug: console.debug };
    console.log = (msg) => logged.push(String(msg));
    console.error = (msg) => logged.push(String(msg));
    console.debug = (msg) => logged.push(String(msg));
    try {
        for (const route of [fixture("error-auth"), { httpStatus: 401 }, new TypeError("fetch failed"), fixture("inverter-list")]) {
            const fetch = fakeFetch({ [Paths.inverterList]: route, [Paths.inverterDetail]: fixture("error-other") });
            const fetcher = new SolisCloudFetcher({ keyId: KEY_ID, keySecret: KEY_SECRET, debug: true }, { fetch, now: () => NOW, env: {}, callGap: 0 });
            fetcher.on("ERROR", () => {});
            await fetcher.run();
            fetcher.disconnect();
        }
    } finally {
        Object.assign(console, originals);
    }
    assert.ok(logged.length > 0);
    assert.ok(logged.every((line) => !line.includes(KEY_SECRET) && !line.includes(KEY_ID)), logged.join("\n"));
});

test("classifyError covers the error shapes", () => {
    assert.equal(classifyError(new SolisApiError("x", { httpStatus: 408 })), State.CLOCK_ERROR);
    assert.equal(classifyError(new SolisApiError("x", { httpStatus: 429 })), State.RATE_LIMITED);
    assert.equal(classifyError(new SolisApiError("code B0115: Request too frequent", { code: "B0115" })), State.RATE_LIMITED);
    assert.equal(classifyError(new SolisApiError("x", { httpStatus: 401 })), State.AUTH_ERROR);
    assert.equal(classifyError(new SolisApiError("code Z0001: sign error", { code: "Z0001" })), State.AUTH_ERROR);
    assert.equal(classifyError(new SolisApiError("x", { network: true })), State.UNREACHABLE);
    assert.equal(classifyError(new SolisApiError("x", { httpStatus: 503 })), State.UNREACHABLE);
    assert.equal(classifyError(Object.assign(new Error("t"), { name: "TimeoutError" })), State.UNREACHABLE);
    assert.equal(classifyError(new SolisApiError("code 1: other", { code: "1" })), State.API_ERROR);
    assert.equal(classifyError(null), State.API_ERROR);
});

// --- config ---------------------------------------------------------------

test("key resolution: environment, then file, then config; placeholders ignored", () => {
    const read = (file) => (file === "/secret" ? "file-secret\n" : "");
    const fetcher = (config, env) => new SolisCloudFetcher(config, { fetch: fakeFetch({}), env, readFile: read });
    assert.equal(fetcher({ keySecret: "cfg" }, { SOLIS_KEY_SECRET: "env-secret" }).keySecret, "env-secret");
    assert.equal(fetcher({ keyId: "cfg" }, { SOLIS_KEY_ID: "env-id" }).keyId, "env-id");
    assert.equal(fetcher({ keySecret: "cfg", keySecretEnv: "MINE" }, { MINE: "mine" }).keySecret, "mine");
    assert.equal(fetcher({ keySecret: "cfg", keySecretFile: "/secret" }, {}).keySecret, "file-secret");
    assert.equal(fetcher({ keySecret: "cfg" }, {}).keySecret, "cfg");
    assert.equal(fetcher({ keySecret: "**SECRET_SOLIS_KEY_SECRET**" }, {}).keySecret, null);
    assert.equal(fetcher({}, {}).keyId, null);
    const throwing = () => { throw new Error("ENOENT"); };
    assert.equal(resolveSecret({ file: "/missing" }, {}, throwing), null);
});

test("update interval is clamped to at least one minute; back-off is capped", () => {
    const fetcher = new SolisCloudFetcher({ keyId: KEY_ID, keySecret: KEY_SECRET, updateInterval: 1000 }, { fetch: fakeFetch({}), env: {} });
    assert.equal(fetcher.updateInterval, MIN_UPDATE_INTERVAL);
    assert.equal(new SolisCloudFetcher({}, { env: {} }).updateInterval, DEFAULT_UPDATE_INTERVAL);
    assert.equal(nextDelay(300000, 0, State.UNREACHABLE), 300000);
    assert.equal(nextDelay(300000, 1, State.UNREACHABLE), 300000);
    assert.equal(nextDelay(300000, 2, State.UNREACHABLE), 600000);
    assert.equal(nextDelay(300000, 1, State.CLOCK_ERROR), 600000);
    assert.equal(nextDelay(300000, 20, State.RATE_LIMITED), MAX_BACKOFF);
});

test("default polling makes at most one detail call per five minutes", () => {
    const fetcher = new SolisCloudFetcher({ keyId: KEY_ID, keySecret: KEY_SECRET }, { fetch: fakeFetch({}), env: {} });
    const day = 24 * 60 * 60 * 1000;
    assert.ok(day / fetcher.updateInterval <= 288);
});
