"use strict";
/* Magic Mirror
 * Module: MMM-Solis - Home Assistant source
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 *
 * Reads entity states through the Home Assistant REST API (GET /api/states/<entity_id>)
 * with a long-lived access token. The token is only used here, server side: it is never
 * sent to the front-end and never written to a log line.
 *
 * The default entity ids are the ones the homeassistant-solax-modbus integration
 * (https://github.com/wills106/homeassistant-solax-modbus, Solis plugin plugin_solis.py)
 * creates for a Solis hybrid: sensor.<prefix>_<key>, where the prefix is the name given to
 * the hub when it was added (this module assumes "solis"; set haEntityPrefix otherwise).
 */
const { Poller, resolveSecret, backoff } = require("./Poller");

const State = {
    CONFIG_ERROR: "SOLIS_CONFIG_ERROR",
    NO_TOKEN: "SOLIS_HA_NO_TOKEN",
    AUTH_ERROR: "SOLIS_HA_AUTH_ERROR",
    UNREACHABLE: "SOLIS_HA_UNREACHABLE",
    NO_DATA: "SOLIS_HA_NO_DATA",
};

const DEFAULT_UPDATE_INTERVAL = 30 * 1000;
const MIN_UPDATE_INTERVAL = 10 * 1000;
const DEFAULT_PREFIX = "solis";

// solax-modbus Solis entity keys. meter_active_power: register 33130 (+ feed-in / - import).
// battery_power: register 33149 (a magnitude on some firmware), battery_charge_direction:
// register 33135 (0 charging, 1 discharging; disabled by default in solax-modbus, used when present).
const DefaultEntityKeys = {
    pvPower: "pv_total_power",
    loadPower: "house_load",
    gridPower: "meter_active_power",
    batteryPower: "battery_power",
    batteryDirection: "battery_charge_direction",
    batterySoc: "battery_soc",
    inverterState: "inverter_status",
    yieldToday: "power_generation_today",
    yieldTotal: "power_generation_total",
};

// solax-modbus plugin_solis "Inverter Status" strings
const InverterStates = {
    "waiting": "INVERTER_WAITING",
    "open operating": "INVERTER_STARTING",
    "soft run": "INVERTER_STARTING",
    "generating": "INVERTER_GENERATING",
    "normal running": "INVERTER_GENERATING",
    "bypass inverter running": "INVERTER_BYPASS",
    "bypass inverter sync": "INVERTER_BYPASS",
    "bypass grid running": "INVERTER_BYPASS",
    "grid off": "INVERTER_GRID_OFF",
    "no-grid": "INVERTER_GRID_OFF",
};
// Every other solax-modbus status string is a fault description ("Grid Overvoltage", "Fan Fault", ...)
const FaultPattern = /fault|over|under|error|fail|abnormal|surge|reverse|unbalanced|fluctuation/;

const MissingStates = ["unavailable", "unknown", "none", ""];

class HomeAssistantError extends Error {
    constructor(message, { httpStatus = null, network = false } = {}) {
        super(message);
        this.name = "HomeAssistantError";
        this.httpStatus = httpStatus;
        this.network = network;
    }
}

// Entity map: defaults, prefixed, then per-entry overrides. An entry may be a list of
// entity ids whose values are summed (e.g. per-phase or per-string sensors).
// haEntityPrefix: unset = "solis", "" = no prefix (sensor.<key>).
function buildEntityMap(config) {
    const rawPrefix = config.haEntityPrefix == null ? DEFAULT_PREFIX : String(config.haEntityPrefix);
    const prefix = rawPrefix ? `${rawPrefix.replace(/_+$/, "")}_` : "";
    const map = {};
    for (const [name, key] of Object.entries(DefaultEntityKeys)) map[name] = `sensor.${prefix}${key}`;
    for (const [name, value] of Object.entries(config.haEntities || {})) {
        if (!(name in DefaultEntityKeys)) continue;
        map[name] = value === null || value === false ? null : value;
    }
    return map;
}

function stateNumber(entity) {
    if (!entity || entity.state == null) return undefined;
    const raw = String(entity.state).trim();
    if (MissingStates.includes(raw.toLowerCase())) return undefined;
    const number = Number(raw);
    return Number.isFinite(number) ? number : undefined;
}

function unitOf(entity) {
    const unit = entity && entity.attributes && entity.attributes.unit_of_measurement;
    return typeof unit === "string" ? unit.trim() : "";
}

// Power into W, whatever unit the entity reports (W, kW, MW). Without a unit: W.
function powerWatts(entity) {
    const value = stateNumber(entity);
    if (value === undefined) return undefined;
    const factor = { w: 1, kw: 1000, mw: 1000000 }[unitOf(entity).toLowerCase()] || 1;
    return Math.round(value * factor);
}

// Energy into kWh (Wh, kWh, MWh). Without a unit: kWh.
function energyKwh(entity) {
    const value = stateNumber(entity);
    if (value === undefined) return undefined;
    const factor = { wh: 0.001, kwh: 1, mwh: 1000 }[unitOf(entity).toLowerCase()] || 1;
    return Math.round(value * factor * 100) / 100;
}

function inverterState(entity) {
    if (!entity || entity.state == null) return undefined;
    const raw = String(entity.state).trim().toLowerCase();
    if (MissingStates.includes(raw)) return undefined;
    if (InverterStates[raw]) return InverterStates[raw];
    return FaultPattern.test(raw) ? "INVERTER_FAULT" : "INVERTER_UNKNOWN";
}

