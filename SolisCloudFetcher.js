"use strict";
/* Magic Mirror
 * Module: MMM-Solis - SolisCloud Platform API v2 fetcher
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 *
 * Sources, both open implementations of the same API:
 *   - hultenvp/soliscloud_api (https://github.com/hultenvp/soliscloud_api), client.py
 *   - hultenvp/solis-sensor (https://github.com/hultenvp/solis-sensor), soliscloud_api.py
 *
 * Every call is a POST with a JSON body, signed like this:
 *   Content-MD5   = base64(md5(body))
 *   Date          = UTC, "Tue, 01 Dec 2026 10:00:00 GMT"
 *   Authorization = "API " + keyId + ":" + base64(HMAC-SHA1(keySecret,
 *                   "POST\n" + Content-MD5 + "\n" + "application/json\n" + Date + "\n" + path))
 *
 * The key id and secret are only ever used here, server side, to sign requests.
 * They are never emitted to the front-end and never written to a log line.
 */
const crypto = require("crypto");
const { Poller, resolveSecret, MAX_BACKOFF } = require("./Poller");

const DEFAULT_BASE_URL = "https://www.soliscloud.com:13333";

const Paths = {
    inverterList: "/v1/api/inverterList",
    inverterDetail: "/v1/api/inverterDetail",
};

// soliscloud_api throttles every call to 2 per second; solis-sensor waits 1 s between
// calls "to avoid 502". One detail call per round is enough for every value shown here.
const MIN_UPDATE_INTERVAL = 60 * 1000;
const DEFAULT_UPDATE_INTERVAL = 5 * 60 * 1000;
const CALL_GAP = 1000;

const State = {
    NO_API_KEY: "SOLIS_NO_API_KEY",
    AUTH_ERROR: "SOLIS_AUTH_ERROR",
    CLOCK_ERROR: "SOLIS_CLOCK_ERROR",
    RATE_LIMITED: "SOLIS_RATE_LIMITED",
    UNREACHABLE: "SOLIS_UNREACHABLE",
    NO_DEVICE: "SOLIS_NO_DEVICE",
    API_ERROR: "SOLIS_API_ERROR",
};

// inverterDetail "state" (soliscloud_api types.py: ONLINE 1, OFFLINE 2, ALARM 3)
const InverterState = {
    1: "INVERTER_ONLINE",
    2: "INVERTER_OFFLINE",
    3: "INVERTER_ALARM",
};

// Highest MPPT string index the API reports (pow1 .. pow32)
const MAX_STRINGS = 32;

class SolisApiError extends Error {
    constructor(message, { code = null, httpStatus = null, network = false } = {}) {
        super(message);
        this.name = "SolisApiError";
        this.code = code;
        this.httpStatus = httpStatus;
        this.network = network;
    }
}

function contentMd5(body) {
    return crypto.createHash("md5").update(body, "utf8").digest("base64");
}

// RFC 1123 date in GMT, as Python's strftime("%a, %d %b %Y %H:%M:%S GMT") on a UTC time
function httpDate(timestamp) {
    return new Date(timestamp).toUTCString();
}

function buildSignature(keySecret, md5, date, path) {
    const text = `POST\n${md5}\napplication/json\n${date}\n${path}`;
    return crypto.createHmac("sha1", keySecret).update(text, "utf8").digest("base64");
}

// body: the exact JSON string that is sent (the MD5 is computed over it)
function buildHeaders(path, body, keyId, keySecret, timestamp) {
    const md5 = contentMd5(body);
    const date = httpDate(timestamp);
    return {
        "Content-MD5": md5,
        "Content-Type": "application/json",
        Date: date,
        Authorization: `API ${keyId}:${buildSignature(keySecret, md5, date, path)}`,
    };
}

function classifyError(error) {
    if (!error) return State.API_ERROR;
    if (error.state && Object.values(State).includes(error.state)) return error.state;
    // solis-sensor: HTTP 408 means the request Date is too far from the server clock
    if (error.httpStatus === 408) return State.CLOCK_ERROR;
    if (error.httpStatus === 429 || /too (many|frequent)|frequen|rate limit/i.test(error.message || "")) return State.RATE_LIMITED;
    if (error.httpStatus === 401 || error.httpStatus === 403) return State.AUTH_ERROR;
    if (error.code != null && /sign|auth|key|permission|denied/i.test(error.message || "")) return State.AUTH_ERROR;
    if (error.network || (error.httpStatus != null && error.httpStatus >= 500)) return State.UNREACHABLE;
    if (error.name === "AbortError" || error.name === "TimeoutError" || error.name === "TypeError") return State.UNREACHABLE;
    return State.API_ERROR;
}

