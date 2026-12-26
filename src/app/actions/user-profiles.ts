'use server';

import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { authorNotPendingDeletion } from '@/lib/account-deletion';
import { db } from '@/lib/db';
import { users } from '@/lib/db/auth-schema';
import {
  insertUserProfileSchema,
  type NewUserProfile,
  type UserProfile,
  userProfiles,
} from '@/lib/db/user-discovery-schema';
import {
  ensureUserProfileFor,
  insertProfileUnlessPendingDeletion,
  PENDING_DELETION_PROFILE_ERROR,
} from '@/lib/ensure-user-profile';
import { ownRecipe, publicRecipe } from '@/lib/recipe-public';
import { toPublicRecipe } from '@/lib/recipe-public-shape';
import { getRecipeViewer, recipeVisibilityCondition } from '@/lib/recipe-visibility';
import { boundedListLimit, boundedOffset } from '@/lib/search/result-limits';
import { getSessionUser, getSessionUserId } from '@/lib/session-user';
import { userNotSuspended } from '@/lib/suspension/check';
import { isUniqueViolation, toErrorMessage } from '@/lib/utils/error-handling';

/**
 * User Profile Server Actions
 *
 * All actions validate authentication and user ownership before executing.
 * Username must be unique and follow strict validation rules.
 */

// ============================================================================
// CREATE / UPDATE PROFILE
// ============================================================================

/**
 * Create or update user profile
 * If profile exists, updates it. Otherwise creates new profile.
 */
export async function createOrUpdateProfile(data: Partial<NewUserProfile>) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized - Please sign in' };
    }

    // Validate input data
    const validatedData = insertUserProfileSchema.parse({
      ...data,
      user_id: userId,
    });

    // Check if profile already exists
    const existingProfile = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.user_id, userId))
      .limit(1);

    if (existingProfile.length > 0) {
      // Update existing profile
      // #210: refused in the same statement while a deletion is pending, so an
      // edit cannot re-publish the profile `markAccountDeleted` hid.
      const [updatedProfile] = await db
        .update(userProfiles)
        .set({
          ...validatedData,
          updated_at: new Date(),
        })
        .where(
          and(
            eq(userProfiles.user_id, userId),
            authorNotPendingDeletion(userId),
            userNotSuspended(userId) // #22
          )
        )
        .returning();

      if (!updatedProfile) {
        return { success: false, error: PENDING_DELETION_PROFILE_ERROR };
      }

      revalidatePath('/profile/edit');
      revalidatePath(`/profile/${updatedProfile.username}`);

      return { success: true, profile: updatedProfile };
    } else {
      // Create new profile
      // #210: the pending-deletion guard is in the insert's own statement.
      const outcome = await insertProfileUnlessPendingDeletion(validatedData, {
        ignoreUserIdConflict: false,
      });
      if (outcome === 'pending-deletion') {
        return { success: false, error: PENDING_DELETION_PROFILE_ERROR };
      }
      const [newProfile] = await db
        .select()
        .from(userProfiles)
        .where(eq(userProfiles.user_id, userId))
        .limit(1);

      revalidatePath('/profile/edit');
      revalidatePath(`/profile/${newProfile.username}`);

      return { success: true, profile: newProfile };
    }
  } catch (error) {
    console.error('Error creating/updating profile:', error);

    // #44: match SQLSTATE 23505 (on error.cause), not message text.
    if (isUniqueViolation(error)) {
      return { success: false, error: 'Username already taken' };
    }

    return { success: false, error: toErrorMessage(error) };
  }
}

// ============================================================================
// GET PROFILE
// ============================================================================

/**
 * Get user profile by username
 * Returns null if profile not found or not public (unless it's the user's own profile)
 */
export async function getProfileByUsername(username: string): Promise<UserProfile | null> {
  try {
    const currentUserId = await getSessionUserId();

    const [profile] = await db
      .select()
      .from(userProfiles)
      .where(eq(sql`LOWER(${userProfiles.username})`, username.toLowerCase()))
      .limit(1);

    if (!profile) {
      return null;
    }

    // If profile is private and not the current user's profile, return null
    if (!profile.is_public && profile.user_id !== currentUserId) {
      return null;
    }

    return profile;
  } catch (error) {
    console.error('Error fetching profile:', error);
    return null;
  }
}

