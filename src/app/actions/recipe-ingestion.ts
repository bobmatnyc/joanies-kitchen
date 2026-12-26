'use server';

import { eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { checkAdminAccess } from '@/lib/admin';
import {
  type IngestedRecipe,
  parseRecipeForIngestion,
  serializeIngredients,
  serializeInstructions,
  serializeTags,
} from '@/lib/ai/recipe-ingestion-parser';
import { invalidateRecipeCaches } from '@/lib/cache';
import { db } from '@/lib/db';
import { chefs } from '@/lib/db/chef-schema';
import { type NewRecipe, recipes } from '@/lib/db/schema';
import { scrapeRecipePage } from '@/lib/firecrawl';
import { newRecipeStatus } from '@/lib/recipe-public';
import { withCanonicalConflict } from '@/lib/recipes/canonical-url-conflict';
import { canonicalizeSourceUrl, duplicateRefusal } from '@/lib/recipes/dedup';
import { knownRecipeResult } from '@/lib/recipes/ingest-single-recipe';
import { toErrorMessage } from '@/lib/utils/error-handling';
import { toRecipeInt } from '@/lib/utils/recipe-int';
import { generateUniqueSlug } from '@/lib/utils/slug';

/**
 * Check if a URL is valid and scrapeable
 */
function isValidRecipeUrl(url: string): { valid: boolean; error?: string } {
  try {
    const parsed = new URL(url);

    // Must be HTTP or HTTPS
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { valid: false, error: 'URL must use HTTP or HTTPS protocol' };
    }

    // Check for common blocked domains
    const blockedDomains = ['localhost', '127.0.0.1', '0.0.0.0'];
    if (blockedDomains.some((domain) => parsed.hostname.includes(domain))) {
      return { valid: false, error: 'Local URLs are not allowed' };
    }

    return { valid: true };
  } catch (_error) {
    return { valid: false, error: 'Invalid URL format' };
  }
}

type FetchResult = {
  success: boolean;
  data?: {
    markdown: string;
    html?: string;
    title?: string;
    description?: string;
    sourceUrl: string;
  };
  error?: string;
};

type ParseResult = {
  success: boolean;
  data?: IngestedRecipe;
  error?: string;
};

const ADMIN_REQUIRED = { success: false, error: 'Admin access required' } as const;

/**
 * #13: true only for a signed-in user whose `users.is_admin` is true (#22).
 * A throwing auth or DB lookup counts as "not admin", so callers fail closed.
 */
async function isAdminCaller(): Promise<boolean> {
  return (await adminCallerId()) !== null;
}

/** #142: the signed-in admin's id, or null; a throwing lookup counts as "not admin". */
async function adminCallerId(): Promise<string | null> {
  try {
    const { isAdmin, userId } = await checkAdminAccess();
    return isAdmin && userId ? userId : null;
  } catch (error) {
    console.error('[recipe-ingestion] Admin check failed; denying:', error);
    return null;
  }
}

/** #142: the stored recipe a known URL answers instead of being re-extracted. */
// #142: `slug` is null for a recipe stored without one; `url` then links by id.
export type ExistingRecipe = { id: string; name: string; slug: string | null; url: string };

/**
 * Fetch recipe content from URL using Firecrawl (admin only).
 */
export async function fetchRecipeFromUrl(url: string): Promise<FetchResult> {
  if (!(await isAdminCaller())) return ADMIN_REQUIRED; // See #13: Firecrawl is paid
  return scrapeRecipeContent(url);
}

