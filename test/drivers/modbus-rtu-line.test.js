// modbus-rtu: what a serial line cannot tell you, and what the driver does about it. An
// adapter's echo looks like a write's acknowledgement; a late reply looks like the next answer;
// a queue of writes can starve the reads or go out stale; one register a unit ignores can hide
// the rest. Each test here fails when the behaviour it names is taken out (they were checked by
// doing so), against the simulated line in test/_support/drivers/rtu-sim.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModbusRtuDriver, createRtuBus } from '../../src/drivers/modbus-rtu.js';
import { frameGapMs, readRequest, writeRequest } from '../../src/drivers/modbus-rtu-frame.js';
import { createCaptureLog, makeCtx, makeDevice, realClock, sleep, waitFor } from '../_support/drivers/helpers.js';
import { createRtuSim, createUnit, sealFrame } from '../_support/drivers/rtu-sim.js';

const PATH = '/dev/serial/by-id/usb-FTDI_SECRETSERIAL123-if00-port0';
const T = 100; // the reply timeout in these tests
const QUARANTINE = 5 * T + 60;
const S = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' };

function setup({ units = {}, timeoutMs = T, deps = {} } = {}) {
  const sim = createRtuSim();
  const line = sim.addPort(PATH, units);
  const log = createCaptureLog();
  const drv = createModbusRtuDriver({ load: sim.load, platform: 'linux', ...deps }).create(makeCtx({ log, clock: realClock, options: { ports: { main: { path: PATH, timeoutMs } } } }));
  return { sim, line, drv, log };
}
const dev = (tags, conn = {}) => makeDevice({ protocol: 'rs485', conn: { modbusId: 1, baudRate: 115200, tickDuration: 10000, ...conn }, tags });
const tagsAt = (...addresses) => addresses.map((a) => ({ name: `t${a}`, mbAddress: a }));
const read = (drv, h, device) => drv.read(h, device.tags, { reason: 'interval', signal: new AbortController().signal });
const HR = (address, value) => ({ kind: 'modbus', registerType: 'holding', address, value });
const fcs = (line, from = 0) => line.sent.slice(from).map((x) => x.bytes[1]);
const deadUnit = (opts) => { const u = createUnit(opts); u.silent = Infinity; return u; };

// ─── 1. An echoing adapter and the acknowledgement of a write ───────────────────────────────

test('echo not known yet: a write to a dead unit is never sent, and never acknowledged', async () => {
  const unit = deadUnit({ holding: { 3: 0 } });
  const { drv, line } = setup({ units: { 1: unit } });
  line.echo = true;
  const d = dev([]);
  const h = await drv.open(d);
  const w = await drv.write(h, HR(3, 9)); // the first thing on the line after the port opened
  assert.equal(w.ok, false);
  assert.equal(w.error, 'no reply from unit 1 on port "main" to a read of hr3 made first; hr3=9 was not sent (modbus/timeout)');
  assert.deepEqual(line.sent.map((x) => [...x.bytes]), [[...sealFrame([1, 3, 0, 3, 0, 1])]], 'one read of the same register, and no FC06');
  assert.equal(unit.writes.length, 0);
  await drv.close(h);
});

test('echo not known yet: a write to a unit id nobody has, coil or register, is not sent', async () => {
  for (const echo of [true, false]) {
    const { drv, line } = setup({ units: { 1: createUnit({ holding: { 0: 1 } }) } });
    line.echo = echo;
    const d = dev([], { modbusId: 77 });
    const h = await drv.open(d);
    const w = await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 3, value: 1 });
    assert.equal(w.ok, false, `echo ${echo}`);
    assert.match(w.error, /co3=1 was not sent \(modbus\/timeout\)$/);
    assert.deepEqual(line.sent.map((x) => [...x.bytes]), [[...sealFrame([77, 1, 0, 3, 0, 1])]], 'a coil is checked with FC01');
    await drv.close(h);
  }
});

test('echo not known yet, unit alive: one read settles it, then the write goes out and is acknowledged', async () => {
  for (const echo of [true, false]) {
    const unit = createUnit({ holding: { 3: 0 } });
    const { drv, line } = setup({ units: { 1: unit } });
    line.echo = echo;
    const d = dev([]);
    const h = await drv.open(d);
    assert.deepEqual(await drv.write(h, HR(3, 9)), { ok: true, value: 9 }, `echo ${echo}`);
    assert.deepEqual(fcs(line), [3, 6]);
    assert.deepEqual(await drv.write(h, HR(3, 10)), { ok: true, value: 10 });
    assert.deepEqual(fcs(line), [3, 6, 6], 'known now: no second read');
    assert.deepEqual(unit.writes.map((x) => x.value), [9, 10]);
    await drv.close(h);
  }
});

test('echo not known yet: a register that cannot be read still settles it (the exception is an answer)', async () => {
  const unit = createUnit({ exceptions: { '3:8': 2 } });
  const { drv, line } = setup({ units: { 1: unit } });
  line.echo = true;
  const h = await drv.open(dev([]));
  assert.deepEqual(await drv.write(h, HR(8, 1)), { ok: true, value: 1 });
  assert.deepEqual(unit.writes, [{ fc: 6, addr: 8, value: 1 }]);
  await drv.close(h);
});

test('echo known: on an echoing adapter a write needs the frame twice, with or without stray bytes ahead of the echo', async () => {
  for (const echoNoise of [null, [0x00], [0xff, 0x01, 0x06]]) {
    const unit = createUnit({ holding: { 0: 42, 3: 0 } });
    const { drv, line } = setup({ units: { 1: unit } });
    line.echo = true;
    line.echoNoise = echoNoise;
    const d = dev(tagsAt(0));
    const h = await drv.open(d);
    assert.deepEqual((await read(drv, h, d)).values, { t0: 42 }, 'reads are not confused by the echo');
    assert.deepEqual(await drv.write(h, HR(3, 8)), { ok: true, value: 8 });
    unit.silent = Infinity;
    const w = await drv.write(h, HR(3, 9));
    assert.equal(w.ok, false, `only the echo came back (noise ${JSON.stringify(echoNoise)})`);
    assert.equal(w.error, 'no reply from unit 1 on port "main" after writing hr3 (modbus/timeout): the write may or may not have been carried out');
    assert.deepEqual(unit.writes.map((x) => x.value), [8]);
    await sleep(QUARANTINE);
    const r = await read(drv, h, d);
    assert.equal(r.reason, 'modbus/timeout', 'an echo alone is silence, not a damaged reply');
    await drv.close(h);
  }
});

