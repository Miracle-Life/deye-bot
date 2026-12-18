import { Socket } from 'node:net';
import { emptyReading, type Reading } from './types.js';

// Deye 3-phase LV hybrid (SUN-*-SG0xLP3) register map, checked against Deye Cloud readings.
// Read-only on purpose: the logger's Modbus TCP has no auth, and a write changes inverter settings.

const READ_HOLDING = 0x03;
const TIMEOUT_MS = 5_000;

/** Blocks read each poll (start, count); at most 125 registers per request. */
export const BLOCKS: [number, number][] = [
  [20, 2], // rated power
  [102, 1], // battery capacity, Ah
  [514, 28], // energy counters .. temperatures
  [586, 90], // battery, grid, load, PV
];

export type Registers = Map<number, number>;

export function readRequest(tid: number, unit: number, start: number, count: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(tid, 0);
  b.writeUInt16BE(0, 2); // protocol id
  b.writeUInt16BE(6, 4); // bytes after this field
  b.writeUInt8(unit, 6);
  b.writeUInt8(READ_HOLDING, 7);
  b.writeUInt16BE(start, 8);
  b.writeUInt16BE(count, 10);
  return b;
}

/** One response from the front of `buf`, or null until it has fully arrived. */
export function parseResponse(buf: Buffer): { tid: number; values: number[]; size: number } | null {
  if (buf.length < 9) return null;
  const size = 6 + buf.readUInt16BE(4);
  if (buf.length < size) return null;
  const tid = buf.readUInt16BE(0);
  const fn = buf.readUInt8(7);
  if (fn === (READ_HOLDING | 0x80)) throw new Error(`Modbus exception ${buf.readUInt8(8)}`);
  if (fn !== READ_HOLDING) throw new Error(`Modbus: unexpected function ${fn}`);
  const n = buf.readUInt8(8);
  if (9 + n > size || n % 2) throw new Error('Modbus: malformed response');
  const values: number[] = [];
  for (let i = 0; i < n; i += 2) values.push(buf.readUInt16BE(9 + i));
  return { tid, values, size };
}

const s16 = (v: number) => (v >= 0x8000 ? v - 0x10000 : v);

export function mapRegisters(regs: Registers, ts: number): Reading {
  const u = (a: number) => regs.get(a) ?? null;
  const s = (a: number) => (regs.has(a) ? s16(regs.get(a)!) : null);
  const scale = (v: number | null, k: number) => (v === null ? null : Math.round((v / k) * 100) / 100);
  const temp = (a: number) => (regs.has(a) ? (regs.get(a)! - 1000) / 10 : null);
  const u32 = (lo: number) => (regs.has(lo) && regs.has(lo + 1) ? regs.get(lo)! + regs.get(lo + 1)! * 0x10000 : null);
  const sum = (...as: number[]) => (as.every((a) => regs.has(a)) ? as.reduce((acc, a) => acc + s(a)!, 0) : null);

  const battery = s(590); // Deye: discharge positive
  const soc = u(588);
  const ah = u(102);
  const load = s(653);
  const rated = u32(20);
  return {
    ...emptyReading(ts),
    soc: soc !== null && soc <= 100 ? soc : null,
    batteryPowerW: battery === null ? null : battery === 0 ? 0 : -battery, // ours: >0 charging
    gridVoltages: [scale(u(598), 10), scale(u(599), 10), scale(u(600), 10)],
    gridPowerW: s(625),
    loadPowerW: load,
    upsLoadPowerW: load,
    pvPowerW: sum(672, 673, 674, 675),
    batteryVoltage: scale(u(587), 100),
    batteryTempC: temp(586),
    inverterTempC: temp(541),
    phaseLoadW: [s(650), s(651), s(652)],
    batteryCapacityKwh: ah ? Math.round(ah * 51.2) / 1000 : null, // same nominal voltage as the cloud mapping
    ratedPowerW: rated ? rated / 10 : null,
    chargeTotalKwh: scale(u32(516), 10),
    dischargeTotalKwh: scale(u32(518), 10),
  };
}

export interface ModbusTarget {
  host: string;
  port: number;
  unit: number;
}

/** Reads the blocks over one short-lived connection. */
export async function readRegisters(t: ModbusTarget, blocks = BLOCKS): Promise<Registers> {
  const sock = new Socket();
  let buf = Buffer.alloc(0);
  let waiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  let failure: Error | null = null;
  const fail = (e: Error) => {
    failure ??= e;
    waiter?.reject(failure);
  };
  sock.setTimeout(TIMEOUT_MS, () => fail(new Error(`Modbus ${t.host}:${t.port} timed out`)));
  sock.on('error', fail);
  sock.on('close', () => fail(new Error('Modbus connection closed')));
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    waiter?.resolve();
  });
  const next = () =>
    new Promise<void>((resolve, reject) => {
      if (failure) return reject(failure);
      waiter = { resolve, reject };
    });

  try {
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      waiter = { resolve, reject };
      sock.connect(t.port, t.host);
    });
    const regs: Registers = new Map();
    let tid = 0;
    for (const [start, count] of blocks) {
      tid++;
      sock.write(readRequest(tid, t.unit, start, count));
      let res = parseResponse(buf);
      while (!res) {
        await next();
        res = parseResponse(buf);
      }
      buf = buf.subarray(res.size);
      if (res.tid !== tid || res.values.length !== count) throw new Error('Modbus: response does not match the request');
      res.values.forEach((v, i) => regs.set(start + i, v));
    }
    return regs;
  } finally {
    waiter = null;
    sock.removeAllListeners('close');
    sock.destroy();
  }
}
