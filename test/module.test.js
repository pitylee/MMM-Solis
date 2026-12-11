"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Load the front-end module definition with a stubbed MagicMirror Module global
let definition = null;
global.Module = { register: (name, def) => { definition = { name, ...def }; } };
global.Log = { info: () => {} };
require("../MMM-Solis.js");

const root = path.join(__dirname, "..");

function instance(config = {}) {
    const sent = [];
    const module = Object.create(definition);
    module.identifier = "module_0_MMM-Solis";
    module.config = { ...definition.defaults, ...config };
    module.data = {};
    module.updateDom = () => {};
    module.sendNotification = (notification, payload) => sent.push([notification, payload]);
    module.sendSocketNotification = (notification, payload) => sent.push([notification, payload]);
    module.sent = sent;
    return module;
}

test("the module registers as MMM-Solis with its template, style and three languages", () => {
    assert.equal(definition.name, "MMM-Solis");
    const module = instance();
    assert.equal(module.getTemplate(), "MMM-Solis.njk");
    assert.deepEqual(module.getStyles(), ["./MMM-Solis/assets/css/style.css"]);
    assert.deepEqual(Object.keys(module.getTranslations()), ["en", "hu", "ro"]);
    for (const file of [module.getTemplate(), "public/assets/css/style.css", ...Object.values(module.getTranslations())]) {
        assert.ok(fs.existsSync(path.join(root, file)), file);
    }
});

test("start sends INIT with the identifier", () => {
    const module = instance({ source: "modbus", host: "192.0.2.10" });
    module.start();
    assert.equal(module.sent[0][0], "MMM-Solis_INIT");
    assert.equal(module.sent[0][1].identifier, module.identifier);
    assert.equal(module.sent[0][1].host, "192.0.2.10");
});

test("watt strings", () => {
    const module = instance();
    assert.equal(module.getWattString(850), "850 W");
    assert.equal(module.getWattString(4321), "4.32 kW");
    assert.equal(module.getWattString(-1200), "-1.20 kW");
    assert.equal(instance({ wattConversionOptions: { enabled: false } }).getWattString(4321), "4321 W");
});

test("energy strings", () => {
    const module = instance();
    assert.equal(module.getEnergyString(41.3), "41.3 kWh");
    assert.equal(module.getEnergyString(12840), "12.84 MWh");
    assert.equal(module.getEnergyString(undefined), "");
});

test("data from another instance is ignored; own data is broadcast when enabled", () => {
    const module = instance({ broadcastGridPower: true, broadcastBatteryPower: true, broadcastSolarPower: true });
    const data = { inverter: { pvPower: 7200 }, battery: { batteryChargeDischargePower: -400 }, powerMeter: { activePower: 0 } };

    module.socketNotificationReceived("MMM-Solis_DATA", { identifier: "other", data });
    assert.equal(module.currentData, undefined);

    module.socketNotificationReceived("MMM-Solis_DATA", { identifier: module.identifier, data });
    assert.equal(module.currentData, data);
    assert.deepEqual(module.sent, [
        ["MMM-EnergyMonitor_ENERGY_STORAGE_POWER_UPDATE", -400],
        ["MMM-EnergyMonitor_GRID_POWER_UPDATE", 0],
        ["MMM-EnergyMonitor_SOLAR_POWER_UPDATE", 7200],
    ]);
});

test("error state is kept until the next data arrives", () => {
    const module = instance();
    module.socketNotificationReceived("MMM-Solis_ERROR", { identifier: module.identifier, error: "SOLIS_RATE_LIMITED" });
    assert.equal(module.error, "SOLIS_RATE_LIMITED");
    module.socketNotificationReceived("MMM-Solis_DATA", { identifier: module.identifier, data: {} });
    assert.equal(module.error, null);
});

test("battery cabinet: fill height, label and level follow the charge", () => {
    const module = instance();
    const view = (soc, power) => module.getBatteryView({ batterySoc: soc, batteryChargeDischargePower: power });

    const zero = view(0, 0);
    assert.equal(zero.known, true);
    assert.equal(zero.label, "0");
    assert.equal(zero.fill.height, 0);
    assert.equal(zero.level, "low");

    const one = view(1);
    assert.equal(one.label, "1");
    assert.equal(one.fill.height, 1.52);
    assert.equal(one.fill.y, 194.48);

    const half = view(50);
    assert.deepEqual(half.fill, { x: 38, y: 120, width: 82, height: 76 });
    assert.equal(half.level, "mid");
    assert.equal(half.color, "#FFE377");

    const full = view(100);
    assert.deepEqual(full.fill, { x: 38, y: 44, width: 82, height: 152 });
    assert.equal(full.level, "high");
    assert.equal(full.color, "#CDEE69");

    const over = view(130);
    assert.equal(over.charge, 100);
    assert.equal(over.label, "100");
    assert.equal(over.fill.height, 152);
    assert.equal(view(-5).charge, 0);
    assert.equal(view(49.6).label, "50");
});

