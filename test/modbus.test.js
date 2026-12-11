"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const path = require("path");

const {
    ModbusFetcher,
    State,
    Registers,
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
} = require("../ModbusFetcher");
const { ModbusClient, ModbusError, crc16, buildRtuFrame, buildTcpFrame, buildPdu, parsePdu } = require("../ModbusClient");
const { startFakeModbusServer } = require("./helpers/fakeModbusServer");

function fixture(name) {
    return require(path.join(__dirname, "fixtures", name));
}

// fixture { input: { "33139": 76 } } into the fetcher's register map
function registersOf(name) {
    const registers = { input: new Map() };
    for (const [address, value] of Object.entries(fixture(name).input || {})) registers.input.set(Number(address), value);
    return registers;
}

function tableOf(name, offset = 0) {
    const table = {};
    for (const [address, value] of Object.entries(fixture(name).input || {})) table[Number(address) + offset] = value;
    return table;
}

function quiet(fetcher) {
    fetcher.log = () => {};
    fetcher.error = () => {};
    return fetcher;
}

async function closedPort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

const noSleep = { sleep: async () => {} };

// --- register decoding ---

test("16-bit words decode signed and unsigned", () => {
    assert.equal(combineWords([0xffff], true), -1);
    assert.equal(combineWords([0xffff], false), 65535);
    assert.equal(combineWords([0x8000], true), -32768);
    assert.equal(combineWords([0x7fff], true), 32767);
});

test("32-bit values: the first address holds the high word (Solis order)", () => {
    assert.equal(combineWords([0x0001, 0x0000], false), 65536);
    assert.equal(combineWords([0x0000, 0x0001], false), 1);
    assert.equal(combineWords([0xffff, 0xfb50], true), -1200);
    assert.equal(combineWords([0xffff, 0xfb50], false), 4294966096);
    assert.equal(combineWords([0x8000, 0x0000], true), -2147483648);
});

test("scaled values and missing registers", () => {
    const registers = { input: new Map([[33035, 413], [33029, 0]]) };
    assert.equal(Math.round(readSpec(registers, Registers.today) * 10) / 10, 41.3);
    assert.equal(readSpec(registers, Registers.total), undefined); // 33030 missing
    assert.equal(readSpec(registers, undefined), undefined);
    assert.equal(readSpec({}, Registers.soc), undefined);
});

test("status codes from the solax-modbus Solis table", () => {
    assert.equal(decodeStatus(0), "INVERTER_WAITING");
    assert.equal(decodeStatus(1), "INVERTER_STARTING");
    assert.equal(decodeStatus(2), "INVERTER_STARTING");
    assert.equal(decodeStatus(3), "INVERTER_GENERATING");
    assert.equal(decodeStatus(15), "INVERTER_GENERATING");
    assert.equal(decodeStatus(5), "INVERTER_BYPASS");
    assert.equal(decodeStatus(4100), "INVERTER_GRID_OFF");
    assert.equal(decodeStatus(4117), "INVERTER_GRID_OFF");
    assert.equal(decodeStatus(4112), "INVERTER_FAULT");
    assert.equal(decodeStatus(8200), "INVERTER_FAULT");
    assert.equal(decodeStatus(99), "INVERTER_UNKNOWN");
    assert.equal(decodeStatus(undefined), undefined);
});

test("battery sign: direction 0 charging, 1 discharging, otherwise the raw signed value", () => {
    assert.equal(batteryWatts(1200, 0), 1200);
    assert.equal(batteryWatts(-1200, 0), 1200);
    assert.equal(batteryWatts(1200, 1), -1200);
    assert.equal(batteryWatts(-1200, 1), -1200);
    assert.equal(batteryWatts(0, 1), 0);
    assert.equal(batteryWatts(-300, undefined), -300);
    assert.equal(batteryWatts(300, 7), 300);
    assert.equal(batteryWatts(undefined, 0), undefined);
});

// --- mapping ---

