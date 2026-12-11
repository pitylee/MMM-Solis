"use strict";
/* Magic Mirror
 * Module: MMM-Solis - minimal read-only Modbus client
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 *
 * Speaks Modbus TCP (MBAP header), RTU-over-TCP (an RTU frame with CRC, carried
 * over a plain TCP socket, as some RS485 to Ethernet adapters do) and RTU on a USB
 * RS485 adapter plugged into the mirror (protocol "rtu", see SerialPort.js). Only function
 * codes 3 (read holding registers) and 4 (read input registers) exist here: this
 * client cannot write a register.
 */
const net = require("net");
const { TtySerialPort, SerialState } = require("./SerialPort");

const FunctionCode = { holding: 3, input: 4 };
const Protocols = ["tcp", "rtu-over-tcp", "rtu"];
const MAX_REGISTERS_PER_READ = 125; // Modbus protocol limit for one read

class ModbusError extends Error {
    constructor(message, { code = null, network = false, state = null } = {}) {
        super(message);
        this.name = "ModbusError";
        this.code = code; // Modbus exception code, if the device answered with one
        this.network = network;
        if (state) this.state = state; // a more precise error state (USB adapter)
    }
}

function crc16(buffer) {
    let crc = 0xffff;
    for (const byte of buffer) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) {
            crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
        }
    }
    return crc;
}

function buildPdu(kind, address, count) {
    const functionCode = FunctionCode[kind];
    if (!functionCode) throw new ModbusError(`Unknown register type ${kind}`);
    const pdu = Buffer.alloc(5);
    pdu.writeUInt8(functionCode, 0);
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    return pdu;
}

function buildTcpFrame(transactionId, unitId, pdu) {
    const header = Buffer.alloc(7);
    header.writeUInt16BE(transactionId, 0);
    header.writeUInt16BE(0, 2); // protocol id
    header.writeUInt16BE(pdu.length + 1, 4);
    header.writeUInt8(unitId, 6);
    return Buffer.concat([header, pdu]);
}

function buildRtuFrame(unitId, pdu) {
    const body = Buffer.concat([Buffer.from([unitId]), pdu]);
    const crc = Buffer.alloc(2);
    crc.writeUInt16LE(crc16(body), 0);
    return Buffer.concat([body, crc]);
}

// Returns { length, pdu, unitId, transactionId } once a whole frame is buffered, else null
function parseTcpFrame(buffer) {
    if (buffer.length < 7) return null;
    const length = buffer.readUInt16BE(4);
    const total = 6 + length;
    if (buffer.length < total) return null;
    return {
        length: total,
        transactionId: buffer.readUInt16BE(0),
        unitId: buffer.readUInt8(6),
        pdu: buffer.subarray(7, total),
    };
}

function parseRtuFrame(buffer) {
    if (buffer.length < 3) return null;
    const functionCode = buffer.readUInt8(1);
    const total = functionCode & 0x80 ? 5 : 3 + buffer.readUInt8(2) + 2;
    if (buffer.length < total) return null;
    const expected = crc16(buffer.subarray(0, total - 2));
    if (buffer.readUInt16LE(total - 2) !== expected) {
        throw new ModbusError("CRC mismatch in RTU response");
    }
    return { length: total, unitId: buffer.readUInt8(0), pdu: buffer.subarray(1, total - 2) };
}

function parsePdu(pdu, kind, count) {
    const functionCode = pdu.readUInt8(0);
    if (functionCode === (FunctionCode[kind] | 0x80)) {
        const code = pdu.length > 1 ? pdu.readUInt8(1) : null;
        throw new ModbusError(`Modbus exception ${code}`, { code });
    }
    if (functionCode !== FunctionCode[kind]) {
        throw new ModbusError(`Unexpected function code ${functionCode}`);
    }
    const byteCount = pdu.readUInt8(1);
    if (byteCount !== count * 2 || pdu.length < 2 + byteCount) {
        throw new ModbusError(`Expected ${count} registers, got ${byteCount} bytes`);
    }
    const values = [];
    for (let i = 0; i < count; i++) values.push(pdu.readUInt16BE(2 + i * 2));
    return values;
}

class ModbusClient {
    constructor({ host, port = 502, unitId = 247, protocol = "tcp", timeout = 5000, device, baudRate, createPort } = {}) {
        if (!Protocols.includes(protocol)) throw new ModbusError(`Unknown protocol ${protocol}`);
        this.host = host;
        this.device = device;
        this.baudRate = baudRate;
        // The serial layer is injectable: anything with open(), write(buffer), close() and data / error / close events
        this.createPort = createPort || ((options) => new TtySerialPort(options));
        this.port = port;
        this.unitId = unitId;
        this.protocol = protocol;
        this.timeout = timeout;
        this.socket = null;
        this.buffer = Buffer.alloc(0);
        this.pending = null;
        this.transactionId = 0;
    }

