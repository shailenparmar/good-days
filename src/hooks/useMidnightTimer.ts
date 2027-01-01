import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { flushPendingSaves } from '@shared/storage/journalStorage';
import { getTodayDate } from '@shared/utils/date';
import { logAction } from '@shared/logger';

/**
 * Automatic midnight detection - flushes pending saves and switches to new day.
 * Uses refs to avoid stale closures.
 */
export function useMidnightTimer(
  journalRef: React.MutableRefObject<{ setSelectedDate: (date: string) => void; selectedDate: string }>,
) {
  const midnightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const rollToToday = () => {
      // Do NOT re-save the editor's text here. Every accepted keystroke already
      // went through saveEntry, so flushing the throttle is enough. This tab may
      // have been frozen for hours: its copy of yesterday can be older than what
      // another tab wrote, and re-saving it would erase the newer text.
      flushPendingSaves();
      // Commit the day switch synchronously: render, create today's entry, and
      // repaint the editor before the next keystroke is processed. React owns the
      // textarea's value. Never clear it by hand here: that would blank today's
      // existing text on screen, and the next keystroke would save the blank.
      flushSync(() => {
        journalRef.current.setSelectedDate(getTodayDate());
      });
    };

    const scheduleNextMidnight = () => {
      const now = new Date();
      const tomorrow = new Date(now);
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(0, 0, 0, 0);

      const msUntilMidnight = tomorrow.getTime() - now.getTime();

      midnightTimeoutRef.current = setTimeout(() => {
        logAction('app.midnight');
        rollToToday();
        scheduleNextMidnight();
      }, msUntilMidnight);
    };

    // Catch missed midnights (sleep, tab suspend, etc.)
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const today = getTodayDate();
      if (journalRef.current.selectedDate !== today) {
        logAction('app.midnight.visibility');
        rollToToday();
        // Reschedule — the old timeout is stale after a missed midnight
        if (midnightTimeoutRef.current) clearTimeout(midnightTimeoutRef.current);
        scheduleNextMidnight();
      }
    };

    scheduleNextMidnight();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      if (midnightTimeoutRef.current) {
        clearTimeout(midnightTimeoutRef.current);
      }
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []); // Empty deps - uses refs for latest values
}