test("a sunny day maps to the cloud data shape", () => {
    const data = mapRegisters(registersOf("modbus-s6-eh3p-day.json"));
    assert.equal(data.inverter.inverterState, "INVERTER_GENERATING");
    assert.equal(data.inverter.pvPower, 7200);
    assert.equal(data.powerMeter.activePower, 3100);
    assert.equal(data.battery.batterySoc, 76);
    assert.equal(data.battery.batteryChargeDischargePower, 1200);
    assert.equal(data.load.loadPower, 2350);
    assert.deepEqual(data.yield, { today: 41.3, cumulative: 12840 });
});

test("night: negative S32 grid import, signed battery power with direction 1, total over two words", () => {
    const data = mapRegisters(registersOf("modbus-s6-eh3p-night.json"));
    assert.equal(data.inverter.inverterState, "INVERTER_GENERATING");
    assert.equal(data.inverter.pvPower, 0);
    assert.equal(data.powerMeter.activePower, -1200);
    assert.equal(data.battery.batteryChargeDischargePower, -400);
    assert.equal(data.battery.batterySoc, 31);
    assert.equal(data.load.loadPower, 1600);
    assert.deepEqual(data.yield, { today: 41.3, cumulative: 70000 });
});

test("invertGridPower flips the meter sign", () => {
    assert.equal(mapRegisters(registersOf("modbus-s6-eh3p-day.json"), { invertGridPower: true }).powerMeter.activePower, -3100);
});

test("an empty register map leaves every value undefined", () => {
    const data = mapRegisters({ input: new Map() });
    assert.equal(data.inverter.inverterState, undefined);
    assert.equal(data.inverter.pvPower, undefined);
    assert.equal(data.battery.batteryChargeDischargePower, undefined);
    assert.equal(data.powerMeter.activePower, undefined);
    assert.equal(data.yield, undefined);
});

// --- read planning ---

test("with the default block of 40 the map is read in three requests", () => {
    assert.equal(DEFAULT_MAX_READ, 40);
    assert.deepEqual(planReads(Object.values(Registers), 40), [
        { kind: "input", start: 33029, count: 30 },
        { kind: "input", start: 33095, count: 37 },
        { kind: "input", start: 33135, count: 16 },
    ]);
});

test("reads respect maxRead and cover every register", () => {
    for (const maxRead of [1, 2, 8, 20, 100]) {
        const reads = planReads(Object.values(Registers), maxRead);
        const covered = new Set();
        for (const read of reads) {
            assert.ok(read.count >= 1 && read.count <= maxRead, `${maxRead}: ${JSON.stringify(read)}`);
            assert.equal(read.kind, "input");
            for (let i = 0; i < read.count; i++) covered.add(read.start + i);
        }
        for (const spec of Object.values(Registers)) for (const address of spec.addresses) assert.ok(covered.has(address));
    }
});

test("config validation", () => {
    assert.match(validateConfig({}), /host/);
    assert.match(validateConfig({ host: "x", protocol: "udp" }), /protocol/);
    assert.match(validateConfig({ host: "x", addressOffset: 0.5 }), /addressOffset/);
    assert.equal(validateConfig({ host: "x" }), null);
    assert.equal(validateConfig({ host: "x", protocol: "rtu-over-tcp", addressOffset: -1 }), null);
});

test("defaults: port 502, unit 1, tcp", () => {
    const fetcher = new ModbusFetcher({ host: "x" });
    assert.equal(DEFAULT_PORT, 502);
    assert.equal(DEFAULT_UNIT_ID, 1);
    assert.deepEqual(
        { port: fetcher.clientOptions.port, unitId: fetcher.clientOptions.unitId, protocol: fetcher.clientOptions.protocol },
        { port: 502, unitId: 1, protocol: "tcp" },
    );
    assert.equal(new ModbusFetcher({ host: "x", unitId: 0 }).clientOptions.unitId, 0);
});

test("error classification", () => {
    assert.equal(classifyModbusError(new ModbusError("x", { network: true })), State.UNREACHABLE);
    assert.equal(classifyModbusError(new ModbusError("exception 2")), State.MODBUS_ERROR);
    assert.equal(classifyModbusError(new Error("other")), State.MODBUS_ERROR);
});