/** Server-internal Firecrawl step; every caller has already checked admin. */
async function scrapeRecipeContent(url: string): Promise<FetchResult> {
  try {
    // Validate URL
    const validation = isValidRecipeUrl(url);
    if (!validation.valid) {
      return { success: false, error: validation.error || 'Invalid URL' };
    }

    // Scrape URL with Firecrawl
    const scrapeResult = await scrapeRecipePage(url);

    if (!scrapeResult.success || !scrapeResult.markdown) {
      return {
        success: false,
        error: scrapeResult.error || 'Failed to fetch recipe content',
      };
    }

    return {
      success: true,
      data: {
        markdown: scrapeResult.markdown,
        html: scrapeResult.html,
        title: scrapeResult.metadata?.title,
        description: scrapeResult.metadata?.description,
        sourceUrl: url,
      },
    };
  } catch (error) {
    console.error('Error fetching recipe from URL:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Parse recipe content using LLM (admin only).
 */
export async function parseRecipeContent(
  content: string,
  sourceUrl?: string
): Promise<ParseResult> {
  if (!(await isAdminCaller())) return ADMIN_REQUIRED; // See #13: LLM parse is paid
  return parseIngestedContent(content, sourceUrl);
}

/** Server-internal LLM step; every caller has already checked admin. */
async function parseIngestedContent(content: string, sourceUrl?: string): Promise<ParseResult> {
  try {
    // Parse with LLM
    const parsed = await parseRecipeForIngestion(content, sourceUrl);

    return {
      success: true,
      data: parsed,
    };
  } catch (error) {
    console.error('Error parsing recipe content:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Save ingested recipe to database
 */
export async function saveIngestedRecipe(recipeData: {
  name: string;
  description: string | null;
  ingredients: any[];
  instructions: string[];
  prep_time: number | null;
  cook_time: number | null;
  servings: number | null;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  cuisine: string | null;
  tags: string[];
  image_url?: string | null;
  video_url?: string | null;
  source: string;
  chef_id?: string | null;
  license?: string;
  is_public?: boolean;
  is_system_recipe?: boolean;
}): Promise<{
  success: boolean;
  data?: { id: string; slug: string };
  error?: string;
  /** #142: the live recipe that already holds this source URL; nothing was inserted. */
  duplicateOf?: string;
}> {
  try {
    // Check admin permissions
    const { userId, isAdmin } = await checkAdminAccess(); // #22: users.is_admin, not the JWT
    if (!isAdmin || !userId) {
      return { success: false, error: 'Admin access required' };
    }

    // Validate required fields
    if (!recipeData.name || !recipeData.ingredients || !recipeData.instructions) {
      return { success: false, error: 'Missing required fields' };
    }

    if (recipeData.ingredients.length === 0) {
      return { success: false, error: 'Recipe must have at least one ingredient' };
    }

    if (recipeData.instructions.length === 0) {
      return { success: false, error: 'Recipe must have at least one instruction' };
    }

    // Generate unique slug
    const slug = await generateUniqueSlug(recipeData.name);

    // Prepare recipe for database insertion
    const newRecipe: NewRecipe = {
      user_id: userId,
      name: recipeData.name,
      description: recipeData.description,
      ingredients: serializeIngredients(recipeData.ingredients),
      instructions: serializeInstructions(recipeData.instructions),
      // #12: server-action input is client-controlled; write an integer or null.
      prep_time: toRecipeInt(recipeData.prep_time),
      cook_time: toRecipeInt(recipeData.cook_time),
      servings: toRecipeInt(recipeData.servings),
      difficulty: recipeData.difficulty,
      cuisine: recipeData.cuisine,
      tags: serializeTags(recipeData.tags),
      image_url: recipeData.image_url,
      video_url: recipeData.video_url,
      source: recipeData.source,
      canonical_source_url: canonicalizeSourceUrl(recipeData.source), // #142: indexed dedup key
      chef_id: recipeData.chef_id || null,
      slug,
      is_public: recipeData.is_public ?? true,
      is_system_recipe: recipeData.is_system_recipe ?? true,
      moderation_status: newRecipeStatus(true), // admin or system import
      license: (recipeData.license as any) || 'ALL_RIGHTS_RESERVED',
      is_ai_generated: false, // Ingested from external source
    };

    // Insert recipe into database
    // #142: a URL another live recipe holds is refused as a #135 duplicate; under
    // another name (a roundup page) the recipe is stored with a NULL key.
    const candidate = { sourceUrl: recipeData.source, name: newRecipe.name };
    const inserted = await withCanonicalConflict(candidate, (key) =>
      db
        .insert(recipes)
        .values({ ...newRecipe, ...key })
        .returning()
    );
    if (!inserted.ok) return { success: false, ...duplicateRefusal(inserted.duplicate, userId) };
    const result = inserted.value;

    if (!result || result.length === 0) {
      return { success: false, error: 'Failed to save recipe to database' };
    }

    const savedRecipe = result[0];

    // Invalidate caches
    invalidateRecipeCaches();
    revalidatePath('/recipes');
    revalidatePath('/admin/recipes');
    revalidatePath('/');

    return {
      success: true,
      data: {
        id: savedRecipe.id,
        slug: savedRecipe.slug || savedRecipe.id,
      },
    };
  } catch (error) {
    console.error('Error saving ingested recipe:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Get all chefs for chef selection dropdown
 */
export async function getChefsList(): Promise<{
  success: boolean;
  data?: Array<{ id: string; name: string; slug: string }>;
  error?: string;
}> {
  try {
    // Check admin permissions
    const { isAdmin } = await checkAdminAccess(); // #22: users.is_admin, not the JWT
    if (!isAdmin) {
      return { success: false, error: 'Admin access required' };
    }

    const allChefs = await db
      .select({
        id: chefs.id,
        name: chefs.name,
        slug: chefs.slug,
      })
      .from(chefs)
      .where(eq(chefs.is_active, true))
      .orderBy(chefs.name);

    return {
      success: true,
      data: allChefs,
    };
  } catch (error) {
    console.error('Error fetching chefs list:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Complete recipe ingestion workflow: fetch, parse, and prepare for save
 */
export async function ingestRecipeFromUrl(url: string): Promise<{
  success: boolean;
  data?: {
    recipe: IngestedRecipe;
    sourceUrl: string;
    metadata?: {
      title?: string;
      description?: string;
    };
  };
  /** #142: set when the URL is already stored; nothing was fetched or parsed. */
  existing?: ExistingRecipe;
  error?: string;
}> {
  const userId = await adminCallerId();
  if (!userId) return ADMIN_REQUIRED; // See #13: Firecrawl + LLM are paid

  try {
    // #142: a URL a live recipe already holds (canonical_source_url, the daily crawl's
    // lookup) returns that recipe before any fetch or LLM call, like POST /api/ingest-recipe.
    const known = await knownRecipeResult(url, userId);
    if (known?.alreadyExists && known.recipe) return { success: true, existing: known.recipe };
    if (known) return { success: false, error: known.error }; // #135: a hidden recipe is not named

    // Step 1: Fetch content
    const fetchResult = await scrapeRecipeContent(url);
    if (!fetchResult.success || !fetchResult.data) {
      return { success: false, error: fetchResult.error || 'Failed to fetch recipe' };
    }

    // Step 2: Parse content
    const parseResult = await parseIngestedContent(fetchResult.data.markdown, url);
    if (!parseResult.success || !parseResult.data) {
      return { success: false, error: parseResult.error || 'Failed to parse recipe' };
    }

    return {
      success: true,
      data: {
        recipe: parseResult.data,
        sourceUrl: url,
        metadata: {
          title: fetchResult.data.title,
          description: fetchResult.data.description,
        },
      },
    };
  } catch (error) {
    console.error('Error in recipe ingestion workflow:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}
