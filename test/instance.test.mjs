import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import net from 'node:net'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { Module as BlueBolt, assertDefinitionsAreValid, startModule } from './companion-host.mjs'
import { badNetwork } from './bad-network.mjs'

const cleanups = []
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()()
})

// Construct the instance the way Companion's host does, recording what it reports
function createInstance() {
	const t = { statuses: [], variables: {}, logs: [] }
	t.instance = new BlueBolt({
		_isInstanceContext: true,
		id: 'test',
		label: 'bluebolt',
		updateStatus: (status) => t.statuses.push(status),
		setActionDefinitions: (defs) => (t.actions = defs),
		setFeedbackDefinitions: (defs) => (t.feedbacks = defs),
		setVariableDefinitions: (defs) => (t.variableDefinitions = defs),
		setVariableValues: (values) => Object.assign(t.variables, values),
		setPresetDefinitions: () => {},
		checkAllFeedbacks: () => {},
		checkFeedbacks: () => {},
	})
	t.instance.log = (level, message) => t.logs.push({ level, message })
	cleanups.push(() => t.instance.destroy())
	return t
}

async function waitFor(check, message) {
	for (let i = 0; i < 200; i++) {
		if (check()) return
		await sleep(10)
	}
	assert.fail(`Timed out waiting for ${message}`)
}

// A fake UDP device. reply(message) returns the text to answer with, if any
async function fakeUdp(reply, delay = 0) {
	const socket = dgram.createSocket('udp4')
	const received = []
	socket.on('message', async (data, from) => {
		received.push(data.toString())
		const answer = reply(data.toString())
		if (delay) await sleep(delay)
		if (answer !== undefined && !socket.closed) {
			socket.send(answer, from.port, from.address)
		}
	})
	socket.bind(0, '127.0.0.1')
	await once(socket, 'listening')
	BlueBolt.PORTS.udp = socket.address().port
	cleanups.push(() => {
		socket.closed = true
		socket.close()
	})
	return received
}