test('echo is learnt again after the port was lost: another adapter may be on that path', async () => {
  const unit = createUnit({ holding: { 0: 1, 3: 0 } });
  const { drv, line, sim } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  await read(drv, h, d); // learnt: this adapter does not echo
  sim.unplug(PATH);
  await sleep(20);
  line.echo = true; // the adapter that comes back does
  sim.replug(PATH);
  unit.silent = Infinity;
  const w = await drv.write(h, HR(3, 9));
  assert.equal(w.ok, false);
  assert.match(w.error, /was not sent/);
  assert.equal(unit.writes.length, 0);
  assert.ok(!fcs(line).includes(6));
  await drv.close(h);
});

test('echo is kept across a reopen for other bus settings: no extra read, and an echo alone is still no acknowledgement', async () => {
  const u1 = createUnit({ holding: { 0: 1 } });
  const u2 = createUnit({ holding: { 0: 2, 3: 0 } });
  const { drv, line } = setup({ units: { 1: u1, 2: u2 } });
  line.echo = true;
  const d1 = dev(tagsAt(0));
  const d2 = dev(tagsAt(0), { modbusId: 2, baudRate: 9600 });
  const h1 = await drv.open(d1);
  const h2 = await drv.open(d2);
  await read(drv, h1, d1);
  await read(drv, h2, d2);
  await read(drv, h1, d1);
  const before = line.sent.length;
  assert.deepEqual(await drv.write(h2, HR(3, 5)), { ok: true, value: 5 }); // follows a reopen
  assert.deepEqual(fcs(line, before), [6], 'echo state survived the reopen');
  await read(drv, h1, d1);
  u2.silent = Infinity;
  const w = await drv.write(h2, HR(3, 9));
  assert.equal(w.ok, false);
  assert.match(w.error, /may or may not have been carried out/);
  assert.deepEqual(u2.writes.map((x) => x.value), [5]);
  await drv.close(h1);
  await drv.close(h2);
});

// ─── 2. Late replies ────────────────────────────────────────────────────────────────────────

test('a unit 1.5 × slower than the timeout: its first tag gets through on the retry, nothing lands under another tag, one warning', async () => {
  const unit = createUnit({ holding: { 0: 1111, 1: 2222, 2: 3333 }, delayMs: 1.5 * T });
  const { drv, log } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0, 1, 2));
  const h = await drv.open(d);
  for (let round = 0; round < 3; round++) {
    const r = await read(drv, h, d);
    assert.deepEqual(r.values, { t0: 1111 }, `round ${round}`);
    assert.deepEqual(r.errors, { t1: 'modbus/timeout', t2: 'modbus/timeout' });
    assert.equal(r.reachable, true);
    await sleep(2 * T); // the second reply goes by and is thrown away
  }
  assert.equal(log.lines.filter((l) => /unit 1 on port "main" answered after the reply timeout \(100 ms\).*raise "timeoutMs"/.test(l.msg)).length, 1);
  await drv.close(h);
});

for (const factor of [2.5, 3.5]) {
  test(`a unit ${factor} × slower than the timeout never has one tag's value published under another`, async () => {
    // Every reply arrives after its request was given up. Rounds follow each other at once, a
    // little later, and after the quarantine, so late replies meet every state the line has;
    // from the second round on the unit gets a single attempt (it was silent). A value may
    // still get through (the same request asked again is answered by the late reply to the
    // first), but only ever under the tag it belongs to.
    const right = { t0: 1111, t1: 2222, t2: 3333 };
    const unit = createUnit({ holding: { 0: 1111, 1: 2222, 2: 3333 }, delayMs: factor * T });
    const { drv, log, line } = setup({ units: { 1: unit } });
    const d = dev(tagsAt(0, 1, 2));
    const h = await drv.open(d);
    let empty = 0;
    for (const pause of [0, 0, 60, 130, QUARANTINE, 0, 90, 20, QUARANTINE, 0, 0, 170, 0, 40]) {
      await sleep(pause);
      const r = await read(drv, h, d);
      for (const [name, v] of Object.entries(r.values)) assert.equal(v, right[name], `after a ${pause} ms pause: ${name} = ${v}`);
      if (!Object.keys(r.values).length) {
        empty++;
        assert.deepEqual(r.errors, { t0: 'modbus/timeout', t1: 'modbus/timeout', t2: 'modbus/timeout' });
        if (!r.reachable) assert.equal(r.reason, 'modbus/timeout');
      }
    }
    assert.ok(empty >= 4, 'most rounds have nothing to report');
    assert.ok(line.sent.length >= 4, 'it was asked again after each quarantine');
    assert.equal(log.lines.filter((l) => /answered after the reply timeout/.test(l.msg)).length, 1, 'warned once');
    await drv.close(h);
    await sleep(factor * T);
  });
}

test('a late EXCEPTION is thrown away too: it is never reported for another register', async () => {
  const unit = createUnit({ holding: { 1: 2222 }, exceptions: { '3:0': 2 }, delayMs: 2.5 * T });
  const { drv } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0, 1));
  const h = await drv.open(d);
  for (const pause of [0, 0, 130, QUARANTINE, 0, 60, 0, QUARANTINE, 20, 0]) {
    await sleep(pause);
    const r = await read(drv, h, d);
    if (r.values.t1 !== undefined) assert.equal(r.values.t1, 2222);
    assert.doesNotMatch(String(r.errors?.t1), /exception/, `after a ${pause} ms pause: hr0's exception is never pinned on hr1`);
    assert.match(String(r.errors?.t0), /^modbus\/timeout$|^modbus exception 2 \(illegal data address\) at hr0$/);
    assert.equal(r.values.t0, undefined);
  }
  await drv.close(h);
  await sleep(2.5 * T);
});

