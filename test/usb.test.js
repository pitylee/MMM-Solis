"use strict";
// The "rtu" transport (a USB RS485 adapter on the mirror). No real /dev device is opened
// and stty never runs: the serial layer and the system calls are fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { EventEmitter } = require("events");

const { ModbusFetcher, State, validateConfig } = require("../ModbusFetcher");
const { ModbusClient, ModbusError } = require("../ModbusClient");
const {
    TtySerialPort,
    SerialState,
    sttyArgs,
    validateDevice,
    validateBaudRate,
    openErrorState,
    runtimeErrorState,
    DEFAULT_DEVICE,
    DEFAULT_BAUD_RATE,
} = require("../SerialPort");
const { createFetcher } = require("../sources");
const { createFakeSerialPortFactory } = require("./helpers/fakeSerialPort");

function tableOf(name) {
    const table = {};
    for (const [address, value] of Object.entries(require(path.join(__dirname, "fixtures", name)).input || {})) table[Number(address)] = value;
    return table;
}

function quiet(fetcher) {
    fetcher.log = () => {};
    fetcher.error = () => {};
    return fetcher;
}

function usbFetcher(config, behaviour, sleeps = []) {
    const fake = createFakeSerialPortFactory(behaviour);
    const fetcher = quiet(new ModbusFetcher({ protocol: "rtu", ...config }, { createPort: fake.factory, sleep: async (ms) => { sleeps.push(ms); } }));
    const events = { data: [], errors: [] };
    fetcher.on("DATA", (data) => events.data.push(JSON.parse(JSON.stringify(data))));
    fetcher.on("ERROR", (state) => events.errors.push(state));
    return { fetcher, fake, events };
}

// A fake of the system calls TtySerialPort makes; records everything, touches nothing.
function fakeSystem({ openError = null, isatty = true, sttyError = null, sttyStderr = "" } = {}) {
    const calls = [];
    const stream = new EventEmitter();
    stream.destroy = () => { calls.push(["destroy"]); stream.emit("close"); };
    const system = {
        open: (device, callback) => { calls.push(["open", device]); setImmediate(() => (openError ? callback(Object.assign(new Error(openError), { code: openError })) : callback(null, 42))); },
        close: (fd, callback) => { calls.push(["close", fd]); callback(null); },
        write: (fd, buffer, callback) => { calls.push(["write", fd, [...buffer]]); callback(null); },
        execFile: (file, args, options, callback) => { calls.push(["execFile", file, args]); setImmediate(() => callback(sttyError ? Object.assign(new Error(sttyError), { code: 1 }) : null, "", sttyStderr)); },
        isatty: (fd) => { calls.push(["isatty", fd]); return isatty; },
        createReadStream: (fd) => { calls.push(["createReadStream", fd]); return stream; },
    };
    return { system, calls, stream };
}

// --- config and stty arguments ---

test("defaults: /dev/ttyUSB0 at 9600, unit 1", () => {
    assert.equal(DEFAULT_DEVICE, "/dev/ttyUSB0");
    assert.equal(DEFAULT_BAUD_RATE, 9600);
    const fetcher = new ModbusFetcher({ protocol: "rtu" });
    assert.deepEqual(
        { device: fetcher.clientOptions.device, baudRate: fetcher.clientOptions.baudRate, unitId: fetcher.clientOptions.unitId, protocol: fetcher.clientOptions.protocol },
        { device: "/dev/ttyUSB0", baudRate: 9600, unitId: 1, protocol: "rtu" },
    );
    assert.equal(validateConfig({ protocol: "rtu" }), null, "rtu needs no host");
});

test("stty arguments are an array: raw 8N1, no flow control", () => {
    assert.deepEqual(sttyArgs("/dev/ttyUSB0", 9600), ["-F", "/dev/ttyUSB0", "9600", "raw", "-echo", "cs8", "-cstopb", "-parenb", "clocal", "-crtscts"]);
    const byId = "/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0";
    assert.deepEqual(sttyArgs(byId, 19200).slice(0, 3), ["-F", byId, "19200"]);
    assert.ok(sttyArgs("/dev/ttyACM0", 9600).every((arg) => typeof arg === "string"));
});

test("a bad device path or baud rate is refused", () => {
    for (const device of ["ttyUSB0", "/tmp/ttyUSB0", "/dev/ttyUSB0; rm -rf /", "/dev/tty USB0", "/dev/../etc/passwd", "/dev/$(id)", "/dev/`id`", "", null, 5]) {
        assert.ok(validateDevice(device), `refused ${device}`);
        assert.throws(() => sttyArgs(device, 9600));
    }
    for (const baudRate of [9600.5, "9600", 0, -9600, 12345, null]) {
        assert.ok(validateBaudRate(baudRate), `refused ${baudRate}`);
        assert.throws(() => sttyArgs("/dev/ttyUSB0", baudRate));
    }
    assert.equal(validateDevice("/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"), null);
    assert.match(validateConfig({ protocol: "rtu", device: "/dev/ttyUSB0 -a" }), /device/);
    assert.match(validateConfig({ protocol: "rtu", baudRate: 9601 }), /baudRate/);
});

