'use server';

import {
  insertUnlessPendingDeletion,
  isPendingDeletionRefusal,
  pendingDeletionRefusal,
} from '@/lib/account-deletion/guarded-insert';
import { requireAuth } from '@/lib/auth-guard';
import { recipes } from '@/lib/db/schema';
import { memberLimitRefusal } from '@/lib/rate-limit/member-limits';
import { isRateLimitRefusal } from '@/lib/rate-limit/refusal';
import { recipeTextProblem } from '@/lib/rate-limit/text-limits';
import { toErrorMessage } from '@/lib/utils/error-handling';
import { parseMarkdownRecipe } from '@/lib/utils/markdown-parser';
import { toRecipeInt } from '@/lib/utils/recipe-int';

/**
 * Import a single recipe from markdown
 */
export async function importRecipeFromMarkdown(markdownContent: string) {
  const { userId } = await requireAuth('recipe import from markdown');

  try {
    const parsedRecipe = parseMarkdownRecipe(markdownContent);

    // Validate required fields
    if (!parsedRecipe.title) {
      throw new Error('Recipe must have a title');
    }

    if (parsedRecipe.ingredients.length === 0) {
      throw new Error('Recipe must have at least one ingredient');
    }

    if (parsedRecipe.instructions.length === 0) {
      throw new Error('Recipe must have at least one instruction');
    }

    const values = {
      user_id: userId,
      chef_id: null,
      name: parsedRecipe.title,
      description: parsedRecipe.description,
      // #12: markdown frontmatter is untyped at runtime ("4 to 6" passes the type).
      prep_time: toRecipeInt(parsedRecipe.prepTime),
      cook_time: toRecipeInt(parsedRecipe.cookTime),
      servings: toRecipeInt(parsedRecipe.servings),
      difficulty: parsedRecipe.difficulty as 'easy' | 'medium' | 'hard' | undefined,
      cuisine: parsedRecipe.cuisine,
      image_url: parsedRecipe.imageUrl,
      ingredients: JSON.stringify(parsedRecipe.ingredients),
      instructions: JSON.stringify(parsedRecipe.instructions),
      tags: parsedRecipe.tags ? JSON.stringify(parsedRecipe.tags) : null,
      nutrition_info: parsedRecipe.nutritionInfo
        ? JSON.stringify(parsedRecipe.nutritionInfo)
        : null,
      is_ai_generated: false,
    };
    const tooLong = recipeTextProblem(values); // jk-T0f
    if (tooLong) return tooLong;
    const limited = await memberLimitRefusal('new-recipe', userId); // jk-T0f
    if (limited) return limited;

    // Create the recipe
    // #220: refused in the insert statement itself for an account pending deletion.
    const guarded = await insertUnlessPendingDeletion(recipes, values, userId);
    if (!guarded.allowed) {
      return pendingDeletionRefusal('import recipes');
    }

    return {
      success: true,
      recipe: guarded.row as typeof recipes.$inferSelect, // allowed: the row is set
    };
  } catch (error) {
    console.error('Import error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Import multiple recipes from markdown files
 */
export async function importRecipesFromMarkdown(
  markdownFiles: { name: string; content: string }[]
) {
  const { userId } = await requireAuth('batch recipe import from markdown');

  const results = [];
  const errors = [];

  for (const file of markdownFiles) {
    try {
      const result = await importRecipeFromMarkdown(file.content);
      // #220: every later file would be refused too; stop and answer the refusal.
      if (isPendingDeletionRefusal(result)) {
        return {
          ...pendingDeletionRefusal('import recipes'),
          imported: results,
          failed: errors,
          summary: {
            total: markdownFiles.length,
            successful: results.length,
            failed: errors.length,
          },
        };
      }
      // jk-T0f: as above; the limit refuses every later file too.
      if (isRateLimitRefusal(result)) {
        return {
          ...result,
          imported: results,
          failed: errors,
          summary: {
            total: markdownFiles.length,
            successful: results.length,
            failed: errors.length,
          },
        };
      }
      if (result.success) {
        results.push({
          filename: file.name,
          recipe: result.recipe,
        });
      } else {
        errors.push({
          filename: file.name,
          error: result.error,
        });
      }
    } catch (error) {
      errors.push({
        filename: file.name,
        error: toErrorMessage(error),
      });
    }
  }

  return {
    success: results.length > 0,
    imported: results,
    failed: errors,
    summary: {
      total: markdownFiles.length,
      successful: results.length,
      failed: errors.length,
    },
  };
}

/**
 * Preview a recipe from markdown without saving
 */
export async function previewMarkdownRecipe(markdownContent: string) {
  try {
    const parsedRecipe = parseMarkdownRecipe(markdownContent);
    return {
      success: true,
      recipe: parsedRecipe,
    };
  } catch (error) {
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}
