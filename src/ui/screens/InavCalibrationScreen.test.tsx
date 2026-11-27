import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import '../../i18n';
import { decodeInavSensorStatus } from '../../core/protocol/msp/decoding/decodeInavTelemetry';
import { decodeInavCalibration } from '../../core/firmware-adapters/inavCalibration';
import { useInavScreenRead } from './useInavScreenRead';
import { InavCalibrationScreen } from './InavCalibrationScreen';

jest.mock('./useInavScreenRead', () => ({ useInavScreenRead: jest.fn() }));

it('shows only the healthy sensor coefficients, supports retry, and clears the hidden screen', async () => {
  const sessionKey = { sessionId: 'inav', generation: 1 };
  const reload = jest.fn();
  const packet = new Uint8Array(27);
  packet[0] = 0x3f;
  // The firmware sends coefficients even when that sensor is absent.
  const fields = new DataView(packet.buffer);
  fields.setInt16(1, -32767, true);
  fields.setInt16(13, -30667, true);
  packet[20] = 201;
  const { sensors } = decodeInavSensorStatus(
    Uint8Array.of(0, 1, 0, 3, 0, 0, 0, 0, 1),
  );
  const data = { sensors, calibration: decodeInavCalibration(packet) };
  const mockRead = jest.mocked(useInavScreenRead);
  mockRead.mockReturnValue({ status: 'ready', data, reload });

  let renderer!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = ReactTestRenderer.create(
      <InavCalibrationScreen active sessionKey={sessionKey} />,
    );
  });
  expect(
    renderer.root.findAllByProps({ testID: 'inav-calibration-faces' }),
  ).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain('201');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('-32767');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('-30667');

  mockRead.mockReturnValue({ status: 'error', data: undefined, reload });
  await act(async () => {
    renderer.update(<InavCalibrationScreen active sessionKey={sessionKey} />);
  });
  expect(
    renderer.root.findAllByProps({ testID: 'inav-calibration-values' }),
  ).toHaveLength(0);
  await act(async () => {
    renderer.root
      .findAllByProps({ testID: 'inav-calibration-reload' })[0]
      .props.onPress();
  });
  expect(reload).toHaveBeenCalledTimes(1);

  await act(async () => {
    renderer.update(
      <InavCalibrationScreen active={false} sessionKey={sessionKey} />,
    );
  });
  expect(renderer.toJSON()).toBeNull();
  await act(async () => {
    renderer.unmount();
  });
});
