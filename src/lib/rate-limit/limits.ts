/** #17: every rate limit in one place. Fixed windows, counted per IP (anonymous) or per user. */

export interface RateLimitRule {
  /** Calls allowed per window. */
  limit: number;
  windowSec: number;
}

export const RATE_LIMITS = {
  /** `semanticSearchRecipes`, `hybridSearchRecipes`, `/api/search/semantic`. */
  'semantic-search': { limit: 30, windowSec: 60 },
  /** `findSimilarToRecipe` (similar-recipes widget on every recipe page). */
  'similar-recipes': { limit: 60, windowSec: 60 },
  /** `getMultipleIngredientSubstitutions`, counted only when a call reaches the AI path. */
  substitutions: { limit: 20, windowSec: 60 },
  /**
   * `generateBalancedMeal`: one call is an LLM completion plus four embedding
   * searches, so the budget is a quarter of `substitutions`; planning a meal needs few calls.
   */
  'meal-pairing': { limit: 5, windowSec: 60 },
  // Paid paths below use a UTC-day window (aligned with the $10/day cap), so each
  // limit bounds one caller's daily spend; the per-user sum stays well under the cap.
  /** `discoverRecipe`: one LLM completion with a caller-chosen model (~$0.03 each). */
  'recipe-generation': { limit: 30, windowSec: 86_400 },
  /** `uploadRecipeWithAI`, `previewRecipeParse`: one Sonnet/GPT-4o parse; preview + save is two calls. */
  'recipe-parse': { limit: 40, windowSec: 86_400 },
  /** `uploadRecipeFromUrl`, `parseRecipeFromUrl`, `discoverRecipeFromUrl`: scrape + one or two LLM calls. */
  'recipe-url-import': { limit: 30, windowSec: 86_400 },
  /** `searchWebRecipes`: one Perplexity Sonar completion with a per-request search fee. */
  'web-recipe-search': { limit: 30, windowSec: 86_400 },
  /** `discoverRecipes`: Brave + two LLM calls and an embedding per URL (up to 10 URLs). */
  'recipe-discovery': { limit: 5, windowSec: 86_400 },
  /** `getRecipeRecommendations`: one small-model completion. */
  'meal-recommendations': { limit: 50, windowSec: 86_400 },
  /** `POST /api/brave-search`: one Brave web query (~$0.005). */
  'brave-search': { limit: 100, windowSec: 86_400 },
  /** `POST /api/ingest-recipe`, per API key and counted per URL: Firecrawl + Sonnet parse + embedding. */
  'recipe-ingest-api': { limit: 100, windowSec: 86_400 },
  /** #58: `GET /api/account/export`, per user: one read of every user-owned table. */
  'account-export': { limit: 3, windowSec: 3_600 },
  /** #105: `reportComment`, per user: bounds report spam across many comments. */
  'comment-report': { limit: 20, windowSec: 3_600 },
  /** #59: `flagRecipe`, per user: the same bound as `comment-report`, on its own budget. */
  'recipe-report': { limit: 20, windowSec: 3_600 },
  /** #270: `reportRatingReview`, per user: the same bound as `comment-report`, on its own budget. */
  'review-report': { limit: 20, windowSec: 3_600 },
  /** #55 S2: `POST /api/client-error`, per IP: bounds error-beacon spam into the logs. */
  'client-error': { limit: 10, windowSec: 60 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitBucket = keyof typeof RATE_LIMITS;

/** Shared key for callers whose IP cannot be read; they share one budget (fail closed). */
export const UNKNOWN_IP_KEY = 'ip:unknown';

const HOUR_SEC = 3_600;
const DAY_SEC = 86_400;
const MB = 1024 * 1024;

export interface MemberLimitRule {
  unit: 'count' | 'bytes';
  limit: number;
  windowSec: number;
}

export interface MemberLimit {
  /** Names the refused thing in the message: "You have reached the limit for <label>." */
  label: string;
  /** Longest window first, so a refusal names the latest time that applies. */
  rules: readonly MemberLimitRule[];
}

/**
 * Limits on what one member writes, counted per user id. A session and an API key
 * of the same user share the count. Admins are exempt. Windows align to UTC.
 */
export const MEMBER_LIMITS = {
  'image-upload': {
    label: 'image uploads',
    rules: [
      // About 40 recipes with five photos each.
      { unit: 'count', limit: 200, windowSec: DAY_SEC },
      // 200 photos at a typical 1.5 MB, or 60 at the 5 MB maximum.
      { unit: 'bytes', limit: 300 * MB, windowSec: DAY_SEC },
      // One photo a minute for a whole hour.
      { unit: 'count', limit: 60, windowSec: HOUR_SEC },
    ],
  },
  /** Every way to create a recipe shares this count: form, URL, AI, markdown, fork, copy, API. */
  'new-recipe': {
    label: 'new recipes',
    rules: [
      // A whole recipe box moves over in a day or two.
      { unit: 'count', limit: 300, windowSec: DAY_SEC },
      // A markdown import of a hundred files in one go.
      { unit: 'count', limit: 100, windowSec: HOUR_SEC },
    ],
  },
  comment: {
    label: 'comments',
    rules: [
      // A comment on a hundred different dishes in a day.
      { unit: 'count', limit: 100, windowSec: DAY_SEC },
      // A comment every two minutes for a whole hour.
      { unit: 'count', limit: 30, windowSec: HOUR_SEC },
    ],
  },
  /** Ratings and reviews are one write (`rateRecipe`), so a changed rating counts too. */
  review: {
    label: 'ratings and reviews',
    rules: [
      // Rates a large favourites list in a day.
      { unit: 'count', limit: 200, windowSec: DAY_SEC },
      // A rating a minute for a whole hour.
      { unit: 'count', limit: 60, windowSec: HOUR_SEC },
    ],
  },
} as const satisfies Record<string, MemberLimit>;

export type MemberAction = keyof typeof MEMBER_LIMITS;

/**
 * Longest text a member may save, in characters. Measured on 4,203 stored recipes:
 * ingredients at most 2,216 (99th percentile 944), instructions 7,735 (2,894), name 95 (73).
 */
export const TEXT_LIMITS = {
  // Several paragraphs; far above a tip or a question.
  comment: 5_000,
  // The review form allows 500.
  review: 2_000,
  recipe: {
    // Five times the longest stored name.
    name: 500,
    // Nine times the longest stored list.
    ingredients: 20_000,
    // Six times the longest stored method.
    instructions: 50_000,
  },
} as const;

/** Every other recipe text; the recipe form allows 1,000 for a description. */
export const DEFAULT_RECIPE_TEXT_LIMIT = 10_000;

/**
 * Shares of the daily AI budget (`DAILY_COST_CAP_USD`, 10 dollars) per UTC day.
 * What members cannot use stays free for the daily crawl and admin work.
 */
export const MEMBER_AI_BUDGET = {
  // About 14 imports of a typical recipe page, at 2 to 3 cents each. It must stay above the
  // largest single reservation, 43 cents: a recipe page at `maxInputBytes`.
  perUserUsd: 0.5,
  // With the visitors' 1 dollar this leaves 5, the budget of one daily crawl run
  // (`DEFAULT_RUN_BUDGET_USD`).
  allMembersUsd: 4,
  // Reserved for a call whose site gives no estimate; more than any flat-rate call costs.
  defaultCallUsd: 0.05,
} as const;

/** Signed-out visitors' own share of the same daily budget; it takes nothing from the members' part. */
export const VISITOR_AI_BUDGET = {
  // One IP address. A substitutions call with `MAX_SUBSTITUTION_INGREDIENTS` reserves about 21 cents.
  perVisitorUsd: 0.25,
  // Every visitor together, from any address: about 500 AI substitutions at 0.2 cents each.
  allVisitorsUsd: 1,
} as const;

/**
 * Different ingredients in one substitutions call; each can be one paid AI call.
 * The page sends a recipe's whole list. The 99th percentile of stored lists is 944
 * characters, so 50 items would be under 19 characters each.
 */
export const MAX_SUBSTITUTION_INGREDIENTS = 50;

/** Bounds of one AI request. The cost reserved for a call assumes both in full. */
export const AI_REQUEST_LIMITS = {
  // Members and visitors, in UTF-8 bytes: ten times the longest stored recipe, or a long recipe page.
  maxInputBytes: 100_000,
  // Sent when the caller sets no maximum; the longest answer of the short tasks.
  defaultOutputTokens: 4_096,
  // The longest stored recipe is about 10,000 characters, or 3,000 tokens; twice that and more.
  recipeOutputTokens: 8_192,
} as const;
