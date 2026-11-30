import type {MspRequester} from '../../../core/protocol/msp/identification/MspIdentificationService';
import type {UsbSerialTransportClient} from '../transport';
import type {BetaflightRawLease} from './betaflightWriteJournal';
import type {ReactNativeSerialPort} from './ReactNativeSerialPort';

// The durable browser journal is provided by the .web implementation.
export async function acquireWorkspaceCliLease(_requester: MspRequester, _reviewRaw = false): Promise<BetaflightRawLease> {
  return () => undefined;
}

export async function acquireStandaloneCliLease(
  _client: UsbSerialTransportClient,
  _port: ReactNativeSerialPort,
): Promise<BetaflightRawLease> {
  return () => undefined;
}
