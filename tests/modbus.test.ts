import { describe, expect, it } from 'vitest';
import { LocalDeyeSource } from '../src/deye/local.js';
import { BLOCKS, mapRegisters, parseResponse, readRequest, type Registers } from '../src/deye/modbus.js';
import { emptyReading, type DataSource } from '../src/deye/types.js';
import { initialState, stepReading, type DetectorConfig, type DetectorState } from '../src/domain/detector.js';

// Real SUN-10K-SG05LP3 registers read together with a Deye Cloud reading (2026-12-18, night, grid on).
const SNAPSHOT: Record<number, number> = {
  20: 34464, 21: 1, 102: 460,
  516: 3297, 517: 0, 518: 2819, 519: 0, 541: 1428,
  586: 1240, 587: 5264, 588: 99, 590: 39, 598: 2331, 599: 2365, 600: 2345, 625: 1207,
  650: 17, 651: 95, 652: 1093, 653: 1205, 672: 0, 673: 0, 674: 0, 675: 0,
};
const regs = (o: Record<number, number>): Registers => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

describe('mapRegisters', () => {
  it('matches what Deye Cloud reported for the same moment', () => {
    const r = mapRegisters(regs(SNAPSHOT), 1000);
    expect(r).toMatchObject({
      ts: 1000,
      soc: 99,
      batteryPowerW: -39, // Deye's +39 W discharge
      gridVoltages: [233.1, 236.5, 234.5],
      gridPowerW: 1207,
      loadPowerW: 1205,
      upsLoadPowerW: 1205,
      pvPowerW: 0,
      batteryVoltage: 52.64,
      batteryTempC: 24,
      inverterTempC: 42.8,
      phaseLoadW: [17, 95, 1093],
      batteryCapacityKwh: 23.552,
      ratedPowerW: 10000,
      chargeTotalKwh: 329.7,
      dischargeTotalKwh: 281.9,
    });
  });

  it('signed values: charging battery and export to the grid', () => {
    const r = mapRegisters(regs({ ...SNAPSHOT, 590: 65536 - 2500, 625: 65536 - 300 }), 0);
    expect(r.batteryPowerW).toBe(2500);
    expect(r.gridPowerW).toBe(-300);
  });

  it('missing registers stay null, never 0', () => {
    const r = mapRegisters(new Map(), 0);
    expect(r).toMatchObject({ soc: null, gridVoltages: [null, null, null], pvPowerW: null, ratedPowerW: null, batteryCapacityKwh: null });
  });
});

describe('modbus frames', () => {
  it('builds a read-holding-registers request', () => {
    expect(readRequest(7, 1, 586, 90).toString('hex')).toBe('000700000006010302'.concat('4a005a'));
  });

  it('parses a response, waits for a partial one, rejects exceptions', () => {
    const ok = Buffer.from('0007000000070103040063014e', 'hex');
    expect(parseResponse(ok)).toEqual({ tid: 7, values: [99, 334], size: 13 });
    expect(parseResponse(ok.subarray(0, 10))).toBeNull();
    expect(() => parseResponse(Buffer.from('000700000003018302', 'hex'))).toThrow(/exception 2/);
  });

  it('blocks stay within the 125-register limit', () => {
    for (const [, n] of BLOCKS) expect(n).toBeLessThanOrEqual(125);
  });
});

describe('LocalDeyeSource', () => {
  const cloudReading = { ...emptyReading(500), soc: 50 };
  const cloud = (calls: number[]): DataSource => ({ latest: async () => (calls.push(1), cloudReading), history: async () => [] });

  it('falls back to the cloud, at most once a minute', async () => {
    const calls: number[] = [];
    const src = new LocalDeyeSource({ host: 'x', port: 502, unit: 1 }, cloud(calls), async () => {
      throw new Error('down');
    });
    expect(await src.latest()).toBe(cloudReading);
    expect(await src.latest()).toBe(cloudReading);
    expect(calls).toHaveLength(1);
  });

  it('reads the logger when it answers', async () => {
    const calls: number[] = [];
    const src = new LocalDeyeSource({ host: 'x', port: 502, unit: 1 }, cloud(calls), async () => regs(SNAPSHOT));
    expect((await src.latest()).soc).toBe(99);
    expect(calls).toHaveLength(0);
  });
});

describe('detector with readings seconds apart', () => {
  const cfg: DetectorConfig = { offV: 50, okV: 180, staleMs: 15 * 60_000, thresholds: [50], confirmAll: true };
  const rd = (sec: number, v: number) => ({ ...emptyReading(sec * 1000), soc: 80, gridVoltages: [v, v, v] });
  const run = (rs: ReturnType<typeof rd>[]) => {
    let s: DetectorState = initialState;
    const events = [];
    for (const r of rs) {
      const res = stepReading(s, r, cfg);
      s = res.state;
      events.push(...res.events);
    }
    return events;
  };

  it('a single dropped sample is not an outage', () => {
    expect(run([rd(0, 230), rd(10, 0), rd(20, 230)])).toEqual([]);
  });

  it('two samples confirm it, dated by the first', () => {
    expect(run([rd(0, 230), rd(10, 0), rd(20, 0)])).toMatchObject([{ type: 'outage_started', ts: 10_000 }]);
  });
});
