"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
    HomeAssistantFetcher,
    State,
    DefaultEntityKeys,
    buildEntityMap,
    mapEntities,
    powerWatts,
    energyKwh,
    inverterState,
    batteryWatts,
} = require("../HomeAssistantFetcher");

const TOKEN = "test-long-lived-token-0123456789";

function fixture(name) {
    return require(path.join(__dirname, "fixtures", name));
}

function response(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

// A fake fetch for /api/states/<entity_id>: answers from a fixture, 401 for a wrong
// token, 404 for an unknown entity, or throws for "unreachable".
function fakeHa(states, { token = TOKEN, unreachable = false, status = null } = {}) {
    const calls = [];
    const fetch = async (url, options) => {
        calls.push({ url, options });
        if (unreachable) throw new TypeError("fetch failed");
        if (status) return response(status, {});
        if (options.headers.Authorization !== `Bearer ${token}`) return response(401, fixture("ha-unauthorized.json"));
        const id = decodeURIComponent(new URL(url).pathname.replace(/^\/api\/states\//, ""));
        return states[id] ? response(200, states[id]) : response(404, { message: "Entity not found." });
    };
    fetch.calls = calls;
    return fetch;
}

function fetcherWith(config, fetch, env = {}) {
    const fetcher = new HomeAssistantFetcher({ source: "homeassistant", haUrl: "http://ha.local:8123/", ...config }, { fetch, env, now: () => 1765458300000 });
    const lines = [];
    fetcher.log = (msg) => lines.push(msg);
    fetcher.error = (msg) => lines.push(msg);
    fetcher.debug = (msg) => lines.push(msg);
    fetcher.lines = lines;
    return fetcher;
}

const KW_MAP_CONFIG = {
    haEntityPrefix: "house",
    haEntities: { loadPower: ["sensor.house_load_l1", "sensor.house_load_l2", "sensor.house_load_l3"], batteryDirection: null },
};

test("default entity map follows the solax-modbus Solis keys with the 'solis' prefix", () => {
    const map = buildEntityMap({});
    assert.equal(map.pvPower, "sensor.solis_pv_total_power");
    assert.equal(map.loadPower, "sensor.solis_house_load");
    assert.equal(map.gridPower, "sensor.solis_meter_active_power");
    assert.equal(map.batteryPower, "sensor.solis_battery_power");
    assert.equal(map.batteryDirection, "sensor.solis_battery_charge_direction");
    assert.equal(map.batterySoc, "sensor.solis_battery_soc");
    assert.equal(map.inverterState, "sensor.solis_inverter_status");
    assert.equal(map.yieldToday, "sensor.solis_power_generation_today");
    assert.equal(map.yieldTotal, "sensor.solis_power_generation_total");
    assert.equal(Object.keys(map).length, Object.keys(DefaultEntityKeys).length);
});

test("prefix: a custom one, an empty one, a trailing underscore; overrides and removals", () => {
    assert.equal(buildEntityMap({ haEntityPrefix: "" }).pvPower, "sensor.pv_total_power");
    assert.equal(buildEntityMap({ haEntityPrefix: "roof_" }).pvPower, "sensor.roof_pv_total_power");
    const map = buildEntityMap({ haEntityPrefix: "house", haEntities: { loadPower: ["sensor.a", "sensor.b"], inverterState: null, bogus: "x" } });
    assert.equal(map.pvPower, "sensor.house_pv_total_power");
    assert.deepEqual(map.loadPower, ["sensor.a", "sensor.b"]);
    assert.equal(map.inverterState, null);
    assert.equal(map.bogus, undefined);
});

test("units: W, kW, MW and Wh, kWh, MWh; unavailable and unknown are missing", () => {
    assert.equal(powerWatts({ state: "1.5", attributes: { unit_of_measurement: "kW" } }), 1500);
    assert.equal(powerWatts({ state: "850", attributes: { unit_of_measurement: "W" } }), 850);
    assert.equal(powerWatts({ state: "0.002", attributes: { unit_of_measurement: "MW" } }), 2000);
    assert.equal(powerWatts({ state: "42", attributes: {} }), 42);
    assert.equal(powerWatts({ state: "unavailable", attributes: { unit_of_measurement: "kW" } }), undefined);
    assert.equal(powerWatts({ state: "unknown" }), undefined);
    assert.equal(powerWatts({ state: "abc" }), undefined);
    assert.equal(powerWatts(null), undefined);
    assert.equal(energyKwh({ state: "2150", attributes: { unit_of_measurement: "Wh" } }), 2.15);
    assert.equal(energyKwh({ state: "9.8765", attributes: { unit_of_measurement: "MWh" } }), 9876.5);
});

test("inverter status strings from solax-modbus; fault descriptions are faults", () => {
    assert.equal(inverterState({ state: "Generating" }), "INVERTER_GENERATING");
    assert.equal(inverterState({ state: "Normal Running" }), "INVERTER_GENERATING");
    assert.equal(inverterState({ state: "Waiting" }), "INVERTER_WAITING");
    assert.equal(inverterState({ state: "Soft Run" }), "INVERTER_STARTING");
    assert.equal(inverterState({ state: "Bypass Grid Running" }), "INVERTER_BYPASS");
    assert.equal(inverterState({ state: "Grid Off" }), "INVERTER_GRID_OFF");
    assert.equal(inverterState({ state: "No-Grid" }), "INVERTER_GRID_OFF");
    assert.equal(inverterState({ state: "Grid Overvoltage" }), "INVERTER_FAULT");
    assert.equal(inverterState({ state: "Fan Fault" }), "INVERTER_FAULT");
    assert.equal(inverterState({ state: "Something new" }), "INVERTER_UNKNOWN");
    assert.equal(inverterState({ state: "unavailable" }), undefined);
    assert.equal(inverterState(null), undefined);
});

test("battery sign: the direction entity decides; without it the signed value; invert flips", () => {
    assert.equal(batteryWatts(1200, 0), 1200);
    assert.equal(batteryWatts(-1200, 0), 1200);
    assert.equal(batteryWatts(1200, 1), -1200);
    assert.equal(batteryWatts(-400, undefined), -400);
    assert.equal(batteryWatts(400, undefined, true), -400);
    assert.equal(batteryWatts(400, 1, true), 400);
    assert.equal(batteryWatts(0, 1), 0);
    assert.equal(batteryWatts(undefined, 0), undefined);
});

test("W entities map to the cloud data shape and signs", () => {
    const data = mapEntities(buildEntityMap({}), fixture("ha-states.json"));
    assert.equal(data.inverter.pvPower, 7200);
    assert.equal(data.inverter.inverterState, "INVERTER_GENERATING");
    assert.equal(data.load.loadPower, 2350);
    assert.equal(data.powerMeter.activePower, 3100);
    assert.equal(data.battery.batteryChargeDischargePower, 1200); // direction 0 = charging
    assert.equal(data.battery.batterySoc, 76);
    assert.deepEqual(data.yield, { today: 41.3, cumulative: 12840 });
});

test("a direction of 1 turns the battery power into a discharge", () => {
    const states = JSON.parse(JSON.stringify(fixture("ha-states.json")));
    states["sensor.solis_battery_charge_direction"].state = "1";
    assert.equal(mapEntities(buildEntityMap({}), states).battery.batteryChargeDischargePower, -1200);
});

test("kW entities, a custom prefix, a summed per-phase load, a fault and sign overrides", () => {
    const map = buildEntityMap(KW_MAP_CONFIG);
    const states = fixture("ha-states-kw.json");
    const data = mapEntities(map, states);
    assert.equal(data.inverter.pvPower, 3150);
    assert.equal(data.load.loadPower, 900); // 400 W + 0.5 kW, L3 unavailable is skipped
    assert.equal(data.powerMeter.activePower, -2300);
    assert.equal(data.battery.batteryChargeDischargePower, -900);
    assert.equal(data.battery.batterySoc, 41);
    assert.equal(data.inverter.inverterState, "INVERTER_FAULT");
    assert.deepEqual(data.yield, { today: 2.15, cumulative: 9876.5 });

    const flipped = mapEntities(map, states, { invertBatteryPower: true, invertGridPower: true });
    assert.equal(flipped.battery.batteryChargeDischargePower, 900);
    assert.equal(flipped.powerMeter.activePower, 2300);
});

test("poll reads every mapped entity with the bearer token and emits DATA", async () => {
    const fetch = fakeHa(fixture("ha-states.json"));
    const fetcher = fetcherWith({}, fetch, { HA_TOKEN: TOKEN });
    const payloads = [];
    fetcher.on("DATA", (data) => payloads.push(data));
    assert.equal(await fetcher.poll(), 30000);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].inverter.pvPower, 7200);
    assert.equal(payloads[0].battery.batteryChargeDischargePower, 1200);
    assert.equal(payloads[0].lastUpdate, 1765458300000);
    assert.equal(fetch.calls.length, 9);
    assert.ok(fetch.calls.every((call) => call.url.startsWith("http://ha.local:8123/api/states/sensor.solis_")));
    assert.ok(fetch.calls.every((call) => call.options.method === "GET"));
});

test("haInvertBatteryPower and haInvertGridPower reach the mapping", async () => {
    const fetcher = fetcherWith({ ...KW_MAP_CONFIG, haInvertBatteryPower: true, haInvertGridPower: true }, fakeHa(fixture("ha-states-kw.json")), { HA_TOKEN: TOKEN });
    let data = null;
    fetcher.on("DATA", (payload) => { data = payload; });
    await fetcher.poll();
    assert.equal(data.battery.batteryChargeDischargePower, 900);
    assert.equal(data.powerMeter.activePower, 2300);
});

test("yield entities are skipped when showData.yield is false", async () => {
    const fetch = fakeHa(fixture("ha-states.json"));
    const fetcher = fetcherWith({ showData: { yield: false } }, fetch, { HA_TOKEN: TOKEN });
    await fetcher.poll();
    assert.equal(fetch.calls.length, 7);
    assert.equal(fetcher.data.yield, undefined);
});

test("every entity unavailable: SOLIS_HA_NO_DATA", async () => {
    const fetcher = fetcherWith({}, fakeHa(fixture("ha-states-unavailable.json")), { HA_TOKEN: TOKEN });
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    await fetcher.poll();
    assert.deepEqual(errors, [State.NO_DATA]);
});

test("missing entities (404) count as unavailable, not as an error", async () => {
    const states = { "sensor.solis_pv_total_power": fixture("ha-states.json")["sensor.solis_pv_total_power"] };
    const fetcher = fetcherWith({}, fakeHa(states), { HA_TOKEN: TOKEN });
    let data = null;
    fetcher.on("DATA", (payload) => { data = payload; });
    await fetcher.poll();
    assert.equal(data.inverter.pvPower, 7200);
    assert.equal(data.battery.batterySoc, undefined);
    assert.equal(data.battery.batteryChargeDischargePower, undefined);
});

test("unauthorized: SOLIS_HA_AUTH_ERROR with a doubled backoff", async () => {
    const fetcher = fetcherWith({}, fakeHa(fixture("ha-states.json")), { HA_TOKEN: "wrong-token" });
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    assert.equal(await fetcher.poll(), 60000);
    assert.deepEqual(errors, [State.AUTH_ERROR]);
    assert.ok(!fetcher.lines.join("\n").includes("wrong-token"));
});

test("unreachable and server errors: SOLIS_HA_UNREACHABLE", async () => {
    for (const options of [{ unreachable: true }, { status: 502 }]) {
        const fetcher = fetcherWith({}, fakeHa({}, options), { HA_TOKEN: TOKEN });
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        await fetcher.poll();
        assert.deepEqual(errors, [State.UNREACHABLE]);
    }
});

test("no token: SOLIS_HA_NO_TOKEN and no request; no URL: SOLIS_CONFIG_ERROR", async () => {
    const fetch = fakeHa({});
    const fetcher = fetcherWith({ haToken: "**SECRET_HA_TOKEN**" }, fetch, {});
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    assert.equal(await fetcher.poll(), null);
    assert.deepEqual(errors, [State.NO_TOKEN]);
    assert.equal(fetch.calls.length, 0);

    const noUrl = new HomeAssistantFetcher({ haToken: TOKEN }, { fetch, env: {} });
    noUrl.error = () => {};
    const noUrlErrors = [];
    noUrl.on("ERROR", (state) => noUrlErrors.push(state));
    assert.equal(await noUrl.poll(), null);
    assert.deepEqual(noUrlErrors, [State.CONFIG_ERROR]);
});

test("token order: environment variable, then file, then config; never in emitted data or logs", async () => {
    const readFile = () => "file-token\n";
    const fromEnv = new HomeAssistantFetcher({ haUrl: "http://x", haTokenEnv: "MY_HA", haTokenFile: "/x", haToken: "cfg" }, { env: { MY_HA: "env-token" }, readFile });
    assert.equal(fromEnv.token, "env-token");
    const fromFile = new HomeAssistantFetcher({ haUrl: "http://x", haTokenFile: "/x", haToken: "cfg" }, { env: {}, readFile });
    assert.equal(fromFile.token, "file-token");
    const fromConfig = new HomeAssistantFetcher({ haUrl: "http://x", haToken: "cfg" }, { env: {} });
    assert.equal(fromConfig.token, "cfg");

    for (const states of [fixture("ha-states.json"), fixture("ha-states-unavailable.json")]) {
        const fetcher = fetcherWith({ debug: true }, fakeHa(states), { HA_TOKEN: TOKEN });
        const emitted = [];
        fetcher.on("DATA", (data) => emitted.push(JSON.stringify(data)));
        fetcher.on("ERROR", (state) => emitted.push(state));
        await fetcher.poll();
        assert.ok(emitted.length > 0);
        assert.ok(!emitted.join("\n").includes(TOKEN));
        assert.ok(!fetcher.lines.join("\n").includes(TOKEN));
    }
});

test("update interval: 30 s default, 10 s floor", () => {
    assert.equal(new HomeAssistantFetcher({}, { env: {} }).updateInterval, 30000);
    assert.equal(new HomeAssistantFetcher({ updateInterval: 2000 }, { env: {} }).updateInterval, 10000);
});

test("source selection", () => {
    const { createFetcher } = require("../sources");
    const { SolisCloudFetcher } = require("../SolisCloudFetcher");
    const { ModbusFetcher } = require("../ModbusFetcher");
    assert.ok(createFetcher({}) instanceof SolisCloudFetcher);
    assert.ok(createFetcher({ source: "cloud" }) instanceof SolisCloudFetcher);
    assert.ok(createFetcher({ source: "modbus", host: "x" }) instanceof ModbusFetcher);
    assert.ok(createFetcher({ source: "homeassistant" }) instanceof HomeAssistantFetcher);
    const original = console.error;
    const errors = [];
    console.error = (msg) => errors.push(msg);
    try {
        assert.ok(createFetcher({ source: "nope" }) instanceof SolisCloudFetcher);
    } finally {
        console.error = original;
    }
    assert.match(errors.join("\n"), /Unknown source "nope", using cloud/);
});