/**
 * Get current user's profile
 * Returns null if not authenticated or profile doesn't exist
 */
export async function getCurrentUserProfile(): Promise<UserProfile | null> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return null;
    }

    const [profile] = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.user_id, userId))
      .limit(1);

    return profile || null;
  } catch (error) {
    console.error('Error fetching current user profile:', error);
    return null;
  }
}

/** The recipe author's public name and profile handle. */
export interface RecipeAuthor {
  username: string;
  display_name: string;
}

/**
 * Why: the recipe page credits the author, and the recipe response does not carry the owner id.
 * What: the owner's profile name when the caller may read the recipe and the profile is public
 * (or the caller's own); otherwise null.
 * Test: `src/app/actions/__tests__/public-recipe-shape.test.ts`
 */
export async function getRecipeAuthor(recipeId: string): Promise<RecipeAuthor | null> {
  try {
    const { recipes } = await import('@/lib/db/schema');
    const viewer = await getRecipeViewer();
    const visibleProfile = viewer.userId
      ? or(eq(userProfiles.is_public, true), eq(userProfiles.user_id, viewer.userId))
      : eq(userProfiles.is_public, true);

    const [author] = await db
      .select({ username: userProfiles.username, display_name: userProfiles.display_name })
      .from(recipes)
      .innerJoin(userProfiles, eq(userProfiles.user_id, recipes.user_id))
      .where(and(eq(recipes.id, recipeId), recipeVisibilityCondition(viewer), visibleProfile))
      .limit(1);

    return author ?? null;
  } catch (error) {
    console.error('Error fetching recipe author:', error);
    return null;
  }
}

// ============================================================================
// USERNAME VALIDATION
// ============================================================================

/**
 * Check if username is available
 * Returns true if available, false if taken
 */
export async function checkUsernameAvailability(username: string): Promise<boolean> {
  try {
    // Validate username format
    const usernameRegex = /^[a-z0-9_-]{3,30}$/;
    if (!usernameRegex.test(username)) {
      return false;
    }

    const [existingProfile] = await db
      .select({ username: userProfiles.username })
      .from(userProfiles)
      .where(eq(sql`LOWER(${userProfiles.username})`, username.toLowerCase()))
      .limit(1);

    return !existingProfile;
  } catch (error) {
    console.error('Error checking username availability:', error);
    return false;
  }
}

// ============================================================================
// PROFILE SETTINGS
// ============================================================================

/**
 * Update profile privacy settings
 */
export async function updateProfileSettings(settings: { isPublic?: boolean }) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // #210: refused in the same statement while a deletion is pending, so this
    // cannot re-publish the profile `markAccountDeleted` hid.
    const [updatedProfile] = await db
      .update(userProfiles)
      .set({
        ...settings,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(userProfiles.user_id, userId),
          authorNotPendingDeletion(userId),
          userNotSuspended(userId) // #22
        )
      )
      .returning();

    if (!updatedProfile) {
      // #210: the read only picks the message; the guard above decided the write.
      const [pending] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), isNotNull(users.deletion_requested_at)))
        .limit(1);
      return {
        success: false,
        error: pending ? PENDING_DELETION_PROFILE_ERROR : 'Profile not found',
      };
    }

    revalidatePath('/profile/edit');
    revalidatePath(`/profile/${updatedProfile.username}`);

    return { success: true, profile: updatedProfile };
  } catch (error) {
    console.error('Error updating profile settings:', error);
    return { success: false, error: 'Failed to update settings' };
  }
}

// ============================================================================
// PROFILE STATISTICS
// ============================================================================

/**
 * Get profile statistics with real counts
 * Computes statistics from recipes and collections tables
 */
