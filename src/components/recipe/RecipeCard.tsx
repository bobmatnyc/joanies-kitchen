'use client';

import { Bookmark, ChefHat, Clock, GitFork, Heart, Star, Users } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { memo, useState } from 'react';
import { FavoriteButton } from '@/components/favorites/FavoriteButton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useRecipeImageFallback } from '@/hooks/useRecipeImageFallback';
import type { PublicRecipe as Recipe } from '@/lib/recipe-public-shape';
import { recipeReviewLabel } from '@/lib/recipe-review-status';
import {
  categorizeTag,
  categorizeTags,
  getCategoryColor,
  type TagCategory,
} from '@/lib/tag-ontology';
import { getTagLabel, normalizeTagToId } from '@/lib/tags';
import { getRecipeImageUrls, parseRecipeTags } from '@/lib/utils/recipe-image';

interface RecipeCardProps {
  recipe: Recipe;
  showSimilarity?: boolean;
  similarity?: number;
  showRank?: number;
  disableLink?: boolean;
  fromChefSlug?: string; // Optional chef slug to include in recipe link for back navigation
}

/**
 * RecipeCard Component - Optimized with React.memo
 *
 * Performance optimizations:
 * - React.memo prevents unnecessary re-renders when props haven't changed
 * - Lazy loading images with Next.js Image component
 * - Efficient tag categorization with memoized results
 *
 * Typical render cost: ~5-10ms
 * With memo: Skips render if recipe hasn't changed (~0ms)
 */
