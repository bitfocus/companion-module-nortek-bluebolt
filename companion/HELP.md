## Nortek Bluebolt

### Configuration

- **Device Model**: the table in the connection settings shows which address and ID each model needs.
- **Device IP or hostname**: the device itself, or the BB-RS232 for models connected through one.
- **Device ID**: the MAC address or serial number, as shown in the table. Not needed for the M4315 Pro.
- **Polling (UDP Only)**: reads the device state for variables, feedback, presets and the Toggle action. It also lets the module detect a lost connection: the status shows Disconnected when nothing has been received for three polls, or 3 seconds if that is longer. Without polling, OK only means that commands can be sent.

The M4315 Pro is controlled over Telnet. Variables and feedback aren't available for it. The module checks the connection every 10 seconds and reconnects if the device stops answering.

**Available commands for Bluebolt** (Depends on module connected)

- Power on/off/cycle/toggle bank
- Sequence on/off
- Reboot
- Set Bank Delay
- Refresh Info
- Refresh Settings
- Enumerate
- Roll Call
- Set Bank Trigger
- Set Brightness

**Available variables for Bluebolt** (Depends on module connected)

- Current Voltage
- Current Amperage
- Current Wattage
- Current VA
- Current Power Factor
- Amperage, Wattage, VA and Power Factor of each bank (SM3 Pro)
- Bank Power Status
- Remote Sensing
- Surge Protection OK
- Series Mode Protection state
- Smartlink OK
- Power Status
- Sequence Status
- Trigger Status

**Available feedback for Bluebolt** (Depends on module connected)

- Bank Power Status
- Remote Sensing
- Surge Protection OK
- Series Mode Protection power relay state
- Smartlink OK
- Power Status
- Sequence Status

**Available presets for Bluebolt** (UDP models with power variables)

- Toggle Bank 1..N (per-bank, requires polling to be enabled)
- Built-in Bank Power Status feedback styling (green when bank is ON)