function toNumber(value) {
    const number = typeof value === "number" ? value : parseFloat(value);
    return Number.isFinite(number) ? number : undefined;
}

// Power into W. The API pairs a value with a unit string (pac / pacStr): "W" or "kW".
// solis-sensor _fix_units: "kW" is multiplied by 1000. Without a unit: W.
function powerWatts(value, unit) {
    const number = toNumber(value);
    if (number === undefined) return undefined;
    const factor = { w: 1, kw: 1000, mw: 1000000 }[String(unit || "").trim().toLowerCase()] || 1;
    return Math.round(number * factor);
}

// Energy into kWh ("kWh", "MWh", "GWh"; solis-sensor _fix_units). Without a unit: kWh.
function energyKwh(value, unit) {
    const number = toNumber(value);
    if (number === undefined) return undefined;
    const factor = { wh: 0.001, kwh: 1, mwh: 1000, gwh: 1000000 }[String(unit || "").trim().toLowerCase()] || 1;
    return Math.round(number * factor * 100) / 100;
}

function getInverterState(value) {
    const number = toNumber(value);
    if (number === undefined) return undefined;
    return InverterState[number] || "INVERTER_UNKNOWN";
}

// DC power of the PV strings: the sum of pow1..pow32 (W). Falls back to undefined when the
// detail carries no string power at all.
function stringPower(detail) {
    let sum;
    for (let i = 1; i <= MAX_STRINGS; i++) {
        const value = powerWatts(detail[`pow${i}`], "W");
        if (value !== undefined) sum = (sum || 0) + Math.max(0, value);
    }
    return sum;
}

// Map the /v1/api/inverterDetail data into the module's data shape.
// Signs follow MMM-EnergyMonitor: battery > 0 charging, < 0 discharging;
// grid > 0 feeding into the grid, < 0 drawing from the grid.
function mapDetail(detail, { invertGridPower = false } = {}) {
    if (!detail || typeof detail !== "object") return null;
    const data = { inverter: {}, battery: {}, powerMeter: {}, load: {} };

    const ac = powerWatts(detail.pac, detail.pacStr);
    const dc = stringPower(detail);
    data.inverter.inverterState = getInverterState(detail.state);
    data.inverter.pvPower = dc !== undefined ? dc : ac === undefined ? undefined : Math.max(0, ac);
    data.inverter.activePower = ac;

    const soc = toNumber(detail.batteryCapacitySoc);
    data.battery.batterySoc = soc === undefined ? undefined : Math.max(0, Math.min(100, soc));
    // batteryPower may come unsigned: solis-sensor copies the sign of storageBatteryCurrent
    // onto it (hultenvp/solis-sensor#158). Negative current = discharging.
    const battery = powerWatts(detail.batteryPower, detail.batteryPowerStr);
    if (battery !== undefined) {
        const current = toNumber(detail.storageBatteryCurrent);
        const signed = current === undefined || current === 0 ? battery : Math.sign(current) * Math.abs(battery);
        data.battery.batteryChargeDischargePower = signed || 0;
    }

    const grid = powerWatts(detail.psum, detail.psumStr);
    if (grid !== undefined) data.powerMeter.activePower = (invertGridPower ? -grid : grid) || 0;

    data.load.loadPower = powerWatts(detail.familyLoadPower, detail.familyLoadPowerStr);

    const today = energyKwh(detail.eToday, detail.eTodayStr);
    const total = energyKwh(detail.eTotal, detail.eTotalStr);
    data.yield = today === undefined && total === undefined ? undefined : { today, cumulative: total };

    const time = toNumber(detail.dataTimestamp);
    data.deviceTime = time === undefined ? undefined : new Date(time).toISOString();
    return data;
}