const RecipeCardComponent = ({
  recipe,
  showSimilarity = false,
  similarity = 0,
  showRank,
  disableLink = false,
  fromChefSlug,
}: RecipeCardProps) => {
  // Safe JSON parsing with error handling
  // #94: shared, non-throwing parsers; JSON.parse of tags could also return a non-array.
  const tags = parseRecipeTags(recipe.tags);
  const images = getRecipeImageUrls(recipe.images);

  const totalTime = (recipe.prep_time || 0) + (recipe.cook_time || 0);

  // #94: shared candidate order; a load error advances to the next candidate.
  const { src: displayImage, onError: onImageError } = useRecipeImageFallback(recipe);

  // Check if image is external (not from our domain or known CDNs)
  const isExternalImage = Boolean(
    displayImage?.startsWith('http') &&
      !displayImage.includes('vercel') &&
      !displayImage.includes('unsplash.com') &&
      !displayImage.includes('themealdb.com')
  );

  // Categorize tags using the ontology system
  const categorizedTags = categorizeTags(tags);
  const _categoryEntries = Object.entries(categorizedTags) as [TagCategory, string[]][];

  // State for expandable tags
  const [showAllTags, setShowAllTags] = useState(false);

  // Primary tags (always visible): Main Ingredient, Dietary
  // Exclude Difficulty (internal) and Cuisine (shown at bottom)
  const primaryTags = [
    ...(categorizedTags['Main Ingredient'] || []).slice(0, 2), // Up to 2 main ingredients
    ...(categorizedTags.Dietary || []).slice(0, 1), // 1 dietary preference
  ]
    .filter(Boolean)
    .slice(0, 3); // Max 3 primary tags

  // Other tags (collapsible): Everything else, excluding Difficulty and Cuisine
  const otherTags = [
    ...(categorizedTags['Meal Type'] || []),
    ...(categorizedTags['Cooking Method'] || []),
    ...(categorizedTags.Course || []),
    ...(categorizedTags.Season || []),
    ...(categorizedTags.Time || []),
    ...(categorizedTags.Other || []),
  ]
    .filter((tag) => {
      // Exclude Difficulty and Cuisine tags
      const tagId = normalizeTagToId(tag);
      return !tagId.startsWith('difficulty.') && !tagId.startsWith('cuisine.');
    })
    .slice(0, 10); // Max 10 other tags

  // Check if recipe is top-rated (4.5+ rating)
  const systemRating = parseFloat(recipe.system_rating || '0') || 0;
  const userRating = parseFloat(recipe.avg_user_rating || '0') || 0;
  const isTopRated = systemRating >= 4.5 || userRating >= 4.5;

  const reviewLabel = recipeReviewLabel(recipe.is_public, recipe.review_status);

  // Use slug for URL if available, otherwise fall back to ID
  // Include chef slug in URL params if provided for back navigation
  let recipeUrl = recipe.slug ? `/recipes/${recipe.slug}` : `/recipes/${recipe.id}`;
  if (fromChefSlug) {
    recipeUrl += `?from=chef/${fromChefSlug}`;
  }

  const cardContent = (
    <Card className="recipe-card h-full flex flex-col hover:shadow-xl md:hover:-translate-y-1 transition-all duration-200 cursor-pointer border-jk-sage active:scale-[0.98] tap-feedback">
      <CardContent className="flex flex-col flex-1 p-0">
        {/* Image - Fixed aspect ratio */}
        {displayImage && (
          <div className="aspect-[4/3] relative overflow-hidden rounded-t-jk bg-jk-sage/10">
            <Image
              src={displayImage}
              alt={recipe.name}
              fill
              sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
              className="object-cover group-hover:scale-105 transition-transform duration-200"
              loading="lazy"
              quality={75}
              unoptimized={isExternalImage}
              onError={onImageError}
            />
            {/* Favorite Button - Top Left */}
            {/* #269: preventDefault too; stopPropagation alone leaves the anchor's native navigation. */}
            <div
              className="absolute top-2 left-2 z-10"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              <FavoriteButton
                recipeId={recipe.id}
                recipeName={recipe.name}
                variant="default"
                size="icon"
              />
            </div>

            {images.length > 1 && (
              <Badge
                className="absolute bottom-2 left-2 bg-jk-clay/90 text-white"
                variant="secondary"
              >
                {images.length} images
              </Badge>
            )}
            {recipe.is_ai_generated && (
              <Badge
                className="absolute top-2 right-2 bg-jk-sage/90 text-jk-olive"
                variant="secondary"
              >
                AI Generated
              </Badge>
            )}
            {/* Top rated star */}
            {isTopRated && (
              <Badge
                className="absolute top-2 right-2 bg-yellow-500 hover:bg-yellow-600 text-white shadow-md"
                aria-label="Top rated recipe"
                title="Top rated recipe (4.5+ stars)"
              >
                <Star className="w-3 h-3 fill-current" strokeWidth={0} />
              </Badge>
            )}
            {showSimilarity && similarity > 0 && (
              <Badge
                className="absolute bottom-2 right-2 bg-jk-tomato/90 text-white"
                variant="default"
              >
                {(similarity * 100).toFixed(0)}% match
              </Badge>
            )}
          </div>
        )}

        {/* Content area with padding */}
        <div className="flex flex-col flex-1 p-4">
          {/* Primary Tags Row - Always visible */}
          {(primaryTags.length > 0 || otherTags.length > 0) && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {primaryTags.map((tag, index) => {
                const tagId = normalizeTagToId(tag);
                const label = getTagLabel(tagId);
                const category = categorizeTag(tag);
                const colorClass = getCategoryColor(category);

                return (
                  <Badge
                    key={`primary-${index}`}
                    className={`text-xs px-2 py-0.5 font-ui ${colorClass}`}
                    variant="outline"
                  >
                    {label}
                  </Badge>
                );
              })}
              {otherTags.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setShowAllTags(!showAllTags);
                  }}
                  className="h-6 px-2 text-xs text-jk-olive/70 hover:text-jk-olive"
                >
                  {showAllTags ? '− Less' : `+ ${otherTags.length} more`}
                </Button>
              )}
            </div>
          )}

          {/* Expanded Tags (if showing) */}
          {showAllTags && otherTags.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {otherTags.map((tag, index) => {
                const tagId = normalizeTagToId(tag);
                const label = getTagLabel(tagId);
                const category = categorizeTag(tag);
                const colorClass = getCategoryColor(category);

                return (
                  <Badge
                    key={`other-${index}`}
                    className={`text-xs px-2 py-0.5 font-ui opacity-80 ${colorClass}`}
                    variant="secondary"
                  >
                    {label}
                  </Badge>
                );
              })}
            </div>
          )}

          {reviewLabel && (
            <Badge className="mb-2" variant="outline">
              {reviewLabel.label}
            </Badge>
          )}
          {/* Title - Fixed height (2 lines) */}
          <h3 className="text-lg md:text-xl font-heading text-jk-olive group-hover:text-jk-clay transition-colors line-clamp-2 break-words leading-snug mb-2">
            {recipe.name}
          </h3>

          {/* Description - Fixed height (3 lines) */}
          {recipe.description && (
            <p className="text-sm md:text-base font-body text-jk-charcoal/70 line-clamp-3 leading-relaxed mb-4">
              {recipe.description}
            </p>
          )}

          {/* Time and servings info */}
          {(totalTime > 0 || recipe.servings) && (
            <div className="flex items-center gap-3 md:gap-4 text-xs md:text-sm text-jk-charcoal/60 font-ui mb-3">
              {totalTime > 0 && (
                <div className="flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5 md:w-4 md:h-4 text-jk-clay" />
                  {/* Semantic: <time> element with machine-readable duration (ISO 8601) */}
                  <time dateTime={`PT${totalTime}M`}>{totalTime} min</time>
                </div>
              )}
              {recipe.servings && (
                <div className="flex items-center gap-1">
                  <Users className="w-3.5 h-3.5 md:w-4 md:h-4 text-jk-clay" />
                  <span>{recipe.servings} servings</span>
                </div>
              )}
            </div>
          )}

          {/* Cuisine - Bottom aligned with mt-auto */}
          {recipe.cuisine && (
            <div className="flex items-center gap-1.5 text-sm md:text-base text-jk-charcoal/60 font-ui mt-auto">
              <ChefHat className="w-4 h-4 text-jk-clay flex-shrink-0" />
              <span>{recipe.cuisine}</span>
            </div>
          )}

          {/* Engagement Metrics - Compact */}
          <div className="flex items-center gap-3 text-xs text-muted-foreground mt-2 pt-2 border-t border-jk-sage/20">
            <span className="flex items-center gap-1" title="Likes">
              <Heart className="w-3 h-3" />
              {recipe.like_count || 0}
            </span>
            <span className="flex items-center gap-1" title="Forks">
              <GitFork className="w-3 h-3" />
              {recipe.fork_count || 0}
            </span>
            <span className="flex items-center gap-1" title="Collections">
              <Bookmark className="w-3 h-3" />
              {recipe.collection_count || 0}
            </span>
          </div>
        </div>
      </CardContent>
    </Card>
  );

  if (disableLink) {
    // Semantic: <article> wraps self-contained recipe content
    return <article aria-label={recipe.name}>{cardContent}</article>;
  }

  return (
    // Semantic: <article> wraps self-contained recipe card
    <article aria-label={recipe.name}>
      <Link
        href={recipeUrl}
        className="group block h-full"
        aria-label={`View recipe: ${recipe.name}`}
      >
        {cardContent}
      </Link>
    </article>
  );
};

/**
 * Memoized RecipeCard - Only re-renders when props actually change
 *
 * Custom comparison function for optimal performance:
 * - Compares recipe.id (primary key) for identity
 * - Compares other props for value changes
 */
export const RecipeCard = memo(RecipeCardComponent, (prevProps, nextProps) => {
  // If recipe ID changed, always re-render
  if (prevProps.recipe.id !== nextProps.recipe.id) {
    return false;
  }

  // If any other props changed, re-render
  if (
    prevProps.recipe.is_public !== nextProps.recipe.is_public ||
    prevProps.recipe.review_status !== nextProps.recipe.review_status ||
    prevProps.showSimilarity !== nextProps.showSimilarity ||
    prevProps.similarity !== nextProps.similarity ||
    prevProps.showRank !== nextProps.showRank ||
    prevProps.disableLink !== nextProps.disableLink ||
    prevProps.fromChefSlug !== nextProps.fromChefSlug
  ) {
    return false;
  }

  // Recipe data changed (e.g., favorites, likes) - check updated_at
  if (prevProps.recipe.updated_at !== nextProps.recipe.updated_at) {
    return false;
  }

  // Props are equal - skip re-render
  return true;
});
