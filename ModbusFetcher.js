"use strict";
/* Magic Mirror
 * Module: MMM-Solis - local Modbus source
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 *
 * Solis hybrid inverters (S6-EH3P..K-H and the other RHI / S5 / S6 hybrids) expose their
 * live values as INPUT registers (function code 0x04) in the 33000 block. Every register
 * used below is defined the same way in three public integrations:
 *   - homeassistant-solax-modbus, plugin_solis.py (https://github.com/wills106/homeassistant-solax-modbus)
 *   - Pho3niX90/solis_modbus, sensor_data/hybrid_sensors.py (https://github.com/Pho3niX90/solis_modbus)
 *   - fboundy/ha_solis_modbus, solis.yaml (https://github.com/fboundy/ha_solis_modbus)
 * 32-bit values are big-endian: the FIRST address holds the HIGH word (solax-modbus
 * order32="big"). Read-only: nothing is ever written.
 *
 * Transports: Modbus TCP or RTU over TCP to an RS485 gateway (host / port), or RTU on a
 * USB RS485 adapter plugged into the mirror (protocol "rtu", device / baudRate).
 */
const { Poller, backoff } = require("./Poller");
const { ModbusClient, ModbusError, Protocols } = require("./ModbusClient");
const { SerialState, validateDevice, validateBaudRate, DEFAULT_DEVICE, DEFAULT_BAUD_RATE } = require("./SerialPort");

const State = {
    CONFIG_ERROR: "SOLIS_CONFIG_ERROR",
    UNREACHABLE: "SOLIS_MODBUS_UNREACHABLE",
    MODBUS_ERROR: "SOLIS_MODBUS_ERROR",
    USB_NOT_FOUND: SerialState.NOT_FOUND,
    USB_PERMISSION: SerialState.PERMISSION,
    USB_NO_ANSWER: SerialState.NO_ANSWER,
    USB_DISCONNECTED: SerialState.DISCONNECTED,
    USB_SETUP_ERROR: SerialState.SETUP_ERROR,
};

const DEFAULT_UPDATE_INTERVAL = 30 * 1000;
const MIN_UPDATE_INTERVAL = 5 * 1000;
const DEFAULT_MAX_READ = 40; // solax-modbus plugin_solis block_size=40
const DEFAULT_PORT = 502;
const DEFAULT_UNIT_ID = 1; // Solis default slave address (Pho3niX90/solis_modbus probes unit 1, fboundy uses slave: 1)
const DEFAULT_REQUEST_GAP = 200; // ms between two requests on the same connection

// A register value: one address (16 bit) or two (32 bit, first address = HIGH word).
function input(addresses, scale = 1, signed = false) {
    return { kind: "input", addresses: [].concat(addresses), scale, signed };
}

// The register map of the Solis hybrid 33000 block.
const Registers = {
    total: input([33029, 33030]), // U32, kWh, "Power Generation Total"
    today: input(33035, 0.1), // U16, 0.1 kWh, "Power Generation Today"
    pv: input([33057, 33058]), // U32, W, "PV Total Power" (DC side)
    status: input(33095), // U16, inverter status code
    grid: input([33130, 33131], 1, true), // S32, W, "Meter Active Power"
    batteryDirection: input(33135), // U16, 0 = charging, 1 = discharging
    soc: input(33139), // U16, %
    load: input(33147), // U16, W, "House Load"
    battery: input([33149, 33150], 1, true), // S32, W, "Battery Power"
};

// Status codes from the "Inverter Status" table of solax-modbus plugin_solis.py.
// 0x1000 (4096) and above are grid, DC or device faults.
const StatusCodes = {
    0: "INVERTER_WAITING",
    1: "INVERTER_STARTING", // Open Operating
    2: "INVERTER_STARTING", // Soft Run
    3: "INVERTER_GENERATING",
    4: "INVERTER_BYPASS", // Bypass Inverter Running
    5: "INVERTER_BYPASS", // Bypass Inverter Sync
    6: "INVERTER_BYPASS", // Bypass Grid Running
    15: "INVERTER_GENERATING", // Normal Running
    4100: "INVERTER_GRID_OFF", // Grid Off
    4117: "INVERTER_GRID_OFF", // No-Grid
};

function decodeStatus(code) {
    if (code === undefined) return undefined;
    if (StatusCodes[code]) return StatusCodes[code];
    if (code >= 0x1000) return "INVERTER_FAULT";
    return "INVERTER_UNKNOWN";
}

// Combine 16-bit words into one integer. words[0] is the HIGH word.
function combineWords(words, signed) {
    let value = 0n;
    words.forEach((word) => {
        value = (value << 16n) | BigInt(word & 0xffff);
    });
    if (signed) {
        const signBit = 1n << BigInt(words.length * 16 - 1);
        value = (value & (signBit - 1n)) - (value & signBit);
    }
    return Number(value);
}

// registers: { input: Map(address -> word) }, keyed by the documented address
function readSpec(registers, spec) {
    if (!spec) return undefined;
    const table = registers[spec.kind];
    const words = [];
    for (const address of spec.addresses) {
        if (!table || !table.has(address)) return undefined;
        words.push(table.get(address));
    }
    return combineWords(words, spec.signed) * spec.scale;
}

// Group the wanted addresses into reads of at most maxRead registers.
function planReads(specs = Object.values(Registers), maxRead = DEFAULT_MAX_READ) {
    const addresses = [...new Set(specs.flatMap((spec) => spec.addresses))].sort((a, b) => a - b);
    const reads = [];
    let current = null;
    for (const address of addresses) {
        if (current && address - current.start + 1 <= maxRead) {
            current.count = address - current.start + 1;
        } else {
            current = { kind: "input", start: address, count: 1 };
            reads.push(current);
        }
    }
    return reads;
}