test('a quarantined unit\'s late reply lands inside another unit\'s transaction: thrown away, and that transaction is untouched', async () => {
  const sim = createRtuSim();
  const slow = deadUnit();
  const live = createUnit({ holding: { 0: 0x0457, 1: 7 }, delayMs: 60 });
  const line = sim.addPort(PATH, { 1: slow, 2: live });
  const log = createCaptureLog();
  const bus = createRtuBus({ path: PATH, name: 'main', timeoutMs: T, clock: realClock, log, load: sim.load, platform: 'linux' });
  const A = readRequest(1, 3, 0, 1);
  await assert.rejects(bus.request({ settings: S, request: A }), (err) => err.code === 'timeout' && err.unanswered === true);
  assert.deepEqual(bus.stats().quarantined, [1]);
  // Another register of that unit: refused at once, nothing sent.
  const sent = line.sent.length;
  await assert.rejects(bus.request({ settings: S, request: readRequest(1, 3, 1, 1) }), (err) => err.code === 'timeout' && err.quarantined === true && err.notSent === true);
  assert.equal(line.sent.length, sent);

  // Unit 2 is asked; while its reply is on the way, unit 1's late reply to A arrives — the same
  // shape as what unit 2 will send (FC03, one register), with another unit id and value.
  const p = bus.request({ settings: S, request: readRequest(2, 3, 0, 1) });
  await waitFor(() => line.sent.length === sent + 1);
  await sleep(15);
  line.holder.emit('data', sealFrame([1, 3, 2, 0x0d, 0x05]));
  const frame = await p;
  assert.deepEqual([...frame], [...sealFrame([2, 3, 2, 0x04, 0x57])], 'unit 2 got its own answer');
  assert.deepEqual(bus.stats().quarantined, [], 'the owed reply has come: unit 1 may be asked again');
  assert.equal(bus.stats().lateDiscarded, 1);

  // The same, with the late frame and the real reply in ONE chunk, late frame first.
  await assert.rejects(bus.request({ settings: S, request: A }), (err) => err.code === 'timeout');
  const before = line.sent.length;
  live.silent = 1; // both frames are delivered by hand, as one chunk
  const q = bus.request({ settings: S, request: readRequest(2, 3, 1, 1) });
  await waitFor(() => line.sent.length === before + 1);
  line.holder.emit('data', Buffer.concat([sealFrame([1, 3, 2, 0x0d, 0x05]), sealFrame([2, 3, 2, 0x00, 0x07])]));
  assert.deepEqual([...await q], [...sealFrame([2, 3, 2, 0x00, 0x07])]);
  assert.equal(bus.stats().lateDiscarded, 2);

  // A late reply on an idle line.
  await sleep(80);
  await assert.rejects(bus.request({ settings: S, request: A }), (err) => err.code === 'timeout');
  line.holder.emit('data', sealFrame([1, 3, 2, 0x0d, 0x05]));
  assert.deepEqual(bus.stats().quarantined, []);
  assert.equal(log.lines.filter((l) => /answered after the reply timeout/.test(l.msg)).length, 1);
  await bus.close();
});

test('a quarantine ends by itself after 5 × the timeout when the reply never comes', async () => {
  const sim = createRtuSim();
  const unit = deadUnit({ holding: { 0: 5 } });
  sim.addPort(PATH, { 1: unit });
  const bus = createRtuBus({ path: PATH, name: 'main', timeoutMs: T, clock: realClock, load: sim.load, platform: 'linux' });
  await assert.rejects(bus.request({ settings: S, request: readRequest(1, 3, 0, 1) }));
  unit.silent = 0;
  await sleep(4 * T);
  await assert.rejects(bus.request({ settings: S, request: readRequest(1, 3, 1, 1) }), (err) => err.quarantined === true, 'still inside it');
  await sleep(T + 60);
  assert.equal((await bus.request({ settings: S, request: readRequest(1, 3, 0, 1) })).readUInt16BE(3), 5);
  await bus.close();
});

// ─── 3. Writes in the queue ─────────────────────────────────────────────────────────────────

test('a write that waited past its deadline is not sent, and says so', async () => {
  const live = createUnit({ holding: { 0: 1, 3: 0 } });
  const { drv, line } = setup({ units: { 1: deadUnit(), 2: live }, timeoutMs: 300, deps: { writeDeadlineMs: 150 } });
  const d1 = dev(tagsAt(0));
  const d2 = dev(tagsAt(0), { modbusId: 2 });
  const h1 = await drv.open(d1);
  const h2 = await drv.open(d2);
  await read(drv, h2, d2); // echo is known: the write would go straight out
  const slow = read(drv, h1, d1); // holds the line for a 300 ms timeout
  await waitFor(() => line.sent.length === 2);
  const w = await drv.write(h2, HR(3, 9));
  assert.equal(w.ok, false);
  assert.equal(w.error, 'bus busy: port "main" was not free within 0.15 s; hr3=9 was not sent');
  assert.equal(live.writes.length, 0);
  assert.ok(!fcs(line).includes(6), 'no FC06 went onto the line');
  await slow;
  // In time, it goes.
  await sleep(1600);
  assert.deepEqual(await drv.write(h2, HR(3, 9)), { ok: true, value: 9 });
  await drv.close(h1);
  await drv.close(h2);
});

test('no more than 8 writes wait on a port: the ninth is refused at once', async () => {
  const live = createUnit({ holding: { 0: 1 } });
  const { drv, line } = setup({ units: { 1: deadUnit(), 2: live }, timeoutMs: 300 });
  const d1 = dev(tagsAt(0));
  const d2 = dev(tagsAt(0), { modbusId: 2 });
  const h1 = await drv.open(d1);
  const h2 = await drv.open(d2);
  await read(drv, h2, d2);
  const slow = read(drv, h1, d1);
  await waitFor(() => line.sent.length === 2);
  const t0 = Date.now();
  const writes = Array.from({ length: 10 }, (_, i) => drv.write(h2, HR(10 + i, i)));
  const [ninth, tenth] = await Promise.all(writes.slice(8));
  assert.ok(Date.now() - t0 < 100, 'refused without waiting');
  for (const w of [ninth, tenth]) assert.match(w.error, /^bus busy: 8 writes are already waiting on port "main"; hr1[89]=[89] was not sent$/);
  for (const w of await Promise.all(writes.slice(0, 8))) assert.equal(w.ok, true);
  assert.deepEqual(live.writes.map((x) => x.addr), [10, 11, 12, 13, 14, 15, 16, 17], 'the eight that waited went out, in order');
  await slow;
  await drv.close(h1);
  await drv.close(h2);
});

