import { useCallback, useEffect, useRef } from 'react';

/**
 * Wrong-password flash as a cancellable timer chain.
 * `steps` are [delayMs, isRed] pairs. Call `cancelFlash` when the user types:
 * red means "the last attempt was wrong" and must never land on the new one.
 */
export function useRedFlash(setRed: (red: boolean) => void, steps: ReadonlyArray<readonly [number, boolean]>) {
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const clearTimers = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);

  const cancelFlash = useCallback(() => {
    if (timers.current.length === 0) return;
    clearTimers();
    setRed(false);
  }, [clearTimers, setRed]);

  const flashRed = useCallback(() => {
    clearTimers();
    setRed(true);
    timers.current = steps.map(([delay, red], i) => setTimeout(() => {
      if (i === steps.length - 1) timers.current = [];
      setRed(red);
    }, delay));
  }, [clearTimers, setRed, steps]);

  useEffect(() => clearTimers, [clearTimers]);

  return { flashRed, cancelFlash };
}

// 4 pulses over 600ms, first held longer so it survives a busy render thread
export const PASSWORD_FLASH = [[150, false], [250, true], [350, false], [450, true], [600, false]] as const;
// 3x 80ms flash, 80ms gaps
export const BACKUP_FLASH = [[80, false], [160, true], [240, false], [320, true], [400, false]] as const;
