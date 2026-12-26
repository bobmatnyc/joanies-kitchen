'use client';

import { BETA_LAUNCH_DATE, formatBetaLaunchDate } from '@/config/beta';

/**
 * Why: visitors must see that the site is in alpha, and the notice must never cover
 * navigation, buttons, links or titles.
 * What: a one-line "ALPHA - BETA LAUNCH <date>" bar (see BETA_LAUNCH_DATE) above the
 * header at every width. It is in normal page flow, so it takes its own space and scrolls
 * away with the page. Production only.
 * Test: `src/components/shared/__tests__/AlphaStamp.test.tsx`
 */
export function AlphaStamp() {
  // Only show in production
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    return null;
  }

  return (
    <p className="border-b-2 border-dashed border-red-600 bg-jk-linen px-4 py-1 text-center font-ui text-xs font-bold uppercase tracking-wider text-red-700 sm:text-sm">
      <span className="font-black">ALPHA</span>
      {' - '}
      <span>BETA LAUNCH {formatBetaLaunchDate(BETA_LAUNCH_DATE)}</span>
    </p>
  );
}