async function fakeTelnet(greeting) {
	const chunks = []
	const server = net.createServer((socket) => {
		socket.on('error', () => {})
		socket.on('data', (data) => chunks.push(data))
		if (greeting) socket.write(greeting)
		cleanups.push(() => socket.destroy())
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	BlueBolt.PORTS.telnet = server.address().port
	cleanups.push(() => server.close())
	return () => Buffer.concat(chunks)
}

const m4000Status = (overrides = '') =>
	`<device class="m4000" id="1"><ack xid="pollCallback"/><status>
  <voltage>120</voltage><amperage>1.5</amperage><wattage>180</wattage>
  <pwrva>182</pwrva><pwrfact>0.99</pwrfact>
  <outlet id="1">1</outlet><outlet id="2">0</outlet><outlet id="3">1</outlet>
  <seq>0</seq><pwrcond>0</pwrcond><wiringfault>0</wiringfault>
  <triggersense>1</triggersense><trigger>0</trigger>${overrides}</status></device>`

const polled = {
	model: 'm4000',
	host: '127.0.0.1',
	id: '1',
	pollingEnable: true,
	pollingInterval: 100,
}

test('polling reads the device state', async () => {
	const received = await fakeUdp(() => m4000Status())
	const t = createInstance()
	await t.instance.init(polled)
	await waitFor(() => t.variables.voltage, 'variables')
	assert.equal(
		received[0],
		'<?xml version="1.0" ?><device class="m4000" id="1"><command xid="pollCallback"><sendstatus/></command></device>\n',
	)
	assert.deepEqual(t.variables, {
		voltage: '120',
		amperage: '1.5',
		wattage: '180',
		pwrva: '182',
		pwrfact: '0.99',
		bank1: '1',
		bank2: '0',
		bank3: '1',
		seq: '0',
		pwrcond: '0',
		wiringfault: '0',
		triggersense: '1',
		trigger: '0',
	})
	assert.deepEqual(t.statuses, ['connecting', 'ok'])
	const powerStatus = (bank) => t.feedbacks.powerStatus.callback({ options: { bank, option: '1' } })
	assert.equal(powerStatus(1), true)
	assert.equal(powerStatus(2), false)
})

test('SmartLink models read their own status fields', async () => {
	const t = createInstance()
	await fakeUdp(() => undefined)
	await t.instance.init({ ...polled, model: 'cn1800', pollingEnable: false })
	const flags =
		'<remote>1</remote><protok>1</protok><smp>1</smp><secok>0</secok><overvolt>0</overvolt><undervolt>0</undervolt><pwrok>1</pwrok><seqprog>0</seqprog>'
	t.instance.incomingDataUDP(Buffer.from(m4000Status(flags)))
	assert.equal(t.variables.secok, '0')
	assert.equal(t.variables.pwrok, '1')
	assert.equal(t.variables.seq, undefined)
})

test('an SM3 reports the power of each bank, and the total', async () => {
	// From a real SM3 Pro, with a load added to the first bank
	const banks = [
		['0.50', '45.00', '60.00', '0.75'],
		['0.02', '0.00', '2.89', '0.00'],
	]
		.map(
			([a, w, va, pf], i) =>
				`<amperage id='${i + 1}'>${a}</amperage><wattage id='${i + 1}'>${w}</wattage><pwrva id='${i + 1}'>${va}</pwrva><pwrfact id='${i + 1}'>${pf}</pwrfact>`,
		)
		.join('')
	await fakeUdp(
		() =>
			`<?xml version="1.0" ?><device class="sm3" id="1"><status time='1798579849'><voltage>119.65</voltage><voltpeak time='0'>0.00</voltpeak>${banks}<seq>0</seq><pwrcond>0</pwrcond><wiringfault>0</wiringfault><outlet id='1'>1</outlet><outlet id='2'>1</outlet></status><ack xid="pollCallback"/></device>`,
	)
	const t = await startInCompanion({ ...polled, model: 'sm3' })
	await waitFor(() => t.variables.voltage === '119.65', 'variables')
	const expected = {
		amperage: '0.52',
		wattage: '45.00',
		pwrva: '62.89',
		pwrfact: '0.72',
		amperage_bank1: '0.50',
		amperage_bank2: '0.02',
		wattage_bank1: '45.00',
		wattage_bank2: '0.00',
		pwrva_bank1: '60.00',
		pwrva_bank2: '2.89',
		pwrfact_bank1: '0.75',
		pwrfact_bank2: '0.00',
		bank1: '1',
		bank2: '1',
	}
	for (const [id, value] of Object.entries(expected)) assert.equal(t.variables[id], value, id)
})

test('unexpected UDP replies are ignored', async () => {
	await fakeUdp(() => undefined)
	const t = createInstance()
	await t.instance.init({ ...polled, pollingEnable: false })
	for (const reply of [
		'',
		'hello',
		'<device><ack',
		'<other/>',
		'<device/>',
		'<device class="m4000"><status/></device>',
		'<device><ack>x</ack></device>',
		'<device><ack xid="pollCallback"/></device>',
		'<device><ack xid="pollCallback"/><status/></device>',
		'<device><ack xid="pollCallback"/><status>text</status></device>',
	]) {
		assert.doesNotThrow(() => t.instance.incomingDataUDP(Buffer.from(reply)), reply)
	}
	assert.deepEqual(t.variables, {})
})

test('a partial reply keeps the last known values', async () => {
	await fakeUdp(() => undefined)
	const t = createInstance()
	await t.instance.init({ ...polled, pollingEnable: false })
	t.instance.incomingDataUDP(Buffer.from(m4000Status()))
	t.instance.incomingDataUDP(
		Buffer.from('<device><ack xid="pollCallback"/><status><voltage>119</voltage></status></device>'),
	)
	assert.equal(t.variables.voltage, '119')
	assert.equal(t.variables.bank1, '1')
})

test("replies slower than the poll interval don't change the status", async () => {
	await fakeUdp(() => m4000Status(), 150)
	const t = createInstance()
	await t.instance.init(polled)
	await sleep(3500)
	assert.deepEqual(t.statuses, ['connecting', 'ok'])
})

test('a silent device is reported once, and recovers', async () => {
	let answering = false
	await fakeUdp(() => (answering ? m4000Status() : undefined))
	const t = createInstance()
	await t.instance.init(polled)
	await sleep(3500)
	assert.deepEqual(t.statuses, ['connecting', 'disconnected'])
	answering = true
	await waitFor(() => t.statuses.at(-1) === 'ok', 'recovery')
	assert.deepEqual(t.statuses, ['connecting', 'disconnected', 'ok'])
})

test('Telnet commands reach the device', async () => {
	const received = await fakeTelnet()
	const t = createInstance()
	await t.instance.init({ model: 'm4315', host: '127.0.0.1' })
	await waitFor(() => t.statuses.at(-1) === 'ok', 'connection')
	await t.actions.telnet_cmd_power.callback({
		options: { id_bank: 3, id_power_option: 'OFF' },
	})
	await waitFor(() => received().length, 'command')
	assert.equal(received().toString(), '!SWITCH 3 OFF\r')
})

test('Telnet option negotiation is refused', async () => {
	// DO echo, WILL suppress go ahead
	const received = await fakeTelnet(Buffer.from([255, 253, 1, 255, 251, 3]))
	const t = createInstance()
	await t.instance.init({ model: 'm4315', host: '127.0.0.1' })
	await waitFor(() => received().length >= 6, 'negotiation')
	// WONT echo, DONT suppress go ahead
	assert.deepEqual([...received()], [255, 252, 1, 255, 254, 3])
})

// Check on Telnet connections more often than usual
function checkOften() {
	const { interval } = BlueBolt.TELNET_CHECK
	BlueBolt.TELNET_CHECK.interval = 100
	cleanups.push(() => (BlueBolt.TELNET_CHECK.interval = interval))
}

test('a Telnet address that never answers is reported', async () => {
	checkOften()
	const { connect } = net.Socket.prototype
	cleanups.push(() => (net.Socket.prototype.connect = connect))
	let attempts = 0
	net.Socket.prototype.connect = function () {
		attempts++
		return this
	}
	const t = createInstance()
	await t.instance.init({ model: 'm4315', host: '127.0.0.1' })
	await waitFor(() => attempts >= 4, 'several attempts')
	assert.deepEqual([...new Set(t.statuses)], ['connecting', 'connection_failure'])
	assert.equal(t.statuses.at(-1), 'connection_failure')
	assert.equal(t.logs.filter((l) => /timed out/.test(l.message)).length, 1)
	net.Socket.prototype.connect = connect
	await fakeTelnet()
	await waitFor(() => t.statuses.at(-1) === 'ok', 'the connection')
})

test('a command sent while the Telnet device is off is logged, not thrown', async () => {
	const server = net.createServer().listen(0, '127.0.0.1')
	await once(server, 'listening')
	BlueBolt.PORTS.telnet = server.address().port
	server.close()
	const t = createInstance()
	await t.instance.init({ model: 'm4315', host: '127.0.0.1' })
	await waitFor(() => t.logs.some((l) => /ECONNREFUSED/.test(l.message)), 'the refused connection')
	await t.actions.telnet_cmd_power.callback({ options: { id_bank: 1, id_power_option: 'ON' } })
	assert.match(t.logs.at(-1).message, /device is not connected/)
})

test('a Telnet connection the device closes is reopened once', async () => {
	const { network, sockets, t } = await connectM4315(true)
	await waitFor(() => t.instance.answersQueries, 'an answer')
	sockets[0].end()
	await waitFor(() => t.statuses.at(-1) === 'disconnected', 'the closed connection')
	await waitFor(() => t.statuses.at(-1) === 'ok', 'the new connection')
	await sleep(1500)
	assert.equal(t.statuses.at(-1), 'ok')
	assert.equal(network.opened, 2)
	assert.ok(!t.logs.some((l) => /No response/.test(l.message)))
})

// An M4315 behind a network that can fail
async function connectM4315(answer) {
	checkOften()
	const received = []
	const sockets = []
	const server = net.createServer((socket) => {
		sockets.push(socket)
		socket.on('error', () => {})
		socket.on('data', (data) => {
			received.push(data.toString())
			if (answer && data.toString().includes('?POWERSTAT\r')) {
				// Split, as it can be on a real network
				socket.write('>$PWR = NOR')
				setTimeout(() => socket.destroyed || socket.write('MAL\r\n>'), 5)
			}
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	cleanups.push(() => server.close())
	const network = await badNetwork(server.address().port)
	cleanups.push(() => network.close())
	BlueBolt.PORTS.telnet = network.port
	const t = createInstance()
	await t.instance.init({ model: 'm4315', host: '127.0.0.1' })
	await waitFor(() => t.statuses.at(-1) === 'ok', 'connection')
	return { network, received, sockets, t }
}

test('a Telnet connection that goes silent is reopened', async () => {
	const { network, received, t } = await connectM4315(true)
	await sleep(500)
	assert.equal(network.opened, 1)
	network.freeze()
	await waitFor(() => t.statuses.at(-1) === 'disconnected', 'the outage')
	const shown = t.statuses.length
	await waitFor(() => network.opened >= 4, 'several reconnect attempts')
	assert.ok(t.statuses.slice(shown).every((status) => status === 'disconnected'))
	assert.equal(t.logs.filter((l) => /No response/.test(l.message)).length, 1)
	network.restore()
	await waitFor(() => t.statuses.at(-1) === 'ok', 'recovery')
	await t.actions.telnet_cmd_power.callback({ options: { id_bank: 2, id_power_option: 'ON' } })
	await waitFor(() => received.join('').includes('!SWITCH 2 ON\r'), 'the command')
})

test('a Telnet device that never answers queries stays connected', async () => {
	const { network, received, t } = await connectM4315(false)
	await waitFor(() => received.join('').split('?POWERSTAT').length > 6, 'several checks')
	assert.equal(network.opened, 1)
	assert.equal(t.statuses.at(-1), 'ok')
})

test('commands without a connection are logged, not thrown', async () => {
	const t = createInstance()
	await t.instance.init({ model: 'm4000' })
	assert.equal(t.statuses.at(-1), 'bad_config')
	await t.actions.udp_cmd_reboot.callback({ options: {} })
	assert.match(t.logs.at(-1).message, /not sent/)
})

test('changing to a model without variables clears the old definitions', async () => {
	await fakeUdp(() => undefined)
	await fakeTelnet()
	const t = createInstance()
	await t.instance.init({ ...polled, pollingEnable: false })
	assert.ok(t.variableDefinitions.voltage && t.feedbacks.powerStatus)
	await t.instance.configUpdated({ model: 'm4315', host: '127.0.0.1' })
	assert.deepEqual(t.variableDefinitions, {})
	assert.deepEqual(t.feedbacks, {})
})

test('a network error is logged once while polling, and for every command otherwise', async () => {
	await fakeUdp(() => undefined)
	for (const [pollingEnable, expected] of [
		[true, 1],
		[false, 3],
	]) {
		const t = createInstance()
		await t.instance.init({ ...polled, pollingEnable })
		for (let i = 0; i < 3; i++) {
			t.instance.udp.emit('error', new Error('getaddrinfo ENOTFOUND'))
		}
		assert.equal(t.logs.filter((l) => l.level === 'error').length, expected)
	}
})

test('the status recovers after a socket error', async () => {
	await fakeUdp(() => m4000Status())
	const t = createInstance()
	await t.instance.init(polled)
	await waitFor(() => t.statuses.at(-1) === 'ok', 'first reply')
	t.instance.udp.emit('status_change', 'unknown_error', 'test')
	assert.equal(t.statuses.at(-1), 'unknown_error')
	await waitFor(() => t.statuses.at(-1) === 'ok', 'recovery')
})

const allModels = JSON.parse(await readFile(new URL('../src/models.json', import.meta.url), 'utf8'))

// Start the module as Companion does
async function startInCompanion(config) {
	const t = await startModule({
		config: { ...polled, pollingEnable: false, ...config },
	})
	cleanups.push(() => t.destroy())
	return t
}

for (const [model, { label, banks, protocol }] of Object.entries(allModels)) {
	test(`Companion accepts every default and preset for the ${label}`, async () => {
		await fakeUdp(() => undefined)
		await fakeTelnet()
		const t = await startInCompanion({ model })
		await assertDefinitionsAreValid(t)
		const power = protocol === 'udp' ? 'udp_cmd_power' : 'telnet_cmd_power'
		assert.equal(power in t.actions, banks > 0)
		if (banks > 0) {
			await assert.rejects(t.run(power, { id_bank: banks + 1 }), /Companion refuses/)
		}
	})
}

test('UDP commands reach the device', async () => {
	const received = await fakeUdp(() => undefined)
	const t = await startInCompanion({ model: 'sm3', id: '0010F1' })
	await t.run('udp_cmd_power', { id_bank: 2, id_power_option: 'off' })
	await waitFor(() => received.length === 1, 'command')
	assert.equal(
		received[0],
		'<?xml version="1.0" ?><device class="sm3" id="0010F1"><command><outlet id="2">0</outlet></command></device>\n',
	)
})

test('toggle and feedback follow the polled state', async () => {
	const outlets = { 1: '1', 2: '0', 3: '1' }
	const received = await fakeUdp((message) => {
		const command = message.match(/<outlet id="(\d)">(\d)<\/outlet>/)
		if (command) outlets[command[1]] = command[2]
		if (!message.includes('<sendstatus/>')) return undefined
		return m4000Status().replace(/<outlet id="(\d)">\d/g, (_, id) => `<outlet id="${id}">${outlets[id]}`)
	})
	const t = await startInCompanion({ pollingEnable: true })
	await waitFor(() => t.variables.bank1 === '1', 'the first state')
	// Saved by v2.0, when each bank had its own feedback
	const bank1 = await t.savedFeedback('bank1', { option: '1' })
	const bank2 = await t.savedFeedback('bank2', { option: '0' })
	const bank3 = await t.savedFeedback('bank3', { option: 1 })
	assert.deepEqual([bank1(), bank2(), bank3()], [true, true, true])
	await t.run('udp_cmd_power', { id_bank: 1, id_power_option: 'toggle' })
	await waitFor(() => bank1() === false, 'the feedback')
	assert.deepEqual([bank2(), bank3()], [true, true])
	assert.ok(received.some((m) => m.includes('<outlet id="1">0</outlet>')))
})