function nextDelay(updateInterval, failures, state) {
    if (!failures) return updateInterval;
    const slow = [State.RATE_LIMITED, State.AUTH_ERROR, State.CLOCK_ERROR];
    const base = slow.includes(state) ? updateInterval * 2 : updateInterval;
    return Math.min(MAX_BACKOFF, base * 2 ** (failures - 1));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SolisCloudFetcher extends Poller {
    constructor(config, options = {}) {
        super(config, "Solis Cloud Fetcher");
        this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
        this.inverterSn = config.inverterSn ? String(config.inverterSn) : null;
        this.inverterId = config.inverterId ? String(config.inverterId) : null;
        this.invertGridPower = config.invertGridPower === true;
        this.timeout = config.requestTimeout || 15000;
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        this.callGap = options.callGap == null ? CALL_GAP : options.callGap;

        this.fetch = options.fetch || globalThis.fetch;
        this.now = options.now || (() => Date.now());
        this.sleep = options.sleep || sleep;
        const env = options.env || process.env;
        this.keyId = resolveSecret({ value: config.keyId, envName: config.keyIdEnv || "SOLIS_KEY_ID", file: config.keyIdFile }, env, options.readFile);
        this.keySecret = resolveSecret(
            { value: config.keySecret, envName: config.keySecretEnv || "SOLIS_KEY_SECRET", file: config.keySecretFile },
            env,
            options.readFile,
        );
        this.lastCall = 0;
    }

    async request(path, payload) {
        // Keep at least callGap between two calls (SolisCloud answers bursts with errors)
        const wait = this.lastCall + this.callGap - this.now();
        if (this.lastCall && wait > 0) await this.sleep(wait);
        this.lastCall = this.now();

        const body = JSON.stringify(payload);
        let response;
        try {
            response = await this.fetch(`${this.baseUrl}${path}`, {
                method: "POST",
                headers: buildHeaders(path, body, this.keyId, this.keySecret, this.now()),
                body,
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            throw new SolisApiError(`Request to ${path} failed: ${error.message}`, { network: true });
        }

        if (!response.ok) {
            throw new SolisApiError(`HTTP ${response.status} from ${path}`, { httpStatus: response.status });
        }

        let json;
        try {
            json = await response.json();
        } catch (error) {
            throw new SolisApiError(`Invalid JSON from ${path}`, { httpStatus: response.status });
        }

        // Success is code "0" (a string); soliscloud_api raises on anything else
        if (!json || String(json.code) !== "0") {
            const code = json && json.code != null ? String(json.code) : null;
            throw new SolisApiError(`code ${code} from ${path}${json && json.msg ? `: ${json.msg}` : ""}`, { code });
        }
        return json.data;
    }

    async resolveInverter() {
        if (this.inverterSn || this.inverterId) return;
        const data = await this.request(Paths.inverterList, { pageNo: 1, pageSize: 20 });
        const records = data && data.page && Array.isArray(data.page.records) ? data.page.records : [];
        const first = records.find((record) => record && (record.sn || record.id));
        if (!first) {
            const error = new SolisApiError("No inverter on this SolisCloud account");
            error.state = State.NO_DEVICE;
            throw error;
        }
        this.inverterSn = first.sn ? String(first.sn) : null;
        this.inverterId = first.id ? String(first.id) : null;
        this.log(`Using the first inverter of the account (${records.length} found).`);
    }

    detailBody() {
        const body = {};
        if (this.inverterId) body.id = this.inverterId;
        if (this.inverterSn) body.sn = this.inverterSn;
        return body;
    }

    // One polling round. Returns the delay until the next round.
    async poll() {
        if (!this.keyId || !this.keySecret) {
            this.emit("ERROR", State.NO_API_KEY);
            return null; // nothing to poll without credentials
        }

        try {
            await this.resolveInverter();
            const detail = await this.request(Paths.inverterDetail, this.detailBody());
            const mapped = mapDetail(detail, { invertGridPower: this.invertGridPower });
            if (!mapped) {
                const error = new SolisApiError("Empty inverter detail");
                error.state = State.NO_DEVICE;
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
            this.data.deviceTime = mapped.deviceTime;
            this.data.lastUpdate = this.now();
            this.failures = 0;
            this.emit("DATA", this.data);
            return this.updateInterval;
        } catch (error) {
            const state = classifyError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return nextDelay(this.updateInterval, this.failures, state);
        }
    }
}

module.exports = {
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
    DEFAULT_UPDATE_INTERVAL,
    MIN_UPDATE_INTERVAL,
    MAX_BACKOFF,
    CALL_GAP,
};
