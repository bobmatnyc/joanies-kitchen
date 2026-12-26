'use client';

import {
  Apple,
  Bot,
  ChefHat,
  ChevronLeft,
  Clock,
  Copy,
  Download,
  Edit,
  Eye,
  FileDown,
  FileText,
  Lock,
  Printer,
  Sparkles,
  Trash2,
  User,
  Users,
  Utensils,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { getOriginalRecipe } from '@/app/actions/recipe-cloning';
import { exportRecipeAsMarkdown, exportRecipeAsPDF } from '@/app/actions/recipe-export';
import { getRecipeSourceContext } from '@/app/actions/recipe-source';
import { getRecipeViewCount, trackRecipeView } from '@/app/actions/recipe-views';
import { deleteRecipe, getRecipe } from '@/app/actions/recipes';
import { getRecipeAuthor } from '@/app/actions/user-profiles';
import NotFound from '@/app/not-found';
import { AdminContentActions } from '@/components/admin/AdminContentActions';
import { AdminEditModeProvider } from '@/components/admin/AdminEditMode';
import { FlagImageButton } from '@/components/admin/FlagImageButton';
import { RecipeContentWithEdit } from '@/components/admin/RecipeContentWithEdit';
import { AddToCollectionButton } from '@/components/collections/AddToCollectionButton';
import { FavoriteButton } from '@/components/favorites/FavoriteButton';
import { BackToChef } from '@/components/recipe/BackToChef';
import { CloneRecipeButton } from '@/components/recipe/CloneRecipeButton';
import { FlagButton } from '@/components/recipe/FlagButton';
import { ImageCarousel } from '@/components/recipe/ImageCarousel';
import { InventoryMatchSection } from '@/components/recipe/InventoryMatchSection';
import { RatingDisplay } from '@/components/recipe/RatingDisplay';
import { RecipeComments } from '@/components/recipe/RecipeComments';
import {
  RecipeEngagementStats,
  RecipeForkAttribution,
} from '@/components/recipe/RecipeEngagementStats';
import { RecipeRatings } from '@/components/recipe/RecipeRatings';
import { RecipeSourceLine } from '@/components/recipe/RecipeSourceLine';
import { SemanticTagDisplay } from '@/components/recipe/SemanticTagDisplay';
import { SubstitutionSuggestionsWrapper } from '@/components/recipe/SubstitutionSuggestionsWrapper';
import { WasteReductionSection } from '@/components/recipe/WasteReductionSection';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { recipeReviewLabel } from '@/lib/recipe-review-status';
import { buildRecipeJsonLd } from '@/lib/recipes/recipe-json-ld';
import { type RecipeSourceContext, resolveRecipeSource } from '@/lib/recipes/recipe-source';
import { getBaseUrl } from '@/lib/site-url';
import { useSessionUser } from '@/lib/use-session-user';
import { getRecipeHero } from '@/lib/utils/recipe-image';
import { parseRecipe } from '@/lib/utils/recipe-utils';

interface RecipePageProps {
  params: Promise<{
    slug: string;
  }>;
  // #128: server-rendered "Recipes Like This" section; see ./page.tsx.
  similarRecipes?: React.ReactNode;
  // jk-T0s: server-rendered substitutions from cooks; see ./page.tsx.
  cookSubstitutions?: React.ReactNode;
}

/**
 * Check if a string is a UUID format
 */
function isUUID(str: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(str);
}

export default function RecipePageClient({
  params,
  similarRecipes,
  cookSubstitutions,
}: RecipePageProps) {
  const [recipe, setRecipe] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [slugOrId, setSlugOrId] = useState<string>('');
  const [exporting, setExporting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [isOwner, setIsOwner] = useState(false);
  const [viewCount, setViewCount] = useState<number>(0);
  const [authorProfile, setAuthorProfile] = useState<any>(null);
  const [isUserAdmin, setIsUserAdmin] = useState(false);
  const [originalRecipe, setOriginalRecipe] = useState<any>(null);
  // Tdb: show recipe source (Bob 2026-11-09). undefined = loading; null = none or failed.
  const [sourceContext, setSourceContext] = useState<RecipeSourceContext | null | undefined>();
  const router = useRouter();
  const searchParams = useSearchParams();

  // Extract chef slug from URL params for back navigation
  const fromParam = searchParams.get('from');
  const chefSlug = fromParam?.startsWith('chef/') ? fromParam.replace('chef/', '') : null;

  // MUST be called unconditionally (React Rules of Hooks)
  const { user } = useSessionUser();
  const signedIn = user !== null;
  // #22: the fetch effect keys on these primitives, not on `user`: SessionProvider
  // swaps in an equal new session object on every poll and tab focus.
  const userId = user?.id ?? null;
  const userIsAdmin = user?.isAdmin === true;

  useEffect(() => {
    params.then((p) => setSlugOrId(p.slug));
  }, [params]);

  useEffect(() => {
    if (!slugOrId) return;
    let active = true;

    async function fetchRecipe() {
      // #22: the effect reruns when the user changes. Clear the previous user's
      // owner and admin flags before the fetch: a failed or timed-out fetch
      // returns before they are set again.
      setIsOwner(false);
      setIsUserAdmin(false);
      setSourceContext(undefined); // Tdb: show recipe source (Bob 2026-11-09)

      // Add 5-second timeout to recipe fetch
      const recipePromise = getRecipe(slugOrId);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Recipe fetch timeout')), 5000)
      );

      // #202: notFound() thrown from this async effect only rejected its promise, so the
      // previous recipe stayed on screen (or the skeleton, on a first load). Clear the
      // recipe instead; render shows the not-found view. A timeout or throw gets the same
      // view: there was no retry before. #134: a hidden recipe answers as a missing one,
      // so there is no sign-in prompt branch.
      const showNotFound = () => {
        if (!active) return;
        setRecipe(null);
        setLoading(false);
      };

      let result;
      try {
        result = (await Promise.race([recipePromise, timeoutPromise])) as Awaited<
          ReturnType<typeof getRecipe>
        >;
      } catch (error) {
        console.error('Recipe fetch error:', error);
        showNotFound();
        return;
      }

      if (!result.success || !result.data) {
        showNotFound();
        return;
      }
      // #202: a stale response (slug or user changed since) must not overwrite the current one.
      if (!active) return;

      const parsedRecipe = parseRecipe(result.data);
      setRecipe(parsedRecipe);

      // Check if we accessed via UUID but recipe has a slug - redirect to slug URL
      if (isUUID(slugOrId) && result.data.slug) {
        // Use replace to redirect with 301-like behavior (replaces history entry)
        router.replace(`/recipes/${result.data.slug}`);
        return;
      }

      // Owner: system recipes cannot be edited by anyone. In development mode
      // (no auth), a signed-out visitor is treated as the owner.
      const isDevelopment = process.env.NODE_ENV === 'development';
      setIsOwner(
        !result.data.is_system_recipe &&
          ((isDevelopment && userId === null) ||
            (userId !== null && userId === result.data.user_id))
      );

      // #22: JWT admin hint (UI only); admin actions re-check the DB.
      setIsUserAdmin(userId !== null && userIsAdmin);

      // Show page immediately - fetch secondary data in background
      setLoading(false);

      // NON-BLOCKING: Track view asynchronously (don't await to avoid blocking UI)
      trackRecipeView(result.data.id).catch((err) => console.error('Failed to track view:', err));

      // NON-BLOCKING: Fetch view count (with timeout)
      Promise.race([
        getRecipeViewCount(result.data.id),
        new Promise((_, reject) => setTimeout(() => reject(new Error('View count timeout')), 2000)),
      ])
        .then((count) => {
          setViewCount(count as number);
        })
        .catch((err) => {
          console.error('Failed to fetch view count:', err);
          setViewCount(0); // Fallback to 0 instead of hanging
        });

      // NON-BLOCKING: Fetch author profile (with timeout)
      Promise.race([
        getRecipeAuthor(result.data.id),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Profile timeout')), 2000)),
      ])
        .then((profile) => {
          setAuthorProfile(profile);
        })
        .catch((err) => {
          console.error('Failed to fetch author profile:', err);
          // Page still works without author profile
        });

      // Tdb: show recipe source (Bob 2026-11-09). NON-BLOCKING; on failure the line
      // resolves from the recipe row alone.
      Promise.race([
        getRecipeSourceContext(result.data.id),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Source timeout')), 2000)),
      ])
        .then((ctx) => active && setSourceContext(ctx as RecipeSourceContext | null))
        .catch((err) => {
          console.error('Failed to fetch recipe source:', err);
          if (active) setSourceContext(null);
        });

      // NON-BLOCKING: Fetch original recipe if this is a fork (with timeout)
      if (result.data.source?.includes('Forked from recipe ID:')) {
        Promise.race([
          getOriginalRecipe(result.data.id),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Original recipe timeout')), 2000)
          ),
        ])
          .then((original: any) => {
            if (original) {
              setOriginalRecipe(parseRecipe(original));
            }
          })
          .catch((err) => {
            console.error('Failed to fetch original recipe:', err);
            // Page still works without original recipe attribution
          });
      }
    }
    fetchRecipe();
    return () => {
      active = false;
    };
  }, [slugOrId, userId, userIsAdmin, router]);

  const handleExportMarkdown = useCallback(async () => {
    if (!recipe) return;
    try {
      setExporting(true);
      const result = await exportRecipeAsMarkdown(recipe.id);

      // Convert base64 to blob and download
      const blob = new Blob([result.content], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success('Recipe exported as Markdown!');
    } catch (error) {
      console.error('Export error:', error);
      toast.error('Failed to export recipe');
    } finally {
      setExporting(false);
    }
  }, [recipe]);

  const handleExportPDF = useCallback(async () => {
    if (!recipe) return;
    try {
      setExporting(true);
      const result = await exportRecipeAsPDF(recipe.id);

      // Convert base64 to blob and download
      const byteCharacters = atob(result.content);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: result.mimeType });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success('Recipe exported as PDF!');
    } catch (error) {
      console.error('Export error:', error);
      toast.error('Failed to export recipe as PDF');
    } finally {
      setExporting(false);
    }
  }, [recipe]);

  const handleDelete = useCallback(async () => {
    if (!recipe) return;
    try {
      setDeleting(true);
      const result = await deleteRecipe(recipe.id);

      if (result.success) {
        toast.success('Recipe deleted successfully');
        router.push('/recipes');
      } else {
        toast.error(result.error || 'Failed to delete recipe');
      }
    } catch (error) {
      console.error('Delete error:', error);
      toast.error('Failed to delete recipe');
    } finally {
      setDeleting(false);
      setShowDeleteDialog(false);
    }
  }, [recipe, router]);

  const handleCopyRecipe = useCallback(async () => {
    if (!recipe) return;
    try {
      // Format recipe as text - use tag labels from ontology
      const { getTagLabel, normalizeTagToId } = await import('@/lib/tags');
      const tagLabels =
        recipe.tags && recipe.tags.length > 0
          ? recipe.tags.map((tag: string) => getTagLabel(normalizeTagToId(tag))).join(', ')
          : '';

      const recipeText = `
${recipe.name}
${recipe.description ? `\n${recipe.description}\n` : ''}
Prep Time: ${recipe.prep_time || 0} min | Cook Time: ${recipe.cook_time || 0} min | Servings: ${recipe.servings || 0}
${recipe.cuisine ? `Cuisine: ${recipe.cuisine}` : ''} ${recipe.difficulty ? `| Difficulty: ${recipe.difficulty}` : ''}

INGREDIENTS:
${recipe.ingredients.map((ing: string) => `• ${ing}`).join('\n')}

INSTRUCTIONS:
${recipe.instructions.map((inst: string, i: number) => `${i + 1}. ${inst}`).join('\n')}
${tagLabels ? `\nTags: ${tagLabels}` : ''}
      `.trim();

      await navigator.clipboard.writeText(recipeText);
      toast.success('Recipe copied to clipboard!');
    } catch (error) {
      console.error('Copy error:', error);
      toast.error('Failed to copy recipe');
    }
  }, [recipe]);

  // ALL MEMOIZED VALUES MUST BE CALLED BEFORE ANY EARLY RETURNS
  // This ensures consistent hook order across all renders (React Rules of Hooks)
  const totalTime = useMemo(
    () => (recipe ? (recipe.prep_time || 0) + (recipe.cook_time || 0) : 0),
    [recipe]
  );

  const editUrl = useMemo(
    () =>
      recipe?.slug
        ? `/recipes/${recipe.slug}/edit`
        : recipe?.id
          ? `/recipes/${recipe.id}/edit`
          : '',
    [recipe]
  );

  // Extract categorized tags for metadata display
  const categorizedTags = useMemo(() => {
    if (!recipe?.tags) return null;

    // Import categorizeTags dynamically to avoid circular dependencies
    const { categorizeTags } = require('@/lib/tag-ontology');
    return categorizeTags(recipe.tags);
  }, [recipe]);

  // Tdb: show recipe source (Bob 2026-11-09). Resolved once the companion query settles.
  const resolvedSource = useMemo(
    () =>
      recipe && sourceContext !== undefined
        ? resolveRecipeSource({
            source: recipe.source,
            isSystemRecipe: recipe.is_system_recipe,
            isAiGenerated: recipe.is_ai_generated,
            ...sourceContext,
          })
        : null,
    [recipe, sourceContext]
  );

  // Generate JSON-LD structured data for recipe (#163: normalized base URL)
  const recipeJsonLd = useMemo(
    () =>
      recipe
        ? buildRecipeJsonLd({
            recipe,
            baseUrl: getBaseUrl(),
            totalTime,
            authorProfile,
            source: resolvedSource,
          })
        : null,
    [recipe, authorProfile, totalTime, resolvedSource]
  );

  if (loading) {
    return (
      <div className="container mx-auto py-8 px-4 max-w-4xl">
        <div className="animate-pulse space-y-8">
          {/* Header Skeleton */}
          <div className="h-8 bg-muted rounded-md w-3/4" />
          <div className="h-4 bg-muted rounded-md w-full" />
          <div className="h-4 bg-muted rounded-md w-5/6" />

          {/* Buttons Skeleton */}
          <div className="flex gap-2">
            <div className="h-10 bg-muted rounded-md w-24" />
            <div className="h-10 bg-muted rounded-md w-24" />
            <div className="h-10 bg-muted rounded-md w-24" />
          </div>

          {/* Content Skeleton */}
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="h-96 bg-muted rounded-lg" />
            <div className="h-96 bg-muted rounded-lg" />
          </div>
        </div>
      </div>
    );
  }

  if (!recipe) {
    // #202: rendered from state, not notFound(); the server layout already sent the 404 status.
    return <NotFound />;
  }

  const reviewLabel = recipeReviewLabel(recipe.is_public, recipe.moderation_status);

  // #185: never empty; a placeholder hero carries the placeholder's own alt text.
  const hero = getRecipeHero(recipe);

  return (
    <AdminEditModeProvider>
      {/* JSON-LD Structured Data for SEO */}
      {recipeJsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(recipeJsonLd),
          }}
        />
      )}

      {/* break-words is inherited: a long web address wraps in every section below. */}
      <div className="container mx-auto py-8 px-4 max-w-4xl break-words">
        {/* Show back to chef if coming from a chef page, otherwise back to recipes */}
        {chefSlug ? (
          <BackToChef chefSlug={chefSlug} />
        ) : (
          <Link
            href="/recipes"
            className="inline-flex items-center text-sm text-muted-foreground hover:text-primary mb-6 min-h-[44px] min-w-[44px] -ml-2 pl-2 pr-4 py-2 rounded-md hover:bg-accent transition-colors"
          >
            <ChevronLeft className="w-4 h-4 mr-1" />
            Back to Recipes
          </Link>
        )}

        {/* Tool Buttons Row */}
        <div className="flex flex-wrap gap-2 mb-6">
          {/* Engagement Actions */}
          {signedIn && <FavoriteButton recipeId={recipe.id} recipeName={recipe.name} />}
          {signedIn && <AddToCollectionButton recipeId={recipe.id} />}
          {!isOwner && (
            <CloneRecipeButton
              recipeId={recipe.id}
              recipeName={recipe.name}
              currentUserId={user?.id}
              recipeOwnerId={recipe.user_id}
              variant="outline"
            />
          )}

          {/* Utility Actions */}
          <Link href={`/recipes/${recipe.slug || recipe.id}/similar`} className="contents">
            <Button
              variant="outline"
              className="min-h-[44px] min-w-[44px]"
              aria-label="View similar recipes"
            >
              <Sparkles className="w-4 h-4 sm:mr-2" />
              <span className="hidden sm:inline">Similar</span>
            </Button>
          </Link>

          <Button
            variant="outline"
            onClick={handleCopyRecipe}
            className="min-h-[44px] min-w-[44px]"
            aria-label="Copy recipe to clipboard"
          >
            <Copy className="h-4 w-4 sm:mr-2" />
            <span className="hidden sm:inline">Copy</span>
          </Button>

          {/* Export Dropdown - Touch-friendly Popover */}
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                disabled={exporting}
                className="min-h-[44px] min-w-[44px]"
                aria-label="Export recipe"
              >
                <Download className="w-4 h-4 sm:mr-2" />
                <span className="hidden sm:inline">{exporting ? 'Exporting...' : 'Export'}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-56 p-2" align="start">
              <div className="flex flex-col gap-1">
                <Button
                  variant="ghost"
                  onClick={handleExportMarkdown}
                  disabled={exporting}
                  className="justify-start min-h-[44px] w-full"
                  aria-label="Export as Markdown"
                >
                  <FileText className="w-4 h-4 mr-2" />
                  Export as Markdown
                </Button>
                <Button
                  variant="ghost"
                  onClick={handleExportPDF}
                  disabled={exporting}
                  className="justify-start min-h-[44px] w-full"
                  aria-label="Export as PDF"
                >
                  <FileDown className="w-4 h-4 mr-2" />
                  Export as PDF
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <Button
            variant="outline"
            onClick={() => window.print()}
            className="min-h-[44px] min-w-[44px]"
            aria-label="Print recipe"
          >
            <Printer className="w-4 h-4 sm:mr-2" />
            <span className="hidden sm:inline">Print</span>
          </Button>

          {/* Report Button - available to all users except recipe owner */}
          {!isOwner && <FlagButton recipeId={recipe.id} recipeName={recipe.name} />}

          {/* Admin Actions */}
          {isUserAdmin && (
            <>
              <FlagImageButton
                recipeId={recipe.id}
                recipeName={recipe.name}
                isFlagged={recipe.image_flagged_for_regeneration || false}
              />
              <AdminContentActions recipeId={recipe.id} recipeName={recipe.name} />
            </>
          )}

          {/* Owner Actions - Visually separated */}
          {isOwner && (
            <>
              <div className="w-full sm:w-auto sm:ml-auto" />
              <Link href={editUrl} className="contents">
                <Button
                  variant="outline"
                  className="min-h-[44px] min-w-[44px]"
                  aria-label="Edit recipe"
                >
                  <Edit className="w-4 h-4 sm:mr-2" />
                  <span className="hidden sm:inline">Edit</span>
                </Button>
              </Link>
              <Button
                variant="outline"
                onClick={() => setShowDeleteDialog(true)}
                disabled={deleting}
                className="min-h-[44px] min-w-[44px] text-destructive hover:text-destructive"
                aria-label="Delete recipe"
              >
                <Trash2 className="w-4 h-4 sm:mr-2" />
                <span className="hidden sm:inline">Delete</span>
              </Button>
            </>
          )}
        </div>

        {/* Recipe Header */}
        <div className="mb-8">
          {/* Title */}
          <h1 className="text-3xl sm:text-4xl font-bold mb-3 leading-tight">{recipe.name}</h1>

          {/* Description */}
          {recipe.description && (
            <p className="text-base sm:text-lg text-muted-foreground mb-6 leading-relaxed">
              {recipe.description}
            </p>
          )}

          {/* Metadata Row */}
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm mb-4 items-center wrap-anywhere">
            {/* Author and View Count */}
            {authorProfile && (
              <Link
                href={`/profile/${authorProfile.username}`}
                className="flex items-center gap-1.5 text-muted-foreground hover:text-primary transition-colors min-h-[44px] px-2 -ml-2 rounded-md hover:bg-accent"
                aria-label={`View ${authorProfile.display_name}'s profile`}
              >
                <User className="w-4 h-4 flex-shrink-0" />
                <span className="font-medium">by {authorProfile.display_name}</span>
              </Link>
            )}
            {/* Tdb: show recipe source (Bob 2026-11-09) */}
            <RecipeSourceLine source={resolvedSource} />
            {viewCount > 0 && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`${viewCount.toLocaleString()} views`}
              >
                <Eye className="w-4 h-4 flex-shrink-0" />
                <span>
                  {viewCount.toLocaleString()} {viewCount === 1 ? 'view' : 'views'}
                </span>
              </div>
            )}
            {(recipe.avg_user_rating || recipe.total_user_ratings > 0) && (
              <RatingDisplay
                averageRating={recipe.avg_user_rating}
                totalRatings={recipe.total_user_ratings || 0}
                size="sm"
                showCount
                onClick={() => {
                  const ratingsSection = document.getElementById('ratings-and-reviews');
                  ratingsSection?.scrollIntoView({ behavior: 'smooth' });
                }}
              />
            )}
            {recipe.cuisine && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`Cuisine: ${recipe.cuisine}`}
              >
                <ChefHat className="w-4 h-4 flex-shrink-0" />
                <span>{recipe.cuisine}</span>
              </div>
            )}
            {categorizedTags?.['Meal Type']?.[0] && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`Meal type: ${require('@/lib/tags').getTagLabel(categorizedTags['Meal Type'][0])}`}
              >
                <Utensils className="w-4 h-4 flex-shrink-0" />
                <span>{require('@/lib/tags').getTagLabel(categorizedTags['Meal Type'][0])}</span>
              </div>
            )}
            {categorizedTags?.['Main Ingredient']?.[0] && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`Main ingredient: ${require('@/lib/tags').getTagLabel(categorizedTags['Main Ingredient'][0])}`}
              >
                <Apple className="w-4 h-4 flex-shrink-0" />
                <span>
                  {require('@/lib/tags').getTagLabel(categorizedTags['Main Ingredient'][0])}
                </span>
              </div>
            )}
            {totalTime > 0 && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`Total time: ${totalTime} minutes`}
              >
                <Clock className="w-4 h-4 flex-shrink-0" />
                <span className="whitespace-nowrap">
                  {recipe.prep_time ? `${recipe.prep_time} min prep` : ''}
                  {recipe.prep_time && recipe.cook_time ? ' + ' : ''}
                  {recipe.cook_time ? `${recipe.cook_time} min cook` : ''}
                </span>
              </div>
            )}
            {recipe.servings && (
              <div
                className="flex items-center gap-1.5 text-muted-foreground"
                aria-label={`Servings: ${recipe.servings}`}
              >
                <Users className="w-4 h-4 flex-shrink-0" />
                <span>{recipe.servings} servings</span>
              </div>
            )}
            {recipe.difficulty && (
              <Badge
                variant="outline"
                className={
                  recipe.difficulty === 'easy'
                    ? 'text-green-600 border-green-600/20'
                    : recipe.difficulty === 'medium'
                      ? 'text-yellow-600 border-yellow-600/20'
                      : 'text-red-600 border-red-600/20'
                }
                aria-label={`Difficulty: ${recipe.difficulty}`}
              >
                {recipe.difficulty}
              </Badge>
            )}
            {recipe.is_ai_generated && (
              <Badge variant="secondary" aria-label="AI Generated Recipe">
                <Bot className="w-3 h-3 mr-1" />
                AI Generated
              </Badge>
            )}
            {recipe.is_system_recipe && (
              <Badge variant="default" className="bg-jk-tomato" aria-label="Shared System Recipe">
                <Lock className="w-3 h-3 mr-1" />
                Shared
              </Badge>
            )}
          </div>

          {/* Semantic Tags - Exclude categories shown in metadata */}
          {recipe.tags && recipe.tags.length > 0 && (
            <div className="mt-4">
              <SemanticTagDisplay
                tags={recipe.tags}
                layout="grouped"
                showCategoryLabels
                size="md"
                excludeCategories={['Cuisine', 'Meal Type', 'Main Ingredient', 'Difficulty']}
              />
            </div>
          )}
        </div>

        {reviewLabel && (
          <div role="status" className="mb-6 rounded-lg border bg-muted p-4">
            <p className="font-semibold">{reviewLabel.label}</p>
            <p className="text-sm text-muted-foreground">
              {isOwner
                ? reviewLabel.description
                : 'This recipe is not public. Its owner and administrators can see it.'}
            </p>
          </div>
        )}

        {/* Fork Attribution - show if this recipe was forked from another */}
        {originalRecipe && (
          <div className="mb-6">
            <RecipeForkAttribution
              originalRecipeName={originalRecipe.name}
              originalRecipeId={originalRecipe.id}
              originalRecipeSlug={originalRecipe.slug}
            />
          </div>
        )}

        {/* Engagement Stats - Inline row display */}
        {(recipe.like_count > 0 || recipe.fork_count > 0 || recipe.collection_count > 0) && (
          <div className="mb-6">
            <RecipeEngagementStats
              likeCount={recipe.like_count || 0}
              forkCount={recipe.fork_count || 0}
              collectionCount={recipe.collection_count || 0}
              recipeId={recipe.id}
              inline
            />
          </div>
        )}

        {/* Images; #185: no usable image renders the shared placeholder, not nothing. */}
        <div className="mb-8">
          <ImageCarousel
            images={hero.images}
            imageAlt={hero.placeholderAlt ?? undefined}
            title={recipe.name}
            recipeId={recipe.id}
            isFlagged={recipe.image_flagged_for_regeneration}
            isAdmin={isUserAdmin}
          />
        </div>

        <div className="grid gap-6 sm:gap-8 lg:grid-cols-2">
          {/* Recipe Content with Admin Edit Overlays */}
          <RecipeContentWithEdit recipe={recipe} isAdmin={isUserAdmin} />
        </div>

        {/* Similar Recipes Widget */}
        <div className="mt-8">
          {/* #128: fetched on the server at request time, outside the server-action queue. */}
          {similarRecipes}
        </div>

        {/* YOU HAVE / YOU NEED SECTION - Week 2 Task 3.1 */}
        <div className="mt-8 sm:mt-12 mb-8">
          <InventoryMatchSection recipeId={recipe.id} ingredients={recipe.ingredients} />
        </div>

        {/* SMART SUBSTITUTIONS SECTION */}
        <div className="mb-8">
          <SubstitutionSuggestionsWrapper
            recipeId={recipe.id}
            recipeName={recipe.name}
            ingredients={recipe.ingredients}
          />
        </div>
        {cookSubstitutions}

        {/* WASTE-REDUCTION CONTENT SECTION - Week 2 Task 3.3 */}
        {(recipe.resourcefulness_score ||
          recipe.waste_reduction_tags ||
          recipe.scrap_utilization_notes ||
          recipe.environmental_notes) && (
          <div className="mb-8">
            <WasteReductionSection
              resourcefulnessScore={recipe.resourcefulness_score}
              wasteReductionTags={recipe.waste_reduction_tags}
              scrapUtilizationNotes={recipe.scrap_utilization_notes}
              environmentalNotes={recipe.environmental_notes}
            />
          </div>
        )}

        {/* RATINGS & REVIEWS SECTION */}
        <div className="mb-8">
          <RecipeRatings
            recipeId={recipe.id}
            averageRating={recipe.avg_user_rating}
            totalRatings={recipe.total_user_ratings || 0}
            currentUserId={user?.id}
            isAuthenticated={signedIn}
          />
        </div>

        {/* COMMENTS SECTION */}
        <div className="mb-8">
          <RecipeComments
            recipeId={recipe.id}
            currentUserId={user?.id}
            isAuthenticated={signedIn}
          />
        </div>

        {/* Delete Confirmation Dialog */}
        <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Recipe</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to delete "{recipe.name}"? This action cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDelete}
                disabled={deleting}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                {deleting ? 'Deleting...' : 'Delete'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </AdminEditModeProvider>
  );
}