// --- frames ---

test("RTU CRC and frames", () => {
    assert.equal(crc16(Buffer.from([0x01, 0x03, 0x00, 0x00, 0x00, 0x0a])), 0xcdc5);
    assert.deepEqual([...buildRtuFrame(1, buildPdu("holding", 0, 10))], [0x01, 0x03, 0x00, 0x00, 0x00, 0x0a, 0xc5, 0xcd]);
    // read 30 input registers from 33029 (0x8105) on unit 1
    assert.deepEqual([...buildTcpFrame(7, 1, buildPdu("input", 33029, 30))], [0, 7, 0, 0, 0, 6, 1, 4, 0x81, 0x05, 0, 30]);
    assert.throws(() => buildPdu("coil", 0, 1));
    assert.throws(() => parsePdu(Buffer.from([0x84, 0x02]), "input", 1), /exception 2/);
});

test("the client only builds read requests (function codes 3 and 4)", () => {
    assert.equal(buildPdu("holding", 1, 1)[0], 3);
    assert.equal(buildPdu("input", 1, 1)[0], 4);
    assert.equal(typeof ModbusClient.prototype.writeRegister, "undefined");
    assert.equal(typeof ModbusClient.prototype.writeRegisters, "undefined");
});

// --- fetcher with an injected client ---

function recordingClient(table, log) {
    return () => ({
        connect: async () => log.push("connect"),
        readRegisters: async (kind, start, count) => {
            log.push(`read ${kind} ${start} ${count}`);
            return Array.from({ length: count }, (_, i) => table[start + i] || 0);
        },
        close: () => log.push("close"),
    });
}

test("one connection per round, a gap between requests, closed afterwards", async () => {
    const log = [];
    const sleeps = [];
    const fetcher = quiet(new ModbusFetcher(
        { host: "x", requestGap: 250 },
        { createClient: recordingClient(tableOf("modbus-s6-eh3p-day.json"), log), sleep: async (ms) => { sleeps.push(ms); } },
    ));
    await fetcher.poll();
    assert.deepEqual(log, ["connect", "read input 33029 30", "read input 33095 37", "read input 33135 16", "close"]);
    assert.deepEqual(sleeps, [250, 250]);
});

test("requestGap 0 never sleeps", async () => {
    const sleeps = [];
    const fetcher = quiet(new ModbusFetcher({ host: "x", requestGap: 0 }, { createClient: recordingClient({}, []), sleep: async (ms) => sleeps.push(ms) }));
    await fetcher.poll();
    assert.deepEqual(sleeps, []);
});

test("addressOffset shifts the wire address; values stay keyed by the documented address", async () => {
    const log = [];
    const fetcher = quiet(new ModbusFetcher(
        { host: "x", addressOffset: -1 },
        { createClient: recordingClient(tableOf("modbus-s6-eh3p-day.json", -1), log), ...noSleep },
    ));
    let data = null;
    fetcher.on("DATA", (payload) => { data = payload; });
    await fetcher.poll();
    assert.equal(log[1], "read input 33028 30");
    assert.equal(data.battery.batterySoc, 76);
    assert.equal(data.inverter.pvPower, 7200);
});

test("the connection is closed when a read fails", async () => {
    const log = [];
    const fetcher = quiet(new ModbusFetcher({ host: "x" }, {
        createClient: () => ({
            connect: async () => log.push("connect"),
            readRegisters: async () => { throw new ModbusError("exception 2"); },
            close: () => log.push("close"),
        }),
        ...noSleep,
    }));
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    await fetcher.poll();
    assert.deepEqual(log, ["connect", "close"]);
    assert.deepEqual(errors, [State.MODBUS_ERROR]);
});

test("yield is left out when showData.yield is false", async () => {
    const fetcher = quiet(new ModbusFetcher({ host: "x", showData: { yield: false } }, { createClient: recordingClient(tableOf("modbus-s6-eh3p-day.json"), []), ...noSleep }));
    let data = null;
    fetcher.on("DATA", (payload) => { data = payload; });
    await fetcher.poll();
    assert.equal(data.yield, undefined);
    assert.equal(data.inverter.pvPower, 7200);
});

