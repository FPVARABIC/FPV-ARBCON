import {
  INAV_CONFIG,
  readInavConfiguration,
  type InavConfiguration,
  type InavSection,
} from '../../../core/firmware-adapters/inavConfiguration';
import type { MspRequester } from '../../../core';
import { BoardSaveJournalError } from './boardSaveJournalTypes';

const sections = ['CONFIGURATIONS', 'PORTS', 'MODES'] as const;
type Witness = Record<InavSection, string>;
interface Services {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  now(): number;
  wallNow(): number;
  hash(serialized: string): Promise<string>;
}
interface Observation {
  clientId: number;
  generation: number;
  uptime: number;
  start: number;
  wallStart: number;
}

export class InavColdStartRequired extends Error {}

const keyFor = (uid: string) =>
  'fpv-arabic:inav-2.5:committed-baseline:v1:' + uid;

// INAV 9.1.0 (e519b69), fc/fc_msp.c, MSP2_INAV_MISC2: 10 byte reply.
// Its first u32 is micros()/1000000. On 32-bit time targets that counter
// also rolls over when micros() wraps, roughly every 4295 seconds.
function rebootObserved(
  previous: Observation,
  current: Observation,
  end: number,
  wallEnd: number,
) {
  if (
    previous.clientId === current.clientId &&
    previous.generation === current.generation
  )
    return false;
  if (current.uptime >= previous.uptime) return false;
  const elapsed = end - previous.start;
  const wallElapsed = wallEnd - previous.wallStart;
  if (elapsed < 0 || wallElapsed < 0 || Math.abs(elapsed - wallElapsed) > 2000)
    return false;
  // Bound both workstations' sleep/clock uncertainty and the unobserved
  // interval. Near either possible wrap we require another observation.
  const upperBoundSeconds =
    Math.ceil((2 * Math.max(elapsed, wallElapsed)) / 1000) + 2;
  if (upperBoundSeconds > 1800) return false;
  const wrapSeconds = previous.uptime <= 4294 ? 4294 : 0xffffffff;
  return previous.uptime + upperBoundSeconds < wrapSeconds;
}

/** All public methods are used under the same UID's origin-wide Web Lock.
 * This guard covers fields mutable by the three previously shipped INAV
 * editors. A different application with simultaneous physical access cannot
 * participate in that lock. */
export class InavColdBaseline {
  private readonly observations = new Map<string, Observation>();
  private readonly clientIds = new WeakMap<object, number>();
  private nextClientId = 0;

  constructor(private readonly services: Services) {}

  private witness(uid: string): Witness | undefined {
    try {
      const stored = this.services.get(keyFor(uid));
      if (stored === null) return;
      const value = JSON.parse(stored);
      if (
        !value ||
        !sections.every(
          s => typeof value[s] === 'string' && /^[a-f0-9]{64}$/.test(value[s]),
        )
      ) {
        throw new BoardSaveJournalError();
      }
      return value;
    } catch {
      throw new BoardSaveJournalError();
    }
  }

  hasBaseline(uid: string) {
    return this.witness(uid) !== undefined;
  }

  private store(uid: string, value: Witness) {
    try {
      const serialized = JSON.stringify(value);
      this.services.set(keyFor(uid), serialized);
      if (this.services.get(keyFor(uid)) !== serialized)
        throw new BoardSaveJournalError();
    } catch {
      throw new BoardSaveJournalError();
    }
  }

  private async fingerprint(snapshot: InavConfiguration) {
    // Mode names/available boxes are firmware metadata. The old writer could
    // change the ranges, including inactive slots, but not those names.
    const fields = snapshot.kind === 'MODES' ? snapshot.slots : snapshot;
    try {
      return await this.services.hash(JSON.stringify(fields));
    } catch {
      throw new BoardSaveJournalError();
    }
  }

  async observe(
    uid: string,
    client: object,
    generation: number,
    requester: MspRequester,
    check: () => void,
  ) {
    const known = this.witness(uid);
    if (known) return known;
    let clientId = this.clientIds.get(client);
    if (clientId === undefined) {
      clientId = ++this.nextClientId;
      this.clientIds.set(client, clientId);
    }
    const start = this.services.now();
    const wallStart = this.services.wallNow();
    check();
    const reply = await requester
      .request(INAV_CONFIG.timers, new Uint8Array(0), {
        wireFormat: 'v2',
        beforeFirstDispatch: check,
      })
      .catch(error => {
        // Some builds may reject this read. Their configuration remains
        // readable, but cannot be enrolled without an interpretable on-time.
        if (error?.code === 'MSP_REMOTE_ERROR') return undefined;
        throw error;
      });
    check();
    const payload = reply?.payload;
    if (payload?.length !== 10) return;
    const uptime = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    ).getUint32(0, true);
    const current = { clientId, generation, start, wallStart, uptime };
    const previous = this.observations.get(uid);
    this.observations.set(uid, current);
    if (
      !previous ||
      !rebootObserved(
        previous,
        current,
        this.services.now(),
        this.services.wallNow(),
      )
    )
      return;

    const fresh = {} as Witness;
    for (const section of sections) {
      fresh[section] = await this.fingerprint(
        await readInavConfiguration(section, requester, check),
      );
    }
    check();
    this.store(uid, fresh);
    this.observations.delete(uid);
    return fresh;
  }

  /** The caller independently verifies the current editor's full baseline
   * and RAM readback. Only a specifically reviewed journal debt can excuse a
   * difference from the last committed fingerprint before that first SET. */
  async verify(
    uid: string,
    known: Witness,
    requester: MspRequester,
    check: () => void,
    except?: InavSection,
  ) {
    for (const section of sections) {
      if (section === except) continue;
      const current = await readInavConfiguration(section, requester, check);
      if ((await this.fingerprint(current)) !== known[section]) {
        try {
          this.services.remove(keyFor(uid));
          if (this.services.get(keyFor(uid)) !== null)
            throw new BoardSaveJournalError();
        } catch {
          throw new BoardSaveJournalError();
        }
        this.observations.delete(uid);
        throw new InavColdStartRequired();
      }
    }
    check();
  }

  async saved(
    uid: string,
    known: Witness,
    after: InavConfiguration,
    check: () => void,
  ) {
    const fingerprint = await this.fingerprint(after);
    check();
    this.store(uid, { ...known, [after.kind]: fingerprint });
  }
}
