"use strict";
/* global Module, Log */

/* Magic Mirror
 * Module: MMM-Solis
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 */

Module.register("MMM-Solis", {
    defaults: {
        name: "MMM-Solis",
        header: null,
        source: "cloud", // "cloud" | "usb" | "modbus" | "homeassistant", see README
        // cloud (SolisCloud API v2)
        keyId: null, // prefer the SOLIS_KEY_ID environment variable or keyIdFile, see README
        keyIdEnv: "SOLIS_KEY_ID",
        keyIdFile: null,
        keySecret: null, // prefer the SOLIS_KEY_SECRET environment variable or keySecretFile, see README
        keySecretEnv: "SOLIS_KEY_SECRET",
        keySecretFile: null,
        inverterSn: null, // empty: the first inverter of the account
        inverterId: null,
        baseUrl: "https://www.soliscloud.com:13333",
        updateInterval: null, // default per source: cloud 5 min, usb, modbus and homeassistant 30 s
        invertGridPower: false, // cloud and modbus: flip the grid sign if your meter reports the other way
        // usb (a USB RS485 adapter on the mirror; the same as source "modbus" with protocol "rtu")
        device: "/dev/ttyUSB0", // or a stable /dev/serial/by-id/... path
        baudRate: 9600, // 8N1
        // modbus (and usb: unitId, maxRead, requestGap, addressOffset)
        host: null,
        port: 502,
        unitId: 1,
        protocol: "tcp", // "tcp" | "rtu-over-tcp" | "rtu" (USB RS485 adapter)
        addressOffset: 0, // added to every register address; -1 if your logger counts from 1
        maxRead: 40,
        requestGap: 200, // ms of quiet time between two reads; Solis loggers drop requests sent back to back
        // homeassistant
        haUrl: null,
        haToken: null, // prefer the HA_TOKEN environment variable or haTokenFile, see README
        haTokenEnv: "HA_TOKEN",
        haTokenFile: null,
        haEntityPrefix: null, // null: "solis" (sensor.solis_<key>), "": no prefix
        haEntities: {},
        haInvertBatteryPower: false,
        haInvertGridPower: false,
        width: '270px',
        debug: false,
        colors: true,
        hidden: false,
        wattConversionOptions: {
            enabled: true,
            numDecimalDigits: 2,
        },
        showBatteryDisplay: false,
        batteryStyle: "cabinet", // "cabinet" (drawn battery cabinet with the charge %) | "bar" (a compact drawn battery)
        batteryThresholds: { low: 20, high: 60 }, // charge % below low: red, below high: yellow, else green
        showData: {
            table: true,
            iconsOnly: true,
            inverter: true,
            battery: true,
            powerMeter: true,
            load: true,
            yield: true,
        },
        placeholder: '',
        broadcastBatteryPower: false,
        broadcastGridPower: false,
        broadcastSolarPower: false,
    },

    requiresVersion: "2.1.0", // Required version of MagicMirror

    start: function () {
        this.data.header = this.config.header;
        this.currentData = null;
        this.loaded = false;
        this.error = null;

        // Set module language
        this.language = this.config?.language || 'en';

        this.sendSocketNotification("MMM-Solis_INIT", { ...this.config, identifier: this.identifier });

        Log.info(`${this.name} started using language: ${this.language}`);
    },

    getTemplate: function () {
        return 'MMM-Solis.njk';
    },

    getTemplateData: function () {
        return {
            data: this.data,
            error: this.error,
            config: this.config,
            loaded: this.loaded,
            currentData: this.currentData,
            lastUpdate: this.getLastUpdateString(this.currentData?.lastUpdate),

            translate: this.translate.bind(this),
            getWattString: this.getWattString.bind(this),
            getEnergyString: this.getEnergyString.bind(this),
            battery: this.getBatteryView(this.currentData?.battery),
            identifier: this.identifier,
        };
    },

    getWattString: function (value) {
        const wattConversionOptions = this.config.wattConversionOptions;
        if (!wattConversionOptions?.enabled) {
            return `${value} W`;
        }

        if (Math.abs(value) >= 1000) {
            return `${(value / 1000).toFixed(wattConversionOptions.numDecimalDigits)} kW`;
        }

        return `${value} W`;
    },

    // Everything the battery cabinet drawing needs: the clamped charge, the fill rectangle inside
    // the level window of the front panel (SVG units of the template viewBox), the level colour and the charge direction.
    batteryInner: { x: 38, y: 44, width: 82, height: 152 },
    batteryPalette: { low: "#E09690", mid: "#FFE377", high: "#CDEE69", none: "#BBBBBB" },

    getBatteryView: function (battery) {
        const thresholds = { low: 20, high: 60, ...(this.config.batteryThresholds || {}) };
        const inner = this.batteryInner;
        const soc = battery?.batterySoc;
        const known = typeof soc === "number" && Number.isFinite(soc);
        const charge = known ? Math.min(100, Math.max(0, Math.round(soc))) : null;

        let level = null;
        if (known) {
            level = charge < thresholds.low ? "low" : charge < thresholds.high ? "mid" : "high";
        }

        const power = battery?.batteryChargeDischargePower;
        let flow = null;
        if (typeof power === "number" && Number.isFinite(power)) {
            flow = power > 0 ? "charging" : power < 0 ? "discharging" : "idle";
        }

        const fillHeight = known ? Math.round(inner.height * charge) / 100 : 0;
        return {
            known,
            charge,
            label: known ? String(charge) : "-",
            level,
            flow,
            color: this.config.colors && level ? this.batteryPalette[level] : this.batteryPalette.none,
            fill: { x: inner.x, y: Math.round((inner.y + inner.height - fillHeight) * 100) / 100, width: inner.width, height: fillHeight },
        };
    },

    getEnergyString: function (value) {
        if (typeof value !== 'number' || isNaN(value)) {
            return this.config.placeholder;
        }

        if (Math.abs(value) >= 1000) {
            return `${(value / 1000).toFixed(2)} MWh`;
        }

        return `${value.toFixed(1)} kWh`;
    },

    getLastUpdateString: function (timestamp) {
        if (typeof timestamp !== 'number') {
            return null;
        }

        const date = new Date(timestamp);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    },

    getStyles: function () {
        return [
            './MMM-Solis/assets/css/style.css',
        ];
    },

    // Load translations files
    getTranslations: function () {
        return {
            en: 'translations/en.json',
            hu: 'translations/hu.json',
            ro: 'translations/ro.json',
        };
    },

    // socketNotificationReceived from helper
    socketNotificationReceived: function (notification, payload) {
        if (payload?.identifier !== this.identifier) {
            return;
        }

        if (notification === "MMM-Solis_INITIALIZED") {
            this.loaded = true;
        }

        if (notification === "MMM-Solis_ERROR") {
            this.error = payload.error;
            this.updateDom();
        }

        if (notification === "MMM-Solis_DATA") {
            const data = payload.data;

            if (this.config.broadcastBatteryPower && typeof data?.battery?.batteryChargeDischargePower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_ENERGY_STORAGE_POWER_UPDATE", data.battery.batteryChargeDischargePower);
            }

            if (this.config.broadcastGridPower && typeof data?.powerMeter?.activePower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_GRID_POWER_UPDATE", data.powerMeter.activePower);
            }

            if (this.config.broadcastSolarPower && typeof data?.inverter?.pvPower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_SOLAR_POWER_UPDATE", Math.max(0, data.inverter.pvPower));
            }

            this.error = null;
            this.currentData = data;
            this.updateDom();
        }
    },
});
