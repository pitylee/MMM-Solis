"use strict";
// A fake Modbus server on localhost for the client tests. It answers function codes
// 3 and 4 from a register table, records every request, and can be told to answer
// with an exception or not at all. Protocol "tcp" (MBAP) or "rtu-over-tcp" (RTU + CRC).
const net = require("net");
const { crc16 } = require("../../ModbusClient");

function startFakeModbusServer({ protocol = "tcp", unitId = 1, holding = {}, input = {}, exception = null, silent = false } = {}) {
    const requests = [];
    const server = net.createServer((socket) => {
        let buffer = Buffer.alloc(0);
        socket.on("data", (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                let frame;
                if (protocol === "tcp") {
                    if (buffer.length < 12) return;
                    frame = { transactionId: buffer.readUInt16BE(0), unit: buffer.readUInt8(6), pdu: buffer.subarray(7, 12) };
                    buffer = buffer.subarray(12);
                } else {
                    if (buffer.length < 8) return;
                    const body = buffer.subarray(0, 6);
                    if (buffer.readUInt16LE(6) !== crc16(body)) throw new Error("bad CRC from client");
                    frame = { unit: buffer.readUInt8(0), pdu: buffer.subarray(1, 6) };
                    buffer = buffer.subarray(8);
                }
                const functionCode = frame.pdu.readUInt8(0);
                const address = frame.pdu.readUInt16BE(1);
                const count = frame.pdu.readUInt16BE(3);
                requests.push({ functionCode, address, count, unit: frame.unit });
                if (silent) continue;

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

                if (protocol === "tcp") {
                    const header = Buffer.alloc(7);
                    header.writeUInt16BE(frame.transactionId, 0);
                    header.writeUInt16BE(0, 2);
                    header.writeUInt16BE(pdu.length + 1, 4);
                    header.writeUInt8(unitId, 6);
                    // split the answer in two writes so the client has to reassemble it
                    const whole = Buffer.concat([header, pdu]);
                    socket.write(whole.subarray(0, 5));
                    setImmediate(() => socket.write(whole.subarray(5)));
                } else {
                    const body = Buffer.concat([Buffer.from([unitId]), pdu]);
                    const crc = Buffer.alloc(2);
                    crc.writeUInt16LE(crc16(body), 0);
                    socket.write(Buffer.concat([body, crc]));
                }
            }
        });
        socket.on("error", () => {});
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({
                port: server.address().port,
                requests,
                close: () => new Promise((done) => server.close(done)),
                server,
            });
        });
    });
}

module.exports = { startFakeModbusServer };
