import {decodeFcVariant, MspClient, MSP_FC_VARIANT} from '../../../core';
import type {MspRequester} from '../../../core/protocol/msp/identification/MspIdentificationService';
import type {UsbSerialTransportClient} from '../transport';
import {acquireBetaflightRawLease, type BetaflightRawLease} from './betaflightWriteJournal';
import type {ReactNativeSerialPort} from './ReactNativeSerialPort';
import {RNMspTransport} from './RNMspTransport';

async function requireBetaflight(requester: MspRequester): Promise<void> {
  const reply = await requester.request(MSP_FC_VARIANT, new Uint8Array(0), {wireFormat: 'v1'});
  if (reply.payload.length !== 4 || decodeFcVariant(reply.payload).identifier !== 'BTFL') {
    throw new Error('يتطلب إرسال أوامر الطرفية التحقق من هوية المتحكم ودعم الفيرموير لهذه الوظيفة.');
  }
}

export async function acquireWorkspaceCliLease(requester: MspRequester, reviewRaw = false): Promise<BetaflightRawLease> {
  await requireBetaflight(requester);
  return acquireBetaflightRawLease(requester, 'cli', reviewRaw);
}

// A restore opens its own serial port, outside the connected workspace.
// Identify it and acquire the same per-board guard before handing the open
// port to the CLI. Disposing these listeners does not close the serial port.
export async function acquireStandaloneCliLease(
  client: UsbSerialTransportClient,
  port: ReactNativeSerialPort,
): Promise<BetaflightRawLease> {
  const sessionId = port.requireSession();
  const transport = new RNMspTransport(client, sessionId);
  try {
    const requester = new MspClient(transport, sessionId);
    try {
      await requireBetaflight(requester);
      try {
        return await acquireBetaflightRawLease(requester, 'restore');
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(reason + ' لم تحصل جلسة الاستعادة المستقلة على إذن الكتابة. تحقّق من الجلسة في شاشة الإعداد ثم راجع أوامر الملف وأدخلها يدويًا في الطرفية.');
      }
    } finally {
      requester.dispose();
    }
  } finally {
    transport.dispose();
  }
}
