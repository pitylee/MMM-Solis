"use strict";
/* Magic Mirror
 * Node Helper: MMM-Solis
 *
 * By Beh (hello@beh.wtf), Solis port by pitylee
 * MIT Licensed.
 */

const NodeHelper = require("node_helper");
const { createFetcher } = require("./sources");

module.exports = NodeHelper.create({
    start: function () {
        this.fetchers = {};
    },

    initialize: function (config) {
        const identifier = config.identifier || "MMM-Solis";

        // One fetcher per module instance; a browser reload must not start a second poller
        if (this.fetchers[identifier]) {
            if (this.fetchers[identifier].lastPayload) {
                this.sendSocketNotification("MMM-Solis_DATA", { identifier, data: this.fetchers[identifier].lastPayload });
            }
            return;
        }

        const fetcher = createFetcher({ ...config, identifier });
        this.fetchers[identifier] = fetcher;

        fetcher.on("DATA", (data) => {
            fetcher.lastPayload = data;
            this.sendSocketNotification("MMM-Solis_DATA", { identifier, data });
        });

        fetcher.on("ERROR", (state) => {
            this.sendSocketNotification("MMM-Solis_ERROR", { identifier, error: state });
        });

        this.sendSocketNotification("MMM-Solis_INITIALIZED", { identifier });
        fetcher.run();
    },

    stop: function () {
        Object.values(this.fetchers || {}).forEach((fetcher) => fetcher.disconnect());
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification === "MMM-Solis_INIT") {
            this.initialize(payload);
        }
    },
});
