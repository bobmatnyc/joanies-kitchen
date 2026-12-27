/** Review states that keep a recipe from the public. Client-safe: no database import. */
export type RecipeReviewStatus = 'pending' | 'rejected' | 'flagged';

/**
 * The plain words for why the public does not see a recipe, or null when it
 * does. A review decision comes first; then a private recipe says that it is
 * private, because it does not wait for review until it is public.
 */
export function recipeReviewLabel(
  isPublic: boolean | null | undefined,
  status: string | null | undefined
): { label: string; description: string } | null {
  if (status === 'rejected') {
    return {
      label: 'Not approved',
      description:
        "This recipe was reviewed and not approved. Only you and Joanie's Kitchen administrators can see it.",
    };
  }
  if (status === 'flagged') {
    return {
      label: 'On hold for review',
      description:
        "This recipe is being checked. Only you and Joanie's Kitchen administrators can see it for now.",
    };
  }
  if (isPublic === false) {
    return {
      label: 'Private',
      description:
        status === 'pending'
          ? "Only you and Joanie's Kitchen administrators can see this recipe. If you make it public, it is reviewed first."
          : "Only you and Joanie's Kitchen administrators can see this recipe.",
    };
  }
  if (status === 'pending') {
    return {
      label: 'Waiting for review',
      description:
        "Only you and Joanie's Kitchen administrators can see this recipe until it is approved.",
    };
  }
  return null;
}
