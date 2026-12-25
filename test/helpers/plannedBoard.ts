import { snapshot, type BoardCapability } from '../../src/capabilities/index.ts';

function planned(what: string, is: (b: BoardCapability) => boolean): BoardCapability {
  const row = snapshot.boards.find((b) => b.status === 'planned' && is(b));
  if (!row) throw new Error(`the snapshot has no planned ${what} left: give these tests a row of their own`);
  return row;
}

/**
 * Boards the built-in list does not run yet, picked from it: a name written
 * here went stale each time a board was proven, and stopped the refresh of
 * the snapshot. PLANNED takes an image of PLANNED_CHIP_ID.
 */
export const PLANNED = planned('ESP32-C3 board', (b) => b.target === 'esp32c3');
export const PLANNED_CHIP_ID = 5;
export const PLANNED_BOOTLOADER_AT = 0x0;
export const PLANNED_WOKWI = planned('board with a Wokwi type', (b) => b.wokwi_types.length > 0);