test('writes go ahead of reads, but never two in a row while a read waits', async () => {
  const unit = createUnit({ holding: Object.fromEntries([...Array(16).keys()].map((a) => [a, a])), delayMs: 8 });
  const { drv, line } = setup({ units: { 1: unit }, timeoutMs: 300 });
  const devices = [0, 1, 2].map(() => dev(tagsAt(0, 1, 2, 3, 4, 5, 6, 7)));
  const handles = await Promise.all(devices.map((d) => drv.open(d)));
  await read(drv, handles[0], dev(tagsAt(0)));
  const from = line.sent.length;
  const reads = devices.map((d, i) => read(drv, handles[i], d)); // 24 reads, three waiting at any time
  await waitFor(() => line.sent.length > from);
  const writes = await Promise.all([10, 11, 12, 13, 14].map((a) => drv.write(handles[0], HR(a, 1))));
  for (const w of writes) assert.equal(w.ok, true);
  const order = fcs(line, from);
  const firstWrite = order.indexOf(6);
  assert.ok(firstWrite >= 1 && firstWrite <= 2, `the first write was request ${firstWrite + 1}: behind only what was already on the line`);
  assert.equal(order.filter((f) => f === 6).length, 5);
  assert.deepEqual(order.slice(firstWrite, firstWrite + 9), [6, 3, 6, 3, 6, 3, 6, 3, 6], 'write, read, write, read …');
  for (const r of await Promise.all(reads)) assert.equal(Object.keys(r.values).length, 8);
  assert.equal(line.collisions, 0);
  await Promise.all(handles.map((h) => drv.close(h)));
});

test('thirty writes to a dead unit do not starve a live device on the same line', async () => {
  const live = createUnit({ holding: { 0: 5 } });
  const { drv } = setup({ units: { 1: deadUnit(), 2: live } });
  const d1 = dev(tagsAt(0));
  const d2 = dev(tagsAt(0), { modbusId: 2 });
  const h1 = await drv.open(d1);
  const h2 = await drv.open(d2);
  await read(drv, h2, d2);
  const t0 = Date.now();
  const writes = Array.from({ length: 30 }, () => drv.write(h1, HR(3, 9)));
  const r = await read(drv, h2, d2);
  assert.deepEqual(r.values, { t0: 5 });
  assert.ok(Date.now() - t0 < 2 * T + 150, `the live device waited ${Date.now() - t0} ms: one timeout, not thirty`);
  const acks = await Promise.all(writes);
  assert.match(acks[0].error, /after writing hr3 \(modbus\/timeout\): the write may or may not have been carried out$/, 'the one that went out');
  assert.ok(acks.slice(1).every((w) => w.ok === false && /was not sent/.test(w.error)), 'every other ack says its write was not sent');
  assert.equal(acks.filter((w) => /^bus busy: 8 writes are already waiting/.test(w.error)).length, 21);
  await drv.close(h1);
  await drv.close(h2);
});

// ─── 4. One register the unit ignores ───────────────────────────────────────────────────────

test('a register the unit ignores does not hide the device\'s other tags', async () => {
  // Address 1 gets silence (not an exception). Every unanswered request closes the unit for
  // 5 × the timeout, so the tag is asked last, once, and then only now and then.
  const unit = createUnit({ holding: { 0: 10, 1: 11, 2: 12, 3: 13 } });
  unit.requests = { push(r) { if (r.addr === 1) unit.silent = 1; } };
  const { drv, line, log } = setup({ units: { 1: unit }, deps: { ignoredTagBackoffMs: [0, 2 * QUARANTINE + 300] } });
  const d = dev(tagsAt(0, 1, 2, 3));
  const h = await drv.open(d);

  // First meeting: t1 is asked in its place, twice; the unit is then left alone.
  const r1 = await read(drv, h, d);
  assert.deepEqual(r1.values, { t0: 10 });
  assert.equal(r1.reachable, true);
  assert.deepEqual(r1.errors, { t1: 'modbus/timeout', t2: 'modbus/timeout', t3: 'modbus/timeout' });
  assert.deepEqual(line.sent.map((x) => x.bytes[3]), [0, 1, 1]);

  // A round inside the quarantine cannot ask: no values, but the device is not reported gone.
  const held = await read(drv, h, d);
  assert.deepEqual(held.values, {});
  assert.equal(held.reachable, true, 'it answered a moment ago; nothing new is known');
  assert.equal(line.sent.length, 3);

  // From now on: the good tags first, the ignored one last with ONE attempt.
  await sleep(QUARANTINE);
  let from = line.sent.length;
  const r2 = await read(drv, h, d);
  assert.deepEqual(r2.values, { t0: 10, t2: 12, t3: 13 });
  assert.deepEqual(r2.errors, { t1: 'modbus/timeout' });
  assert.deepEqual(line.sent.slice(from).map((x) => x.bytes[3]), [0, 2, 3, 1], 'one timeout for it, after everything else');

  // Ignored twice: it is no longer asked every round, so the others read every round.
  await sleep(QUARANTINE);
  for (let round = 0; round < 3; round++) {
    from = line.sent.length;
    const r = await read(drv, h, d);
    assert.deepEqual(r.values, { t0: 10, t2: 12, t3: 13 }, `round ${round}`);
    assert.deepEqual(r.errors, { t1: 'modbus/timeout' });
    assert.deepEqual(line.sent.slice(from).map((x) => x.bytes[3]), [0, 2, 3], 'not asked');
  }
  assert.equal(log.lines.filter((l) => /tag "t1" gets no answer while the unit answers its other tags/.test(l.msg)).length, 1);

  // "Read now" on that tag does ask, once, whatever the schedule says.
  from = line.sent.length;
  const once = await drv.read(h, [d.tags[1]], { reason: 'once', signal: new AbortController().signal });
  assert.equal(once.errors.t1, 'modbus/timeout');
  assert.deepEqual(line.sent.slice(from).map((x) => x.bytes[3]), [1]);

  // It is asked again later, and when the register answers the tag is an ordinary one again.
  unit.requests = [];
  await sleep(QUARANTINE + 300);
  from = line.sent.length;
  assert.deepEqual((await read(drv, h, d)).values, { t0: 10, t1: 11, t2: 12, t3: 13 });
  assert.deepEqual(line.sent.slice(from).map((x) => x.bytes[3]), [0, 2, 3, 1]);
  from = line.sent.length;
  assert.deepEqual((await read(drv, h, d)).values, { t0: 10, t1: 11, t2: 12, t3: 13 });
  assert.deepEqual(line.sent.slice(from).map((x) => x.bytes[3]), [0, 1, 2, 3], 'back in its place');
  await drv.close(h);
});

// ─── 5. The device path stays on the machine ────────────────────────────────────────────────

