import type { WasteOutcome } from '@/lib/db/inventory-schema';

/** Label of each reason for throwing food away, in the order the menu shows them. */
export const WASTE_REASONS: Record<WasteOutcome, string> = {
  expired: 'Past its date',
  spoiled: 'Went bad early',
  forgot_about_it: 'Forgot about it',
  bought_too_much: 'Bought too much',
  overcooked: 'Cooking mistake',
  other: 'Another reason',
};