    connect() {
        if (this.protocol === "rtu") return this.openSerial();
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: this.host, port: this.port });
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new ModbusError(`Connect to ${this.host}:${this.port} timed out`, { network: true }));
            }, this.timeout);
            socket.once("connect", () => {
                clearTimeout(timer);
                this.socket = socket;
                socket.setNoDelay(true);
                socket.on("data", (chunk) => this.onData(chunk));
                socket.on("error", (error) => this.fail(new ModbusError(error.message, { network: true })));
                socket.on("close", () => this.fail(new ModbusError("Connection closed", { network: true })));
                resolve();
            });
            socket.once("error", (error) => {
                clearTimeout(timer);
                reject(new ModbusError(`Connect to ${this.host}:${this.port} failed: ${error.code || error.message}`, { network: true }));
            });
        });
    }

    async openSerial() {
        const port = this.createPort({ device: this.device, baudRate: this.baudRate });
        await port.open();
        this.socket = port;
        port.on("data", (chunk) => this.onData(chunk));
        port.on("error", (error) => this.fail(error instanceof ModbusError ? error : new ModbusError(error.message, { network: true, state: error.state })));
        port.on("close", () => this.fail(new ModbusError(`${this.device} disconnected`, { network: true, state: SerialState.DISCONNECTED })));
    }

    fail(error) {
        if (!this.pending) return;
        const { reject, timer } = this.pending;
        this.pending = null;
        clearTimeout(timer);
        reject(error);
    }

    onData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.pending) {
            this.buffer = Buffer.alloc(0); // nothing asked: stray bytes
            return;
        }
        let frame;
        try {
            frame = this.protocol === "tcp" ? parseTcpFrame(this.buffer) : parseRtuFrame(this.buffer);
        } catch (error) {
            this.buffer = Buffer.alloc(0);
            this.fail(error);
            return;
        }
        if (!frame) return;
        this.buffer = this.buffer.subarray(frame.length);

        const { resolve, reject, kind, count, transactionId, timer } = this.pending;
        if (this.protocol === "tcp" && frame.transactionId !== transactionId) return; // a late answer to an old request
        if (frame.unitId !== this.unitId) return; // another device on the bus
        this.pending = null;
        clearTimeout(timer);
        try {
            resolve(parsePdu(frame.pdu, kind, count));
        } catch (error) {
            reject(error);
        }
    }

    readRegisters(kind, address, count) {
        if (!this.socket) return Promise.reject(new ModbusError("Not connected", { network: true, state: this.protocol === "rtu" ? SerialState.DISCONNECTED : null }));
        if (this.pending) return Promise.reject(new ModbusError("A request is already in flight"));
        if (!Number.isInteger(count) || count < 1 || count > MAX_REGISTERS_PER_READ) {
            return Promise.reject(new ModbusError(`Invalid register count ${count}`));
        }
        const pdu = buildPdu(kind, address, count);
        this.transactionId = (this.transactionId + 1) & 0xffff;
        const frame = this.protocol === "tcp" ? buildTcpFrame(this.transactionId, this.unitId, pdu) : buildRtuFrame(this.unitId, pdu);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending = null;
                this.buffer = Buffer.alloc(0);
                reject(new ModbusError(`No answer for ${kind} ${address} x${count}`, { network: true, state: this.protocol === "rtu" ? SerialState.NO_ANSWER : null }));
            }, this.timeout);
            this.pending = { resolve, reject, kind, count, transactionId: this.transactionId, timer };
            this.buffer = Buffer.alloc(0);
            this.socket.write(frame);
        });
    }

    close() {
        if (this.pending) this.fail(new ModbusError("Connection closed", { network: true }));
        if (this.socket) {
            this.socket.removeAllListeners("close");
            if (this.protocol === "rtu") {
                this.socket.removeAllListeners("data");
                this.socket.on("error", () => {}); // a late error from a closed port is not news
                this.socket.close();
            }
            else this.socket.destroy();
        }
        this.socket = null;
    }
}

module.exports = {
    ModbusClient,
    ModbusError,
    FunctionCode,
    Protocols,
    crc16,
    buildPdu,
    buildTcpFrame,
    buildRtuFrame,
    parseTcpFrame,
    parseRtuFrame,
    parsePdu,
};
