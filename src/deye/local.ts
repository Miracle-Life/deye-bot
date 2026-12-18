import { errInfo, log } from '../log.js';
import { mapRegisters, readRegisters, type ModbusTarget } from './modbus.js';
import type { DataSource, Reading } from './types.js';

// While Modbus is down the poller keeps its fast pace; the cloud must not see that pace.
const CLOUD_MIN_GAP_MS = 60_000;

/**
 * Live readings straight from the logger over Modbus TCP, in seconds instead of the cloud's minutes.
 * Everything else (history, alerts, energy, settings) still comes from Deye Cloud, and so does
 * `latest()` while the logger doesn't answer.
 */
export class LocalDeyeSource implements DataSource {
  readonly realtime = true;
  readonly history: DataSource['history'];
  readonly alerts: DataSource['alerts'];
  readonly energyFrames: DataSource['energyFrames'];
  readonly batteryLimits: DataSource['batteryLimits'];
  private localOk = true;
  private cloudLast: { at: number; reading: Reading } | null = null;

  constructor(
    private target: ModbusTarget,
    private cloud: DataSource,
    private read = readRegisters,
  ) {
    this.history = (from, to) => cloud.history(from, to);
    this.alerts = cloud.alerts?.bind(cloud);
    this.energyFrames = cloud.energyFrames?.bind(cloud);
    this.batteryLimits = cloud.batteryLimits?.bind(cloud);
  }

  async latest(): Promise<Reading> {
    try {
      const r = mapRegisters(await this.read(this.target), Date.now());
      if (!this.localOk) log.info('modbus is back, live data from the logger again');
      this.localOk = true;
      return r;
    } catch (e) {
      // log.error reaches the owner (once an hour per message), so this is said once per failure.
      if (this.localOk) log.error('modbus unavailable, falling back to Deye Cloud', errInfo(e));
      this.localOk = false;
    }
    const now = Date.now();
    // The same reading again is "nothing new" for the poller.
    if (this.cloudLast && now - this.cloudLast.at < CLOUD_MIN_GAP_MS) return this.cloudLast.reading;
    const reading = await this.cloud.latest();
    this.cloudLast = { at: now, reading };
    return reading;
  }
}