// --- client against a fake server on localhost ---

for (const protocol of ["tcp", "rtu-over-tcp"]) {
    test(`fetcher reads an S6-EH3P over ${protocol} from a fake server`, async () => {
        const server = await startFakeModbusServer({ protocol, input: tableOf("modbus-s6-eh3p-day.json") });
        try {
            const fetcher = quiet(new ModbusFetcher({ source: "modbus", host: "127.0.0.1", port: server.port, protocol, requestGap: 0 }));
            const payloads = [];
            fetcher.on("DATA", (data) => payloads.push(JSON.parse(JSON.stringify(data))));
            const delay = await fetcher.poll();
            assert.equal(delay, 30000);
            assert.equal(payloads.length, 1);
            assert.equal(payloads[0].inverter.pvPower, 7200);
            assert.equal(payloads[0].battery.batteryChargeDischargePower, 1200);
            assert.equal(payloads[0].powerMeter.activePower, 3100);
            assert.deepEqual(payloads[0].yield, { today: 41.3, cumulative: 12840 });
            assert.equal(server.requests.length, 3);
            assert.ok(server.requests.every((request) => request.functionCode === 4 && request.unit === 1 && request.count <= 40));
        } finally {
            await server.close();
        }
    });
}

test("a custom unit id and maxRead reach the wire", async () => {
    const server = await startFakeModbusServer({ unitId: 3, input: tableOf("modbus-s6-eh3p-night.json") });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, unitId: 3, maxRead: 8, requestGap: 0 }));
        let data = null;
        fetcher.on("DATA", (payload) => { data = payload; });
        await fetcher.poll();
        assert.equal(data.battery.batteryChargeDischargePower, -400);
        assert.equal(data.powerMeter.activePower, -1200);
        assert.ok(server.requests.every((request) => request.functionCode === 4 && request.unit === 3 && request.count <= 8));
    } finally {
        await server.close();
    }
});

test("a Modbus exception answer becomes SOLIS_MODBUS_ERROR with back-off", async () => {
    const server = await startFakeModbusServer({ exception: 2 });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, requestGap: 0 }));
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        const delay = await fetcher.poll();
        assert.deepEqual(errors, [State.MODBUS_ERROR]);
        assert.equal(delay, 30000);
        assert.equal(await fetcher.poll(), 60000);
    } finally {
        await server.close();
    }
});

test("nobody listening: SOLIS_MODBUS_UNREACHABLE", async () => {
    const port = await closedPort();
    const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port }));
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    await fetcher.poll();
    assert.deepEqual(errors, [State.UNREACHABLE]);
});

test("a server that never answers times out as unreachable", async () => {
    const server = await startFakeModbusServer({ silent: true });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, requestTimeout: 200 }));
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        await fetcher.poll();
        assert.deepEqual(errors, [State.UNREACHABLE]);
    } finally {
        await server.close();
    }
});

test("bad config: one SOLIS_CONFIG_ERROR and no polling", async () => {
    for (const config of [{}, { host: "127.0.0.1", protocol: "udp" }, { host: "127.0.0.1", addressOffset: "1" }]) {
        const fetcher = quiet(new ModbusFetcher(config));
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        assert.equal(await fetcher.poll(), null);
        assert.deepEqual(errors, [State.CONFIG_ERROR]);
    }
});

test("update interval: 30 s default, 5 s floor; maxRead clamped to 1..100", () => {
    assert.equal(new ModbusFetcher({ host: "x" }).updateInterval, 30000);
    assert.equal(new ModbusFetcher({ host: "x", updateInterval: 1000 }).updateInterval, 5000);
    assert.equal(new ModbusFetcher({ host: "x", maxRead: 500 }).maxRead, 100);
    assert.equal(new ModbusFetcher({ host: "x" }).maxRead, 40);
});
