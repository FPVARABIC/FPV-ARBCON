import type { TFunction } from 'i18next';
import type { ProgrammingOperand } from '../../core/firmware-adapters/inavProgramming';

// INAV Configurator 95504dcea167685e2f9adb08f5f17d6ff1a7462f,
// js/logicConditionOperators.js and js/logicConditionOperantTypes.js.
const noInputs = new Set([0, 22, 24, 26, 27, 28, 54]);
const oneInput = new Set([
  4, 5, 6, 12, 23, 25, 29, 30, 31, 32, 39, 41, 42, 52, 53, 55, 56,
]);

export function describeOperation(
  t: TFunction,
  id: number,
): readonly [string, number] {
  if (id < 0 || id > 56)
    return [t('inavProgramming.unknownOperation', { id }), 2];
  const inputs = noInputs.has(id) ? 0 : oneInput.has(id) ? 1 : 2;
  return [t(`inavProgramming.operations.${id}`), inputs];
}

function numbered(
  t: TFunction,
  name: string,
  id: number,
  min: number,
  max: number,
) {
  const key =
    id >= min && id <= max
      ? 'inavProgramming.numbered'
      : 'inavProgramming.outOfRange';
  return t(key, { name, id });
}

export function describeOperand(
  t: TFunction,
  { type, value }: ProgrammingOperand,
) {
  switch (type) {
    case 0:
      return t('inavProgramming.constant', { value });
    case 1:
      return numbered(t, t('inavProgramming.rc'), value, 1, 34);
    case 2:
      return value >= 0 && value <= 49
        ? t(`inavProgramming.flight.${value}`)
        : t('inavProgramming.unknownFlight', { value });
    case 3:
      return value >= 0 && value <= 16
        ? t('inavProgramming.mode', {
            name: t(`inavProgramming.modes.${value}`),
          })
        : t('inavProgramming.unknownMode', { value });
    case 4:
      return numbered(t, t('inavProgramming.result'), value, 0, 63);
    case 5:
      return numbered(t, t('inavProgramming.global'), value, 0, 7);
    case 6:
      return numbered(t, t('inavProgramming.pidOutput'), value, 0, 3);
    case 7:
      return value >= 0 && value <= 13
        ? t(`inavProgramming.waypoints.${value}`)
        : t('inavProgramming.unknownWaypoint', { value });
    default:
      return t('inavProgramming.unknownOperand', { type, value });
  }
}

export function describeActivator(t: TFunction, id: number) {
  return id === -1
    ? t('inavProgramming.independent')
    : numbered(t, t('inavProgramming.depends'), id, 0, 63);
}

export function describeEnabled(t: TFunction, value: number) {
  if (value === 0) return t('inavProgramming.disabled');
  if (value === 1) return t('inavProgramming.enabled');
  return t('inavProgramming.unknownEnabled', { value });
}
