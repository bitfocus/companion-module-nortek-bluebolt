const {
  InstanceBase,
  Regex,
  UDPHelper,
  TelnetHelper,
  InstanceStatus,
} = require("@companion-module/base");
const { parseString } = require("xml2js");
const actions = require("./actions");
const variables = require("./variables");
const feedbacks = require("./feedbacks");
const presets = require("./presets");
const models = require("./models.json");

const PORTS = { udp: 57010, telnet: 23 };
const DEFAULT_POLL_INTERVAL = 500;
// A device is reported as disconnected after this many missed polls, but never
// sooner than the minimum, so one slow or lost UDP reply doesn't change the status
const MISSED_POLLS = 3;
const MIN_REPLY_TIMEOUT = 3000;
// A lost Telnet connection can stay open without any error, so check on the device
// this often, and reconnect once this many checks in a row have gone unanswered
const TELNET_CHECK = { interval: 10000, missed: 2 };
const TELNET_RECONNECT_DELAY = 1000;

// The text of the first <key> element in a parsed xml2js node, or undefined
function textOf(value) {
  const first = Array.isArray(value) ? value[0] : value;
  return first !== null && typeof first === "object" ? first._ : first;
}

module.exports = class BlueBoltInstance extends InstanceBase {
  constructor(internal) {
    super(internal);

    Object.assign(this, {
      ...actions,
      ...variables,
      ...feedbacks,
      ...presets,
    });
  }

  async init(config) {
    this.closeConnection();

    this.config = config;

    if (!this.config.model) {
      this.config.model = "m4000";
    }
    this.model = models[this.config.model];
    this.varStates = {};
    this.connected = false;
    this.timedOut = false;
    this.lastNetworkError = undefined;

    this.updateStatus(InstanceStatus.Connecting);

    // Set these up first, so they always match the selected model
    this.updateActions();
    this.updateVariables();
    this.updateFeedbacks();
    this.updatePresets();

    if (this.config.host) {
      if (this.model.protocol == "udp") {
        this.udp = new UDPHelper(this.config.host, PORTS.udp);
        this.udp.on("error", (err) => {
          this.logNetworkError(err);
        });

        this.udp.on("status_change", (status, message) => {
          // An open UDP socket says nothing about the device. When polling, wait for a reply
          if (status === InstanceStatus.Ok && this.config.pollingEnable) return;
          this.connected = false; // so the next reply sets the status again
          this.updateStatus(status, message);
        });

        // If we get data, thing should be good
        this.udp.on("data", (data) => {
          this.incomingDataUDP(data);
        });
        if (!this.config.id) {
          this.log(
            "warn",
            `No Device ID is set. ${this.model.label} expects its ${this.model.deviceID}`,
          );
        }
        if (this.config.pollingEnable) {
          this.lastReply = Date.now();
          this.pollTimer = setInterval(
            this.poll.bind(this),
            this.pollInterval(),
          );
          this.poll();
        }
      } else if (this.model.protocol == "telnet") {
        this.answersQueries = false;
        this.connectTelnet();
        this.telnetTimer = setInterval(
          this.checkTelnet.bind(this),
          TELNET_CHECK.interval,
        );
      } else {
        this.updateStatus(InstanceStatus.BadConfig);
      }
    } else {
      this.updateStatus(InstanceStatus.BadConfig, "Device IP is not set");
    }
  }

  connectTelnet() {
    clearTimeout(this.telnetReconnect);
    this.telnet?.destroy();
    this.telnet = new TelnetHelper(this.config.host, PORTS.telnet);
    this.telnetConnecting = false;
    this.missedChecks = 0;
    this.telnetText = "";

    this.telnet.on("error", (err) => {
      this.logNetworkError(err);
    });

    // TelnetHelper reconnects by itself, but after the device closes the connection
    // it no longer passes on what it receives, so replace it before it does
    this.telnet.on("end", () => {
      clearTimeout(this.telnetReconnect);
      this.telnetReconnect = setTimeout(
        () => this.connectTelnet(),
        TELNET_RECONNECT_DELAY,
      );
    });

    this.telnet.on("status_change", (status, message) => {
      if (status === InstanceStatus.Ok) {
        this.lastNetworkError = undefined;
        this.missedChecks = 0;
        // After an outage, wait for an answer before showing it as connected
        if (this.timedOut) return this.queryTelnet();
      }
      if (this.timedOut && status === InstanceStatus.Connecting) return;
      this.updateStatus(status, message);
    });

    this.telnet.on("data", (data) => {
      this.incomingDataTelnet(data);
    });

    this.telnet.on("iac", (type, info) => {
      // tell remote we WONT do anything we're asked to DO
      if (type == "DO") {
        this.telnet.send(Buffer.from([255, 252, info]));
      }

      // tell the remote DONT do whatever they WILL offer
      if (type == "WILL") {
        this.telnet.send(Buffer.from([255, 254, info]));
      }
    });
  }

  queryTelnet() {
    this.missedChecks++;
    this.telnet.send("?POWERSTAT\r");
  }

  checkTelnet() {
    if (this.telnet.isConnected) {
      // Only a device that has answered this query before is expected to answer it
      if (this.answersQueries && this.missedChecks >= TELNET_CHECK.missed) {
        this.telnetTimedOut();
      } else {
        this.queryTelnet();
      }
    } else if (this.telnet.isConnecting && this.telnetConnecting) {
      // Still connecting since the last check
      this.telnetTimedOut();
    }
    this.telnetConnecting = this.telnet.isConnecting;
  }

  telnetTimedOut() {
    if (this.answersQueries) {
      if (!this.timedOut) this.log("warn", "No response, reconnecting");
      this.timedOut = true;
      this.updateStatus(InstanceStatus.Disconnected, "Connection timed out");
    } else {
      this.logNetworkError(new Error("Connection timed out"));
      this.updateStatus(
        InstanceStatus.ConnectionFailure,
        "Connection timed out",
      );
    }
    this.connectTelnet();
  }

  incomingDataTelnet(data) {
    this.missedChecks = 0;
    // A reply can be split across reads, so keep the end of the last one
    this.telnetText = (this.telnetText + data.toString("latin1")).slice(-100);
    if (/\$PWR *= *(NORMAL|\w*VOLTAGE|RECOVERY)/.test(this.telnetText)) {
      this.answersQueries = true;
    }
    if (this.timedOut) {
      this.timedOut = false;
      this.updateStatus(InstanceStatus.Ok);
    }
  }

  // Stop polling and close any open sockets
  closeConnection() {
    clearTimeout(this.telnetReconnect);
    if (this.telnetTimer) {
      clearInterval(this.telnetTimer);
      delete this.telnetTimer;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      delete this.pollTimer;
    }
    if (this.udp) {
      this.udp.destroy();
      delete this.udp;
    }
    if (this.telnet) {
      this.telnet.destroy();
      delete this.telnet;
    }
  }

  // When module gets deleted
  async destroy() {
    this.closeConnection();
    this.log("debug", "destroy " + this.id);
  }

  async configUpdated(config) {
    this.log("info", "New config: " + config.model);
    await this.init(config);
  }

  // Return config fields for web config
  getConfigFields() {
    // Generate table of options for config page
    this.model_table = `<table class="tg"><thead><tr><th>Model</th><th>Protocol</th><th>Device IP</th><th>Device ID</th></tr></thead><tbody>`;
    for (let modelOption of Object.values(models)) {
      this.model_table += `<tr><td>${modelOption.label}</td><td>${
        modelOption.smartlink
          ? modelOption.protocol + " + SmartLink"
          : modelOption.protocol
      }</td><td>${
        modelOption.smartlink ? "BB-RS232 IP" : "Device IP"
      }</td><td>${modelOption.deviceID}</td></tr>`;
    }
    this.model_table += `</tbody></table>`;

    return [
      {
        type: "static-text",
        id: "table",
        width: 12,
        value: `${this.model_table}
					<div>
						<br>
						Note: Each device in a SmartLink chain needs its own instance of this module!
					</div>`,
      },
      {
        type: "dropdown",
        id: "model",
        label: "Device Model",
        width: 6,
        required: true,
        default: "m4000",
        choices: Object.values(models),
      },
      {
        type: "textinput",
        id: "host",
        label: "Device IP or hostname",
        width: 6,
        required: true,
        regex: Regex.HOSTNAME,
      },
      {
        type: "textinput",
        id: "id",
        label: "Device ID",
        width: 12,
        regex: "/^[a-zA-Z0-9]*$/",
      },
      {
        type: "checkbox",
        id: "pollingEnable",
        label: "Polling (UDP Only)",
        description: "Enable polling for variables/feedback?",
        width: 6,
        default: false,
      },
      {
        type: "number",
        id: "pollingInterval",
        label: "Polling Interval (in ms)",
        width: 6,
        min: 100,
        max: 10000,
        default: DEFAULT_POLL_INTERVAL,
        required: true,
      },
    ];
  }

  clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // Log an error once when it repeats by itself, on every poll or reconnect.
  // Without those, each error comes from a command the user sent, so log them all
  logNetworkError(err) {
    const automatic = this.pollTimer || this.telnet;
    if (automatic && err.message === this.lastNetworkError) return;
    this.lastNetworkError = err.message;
    this.log("error", "Network error: " + err.message);
  }

  pollInterval() {
    const interval = Number(this.config.pollingInterval);
    return this.clamp(interval || DEFAULT_POLL_INTERVAL, 100, 10000);
  }

  poll() {
    const timeout = Math.max(
      this.pollInterval() * MISSED_POLLS,
      MIN_REPLY_TIMEOUT,
    );
    // Report it once, until the next reply
    if (!this.timedOut && Date.now() - this.lastReply > timeout) {
      this.timedOut = true;
      this.connected = false;
      this.updateStatus(InstanceStatus.Disconnected, "Connection timed out");
    }
    this.sendBlueBolt("<sendstatus/>", "pollCallback");
  }

  incomingDataUDP(data) {
    let parseError, result;
    // Only collect the result here: xml2js calls back again if the callback throws
    parseString(data, (err, parsed) => {
      parseError ??= err;
      result = parsed;
    });
    if (parseError || !result) {
      this.log(
        "debug",
        `Ignored a reply that is not valid XML: ${parseError?.message ?? "empty"}`,
      );
      return;
    }

    switch (result.device?.ack?.[0]?.$?.xid) {
      case "pollCallback":
        this.pollCallback(result);
        break;
    }
  }

  // Some models measure each bank on its own. Returns those values, and the total of all banks
  bankPower(status) {
    const values = {};
    const total = (key) => {
      const banks = (status[key] ?? []).map((node, i) => {
        const value = textOf(node);
        if (value !== undefined)
          values[`${key}_bank${node.$?.id ?? i + 1}`] = value;
        return Number(value);
      });
      const sum = banks.reduce((a, b) => a + b, 0);
      if (banks.length === 0 || !Number.isFinite(sum)) return undefined;
      values[key] = sum.toFixed(2);
      return sum;
    };
    total("amperage");
    const watts = total("wattage");
    const va = total("pwrva");
    total("pwrfact");
    // Power factors can't be added up
    delete values.pwrfact;
    if (watts !== undefined && va !== undefined)
      values.pwrfact = (va > 0 ? watts / va : 0).toFixed(2);
    return values;
  }

  pollCallback(data) {
    this.lastReply = Date.now();
    if (!this.connected) {
      this.connected = true;
      this.timedOut = false;
      this.lastNetworkError = undefined;
      this.updateStatus(InstanceStatus.Ok);
    }

    const status = data.device?.status?.[0];
    if (!this.model.variables || !status || typeof status !== "object") return;

    const keys = [];
    if (this.model.variables.power === true) {
      keys.push("voltage");
      if (this.model.variables.bankPower === true) {
        Object.assign(this.varStates, this.bankPower(status));
      } else {
        keys.push("amperage", "wattage", "pwrva", "pwrfact");
      }
      if (this.model.smartlink === true) {
        keys.push("remote", "protok", "smp", "secok");
        keys.push("overvolt", "undervolt", "pwrok", "seqprog");
      } else {
        keys.push("seq", "pwrcond", "wiringfault");
      }
      for (let i = 0; i < this.model.banks; i++) {
        const outlet = textOf(status.outlet?.[i]);
        if (outlet !== undefined) this.varStates[`bank${i + 1}`] = outlet;
      }
    }
    if (this.model.variables.trigger === true) {
      keys.push("triggersense", "trigger");
    }
    // A value missing from the reply keeps its last known state
    for (const key of keys) {
      const value = textOf(status[key]);
      if (value !== undefined) this.varStates[key] = value;
    }

    this.setVariableValues(this.varStates);
    this.checkAllFeedbacks();
  }

  sendBlueBolt(cmd, cmdID) {
    const connection = this.udp ?? this.telnet;
    if (!connection) {
      this.log("warn", "Command not sent: Device IP is not set");
      return;
    }

    if (this.model.protocol == "udp") {
      const xid = cmdID ? ` xid="${cmdID}"` : "";
      cmd = `<?xml version="1.0" ?><device class="${this.config.model}" id="${this.config.id ?? ""}"><command${xid}>${cmd}</command></device>\n`;
      this.udp.send(cmd);
    } else if (!this.telnet.isConnected || !this.telnet.send(cmd + "\r")) {
      this.log("warn", `Command not sent, device is not connected: ${cmd}`);
      return;
    }
    this.log("debug", "Sent: " + cmd + " over " + this.model.protocol);
  }
};

module.exports.PORTS = PORTS;
module.exports.TELNET_CHECK = TELNET_CHECK;