test('the device path is in no write result, no reason, no per-tag error and no log line', async () => {
  const unit = deadUnit({ holding: { 0: 1 } });
  const { drv, sim, line, log } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  const out = [];
  out.push(await drv.write(h, HR(3, 9))); // not sent: no reply to the read
  await sleep(QUARANTINE);
  unit.silent = 0;
  out.push(await read(drv, h, d), await drv.write(h, HR(3, 9)));
  unit.silent = Infinity;
  out.push(await drv.write(h, HR(3, 9))); // timeout
  out.push(await drv.write(h, HR(3, 9))); // quarantined
  await sleep(QUARANTINE);
  unit.silent = 0;
  unit.corrupt = 5;
  out.push(await drv.write(h, HR(3, 9)), await read(drv, h, d)); // damaged
  unit.corrupt = 0;
  sim.unplug(PATH);
  await sleep(10);
  const gone = await drv.write(h, HR(3, 9)); // the port is gone
  assert.equal(gone.error, 'serial/port_missing: port "main" is not there: is the adapter plugged in?; hr3=9 was not sent');
  out.push(gone, await read(drv, h, d));
  sim.replug(PATH);
  // The system's own refusals name the path.
  for (const openError of [`Error: Permission denied, cannot open ${PATH}`, `Error: Input/output error, cannot open ${PATH}`, 'Error Resource temporarily unavailable Cannot lock port']) {
    line.openError = openError;
    out.push(await read(drv, h, d), await drv.write(h, HR(3, 9)));
  }
  line.openError = null;
  line.writeError = `Error: Device not configured, cannot write to ${PATH}`;
  out.push(await read(drv, h, d), await drv.write(h, HR(3, 9)));
  line.writeError = null;
  out.push(await read(drv, h, d));
  await drv.close(h);

  const sentToPlatform = JSON.stringify(out);
  assert.ok(out.length >= 16 && /serial\/permission_denied/.test(sentToPlatform) && /serial\/port_missing/.test(sentToPlatform) && /modbus\/crc/.test(sentToPlatform));
  assert.doesNotMatch(sentToPlatform, /SECRETSERIAL|\/dev\//, 'results and reasons');
  assert.doesNotMatch(log.text(), /SECRETSERIAL|\/dev\//, 'log lines: the debug report and the live tail send them to the platform');
  assert.match(log.text(), /cannot open port "main": Error: Permission denied, cannot open port "main" \(serial\/permission_denied\)/, 'the system\'s words are kept, the path in them is not');
});

// ─── 6. Values from the platform ────────────────────────────────────────────────────────────

test('hostile conn values are refused with a short reason, and nothing is opened or sent', async () => {
  const big = 'x'.repeat(100_000);
  const cases = [
    [{ serialPort: ['main'] }, 'serial/no_port'], [{ serialPort: { toString: 1 } }, 'serial/no_port'], [{ serialPort: '__proto__' }, 'serial/no_port'],
    [{ serialPort: 'constructor' }, 'serial/no_port'], [{ serialPort: big }, 'serial/no_port'], [{ serialPort: 5 }, 'serial/no_port'],
    [{ parity: 'constructor' }, 'serial/bad_settings'], [{ parity: '__proto__' }, 'serial/bad_settings'], [{ parity: 'toString' }, 'serial/bad_settings'],
    [{ parity: [1] }, 'serial/bad_settings'], [{ parity: {} }, 'serial/bad_settings'], [{ parity: true }, 'serial/bad_settings'],
    [{ baudRate: '9600.0' }, 'serial/bad_settings'], [{ baudRate: [9600] }, 'serial/bad_settings'], [{ baudRate: '0x2580' }, 'serial/bad_settings'],
    [{ baudRate: big }, 'serial/bad_settings'], [{ baudRate: { a: big } }, 'serial/bad_settings'], [{ dataBits: [8] }, 'serial/bad_settings'], [{ stopBits: true }, 'serial/bad_settings'],
    [{ modbusId: [5] }, /is not a unit id/], [{ modbusId: '0x10' }, /is not a unit id/], [{ modbusId: true }, /is not a unit id/], [{ modbusId: ' 5' }, /is not a unit id/],
    [{ modbusId: '5.0' }, /is not a unit id/], [{ modbusId: '1e1' }, /is not a unit id/], [{ modbusId: big }, /is not a unit id/], [{ modbusId: { a: big } }, /is not a unit id/],
  ];
  for (const [conn, want] of cases) {
    const unit = createUnit({ holding: { 0: 7 } });
    const { drv, line, log } = setup({ units: { 1: unit, 5: unit, 10: unit, 16: unit } });
    const d = dev(tagsAt(0), conn);
    const h = await drv.open(d);
    const r = await read(drv, h, d);
    const w = await drv.write(h, HR(1, 1));
    const label = JSON.stringify(conn).slice(0, 40);
    assert.equal(r.reachable, false, label);
    if (typeof want === 'string') assert.equal(r.reason, want, label);
    else assert.match(r.reason, want, label);
    assert.equal(w.ok, false, label);
    assert.deepEqual([line.opens.length, line.sent.length], [0, 0], label);
    assert.ok(r.reason.length <= 128 && w.error.length <= 256, `${label}: reason ${r.reason.length}, write error ${w.error.length} characters`);
    assert.ok(Math.max(0, ...log.lines.map((l) => l.msg.length)) <= 300, `${label}: a log line of ${Math.max(0, ...log.lines.map((l) => l.msg.length))} characters`);
    await drv.close(h);
  }
  // What is still accepted.
  for (const conn of [{ modbusId: '5' }, { modbusId: 5, parity: '2', baudRate: ' 19200 ' }, { parity: 'E' }, { parity: 0 }]) {
    const unit = createUnit({ holding: { 0: 7 } });
    const { drv } = setup({ units: { 1: unit, 5: unit } });
    const d = dev(tagsAt(0), conn);
    const h = await drv.open(d);
    assert.deepEqual((await read(drv, h, d)).values, { t0: 7 }, JSON.stringify(conn));
    await drv.close(h);
  }
});

test('hostile tags and write operations: a register type is looked up by name only, long values are cut', async () => {
  const big = 'y'.repeat(100_000);
  const unit = createUnit({ holding: { 0: 7 } });
  const { drv, line, log } = setup({ units: { 1: unit } });
  const h = await drv.open(dev([]));
  for (const over of [{ registerType: 'constructor' }, { registerType: '__proto__' }, { registerType: 'toString' }, { registerType: ['holding'] }, { registerType: big },
    { mbAddress: big }, { mbAddress: { a: big } }, { mbAddress: '7' }, { mbAddress: -1 }, { mbAddress: 1.5 }, { mbAddress: 65535, mbFormat: 'u32' }]) {
    const d = dev([{ name: 'a', mbAddress: 0 }]);
    d.tags[0] = { ...d.tags[0], ...over };
    const r = await read(drv, h, d);
    const label = JSON.stringify(over).slice(0, 40);
    assert.equal(r.reachable, false, label);
    assert.ok(r.errors.a.length <= 128 && r.reason.length <= 128, `${label}: ${r.errors.a.length} characters`);
  }
  for (const op of [{ registerType: 'constructor', address: 1, value: 1 }, { registerType: big, address: 1, value: 1 }, { registerType: 'holding', address: big, value: 1 },
    { registerType: 'holding', address: 1, value: big }, { registerType: 'holding', address: 1, value: { a: big } }, { registerType: 'coil', address: 1, value: big },
    { registerType: 'coil', address: 1, value: 0.0001 }, { registerType: 'coil', address: 1, value: NaN }]) {
    const w = await drv.write(h, { kind: 'modbus', ...op });
    assert.equal(w.ok, false);
    assert.ok(w.error.length <= 160, `${JSON.stringify(op).slice(0, 40)}: ${w.error.length} characters`);
  }
  assert.equal(line.sent.length, 0, 'none of it reached the line: no FC00 frame, no coil switched by 0.0001');
  assert.ok(Math.max(0, ...log.lines.map((l) => l.msg.length)) <= 300);
  await drv.close(h);
});

// ─── 7. The line itself ─────────────────────────────────────────────────────────────────────

test('bytes left in the system\'s receive buffer are thrown away before a request, not taken for its reply', async () => {
  const unit = createUnit({ holding: { 0: 5, 1: 6 } });
  const { drv, line } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  assert.deepEqual((await read(drv, h, d)).values, { t0: 5 });
  // A well-formed reply for exactly this request, with another value, that nobody has read yet.
  line.inject(sealFrame([1, 3, 2, 0x03, 0xe7]));
  assert.deepEqual((await read(drv, h, d)).values, { t0: 5 }, 'not 999');
  // And for a write: a stale acknowledgement must not stand in for the unit's.
  unit.silent = Infinity;
  line.inject(writeRequest(1, 6, 1, 9));
  const w = await drv.write(h, HR(1, 9));
  assert.equal(w.ok, false);
  await drv.close(h);
});

test('the 3.5-character silence is kept before every request', async () => {
  // At 1200 baud that is 33 ms. The units answer at once, so the only thing between the last
  // byte of a reply and the next request is the gap the driver keeps.
  const gap = frameGapMs(1200);
  assert.equal(gap, 33);
  const units = { 1: createUnit({ holding: { 0: 1, 1: 2, 2: 3 } }), 2: createUnit({ holding: { 0: 4, 1: 5, 2: 6 } }) };
  const { drv, line } = setup({ units, timeoutMs: 500 });
  const devices = [1, 2].map((id) => dev(tagsAt(0, 1, 2), { modbusId: id, baudRate: 1200 }));
  const handles = await Promise.all(devices.map((d) => drv.open(d)));
  const results = await Promise.all(devices.map((d, i) => read(drv, handles[i], d)));
  assert.deepEqual(results.map((r) => r.values), [{ t0: 1, t1: 2, t2: 3 }, { t0: 4, t1: 5, t2: 6 }]);
  await drv.write(handles[0], HR(0, 9));
  assert.equal(line.sent.length, 7);
  for (const [i, x] of line.sent.entries()) {
    if (i > 0) assert.ok(x.idleMs >= gap - 3, `request ${i + 1} went out ${x.idleMs.toFixed(1)} ms after the last byte on the line (the gap is ${gap} ms)`);
  }
  assert.equal(line.collisions, 0);
  await Promise.all(handles.map((h) => drv.close(h)));
});

// ─── Second review: the mechanisms above, attacked ──────────────────────────────────────────

test('an echo seen once stays known: a read whose echo came back damaged does not make the next write trust one copy', async () => {
  const unit = createUnit({ holding: { 0: 1, 3: 0 } });
  const { drv, line } = setup({ units: { 1: unit } });
  line.echo = true;
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  await read(drv, h, d); // echo learnt
  const holder = line.holder;
  const emit = holder.emit.bind(holder);
  let garble = true;
  holder.emit = (ev, buf) => {
    if (ev === 'data' && garble && buf.length === 8 && buf[1] === 3) { garble = false; const b = Buffer.from(buf); b[3] ^= 1; return emit(ev, b); }
    return emit(ev, buf);
  };
  assert.deepEqual((await read(drv, h, d)).values, { t0: 1 }, 'the read itself is fine: its reply is intact');
  assert.equal(garble, false);
  unit.silent = Infinity;
  const w = await drv.write(h, HR(3, 9));
  assert.equal(w.ok, false, 'only the echo came back');
  assert.match(w.error, /may or may not have been carried out/);
  assert.equal(unit.writes.length, 0);

  // And the other way round: the echo of a WRITE is damaged, the unit's own reply is fine. One
  // intact copy on an echoing adapter is not an acknowledgement.
  await sleep(QUARANTINE);
  unit.silent = 0;
  garble = false;
  let hit = false;
  holder.emit = (ev, buf) => {
    if (ev === 'data' && !hit && buf.length === 8 && buf[1] === 6) { hit = true; const b = Buffer.from(buf); b[5] ^= 1; return emit(ev, b); }
    return emit(ev, buf);
  };
  const w2 = await drv.write(h, HR(3, 7));
  assert.equal(hit, true);
  assert.equal(w2.ok, false);
  assert.match(w2.error, /may or may not have been carried out/);
  await drv.close(h);
});

test('a slow unit whose delay varies: after an answered retry the unit stays closed until the second reply has gone by', async () => {
  // First reply after 112 ms, later ones after 200 ms (timeout 100): the retry of t0 is answered
  // by the late first reply at once, and the second reply arrives 200 ms after the retry — well
  // past "the same delay again". It must not become the value of t1.
  const unit = createUnit({ holding: { 0: 1111, 1: 2222 }, delayMs: 112 });
  let n = 0;
  unit.requests = { push() { n++; unit.delayMs = n === 1 ? 112 : 200; } };
  const { drv } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0, 1));
  const h = await drv.open(d);
  const r = await read(drv, h, d);
  // The first reply lands 12 ms after the timeout. Windows timers tick every ~15 ms, so there it
  // can fall into the pause before the retry and be thrown away: t0 then has no value, which is
  // also correct. What must hold everywhere is the line after: never hr0's value under t1.
  if (process.platform !== 'win32' || r.values.t0 !== undefined) assert.equal(r.values.t0, 1111);
  assert.notEqual(r.values.t1, 1111, 'hr0\'s second reply under t1');
  if (r.values.t1 !== undefined) assert.equal(r.values.t1, 2222);
  await drv.close(h);
  await sleep(300);
});

