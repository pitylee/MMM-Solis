"use strict";
// A fake USB RS485 adapter for the "rtu" transport tests: no /dev device is ever opened.
// It answers RTU read requests from a register table, and can split the answer into
// pieces, corrupt its CRC, stay silent, fail to open, or be "unplugged" mid-round.
const { EventEmitter } = require("events");
const { crc16 } = require("../../ModbusClient");
const { SerialError } = require("../../SerialPort");

function rtuAnswer(request, { unitId = 1, input = {}, holding = {}, exception = null }) {
    const functionCode = request.readUInt8(1);
    const address = request.readUInt16BE(2);
    const count = request.readUInt16BE(4);
    let pdu;
    if (exception !== null || (functionCode !== 3 && functionCode !== 4)) {
        pdu = Buffer.from([functionCode | 0x80, exception === null ? 1 : exception]);
    } else {
        const table = functionCode === 3 ? holding : input;
        pdu = Buffer.alloc(2 + count * 2);
        pdu.writeUInt8(functionCode, 0);
        pdu.writeUInt8(count * 2, 1);
        for (let i = 0; i < count; i++) pdu.writeUInt16BE((table[address + i] || 0) & 0xffff, 2 + i * 2);
    }
    const body = Buffer.concat([Buffer.from([unitId]), pdu]);
    const crc = Buffer.alloc(2);
    crc.writeUInt16LE(crc16(body), 0);
    return { functionCode, address, count, unit: request.readUInt8(0), frame: Buffer.concat([body, crc]) };
}

// behaviour: { input, unitId, exception, chunks (split each answer into this many pieces),
//   badCrc, silent, openError (a SerialError state or an fs-like code), unplugAfter (requests) }
function createFakeSerialPortFactory(behaviour = {}) {
    const log = { opened: [], closed: 0, requests: [] };
    const factory = (options) => {
        const port = new EventEmitter();
        let open = false;
        port.open = async () => {
            log.opened.push({ ...options });
            const failure = typeof behaviour.openError === "function" ? behaviour.openError(log.opened.length) : behaviour.openError;
            if (failure) throw new SerialError(`fake open failed`, failure);
            open = true;
        };
        port.write = (buffer) => {
            if (!open) throw new Error("write on a closed fake port");
            if (buffer.length !== 8 || buffer.readUInt16LE(6) !== crc16(buffer.subarray(0, 6))) throw new Error("bad request frame");
            const answer = rtuAnswer(buffer, behaviour);
            log.requests.push({ functionCode: answer.functionCode, address: answer.address, count: answer.count, unit: answer.unit });
            if (behaviour.unplugAfter && log.requests.length >= behaviour.unplugAfter) {
                behaviour.unplugAfter = 0; // only once: the next open works again
                setImmediate(() => {
                    open = false;
                    port.emit("close");
                });
                return;
            }
            if (behaviour.silent) return;
            const frame = Buffer.from(answer.frame);
            if (behaviour.badCrc) frame[frame.length - 1] ^= 0xff;
            const pieces = Math.max(1, behaviour.chunks || 1);
            const size = Math.ceil(frame.length / pieces);
            const send = (offset) => {
                if (offset >= frame.length || !open) return;
                port.emit("data", frame.subarray(offset, offset + size));
                setImmediate(() => send(offset + size));
            };
            setImmediate(() => send(0));
        };
        port.close = () => {
            open = false;
            log.closed++;
        };
        return port;
    };
    return { factory, log };
}

module.exports = { createFakeSerialPortFactory, rtuAnswer };