test("a bad device or baud rate never reaches open or stty", async () => {
    for (const options of [{ device: "/dev/ttyUSB0;reboot" }, { device: "/etc/shadow" }, { baudRate: "9600" }]) {
        const { system, calls } = fakeSystem();
        const port = new TtySerialPort({ ...options, system });
        await assert.rejects(port.open(), (error) => error.state === "SOLIS_CONFIG_ERROR");
        assert.deepEqual(calls, []);
    }
    // and the fetcher stops at the config check: no port is even created
    const { fetcher, fake, events } = usbFetcher({ device: "/dev/x y" }, {});
    assert.equal(await fetcher.poll(), null);
    assert.deepEqual(events.errors, [State.CONFIG_ERROR]);
    assert.equal(fake.log.opened.length, 0);
});

// --- TtySerialPort against fake system calls ---

test("open: fs open, a tty check, stty with the argument array, then a read stream", async () => {
    const { system, calls, stream } = fakeSystem();
    const port = new TtySerialPort({ device: "/dev/ttyUSB1", baudRate: 9600, system });
    await port.open();
    assert.deepEqual(calls, [
        ["open", "/dev/ttyUSB1"],
        ["isatty", 42],
        ["execFile", "stty", ["-F", "/dev/ttyUSB1", "9600", "raw", "-echo", "cs8", "-cstopb", "-parenb", "clocal", "-crtscts"]],
        ["createReadStream", 42],
    ]);
    const chunks = [];
    port.on("data", (chunk) => chunks.push([...chunk]));
    stream.emit("data", Buffer.from([1, 2]));
    port.write(Buffer.from([9, 8]));
    assert.deepEqual(chunks, [[1, 2]]);
    assert.deepEqual(calls.at(-1), ["write", 42, [9, 8]]);
    let closed = 0;
    port.on("close", () => closed++);
    port.close();
    assert.equal(closed, 0, "our own close is not a disconnect");
    assert.deepEqual(calls.at(-1), ["destroy"]);
});

test("open errors: missing device, no permission, not a tty, stty failing", async () => {
    const cases = [
        [{ openError: "ENOENT" }, SerialState.NOT_FOUND],
        [{ openError: "ENXIO" }, SerialState.NOT_FOUND],
        [{ openError: "EACCES" }, SerialState.PERMISSION],
        [{ openError: "EBUSY" }, SerialState.SETUP_ERROR],
        [{ isatty: false }, SerialState.SETUP_ERROR],
        [{ sttyError: "stty failed", sttyStderr: "stty: /dev/ttyUSB0: Permission denied" }, SerialState.PERMISSION],
        [{ sttyError: "stty failed", sttyStderr: "stty: /dev/ttyUSB0: Inappropriate ioctl for device" }, SerialState.SETUP_ERROR],
    ];
    for (const [behaviour, state] of cases) {
        const { system, calls } = fakeSystem(behaviour);
        const port = new TtySerialPort({ system });
        await assert.rejects(port.open(), (error) => error.state === state, JSON.stringify(behaviour));
        if (!behaviour.openError) assert.ok(calls.some(([call]) => call === "close"), "the fd is closed again");
    }
});

test("an unplugged adapter while open: EIO and a close event", async () => {
    const { system, stream } = fakeSystem();
    const port = new TtySerialPort({ system });
    await port.open();
    const errors = [];
    let closed = 0;
    port.on("error", (error) => errors.push(error.state));
    port.on("close", () => closed++);
    stream.emit("error", Object.assign(new Error("EIO"), { code: "EIO" }));
    stream.emit("close");
    assert.deepEqual(errors, [SerialState.DISCONNECTED]);
    assert.equal(closed, 1);
    assert.equal(openErrorState({ code: "EPERM" }), SerialState.PERMISSION);
    assert.equal(runtimeErrorState({ code: "ENODEV" }), SerialState.DISCONNECTED);
});

// --- the Modbus client and fetcher over a fake adapter ---