function sumOf(values) {
    const known = values.filter((value) => value !== undefined);
    return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

// Battery power, + charging. With a direction entity (0 charging, 1 discharging) the power is
// taken as a magnitude and the direction decides, as for the Modbus source; without one the
// signed value is used (solax-modbus battery_power on signed firmware: + charging).
function batteryWatts(power, direction, invert) {
    if (power === undefined) return undefined;
    let watts;
    if (direction === 0) watts = Math.abs(power);
    else if (direction === 1) watts = -Math.abs(power);
    else watts = power;
    return (invert ? -watts : watts) || 0;
}

// entities: { entity_id: state object or null }. Same data shape as the cloud source.
function mapEntities(map, entities, { invertBatteryPower = false, invertGridPower = false } = {}) {
    const lookup = (name, read) => {
        const ids = map[name] == null ? [] : [].concat(map[name]);
        return sumOf(ids.map((id) => read(entities[id])));
    };
    const pv = lookup("pvPower", powerWatts);
    const grid = lookup("gridPower", powerWatts);
    const battery = lookup("batteryPower", powerWatts);
    const direction = lookup("batteryDirection", stateNumber);
    const soc = lookup("batterySoc", stateNumber);
    const state = map.inverterState ? inverterState(entities[[].concat(map.inverterState)[0]]) : undefined;

    const data = {
        inverter: { inverterState: state, pvPower: pv === undefined ? undefined : Math.max(pv, 0) },
        battery: {
            batterySoc: soc === undefined ? undefined : Math.max(0, Math.min(100, soc)),
            batteryChargeDischargePower: batteryWatts(battery, direction, invertBatteryPower),
        },
        powerMeter: { activePower: grid === undefined ? undefined : (invertGridPower ? -grid : grid) || 0 },
        load: { loadPower: lookup("loadPower", powerWatts) },
    };
    const today = lookup("yieldToday", energyKwh);
    const total = lookup("yieldTotal", energyKwh);
    data.yield = today === undefined && total === undefined ? undefined : { today, cumulative: total };
    return data;
}

function hasAnyValue(data) {
    return [data.inverter.pvPower, data.inverter.inverterState, data.battery.batterySoc, data.battery.batteryChargeDischargePower, data.powerMeter.activePower, data.load.loadPower].some(
        (value) => value !== undefined,
    );
}

function classifyHaError(error) {
    if (error && error.state) return error.state;
    if (error && (error.httpStatus === 401 || error.httpStatus === 403)) return State.AUTH_ERROR;
    return State.UNREACHABLE;
}

class HomeAssistantFetcher extends Poller {
    constructor(config, options = {}) {
        super(config, "Solis Home Assistant Fetcher");
        this.baseUrl = config.haUrl ? String(config.haUrl).replace(/\/+$/, "") : null;
        this.entityMap = buildEntityMap(config);
        this.invert = { invertBatteryPower: config.haInvertBatteryPower === true, invertGridPower: config.haInvertGridPower === true };
        this.timeout = config.requestTimeout || 10000;
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        this.fetch = options.fetch || globalThis.fetch;
        this.now = options.now || (() => Date.now());
        this.token = resolveSecret(
            { value: config.haToken, envName: config.haTokenEnv || "HA_TOKEN", file: config.haTokenFile },
            options.env || process.env,
            options.readFile,
        );
    }

    entityIds() {
        const ids = new Set();
        for (const value of Object.values(this.entityMap)) {
            if (value != null) [].concat(value).forEach((id) => ids.add(id));
        }
        if (!this.wants("yield")) {
            [].concat(this.entityMap.yieldToday || [], this.entityMap.yieldTotal || []).forEach((id) => ids.delete(id));
        }
        return [...ids];
    }

    async getState(entityId) {
        let response;
        try {
            response = await this.fetch(`${this.baseUrl}/api/states/${encodeURIComponent(entityId)}`, {
                method: "GET",
                headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            throw new HomeAssistantError(`Request for ${entityId} failed: ${error.message}`, { network: true });
        }
        if (response.status === 404) return null; // entity does not exist: treated like unavailable
        if (!response.ok) throw new HomeAssistantError(`HTTP ${response.status} for ${entityId}`, { httpStatus: response.status });
        try {
            return await response.json();
        } catch (error) {
            throw new HomeAssistantError(`Invalid JSON for ${entityId}`, { httpStatus: response.status });
        }
    }

    async poll() {
        if (!this.baseUrl) {
            this.error("homeassistant source needs haUrl");
            this.emit("ERROR", State.CONFIG_ERROR);
            return null;
        }
        if (!this.token) {
            this.emit("ERROR", State.NO_TOKEN);
            return null;
        }
        try {
            const entities = {};
            for (const id of this.entityIds()) entities[id] = await this.getState(id);
            const mapped = mapEntities(this.entityMap, entities, this.invert);
            if (!hasAnyValue(mapped)) {
                const error = new HomeAssistantError("Every mapped entity is missing, unavailable or unknown");
                error.state = State.NO_DATA;
                throw error;
            }
            const nowSeconds = Math.floor(this.now() / 1000);
            for (const type of ["inverter", "battery", "powerMeter", "load"]) {
                this.data[type] = mapped[type];
                this.data.timestamps[type] = nowSeconds;
            }
            if (mapped.yield && this.wants("yield")) {
                this.data.yield = mapped.yield;
                this.data.timestamps.yield = nowSeconds;
            }
            this.data.lastUpdate = this.now();
            this.failures = 0;
            this.emit("DATA", this.data);
            return this.updateInterval;
        } catch (error) {
            const state = classifyHaError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return backoff(state === State.AUTH_ERROR ? this.updateInterval * 2 : this.updateInterval, this.failures);
        }
    }
}

module.exports = {
    HomeAssistantFetcher,
    HomeAssistantError,
    State,
    DefaultEntityKeys,
    buildEntityMap,
    mapEntities,
    powerWatts,
    energyKwh,
    inverterState,
    batteryWatts,
    classifyHaError,
};