function round(value, digits) {
    if (value === undefined) return undefined;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

// Battery power: the magnitude of 33149/50, the sign from the direction register 33135.
// Some firmware (Pho3niX90/solis_modbus notes the S6-EH3P) already reports 33149/50 signed,
// so the value is taken as a magnitude and the direction decides. Without a usable
// direction the raw signed value is kept.
function batteryWatts(power, direction) {
    if (power === undefined) return undefined;
    const magnitude = Math.abs(Math.round(power));
    if (direction === 0) return magnitude;
    if (direction === 1) return -magnitude || 0;
    return Math.round(power) || 0;
}

// Registers into the module's data shape (same as the cloud source).
// Signs follow MMM-EnergyMonitor: battery > 0 charging, grid > 0 feeding in.
function mapRegisters(registers, { invertGridPower = false } = {}) {
    const read = (name) => readSpec(registers, Registers[name]);
    const pv = read("pv");
    const grid = read("grid");
    const soc = read("soc");
    const load = read("load");

    const data = {
        inverter: { inverterState: decodeStatus(read("status")), pvPower: pv === undefined ? undefined : Math.max(0, Math.round(pv)) },
        battery: {
            batterySoc: soc === undefined ? undefined : Math.max(0, Math.min(100, soc)),
            batteryChargeDischargePower: batteryWatts(read("battery"), read("batteryDirection")),
        },
        powerMeter: { activePower: grid === undefined ? undefined : (invertGridPower ? -Math.round(grid) : Math.round(grid)) || 0 },
        load: { loadPower: load === undefined ? undefined : Math.round(load) },
    };
    const today = read("today");
    const total = read("total");
    data.yield = today === undefined && total === undefined ? undefined : { today: round(today, 2), cumulative: round(total, 2) };
    return data;
}

function classifyModbusError(error) {
    if (error && error.state) return error.state;
    if (error instanceof ModbusError && error.network) return State.UNREACHABLE;
    return State.MODBUS_ERROR;
}

function validateConfig(config) {
    if (config.protocol && !Protocols.includes(config.protocol)) return `Unknown protocol "${config.protocol}", use tcp, rtu-over-tcp or rtu`;
    if (config.protocol === "rtu") {
        const problem = validateDevice(config.device == null ? DEFAULT_DEVICE : config.device)
            || validateBaudRate(config.baudRate == null ? DEFAULT_BAUD_RATE : config.baudRate);
        if (problem) return problem;
    } else if (!config.host) {
        return "modbus source needs host (or protocol \"rtu\" with a USB RS485 adapter)";
    }
    if (config.addressOffset != null && !Number.isInteger(config.addressOffset)) return "addressOffset must be a whole number (usually 0 or -1)";
    return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ModbusFetcher extends Poller {
    constructor(config, options = {}) {
        super(config, "Solis Modbus Fetcher");
        this.configError = validateConfig(config);
        this.clientOptions = {
            host: config.host,
            port: config.port || DEFAULT_PORT,
            unitId: config.unitId == null ? DEFAULT_UNIT_ID : config.unitId,
            protocol: config.protocol || "tcp",
            timeout: config.requestTimeout || 5000,
            device: config.device == null ? DEFAULT_DEVICE : config.device,
            baudRate: config.baudRate == null ? DEFAULT_BAUD_RATE : config.baudRate,
        };
        this.addressOffset = Number.isInteger(config.addressOffset) ? config.addressOffset : 0;
        this.requestGap = Math.max(0, config.requestGap == null ? DEFAULT_REQUEST_GAP : config.requestGap);
        this.invertGridPower = config.invertGridPower === true;
        this.maxRead = Math.max(1, Math.min(100, config.maxRead || DEFAULT_MAX_READ));
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        // options.createPort: the serial layer for protocol "rtu" (tests inject a fake; default: TtySerialPort)
        this.createClient = options.createClient || ((clientOptions) => new ModbusClient({ ...clientOptions, createPort: options.createPort }));
        this.sleep = options.sleep || sleep;
        this.now = options.now || (() => Date.now());
    }

    async readAll() {
        const client = this.createClient(this.clientOptions);
        const registers = { input: new Map() };
        try {
            await client.connect();
            const reads = planReads(Object.values(Registers), this.maxRead);
            for (let i = 0; i < reads.length; i++) {
                const read = reads[i];
                if (i > 0 && this.requestGap) await this.sleep(this.requestGap);
                // The wire address is the documented one plus addressOffset; values are stored by the documented one
                const values = await client.readRegisters(read.kind, read.start + this.addressOffset, read.count);
                values.forEach((value, j) => registers[read.kind].set(read.start + j, value));
            }
        } finally {
            // One connection per round: Solis loggers accept a single client, and a USB adapter
            // that was unplugged and plugged back in is simply opened again next round.
            client.close();
        }
        return registers;
    }

    async poll() {
        if (this.configError) {
            this.error(this.configError);
            this.emit("ERROR", State.CONFIG_ERROR);
            return null;
        }
        try {
            const registers = await this.readAll();
            const mapped = mapRegisters(registers, { invertGridPower: this.invertGridPower });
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
            const state = classifyModbusError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return backoff(this.updateInterval, this.failures);
        }
    }
}

module.exports = {
    ModbusFetcher,
    State,
    Registers,
    StatusCodes,
    decodeStatus,
    combineWords,
    readSpec,
    planReads,
    batteryWatts,
    mapRegisters,
    classifyModbusError,
    validateConfig,
    DEFAULT_MAX_READ,
    DEFAULT_UNIT_ID,
    DEFAULT_PORT,
    DEFAULT_REQUEST_GAP,
};
