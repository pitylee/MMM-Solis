"use strict";
/* Magic Mirror
 * Module: MMM-Solis - shared polling loop for the local sources
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 */
const EventEmitter = require("events");
const fs = require("fs");

const MAX_BACKOFF = 60 * 60 * 1000;

function isPlaceholder(value) {
    return typeof value === "string" && /^\*\*SECRET_.*\*\*$/.test(value.trim());
}

// A secret (API key, access token) is read server side: environment variable first,
// then a file, then the module config value (MagicMirror serves the config to the
// browser, so that is the last resort). Placeholders from hideConfigSecrets are ignored.
function resolveSecret({ value, envName, file }, env = process.env, readFile = (path) => fs.readFileSync(path, "utf8")) {
    if (envName && env[envName] && env[envName].trim()) return env[envName].trim();
    if (file) {
        try {
            const secret = readFile(file).trim();
            if (secret) return secret;
        } catch (error) {
            // Unreadable file: fall through, the module shows "missing"
        }
    }
    if (typeof value === "string" && value.trim() && !isPlaceholder(value)) return value.trim();
    return null;
}

function backoff(updateInterval, failures) {
    if (!failures) return updateInterval;
    return Math.min(MAX_BACKOFF, updateInterval * 2 ** (failures - 1));
}

// Subclasses implement poll(): one round that emits DATA or ERROR and returns the
// delay until the next round (or null to stop).
class Poller extends EventEmitter {
    constructor(config, label) {
        super();
        this.configDebug = config.debug;
        this.showData = config.showData || {};
        this.identifier = config.identifier || "MMM-Solis";
        this.label = label;
        this.data = { timestamps: {} };
        this.failures = 0;
        this.timer = null;
        this.stopped = false;
    }

    wants(type) {
        return this.showData[type] !== false;
    }

    async run() {
        if (this.stopped) return;
        const delay = await this.poll();
        if (delay === null || this.stopped) return;
        this.debug(`Next poll in ${Math.round(delay / 1000)}s`);
        this.timer = setTimeout(() => this.run(), delay);
    }

    disconnect() {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    log(msg) {
        console.log(`[${this.label} (${this.identifier})] ${msg}`);
    }

    debug(msg) {
        if (this.configDebug === true) {
            console.debug(`[${this.label} (${this.identifier})] ${msg}`);
        }
    }

    error(msg) {
        console.error(`[${this.label} (${this.identifier})] ${msg}`);
    }
}

module.exports = { Poller, resolveSecret, isPlaceholder, backoff, MAX_BACKOFF };
