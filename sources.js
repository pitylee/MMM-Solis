"use strict";
/* Magic Mirror
 * Module: MMM-Solis - data source selection
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 */
const { SolisCloudFetcher } = require("./SolisCloudFetcher");
const { ModbusFetcher } = require("./ModbusFetcher");
const { HomeAssistantFetcher } = require("./HomeAssistantFetcher");

// source: "cloud" (default) | "modbus" | "homeassistant"
function createFetcher(config) {
    const source = String(config.source || "cloud").toLowerCase();
    if (source === "modbus") return new ModbusFetcher(config);
    if (source === "homeassistant") return new HomeAssistantFetcher(config);
    if (source !== "cloud") console.error(`[MMM-Solis] Unknown source "${config.source}", using cloud`);
    return new SolisCloudFetcher(config);
}

module.exports = { createFetcher };