test('one lost frame on a healthy unit: the round returns at once with what it has, and the unit is read again after one quarantine', async () => {
  const unit = createUnit({ holding: { 0: 1, 1: 2, 2: 3 } });
  const other = createUnit({ holding: { 0: 9 } });
  const { drv, line } = setup({ units: { 1: unit, 2: other } });
  const d = dev(tagsAt(0, 1, 2));
  const d2 = dev(tagsAt(0), { modbusId: 2 });
  const h = await drv.open(d);
  const h2 = await drv.open(d2);
  await read(drv, h, d);
  unit.silent = 1;
  const t0 = Date.now();
  const r = await read(drv, h, d);
  const took = Date.now() - t0;
  assert.ok(took < T + 120, `the round took ${took} ms: one timeout and the retry, not a quarantine on top`);
  assert.deepEqual(r.values, { t0: 1 }, 'the tag that did answer is kept');
  assert.deepEqual(r.errors, { t1: 'modbus/timeout', t2: 'modbus/timeout' });
  assert.equal(r.reachable, true);
  // A second reply to t0 may still come: nothing else is asked of the unit meanwhile.
  const sent = line.sent.length;
  const again = await read(drv, h, d);
  assert.deepEqual(again.values, {});
  assert.equal(again.reachable, true, 'heard a moment ago');
  assert.equal(line.sent.length, sent);
  assert.deepEqual((await read(drv, h2, d2)).values, { t0: 9 }, 'the rest of the line goes on');
  await sleep(QUARANTINE);
  assert.deepEqual((await read(drv, h, d)).values, { t0: 1, t1: 2, t2: 3 });
  await drv.close(h);
  await drv.close(h2);
});

