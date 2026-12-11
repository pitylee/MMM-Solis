# MMM-Solis

This is a module for the [MagicMirror²](https://github.com/MichMich/MagicMirror/).

It shows live information about a Solis hybrid inverter and its battery. It was written for the three-phase high-voltage hybrid **S6-EH3P20K-H** and should work with the other Solis hybrids (S6-EH3P..K-H, RHI) that use the same register map.

## About

The module has the following features:

* Show live data of a Solis hybrid inverter: inverter state, solar (PV) power, load, grid import/export, battery charge and power
* Show today's and the total energy yield
* Send power data to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) (see below)
* Four data sources: the SolisCloud API, a USB RS485 adapter on the mirror, the inverter over Modbus through a network gateway (both read-only), or Home Assistant (see [Data sources](#data-sources))

Translations: English, Hungarian, Romanian.

**Not affiliated with Ginlong Technologies or Solis.** This is an independent community module. "Solis" and "SolisCloud" are names of their respective owners and are only used to say what the module talks to.

## Installing

No native code and no dependencies are needed (Node.js 18 or newer, which MagicMirror² already requires).

Clone this repo into your modules directory:

```bash
cd modules
git clone https://github.com/pitylee/MMM-Solis.git
```

## Data sources

Pick one with `source`. All of them fill the same table, use the same signs and show problems the same way.

| `source` | Reads from | Needs | Default `updateInterval`
|--------- |----------- |------ |------------------------
| `cloud` (default) | SolisCloud API | Internet, a SolisCloud API KeyID and KeySecret | 5 minutes (minimum 1 minute)
| `usb` | The inverter itself, over Modbus RTU through a USB RS485 adapter plugged into the mirror | A USB RS485 adapter wired to the inverter's COM port, the MagicMirror user in the `dialout` group | 30 seconds (minimum 5 seconds)
| `modbus` | The inverter itself, over Modbus on your LAN | An RS485-to-Ethernet gateway on the inverter's COM port, or a logger that speaks Modbus TCP | 30 seconds (minimum 5 seconds)
| `homeassistant` | Your Home Assistant, over its REST API | Home Assistant with the inverter already in it, a long-lived token | 30 seconds (minimum 10 seconds)

Signs follow MMM-EnergyMonitor on every source: battery power is positive when charging and negative when discharging; grid power is positive when feeding into the grid and negative when drawing from it. Power is shown in W/kW, energy in kWh/MWh.

### Which source to pick

* **cloud** works without any wiring, but SolisCloud only refreshes the inverter's values every few minutes.
* **usb** is the freshest and needs no internet and no network gateway: a cheap USB RS485 adapter in the mirror and a cable to the inverter's COM port (see [USB RS485 adapter](#usb-rs485-adapter)). Works when the mirror is within cable reach of the inverter.
* **modbus** is just as fresh, through an RS485-to-Ethernet gateway on the COM port (see [RS485 wiring](#rs485-wiring-solis-com-port)), for a mirror that is far from the inverter.
* **homeassistant** is the easy choice when Home Assistant already reads the inverter (for example with [homeassistant-solax-modbus](https://github.com/wills106/homeassistant-solax-modbus) or [solis-sensor](https://github.com/hultenvp/solis-sensor)): the module then makes no connection to the inverter at all.

### Cloud

The module calls two endpoints of the SolisCloud API (`https://www.soliscloud.com:13333`):

* `/v1/api/inverterList` once, to find the inverter when neither `inverterSn` nor `inverterId` is set (the first inverter of the account is used);
* `/v1/api/inverterDetail` every `updateInterval`, for every value shown.

Each request is signed as the API requires: `Content-MD5` of the body, an RFC 1123 `Date` and `Authorization: API <KeyID>:<HMAC-SHA1 signature>`. The signature includes the date, so **the mirror's clock must be right**: SolisCloud refuses requests with a skewed clock (the module then shows "System clock wrong").

| Option | Description | Default
|------- |------------ |-------
| `keyId` | The API KeyID. Prefer `SOLIS_KEY_ID` or `keyIdFile`, see [Keep the key secret](#keep-the-key-secret) | `null`
| `keyIdEnv` | Name of the environment variable holding the KeyID | `SOLIS_KEY_ID`
| `keyIdFile` | Path of a file that contains only the KeyID | `null`
| `keySecret` | The API KeySecret. Prefer `SOLIS_KEY_SECRET` or `keySecretFile` | `null`
| `keySecretEnv` | Name of the environment variable holding the KeySecret | `SOLIS_KEY_SECRET`
| `keySecretFile` | Path of a file that contains only the KeySecret | `null`
| `inverterSn` | Serial number of the inverter | `null` (the first inverter of the account)
| `inverterId` | SolisCloud id of the inverter (instead of, or with, `inverterSn`) | `null`
| `baseUrl` | SolisCloud API server | `https://www.soliscloud.com:13333`
| `invertGridPower` | Flip the grid sign if your installation reports it the other way | `false`
| `updateInterval` | Milliseconds between two reads | `300000`

```js
{
    module: "MMM-Solis",
    position: "top_right",
    config: {
        source: "cloud",
        // KeyID and KeySecret come from SOLIS_KEY_ID / SOLIS_KEY_SECRET in the environment,
        // or: keyIdFile: "/home/pi/.solis-key-id", keySecretFile: "/home/pi/.solis-key-secret",
        inverterSn: "1033160000000000", // optional, the first inverter of the account if empty
        showBatteryDisplay: true,
    }
}
```

#### Getting an API key

API access is not on by default. Ask Solis support to enable the API for your SolisCloud account (a service ticket; this is how the [solis-sensor](https://github.com/hultenvp/solis-sensor) integration describes it). After that, **Account -> Basic Settings -> API Management** in SolisCloud shows the **KeyID** and the **KeySecret**.

#### Keep the key secret

The KeyID and KeySecret give access to your SolisCloud account; the Home Assistant token gives access to your home. This module only uses them in `node_helper.js` and the fetchers (server side) to sign or authorize requests. They are never sent to the module's front-end, never put into the page and never written to the log, also not with `debug: true`.

MagicMirror² itself serves the whole `config.js` to the browser, so **do not put the keys into `config.js` if your mirror is reachable by others**. Use one of these instead (checked in this order):

1. **Environment variables** `SOLIS_KEY_ID` and `SOLIS_KEY_SECRET` (`HA_TOKEN` for Home Assistant; names configurable) in the environment that starts MagicMirror² (pm2, systemd, docker).
2. **Files** that only contain the value, given as `keyIdFile`, `keySecretFile` or `haTokenFile`.
3. The value in `config.js` (simplest, but visible in the browser and at `/config`).

With MagicMirror² `hideConfigSecrets` the browser only receives `**SECRET_...**` placeholders, and this module's node helper gets its config from the browser side, so such a placeholder is ignored. Use option 1 or 2 when you need the keys hidden.

#### Rate limits

The module makes one detail call per `updateInterval` (288 a day with the default 5 minutes) plus one list call at start, and keeps at least one second between two calls. The public integrations stay at or below two calls per second ([soliscloud_api](https://github.com/hultenvp/soliscloud_api) throttles to 2/s, solis-sensor waits 1 s between calls). SolisCloud itself only refreshes the inverter's data every few minutes, so a shorter interval shows nothing new.

When the API answers with an error or cannot be reached, the module keeps the last values, shows the problem under the table and retries later with a growing delay (up to 1 hour).

### Modbus

The module reads the inverter's **input registers** (function code 4) in the 33000 block, read-only: it never writes a register. 32-bit values are big-endian (the first address holds the high word). With the default `maxRead` of 40 one round is three read requests on one connection, `requestGap` milliseconds apart.

| Register | Type | Value
|--------- |----- |-----
| 33029-33030 | U32, kWh | Total energy generated
| 33035 | U16, 0.1 kWh | Energy generated today
| 33057-33058 | U32, W | PV (DC) power, all strings
| 33095 | U16 | Inverter status (0 waiting, 1-2 starting, 3 generating, 15 normal running, 4-6 bypass, 4100 / 4117 grid off, other 4096 and above: fault)
| 33130-33131 | S32, W | Meter active power (grid)
| 33135 | U16 | Battery current direction (0 charging, 1 discharging)
| 33139 | U16, % | Battery SOC
| 33147 | U16, W | House load
| 33149-33150 | S32, W | Battery power (taken as a magnitude; the sign comes from 33135)

| Option | Description | Default
|------- |------------ |-------
| `host` | *Required.* IP address or host name of the gateway / logger | `null`
| `port` | TCP port | `502`
| `unitId` | Modbus unit (slave) address of the inverter | `1`
| `protocol` | `tcp` (Modbus TCP) or `rtu-over-tcp` (raw RTU frames over a TCP socket, for "transparent" gateways); `rtu` is the [USB RS485 adapter](#usb-rs485-adapter) | `tcp`
| `addressOffset` | Added to every register address on the wire. Use `-1` only if your gateway counts from 1 | `0`
| `maxRead` | Most registers per read request (1 to 100) | `40`
| `requestGap` | Milliseconds between two requests of one round | `200`
| `requestTimeout` | Milliseconds to wait for an answer | `5000`
| `invertGridPower` | Flip the grid sign if your meter reports it the other way | `false`
| `updateInterval` | Milliseconds between two reads | `30000`

```js
{
    module: "MMM-Solis",
    position: "top_right",
    config: {
        source: "modbus",
        host: "192.168.1.50",   // the RS485-to-Ethernet gateway on the COM port
        port: 502,
        unitId: 1,
        protocol: "tcp",        // "rtu-over-tcp" for a transparent gateway
        showBatteryDisplay: true,
    }
}
```

Only one Modbus master can talk on an RS485 line. If the Solis WiFi/LAN stick is in the COM port, either use a logger that offers Modbus TCP itself, or use the `cloud` / `homeassistant` source. Do not run this module and another Modbus reader (for example a Home Assistant Modbus integration) against the same gateway at the same time unless the gateway supports several TCP clients.

#### RS485 wiring (Solis COM port)

The Solis hybrids have a round 4-pin **COM** port for the data logger stick. The pinout commonly published for Solis loggers is:

| Pin | Signal
|---- |------
| 1 | +5 V (do not connect to the gateway)
| 2 | GND
| 3 | RS485 A (+)
| 4 | RS485 B (-)

Serial settings: **9600 baud, 8 data bits, no parity, 1 stop bit (8N1)**, inverter address 1. Wire A to A and B to B on the gateway (if nothing comes back, swap A and B), share GND, and leave the +5 V pin unconnected. Configure the gateway as a Modbus TCP server (`protocol: "tcp"`) or as a transparent TCP server (`protocol: "rtu-over-tcp"`).

**Check the pinout against your inverter's installation manual before wiring.** The S6-EH3P also has RS485 terminals for the meter and the battery BMS: those are separate buses, do not connect the gateway there.

### USB RS485 adapter

`source: "usb"` reads the inverter through a USB RS485 adapter plugged into the mirror itself (for example a Raspberry Pi): Modbus RTU, the same registers and the same read-only requests as the [Modbus](#modbus) source, without a network gateway. It is the same as `source: "modbus"` with `protocol: "rtu"`.

No native code is needed: the module sets the port up with the system's `stty` (raw, 8N1, no flow control) and reads it with Node.js itself.

**Wiring.** Same COM port pins as [above](#rs485-wiring-solis-com-port): pin 3 (A, +) to the adapter's A (sometimes marked D+ or 485+), pin 4 (B, -) to B (D-, 485-), pin 2 (GND) to the adapter's GND if it has one, pin 1 (+5 V) not connected. If the inverter does not answer, swap A and B first. The COM port is then taken by the adapter, so the Solis WiFi/LAN logger stick cannot stay in it at the same time.

**Permissions.** On Raspberry Pi OS and most Linux systems the adapter (`/dev/ttyUSB0`) belongs to the `dialout` group. Add the user that runs MagicMirror² to it, then log out and in (or restart the pm2 / systemd service):

```bash
sudo usermod -aG dialout $USER
```

Without it the module shows "No access to the USB adapter, add the MagicMirror user to the dialout group".

**A stable device name.** `/dev/ttyUSB0` can become `/dev/ttyUSB1` after a reboot or when another USB serial device is plugged in. The path under `/dev/serial/by-id/` stays the same for the same adapter:

```bash
ls -l /dev/serial/by-id/
```

The module opens the port again every round, so pulling the adapter out and plugging it back in needs no restart: it shows "USB RS485 adapter disconnected" or "not found" meanwhile and reads again once the adapter is back.

| Option | Description | Default
|------- |------------ |-------
| `device` | The adapter, a path under `/dev/` (`/dev/ttyUSB0`, `/dev/ttyACM0`, `/dev/serial/by-id/...`) | `/dev/ttyUSB0`
| `baudRate` | Serial speed (1200, 2400, 4800, 9600, 19200, 38400, 57600 or 115200); always 8N1 | `9600`
| `unitId` | Modbus address of the inverter | `1`
| `requestTimeout` | Milliseconds to wait for an answer | `5000`
| `requestGap`, `maxRead`, `addressOffset`, `invertGridPower`, `updateInterval` | As for the [Modbus](#modbus) source | 

```js
{
    module: "MMM-Solis",
    position: "top_right",
    config: {
        source: "usb",
        device: "/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0", // or "/dev/ttyUSB0"
        baudRate: 9600,
        unitId: 1,
        showBatteryDisplay: true,
    }
}
```

### Home Assistant

The module reads entity states through the Home Assistant REST API (`GET /api/states/<entity_id>`) with a [long-lived access token](https://developers.home-assistant.io/docs/auth_api/#long-lived-access-token). It never writes anything.

The default entity ids are the ones [homeassistant-solax-modbus](https://github.com/wills106/homeassistant-solax-modbus) creates for a Solis hybrid: `sensor.<prefix>_<key>`, with the prefix you gave the hub (assumed `solis`):

| Value | Default entity | Note
|------ |--------------- |----
| `pvPower` | `sensor.solis_pv_total_power` |
| `loadPower` | `sensor.solis_house_load` |
| `gridPower` | `sensor.solis_meter_active_power` | + feeding in
| `batteryPower` | `sensor.solis_battery_power` | + charging
| `batteryDirection` | `sensor.solis_battery_charge_direction` | 0 charging, 1 discharging; disabled by default in solax-modbus, used when present
| `batterySoc` | `sensor.solis_battery_soc` |
| `inverterState` | `sensor.solis_inverter_status` | solax-modbus status strings; fault descriptions show as "Fault"
| `yieldToday` | `sensor.solis_power_generation_today` |
| `yieldTotal` | `sensor.solis_power_generation_total` |

Units are read from each entity (W, kW, MW; Wh, kWh, MWh). A missing, `unavailable` or `unknown` entity is shown as empty; only when every entity is missing does the module show "No Solis data in Home Assistant".

| Option | Description | Default
|------- |------------ |-------
| `haUrl` | *Required.* Base URL of Home Assistant | `null` (example: `http://homeassistant.local:8123`)
| `haToken` | Long-lived access token. Prefer `HA_TOKEN` or `haTokenFile` | `null`
| `haTokenEnv` | Name of the environment variable holding the token | `HA_TOKEN`
| `haTokenFile` | Path of a file that contains only the token | `null`
| `haEntityPrefix` | Entity prefix. `null`: `solis`; `""`: no prefix (`sensor.<key>`) | `null`
| `haEntities` | Replaces default entity ids. A list is summed (per-phase or per-string sensors), `null` turns a value off | `{}`
| `haInvertBatteryPower` | Flip the sign of the battery entity | `false`
| `haInvertGridPower` | Flip the sign of the grid entity | `false`
| `requestTimeout` | Milliseconds to wait for an answer | `10000`
| `updateInterval` | Milliseconds between two reads | `30000`

```js
{
    module: "MMM-Solis",
    position: "top_right",
    config: {
        source: "homeassistant",
        haUrl: "http://homeassistant.local:8123",
        // the token comes from HA_TOKEN in the environment, or: haTokenFile: "/home/pi/.ha-token",
        haEntityPrefix: "solis",
        // Example for the cloud-based solis-sensor integration (entity names follow your plant name):
        // haEntityPrefix: "",
        // haEntities: {
        //     pvPower: "sensor.my_inverter_total_dc_power",
        //     batteryPower: "sensor.my_inverter_battery_power",
        //     batterySoc: "sensor.my_inverter_remaining_battery_capacity",
        //     yieldToday: "sensor.my_inverter_energy_today",
        //     yieldTotal: "sensor.my_inverter_energy_total",
        // },
        showBatteryDisplay: true,
    }
}
```

## Display options

| Option | Description | Default
|------- |------------ |-------
| `source` | `cloud`, `usb`, `modbus` or `homeassistant` | `cloud`
| `showBatteryDisplay` | Show a battery next to the table | `false`
| `batteryStyle` | `cabinet`: a drawn battery cabinet with the charge % on its front, filled from the bottom and coloured by level, with an arrow for charging (up) or discharging (down); unknown charge shows an empty cabinet with `-`. `bar`: a compact battery drawn with CSS | `cabinet`
| `batteryThresholds` | Charge levels for the fill colour (with `colors` on): below `low` red, below `high` yellow, otherwise green | `{ low: 20, high: 60 }`
| `showData` | Which rows are shown: `table`, `iconsOnly`, `inverter`, `battery`, `powerMeter`, `load`, `yield` | all `true`
| `colors` | Colours on or off | `true`
| `width` | Width of the module (CSS) | `270px`
| `header` | Module header | `null`
| `placeholder` | Text shown when a value is missing | `''`
| `wattConversionOptions.enabled` | Convert W to kW | `true`
| `wattConversionOptions.numDecimalDigits` | Decimal digits of the kW value | `2`
| `broadcastGridPower` | Send grid power to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) | `false`
| `broadcastBatteryPower` | Send battery power to MMM-EnergyMonitor | `false`
| `broadcastSolarPower` | Send solar power to MMM-EnergyMonitor | `false`
| `debug` | Extra log lines (never a key or a token) | `false`

See the [default configuration](MMM-Solis.js) for the exact syntax.

## Troubleshooting

The module shows the problem in place of (or under) the data:

| Message | Meaning
|-------- |--------
| SolisCloud API key missing | No KeyID or no KeySecret found in the environment, the files or the config
| SolisCloud API key invalid | SolisCloud rejected the signature or the key; check both values and that API access is enabled
| System clock wrong, SolisCloud refused the request | The mirror's clock is off (HTTP 408); turn on NTP time sync
| SolisCloud rate limit, retrying later | Too frequent calls; other tools may use the same key
| SolisCloud unreachable | No network, a timeout or a SolisCloud server error
| No inverter on this SolisCloud account | The account has no inverter, or `inverterSn` / `inverterId` is wrong
| SolisCloud API error | Any other error; set `debug: true` and check the MagicMirror² log
| Solis module configuration error | A required option is missing or wrong (`host`, `protocol`, `addressOffset` for modbus, `device` / `baudRate` for usb, `haUrl` for homeassistant); the log says which
| Inverter unreachable over Modbus | No TCP connection to `host`:`port`, or no answer within `requestTimeout`; check the address, `protocol`, `unitId` and the A/B wiring
| Modbus read error | The inverter answered with a Modbus exception or a damaged frame (CRC error on RS485); check `unitId`, `addressOffset` and the wiring
| USB RS485 adapter not found | Nothing at `device`; check `ls /dev/ttyUSB* /dev/serial/by-id/`
| No access to the USB adapter, add the MagicMirror user to the dialout group | The MagicMirror² user may not open `device`; see [Permissions](#usb-rs485-adapter)
| No answer from the inverter on RS485 | The adapter works but the inverter stays silent within `requestTimeout`; check A/B (swap them), `unitId` and `baudRate`
| USB RS485 adapter disconnected | The adapter was pulled out during a read; it is opened again next round
| Could not set up the USB RS485 adapter | `device` is not a serial port, or `stty` failed; the log says why
| Home Assistant token missing | No token in `HA_TOKEN`, the token file or `haToken`
| Home Assistant token invalid | Home Assistant answered 401 / 403; create a new long-lived token
| Home Assistant unreachable | No network, a timeout or a Home Assistant server error; check `haUrl`
| No Solis data in Home Assistant | None of the entities exists or has a value; check `haEntityPrefix` / `haEntities`

## Not yet verified on a real S6-EH3P20K-H

This module has **not been run against a real S6-EH3P20K-H yet**. Everything below was taken from public sources and is covered by tests against fixtures and a fake Modbus server, not against the device.

Taken from public sources:

* **Modbus register map, types, scaling and word order**, identical in three independent integrations: [homeassistant-solax-modbus `plugin_solis.py`](https://github.com/wills106/homeassistant-solax-modbus/blob/main/custom_components/solax_modbus/plugin_solis.py) (which lists the S6-EH3P20K-H as a three-phase hybrid), [Pho3niX90/solis_modbus](https://github.com/Pho3niX90/solis_modbus) and [fboundy/ha_solis_modbus](https://github.com/fboundy/ha_solis_modbus). Input registers, big-endian 32-bit values, read blocks of 40, unit id 1, no address offset.
* **Battery sign**: direction register 33135 (0 charging, 1 discharging) decides; Pho3niX90/solis_modbus notes that S6-EH3P firmware reports 33149 already signed, so the module uses it as a magnitude.
* **Inverter status codes** of register 33095: the "Inverter Status" table in `plugin_solis.py`.
* **SolisCloud signing** (Content-MD5, Date, HMAC-SHA1, `API keyId:sign`), the `code == "0"` success check, the `inverterList` / `inverterDetail` endpoints and fields, the unit strings (`kW`, `MWh`), and battery sign from `storageBatteryCurrent`: [hultenvp/soliscloud_api](https://github.com/hultenvp/soliscloud_api) and [hultenvp/solis-sensor](https://github.com/hultenvp/solis-sensor). HTTP 408 for a skewed clock is from solis-sensor.
* **Home Assistant entity keys** and the battery sign (`battery_power` + charging): `plugin_solis.py`.

Assumed, please report if your inverter disagrees:

* The **grid sign** of register 33130 and of the cloud's `psum` (assumed positive when feeding in). Only register 33263 is documented as "positive when exporting". `invertGridPower` / `haInvertGridPower` flip it.
* The **SolisCloud error codes and messages** for a wrong key and for rate limiting (the module matches on HTTP 401 / 403 / 429 and on words like "sign", "auth", "too frequent").
* **PV power from the cloud** as the sum of the string powers `pow1`..`pow32` (falls back to `pac`), and the presence of `eTodayStr`.
* The cloud inverter **state values** 1 online, 2 offline, 3 alarm (from soliscloud_api's types only).
* `requestGap` of 200 ms between Modbus requests (a safe default for slow RS485 gateways, not a documented requirement).
* The COM port **pinout and serial settings** above (community-published, not from the S6-EH3P manual).
* The Home Assistant prefix `solis`: it is whatever name you gave the solax-modbus hub.
* **The USB RS485 transport as a whole is untested on a real adapter and a real inverter.** Its tests use a fake serial port and fake system calls. In particular, that `stty` plus Node.js `tty.ReadStream` on the adapter's tty behaves on Raspberry Pi OS as it does on other Linux systems, that common CH340 / FTDI / CP2102 adapters switch the RS485 direction on their own fast enough for the inverter's answer, and that 9600 8N1 at unit 1 is what the S6-EH3P COM port uses.

## Development

```bash
npm test
```

The tests use fixtures only (`test/fixtures`): SolisCloud answers shaped after the public integrations, Modbus register snapshots of an S6-EH3P (day and night), and Home Assistant state answers. The Modbus tests run against a small fake Modbus server on `127.0.0.1` (`test/helpers/fakeModbusServer.js`, Modbus TCP and RTU over TCP); the USB tests use a fake serial port (`test/helpers/fakeSerialPort.js`) and never open a `/dev` device or run `stty`. No network, no real inverter, no real SolisCloud account, no real Home Assistant and no real key or token.

## Issues

If you find any problems, bugs or have questions, please open a [GitHub issue](https://github.com/pitylee/MMM-Solis/issues) in this repository.

## Disclaimer

Not affiliated with, endorsed by or connected to Ginlong Technologies, Solis or SolisCloud. All product and company names are trademarks or registered trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them.