export async function getProfileStats(username: string) {
  try {
    const profile = await getProfileByUsername(username);

    if (!profile) {
      return null;
    }

    // Import tables and functions
    const { recipes } = await import('@/lib/db/schema');
    const { collections } = await import('@/lib/db/user-discovery-schema');
    const { and, eq, sql } = await import('drizzle-orm');

    // Get recipe counts (total and public)
    const [recipeCounts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        public: sql<number>`count(*) FILTER (WHERE ${publicRecipe})::int`,
      })
      .from(recipes)
      .where(ownRecipe(profile.user_id));

    // Get collection counts (total and public)
    const [collectionCounts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        public: sql<number>`count(*) FILTER (WHERE ${collections.is_public} = true)::int`,
      })
      .from(collections)
      .where(eq(collections.user_id, profile.user_id));

    // The totals count what the owner alone can see, so only the owner gets them.
    const isOwner = (await getSessionUserId()) === profile.user_id;

    const stats = {
      username: profile.username,
      displayName: profile.display_name,
      joinedDate: profile.created_at,
      isPublic: profile.is_public,
      specialties: profile.specialties || [],
      recipesCreated: (isOwner ? recipeCounts?.total : recipeCounts?.public) || 0,
      publicRecipes: recipeCounts?.public || 0,
      collectionsCreated: (isOwner ? collectionCounts?.total : collectionCounts?.public) || 0,
      publicCollections: collectionCounts?.public || 0,
    };

    return stats;
  } catch (error) {
    console.error('Error fetching profile stats:', error);
    return null;
  }
}

// ============================================================================
// USER RECIPES
// ============================================================================

/**
 * Get recipes by username with filtering, pagination, and sorting
 */
export async function getUserRecipes(
  username: string,
  options?: {
    visibility?: 'public' | 'private' | 'all';
    limit?: number;
    offset?: number;
    sortBy?: 'recent' | 'popular' | 'rating';
  }
): Promise<{ recipes: any[]; total: number }> {
  try {
    const currentUserId = await getSessionUserId();

    // Get profile by username
    const profile = await getProfileByUsername(username);

    if (!profile) {
      return { recipes: [], total: 0 };
    }

    const isOwner = currentUserId === profile.user_id;

    // Import recipes table here to avoid circular dependency
    const { recipes } = await import('@/lib/db/schema');
    const { eq, and, desc, asc, sql } = await import('drizzle-orm');

    // Build visibility filter
    let visibilityCondition;
    const requestedVisibility = options?.visibility || 'public';

    if (requestedVisibility === 'all' && isOwner) {
      // Owner can see all their recipes
      visibilityCondition = ownRecipe(profile.user_id);
    } else if (requestedVisibility === 'private' && isOwner) {
      // Owner can see their private recipes
      visibilityCondition = and(ownRecipe(profile.user_id), eq(recipes.is_public, false));
    } else {
      // Default: only public recipes (for non-owners or when not specified)
      visibilityCondition = and(eq(recipes.user_id, profile.user_id), publicRecipe);
    }

    // Get total count
    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(recipes)
      .where(visibilityCondition);

    const total = countResult?.count || 0;

    // Determine sort order
    const sortBy = options?.sortBy || 'recent';
    let orderByClause;

    switch (sortBy) {
      case 'popular':
        // Sort by view count (will need to join with recipeViews once implemented)
        orderByClause = [desc(recipes.created_at)]; // Fallback to recent for now
        break;
      case 'rating':
        // Sort by rating
        orderByClause = [
          desc(recipes.system_rating),
          desc(recipes.avg_user_rating),
          desc(recipes.created_at),
        ];
        break;
      default:
        orderByClause = [desc(recipes.created_at)];
        break;
    }

    // Get recipes with pagination
    const userRecipes = await db
      .select()
      .from(recipes)
      .where(visibilityCondition)
      .orderBy(...orderByClause)
      .limit(boundedListLimit(options?.limit, 24))
      .offset(boundedOffset(options?.offset));

    return {
      recipes: userRecipes.map(toPublicRecipe),
      total,
    };
  } catch (error) {
    console.error('Error fetching user recipes:', error);
    return { recipes: [], total: 0 };
  }
}

// ============================================================================
// AUTO-PROFILE CREATION
// ============================================================================

/**
 * Ensure user has a profile, create one if it doesn't exist
 * This should be called from recipe creation, favorites, and collection actions
 */
export async function ensureUserProfile(): Promise<UserProfile | null> {
  try {
    const user = await getSessionUser();
    const userId = user?.id;

    if (!userId) {
      return null;
    }

    // #167 (D26): the body moved to a user-id helper so API-key callers (no session) share it.
    return await ensureUserProfileFor(userId, user ?? null);
  } catch (error) {
    console.error('Error ensuring user profile:', error);
    return null;
  }
}