test('a write waiting for a unit is let go the moment it is aborted', async () => {
  // Echo not known and a read reply owed: the write waits in the queue for the quarantine.
  const unit = createUnit({ holding: { 3: 0 } });
  unit.silent = 1;
  const { drv, line } = setup({ units: { 1: unit } });
  const h = await drv.open(dev([]));
  await drv.write(h, HR(3, 9)); // the read made first got no reply
  const ac = new AbortController();
  const t0 = Date.now();
  const p = drv.write(h, HR(3, 9), { signal: ac.signal });
  await sleep(60);
  ac.abort();
  const w = await p;
  assert.ok(Date.now() - t0 < 150, `released after ${Date.now() - t0} ms, not when the quarantine ran out`);
  assert.equal(w.ok, false);
  assert.match(w.error, /hr3=9 was not sent/);
  assert.deepEqual(fcs(line), [3]);
  await drv.close(h);
});

test('an unanswered write is owed whatever else the unit owes: the next write is not sent, and a wrong acknowledgement says what it means', async () => {
  const unit = createUnit({ holding: { 0: 1, 3: 0 } });
  const { drv } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  await read(drv, h, d);
  unit.silent = 1;
  assert.deepEqual((await read(drv, h, d)).values, { t0: 1 }); // lost frame, retry answered: a second reply may be owed
  await sleep(5 * T - 60); // near the end of that wait
  unit.delayMs = 1.5 * T;
  const w1 = await drv.write(h, HR(3, 7)); // its acknowledgement comes after the timeout
  assert.match(w1.error, /may or may not have been carried out/);
  const w2 = await drv.write(h, HR(3, 8)); // the earlier wait has run out by now; the write's own has not
  assert.equal(w2.error, 'unit 1 on port "main" has not answered earlier requests; hr3=8 was not sent (modbus/timeout)');
  await sleep(4 * T);
  assert.deepEqual(unit.writes.map((x) => x.value), [7], 'the second was never on the line');

  // An acknowledgement for another value: sent, and nobody knows what the unit did.
  unit.delayMs = 0;
  unit.answer = (fc, addr) => ({ body: [fc, addr >> 8, addr & 0xff, 0x12, 0x34] });
  const w3 = await drv.write(h, HR(3, 5));
  assert.equal(w3.error, 'hr3: the unit acknowledged something else than hr3=5: the write may or may not have been carried out');
  await drv.close(h);
});

test('a lost poll does not keep a write from a healthy unit; the late read reply is thrown away inside the write', async () => {
  const unit = createUnit({ holding: { 0: 1, 3: 0 } });
  const { drv, line } = setup({ units: { 1: unit } });
  const d = dev(tagsAt(0));
  const h = await drv.open(d);
  await read(drv, h, d); // echo known (none)
  unit.silent = 2;
  assert.equal((await read(drv, h, d)).values.t0, undefined); // the poll and its retry are lost: two replies owed
  unit.delayMs = 50; // so the acknowledgement is still on its way when the late replies arrive
  const t0 = Date.now();
  const w = drv.write(h, HR(3, 9));
  await waitFor(() => fcs(line).includes(6));
  // Both "lost" read replies turn up now, ahead of the write's acknowledgement.
  line.holder.emit('data', Buffer.concat([sealFrame([1, 3, 2, 0x00, 0x01]), sealFrame([1, 3, 2, 0x00, 0x01])]));
  assert.deepEqual(await w, { ok: true, value: 9 });
  assert.ok(Date.now() - t0 < 200, 'sent at once, not after the quarantine');
  assert.deepEqual(unit.writes, [{ fc: 6, addr: 3, value: 9 }]);
  unit.delayMs = 0;
  // They were taken out of what the write received, and settled what the unit owed: it reads again at once.
  assert.deepEqual((await read(drv, h, d)).values, { t0: 1 });
  // A write that got no reply does keep the next write back: its acknowledgement could be taken for the other's.
  unit.silent = Infinity;
  assert.match((await drv.write(h, HR(3, 5))).error, /may or may not/);
  assert.equal((await drv.write(h, HR(3, 5))).error, 'unit 1 on port "main" has not answered earlier requests; hr3=5 was not sent (modbus/timeout)');
  await drv.close(h);
});