test("fetcher reads an S6-EH3P over a USB adapter, one open per round, gaps between requests", async () => {
    const sleeps = [];
    const { fetcher, fake, events } = usbFetcher({ device: "/dev/serial/by-id/usb-FTDI-if00-port0", baudRate: 19200 }, { input: tableOf("modbus-s6-eh3p-day.json") }, sleeps);
    assert.equal(await fetcher.poll(), 30000);
    assert.deepEqual(events.errors, []);
    assert.equal(events.data[0].inverter.pvPower, 7200);
    assert.equal(events.data[0].battery.batteryChargeDischargePower, 1200);
    assert.equal(events.data[0].powerMeter.activePower, 3100);
    assert.deepEqual(events.data[0].yield, { today: 41.3, cumulative: 12840 });
    assert.deepEqual(fake.log.opened, [{ device: "/dev/serial/by-id/usb-FTDI-if00-port0", baudRate: 19200 }]);
    assert.equal(fake.log.closed, 1);
    assert.equal(fake.log.requests.length, 3);
    assert.ok(fake.log.requests.every((request) => request.functionCode === 4 && request.unit === 1));
    assert.deepEqual(sleeps, [200, 200]);
});

test("an answer that arrives in pieces is put back together", async () => {
    for (const chunks of [2, 5, 200]) {
        const { fetcher, events } = usbFetcher({ requestGap: 0 }, { input: tableOf("modbus-s6-eh3p-night.json"), chunks });
        await fetcher.poll();
        assert.deepEqual(events.errors, [], `chunks ${chunks}`);
        assert.equal(events.data[0].battery.batteryChargeDischargePower, -400);
        assert.equal(events.data[0].powerMeter.activePower, -1200);
    }
});

test("a CRC error is a Modbus read error; the port is closed", async () => {
    const { fetcher, fake, events } = usbFetcher({ requestGap: 0 }, { input: tableOf("modbus-s6-eh3p-day.json"), badCrc: true, chunks: 3 });
    assert.equal(await fetcher.poll(), 30000);
    assert.deepEqual(events.errors, [State.MODBUS_ERROR]);
    assert.equal(fake.log.closed, 1);
});

test("no answer: SOLIS_USB_NO_ANSWER after requestTimeout, with back-off", async () => {
    const { fetcher, fake, events } = usbFetcher({ requestTimeout: 30 }, { silent: true });
    assert.equal(await fetcher.poll(), 30000);
    assert.equal(await fetcher.poll(), 60000);
    assert.deepEqual(events.errors, [State.USB_NO_ANSWER, State.USB_NO_ANSWER]);
    assert.equal(fake.log.closed, 2);
});

test("adapter missing, then plugged in: the next round opens it and reads", async () => {
    const { fetcher, fake, events } = usbFetcher({ requestGap: 0 }, { input: tableOf("modbus-s6-eh3p-day.json"), openError: (attempt) => (attempt === 1 ? SerialState.NOT_FOUND : null) });
    await fetcher.poll();
    assert.deepEqual(events.errors, [State.USB_NOT_FOUND]);
    assert.equal(await fetcher.poll(), 30000);
    assert.equal(events.data.length, 1);
    assert.equal(fake.log.opened.length, 2);
});

test("no permission: SOLIS_USB_PERMISSION (the dialout group)", async () => {
    const { fetcher, events } = usbFetcher({}, { openError: SerialState.PERMISSION });
    await fetcher.poll();
    assert.deepEqual(events.errors, [State.USB_PERMISSION]);
});

test("unplugged mid-round: SOLIS_USB_DISCONNECTED, then reopened and read on replug", async () => {
    const { fetcher, fake, events } = usbFetcher({ requestGap: 0 }, { input: tableOf("modbus-s6-eh3p-day.json"), unplugAfter: 2 });
    await fetcher.poll();
    assert.deepEqual(events.errors, [State.USB_DISCONNECTED]);
    assert.equal(fake.log.closed, 1);
    await fetcher.poll();
    assert.equal(events.data.length, 1);
    assert.equal(events.data[0].inverter.pvPower, 7200);
    assert.equal(fake.log.opened.length, 2);
});

test("the client refuses a read once the port is gone", async () => {
    const fake = createFakeSerialPortFactory({});
    const client = new ModbusClient({ protocol: "rtu", unitId: 1, device: "/dev/ttyUSB0", baudRate: 9600, createPort: fake.factory });
    await client.connect();
    client.close();
    await assert.rejects(client.readRegisters("input", 33029, 2), (error) => error instanceof ModbusError && error.state === SerialState.DISCONNECTED);
});

test('source "usb" is the modbus source on a USB adapter', () => {
    const fetcher = createFetcher({ source: "usb", protocol: "tcp", device: "/dev/ttyUSB1" });
    assert.ok(fetcher instanceof ModbusFetcher);
    assert.equal(fetcher.clientOptions.protocol, "rtu");
    assert.equal(fetcher.clientOptions.device, "/dev/ttyUSB1");
    assert.equal(fetcher.configError, null);
});