test("battery cabinet: unknown charge is an empty cabinet with a dash", () => {
    const module = instance();
    for (const battery of [undefined, {}, { batterySoc: null }, { batterySoc: NaN }]) {
        const view = module.getBatteryView(battery);
        assert.equal(view.known, false);
        assert.equal(view.charge, null);
        assert.equal(view.label, "-");
        assert.equal(view.fill.height, 0);
        assert.equal(view.level, null);
        assert.equal(view.color, "#BBBBBB");
    }
});

test("battery: charging and discharging come from the battery power sign", () => {
    const module = instance();
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: 1200 }).flow, "charging");
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: -400 }).flow, "discharging");
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: 0 }).flow, "idle");
    assert.equal(module.getBatteryView({ batterySoc: 50 }).flow, null);
    assert.equal(module.getBatteryView({ batteryChargeDischargePower: -400 }).flow, "discharging");
});

test("battery: thresholds are configurable and colors: false is neutral", () => {
    const custom = instance({ batteryThresholds: { low: 30 } });
    assert.equal(custom.getBatteryView({ batterySoc: 25 }).level, "low");
    assert.equal(custom.getBatteryView({ batterySoc: 59 }).level, "mid");
    assert.equal(custom.getBatteryView({ batterySoc: 60 }).level, "high");
    assert.equal(instance().getBatteryView({ batterySoc: 19 }).color, "#E09690");
    assert.equal(instance().getBatteryView({ batterySoc: 20 }).level, "mid");
    const plain = instance({ colors: false }).getBatteryView({ batterySoc: 80 });
    assert.equal(plain.level, "high");
    assert.equal(plain.color, "#BBBBBB");
    assert.equal(instance().config.batteryStyle, "cabinet");
});

test("the 'bar' battery is drawn with CSS only: no image is referenced", () => {
    const template = fs.readFileSync(path.join(root, "MMM-Solis.njk"), "utf8");
    const css = fs.readFileSync(path.join(root, "public/assets/css/style.css"), "utf8");
    assert.match(template, /battery-shell/);
    assert.match(template, /battery-fill/);
    assert.doesNotMatch(template, /<img|\.png|\.jpg/i);
    assert.doesNotMatch(css, /url\(/i);
});

test("secrets are not part of the template data", () => {
    const module = instance({ keySecret: "do-not-render", haToken: "do-not-render" });
    module.translate = (key) => key;
    const data = module.getTemplateData();
    const template = fs.readFileSync(path.join(root, "MMM-Solis.njk"), "utf8");
    assert.doesNotMatch(template, /keySecret|keyId|haToken/);
    assert.ok(data.config); // the template only reads display options from config
});

test("every translation file has the same keys, and every state and error has a text", () => {
    const languages = ["en", "hu", "ro"].map((lang) => [lang, JSON.parse(fs.readFileSync(path.join(root, "translations", `${lang}.json`), "utf8"))]);
    const enKeys = Object.keys(languages[0][1]).sort();
    for (const [lang, strings] of languages) {
        assert.deepEqual(Object.keys(strings).sort(), enKeys, lang);
        for (const [key, value] of Object.entries(strings)) assert.ok(typeof value === "string" && value.trim(), `${lang}.${key}`);
    }

    const needed = new Set();
    for (const file of ["SolisCloudFetcher", "ModbusFetcher", "HomeAssistantFetcher"]) {
        Object.values(require(`../${file}`).State).forEach((state) => needed.add(state));
    }
    const sources = ["SolisCloudFetcher.js", "ModbusFetcher.js", "HomeAssistantFetcher.js"].map((file) => fs.readFileSync(path.join(root, file), "utf8")).join("\n");
    for (const match of sources.matchAll(/"(INVERTER_[A-Z_]+)"/g)) needed.add(match[1]);
    const template = fs.readFileSync(path.join(root, "MMM-Solis.njk"), "utf8");
    for (const match of template.matchAll(/translate\("([A-Z_]+)"\)/g)) needed.add(match[1]);

    for (const key of needed) assert.ok(enKeys.includes(key), `missing translation ${key}`);
});
