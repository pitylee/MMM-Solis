"use strict";
/* Magic Mirror
 * Module: MMM-Solis - USB RS485 adapter (a serial tty) without native code
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 *
 * The port is set up with `stty` (run through execFile with an argument array, never a
 * shell) and then read and written through node's own fs / tty modules, so the module
 * keeps zero runtime dependencies. Raw mode, 8 data bits, no parity, 1 stop bit.
 *
 * Everything that touches the system is injectable (`system`), so the tests never open
 * a real /dev device and never run stty.
 */
const fs = require("fs");
const tty = require("tty");
const { execFile } = require("child_process");
const { EventEmitter } = require("events");

const SerialState = {
    NOT_FOUND: "SOLIS_USB_NOT_FOUND",
    PERMISSION: "SOLIS_USB_PERMISSION",
    NO_ANSWER: "SOLIS_USB_NO_ANSWER",
    DISCONNECTED: "SOLIS_USB_DISCONNECTED",
    SETUP_ERROR: "SOLIS_USB_SETUP_ERROR",
};

const DEFAULT_DEVICE = "/dev/ttyUSB0";
const DEFAULT_BAUD_RATE = 9600;
const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
// /dev/ttyUSB0, /dev/ttyACM0, /dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0
const DEVICE_PATTERN = /^\/dev\/[A-Za-z0-9._:+@/-]+$/;
const STTY_TIMEOUT = 5000;

class SerialError extends Error {
    constructor(message, state, cause) {
        super(message);
        this.name = "SerialError";
        this.state = state;
        this.network = true;
        if (cause && cause.code) this.code = cause.code;
    }
}

function validateDevice(device) {
    if (typeof device !== "string" || !DEVICE_PATTERN.test(device)) {
        return "device must be a path under /dev/ (letters, digits and . _ - : + @ only), for example /dev/ttyUSB0";
    }
    if (device.split("/").includes("..")) return "device must not contain ..";
    return null;
}

function validateBaudRate(baudRate) {
    if (!Number.isInteger(baudRate) || !BAUD_RATES.includes(baudRate)) {
        return `baudRate must be one of ${BAUD_RATES.join(", ")}`;
    }
    return null;
}

// The stty arguments as an array: nothing here ever goes through a shell.
function sttyArgs(device, baudRate) {
    const problem = validateDevice(device) || validateBaudRate(baudRate);
    if (problem) throw new SerialError(problem, "SOLIS_CONFIG_ERROR");
    // raw: no line editing or translation; cs8 -cstopb -parenb: 8N1;
    // clocal -crtscts: ignore modem lines, no hardware flow control (2-wire RS485 adapters have none)
    return ["-F", device, String(baudRate), "raw", "-echo", "cs8", "-cstopb", "-parenb", "clocal", "-crtscts"];
}

// An fs error at open time into a state the user can act on.
function openErrorState(error) {
    const code = error && error.code;
    if (code === "EACCES" || code === "EPERM") return SerialState.PERMISSION;
    if (code === "ENOENT" || code === "ENODEV" || code === "ENXIO") return SerialState.NOT_FOUND;
    return SerialState.SETUP_ERROR;
}

// An error while the port is open: a pulled adapter shows up as EIO / ENODEV / ENXIO.
function runtimeErrorState(error) {
    const code = error && error.code;
    if (code === "EIO" || code === "ENODEV" || code === "ENXIO" || code === "EBADF") return SerialState.DISCONNECTED;
    return SerialState.SETUP_ERROR;
}

const defaultSystem = {
    open: (device, callback) => fs.open(device, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK, callback),
    close: (fd, callback) => fs.close(fd, callback),
    write: (fd, buffer, callback) => fs.write(fd, buffer, 0, buffer.length, null, callback),
    execFile: (file, args, options, callback) => execFile(file, args, options, callback),
    isatty: (fd) => tty.isatty(fd),
    // tty.ReadStream reads a tty fd through libuv without blocking a thread; it owns the fd afterwards
    createReadStream: (fd) => new tty.ReadStream(fd),
};

class TtySerialPort extends EventEmitter {
    constructor({ device = DEFAULT_DEVICE, baudRate = DEFAULT_BAUD_RATE, system = {} } = {}) {
        super();
        this.device = device;
        this.baudRate = baudRate;
        this.system = { ...defaultSystem, ...system };
        this.fd = null;
        this.stream = null;
    }

    open() {
        let args;
        try {
            args = sttyArgs(this.device, this.baudRate); // refuses a bad device or baud rate before anything runs
        } catch (error) {
            return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
            this.system.open(this.device, (openError, fd) => {
                if (openError) {
                    reject(new SerialError(`Cannot open ${this.device}: ${openError.code || openError.message}`, openErrorState(openError), openError));
                    return;
                }
                const giveUp = (error) => {
                    this.system.close(fd, () => {});
                    reject(error);
                };
                if (!this.system.isatty(fd)) {
                    giveUp(new SerialError(`${this.device} is not a serial device`, SerialState.SETUP_ERROR));
                    return;
                }
                this.system.execFile("stty", args, { timeout: STTY_TIMEOUT }, (sttyError, stdout, stderr) => {
                    if (sttyError) {
                        const text = String(stderr || sttyError.message || "").trim();
                        const state = /permission denied/i.test(text) ? SerialState.PERMISSION : SerialState.SETUP_ERROR;
                        giveUp(new SerialError(`stty failed for ${this.device}: ${text}`, state, sttyError));
                        return;
                    }
                    try {
                        this.stream = this.system.createReadStream(fd);
                    } catch (error) {
                        giveUp(new SerialError(`Cannot read ${this.device}: ${error.message}`, SerialState.SETUP_ERROR, error));
                        return;
                    }
                    this.fd = fd;
                    this.stream.on("data", (chunk) => this.emit("data", chunk));
                    this.stream.on("error", (error) => this.emit("error", new SerialError(`${this.device}: ${error.code || error.message}`, runtimeErrorState(error), error)));
                    this.stream.on("close", () => {
                        if (this.fd !== null) {
                            this.fd = null;
                            this.emit("close");
                        }
                    });
                    resolve();
                });
            });
        });
    }

    write(buffer) {
        if (this.fd === null) {
            this.emit("error", new SerialError(`${this.device} is not open`, SerialState.DISCONNECTED));
            return;
        }
        this.system.write(this.fd, buffer, (error) => {
            if (error) this.emit("error", new SerialError(`Write to ${this.device} failed: ${error.code || error.message}`, runtimeErrorState(error), error));
        });
    }

    close() {
        const stream = this.stream;
        this.fd = null; // the stream owns the fd and closes it
        this.stream = null;
        if (stream) {
            stream.removeAllListeners("data");
            stream.on("error", () => {});
            stream.destroy();
        }
    }
}

module.exports = {
    TtySerialPort,
    SerialError,
    SerialState,
    sttyArgs,
    validateDevice,
    validateBaudRate,
    openErrorState,
    runtimeErrorState,
    DEFAULT_DEVICE,
    DEFAULT_BAUD_RATE,
    BAUD_RATES,
};