test('echo not known and read replies owed: the write waits for the quarantine inside its deadline, then asks and writes', async () => {
  // The register is silent to the first read made before a write, then answers.
  const unit = createUnit({ holding: { 3: 0 } });
  unit.silent = 1;
  const { drv, line } = setup({ units: { 1: unit } });
  const h = await drv.open(dev([]));
  assert.match((await drv.write(h, HR(3, 9))).error, /was not sent/);
  const t0 = Date.now();
  assert.deepEqual(await drv.write(h, HR(3, 9)), { ok: true, value: 9 });
  const took = Date.now() - t0;
  assert.ok(took >= 5 * T - 30 && took < 5 * T + 200, `waited ${took} ms for the quarantine instead of refusing`);
  assert.deepEqual(fcs(line), [3, 3, 6]);
  await drv.close(h);

  // With a deadline shorter than the quarantine it is dropped, and says so.
  const u2 = createUnit({ holding: { 3: 0 } });
  u2.silent = 1;
  const s2 = setup({ units: { 1: u2 }, deps: { writeDeadlineMs: 250 } });
  const h2 = await s2.drv.open(dev([]));
  await s2.drv.write(h2, HR(3, 9));
  const w = await s2.drv.write(h2, HR(3, 9));
  assert.equal(w.error, 'bus busy: port "main" was not free within 0.25 s; hr3=9 was not sent');
  assert.deepEqual(fcs(s2.line), [3]);
  await s2.drv.close(h2);
});

test('the path is scrubbed before the text is cut, whatever its case, with or without the Windows device prefix', async () => {
  const long = `/dev/serial/by-path/${'pci-0000:00:14.0-usb-0:2.4.1:1.0-SECRETHUBTOPOLOGY-'.repeat(3)}port0`;
  for (const [platform, path, osText, secret] of [
    ['linux', long, `Error: No such file or directory, cannot open ${long}`, /SECRETHUB|by-path/i],
    ['linux', '/dev/serial/by-id/usb-FTDI_SECRET123-if00-port0', 'Error: Permission denied, cannot open /dev/ttyUSB0 (resolved from /DEV/SERIAL/BY-ID/USB-FTDI_SECRET123-IF00-PORT0)', /SECRET123|ttyUSB0|\/dev\//i],
    ['win32', 'COM3', 'Opening \\\\.\\COM3: Access denied', /COM3|\\\\\.\\/i],
    ['win32', '\\\\.\\COM13', 'Opening COM13: File not found', /COM13/i],
    ['win32', 'com7', 'Opening COM7: File not found', /COM7/i],
    // Another device whose name begins like this port's: not this port, and not `port "main"0`.
    ['linux', '/dev/ttyUSB1', 'Error: Permission denied, cannot open /dev/ttyUSB10; see /dev/ttyUSB1', /ttyUSB|"main"\d/],
  ]) {
    const sim = createRtuSim();
    const line = sim.addPort(path, {});
    line.openError = osText;
    const log = createCaptureLog();
    const drv = createModbusRtuDriver({ load: sim.load, platform }).create(makeCtx({ log, clock: realClock, options: { ports: { main: { path } } } }));
    const d = dev(tagsAt(0));
    const h = await drv.open(d);
    const all = JSON.stringify([await read(drv, h, d), await drv.write(h, HR(3, 9))]) + log.text();
    assert.doesNotMatch(all, secret, `${platform} ${path.slice(0, 30)}`);
    assert.match(log.text(), /cannot open port "main": /);
    assert.doesNotMatch(log.text(), /\\port "main"/, 'no stray device prefix left in front of the name');
    await drv.close(h);
  }
});

test('a write\'s reply wait is capped at 4 s and its send deadline keeps the reply inside the core\'s 10 s', async () => {
  const sim = createRtuSim();
  sim.addPort(PATH, {});
  const mk = (timeoutMs) => createRtuBus({ path: PATH, name: 'main', timeoutMs, clock: realClock, load: sim.load, platform: 'linux' });
  assert.deepEqual([100, 1000, 4000, 6000, 10000].map((t) => mk(t).writeDeadlineMs), [9400, 8500, 5500, 5500, 5500]);
  for (const t of [100, 1000, 4000, 10000]) assert.ok(mk(t).writeDeadlineMs + Math.min(t, 4000) <= 10000 - 500, `timeoutMs ${t}`);

  // The cap itself, on the injected clock: timeoutMs 10 s, a dead unit, echo known.
  const { createFakeClock } = await import('../_support/drivers/helpers.js');
  const clock = createFakeClock();
  const unit = createUnit({ holding: { 0: 1 } });
  sim.addPort('/dev/ttyCAP', { 1: unit });
  const bus = createRtuBus({ path: '/dev/ttyCAP', name: 'cap', timeoutMs: 10_000, clock, load: sim.load, platform: 'linux' });
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const first = bus.request({ settings: S, request: readRequest(1, 3, 0, 1) });
  await settle(); clock.advance(5); await settle();
  await first;
  unit.silent = Infinity;
  let outcome = null;
  bus.request({ settings: S, request: writeRequest(1, 6, 0, 5), write: true }).then(() => { outcome = 'ok'; }, (err) => { outcome = err.code; });
  await settle(); clock.advance(5); await settle();
  clock.advance(3900); await settle();
  assert.equal(outcome, null, 'still waiting at 3.9 s');
  clock.advance(200); await settle();
  assert.equal(outcome, 'timeout', 'given up at 4 s, not at the 10 s a read would get');
  await bus.close();
});

test('two devices on one unit id: when the unit dies, the one that never gets to ask is not left "reachable"', async () => {
  const unit = createUnit({ holding: { 0: 1, 1: 2 } });
  const { drv } = setup({ units: { 1: unit } });
  const dA = dev([{ name: 'a', mbAddress: 0 }]);
  const dB = dev([{ name: 'b', mbAddress: 1 }]);
  const hA = await drv.open(dA);
  const hB = await drv.open(dB);
  await read(drv, hA, dA);
  await read(drv, hB, dB);
  unit.silent = Infinity;
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const a = await read(drv, hA, dA); // asks (or is refused)
    await sleep(150);
    const b = await read(drv, hB, dB); // always inside A's quarantine
    seen.push([a.reachable, b.reachable]);
    await sleep(QUARANTINE);
  }
  assert.deepEqual(seen[0], [false, true], 'B could not ask; the unit answered a moment ago');
  assert.deepEqual(seen.slice(2), [[false, false], [false, false]], 'the unit\'s silence is B\'s too, within a quarantine or so');
  assert.equal(seen[3][1], false);
  await drv.close(hA);
  await drv.close(hB);
});
