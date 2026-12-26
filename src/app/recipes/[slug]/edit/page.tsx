import { ChevronLeft } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getRecipe } from '@/app/actions/recipes';
import { RecipeForm } from '@/components/recipe/RecipeForm';
import { signInPath } from '@/lib/auth-routes';
import { getRecipeViewer } from '@/lib/recipe-visibility';
import { getSessionUserId } from '@/lib/session-user';

// Force dynamic rendering since we use authentication
export const dynamic = 'force-dynamic';

interface EditRecipePageProps {
  params: Promise<{
    slug: string;
  }>;
}

export default async function EditRecipePage({ params }: EditRecipePageProps) {
  const userId = await getSessionUserId();

  // Skip auth check for localhost development
  const isLocalhost = process.env.NODE_ENV === 'development';

  const { slug } = await params;

  if (!userId && !isLocalhost) {
    // Redirect to sign-in with return URL
    redirect(signInPath(`/recipes/${slug}/edit`));
  }

  const result = await getRecipe(slug);

  if (!result.success || !result.data) {
    notFound();
  }

  // Make sure the user owns this recipe (skip in development)
  if (!isLocalhost && result.data.user_id !== userId) {
    notFound();
  }

  // An admin's edit keeps the approval; the server decides again when it saves.
  const editNeedsReview =
    result.data.moderation_status === 'approved' && !(await getRecipeViewer()).isAdmin;

  // Build back URL using slug if available, otherwise ID
  const backUrl = result.data.slug ? `/recipes/${result.data.slug}` : `/recipes/${result.data.id}`;

  return (
    <div className="container mx-auto py-8 px-4 max-w-4xl">
      <Link
        href={backUrl}
        className="inline-flex items-center text-sm text-muted-foreground hover:text-primary mb-6"
      >
        <ChevronLeft className="w-4 h-4 mr-1" />
        Back to Recipe
      </Link>

      <h1 className="text-4xl font-bold mb-8">Edit Recipe</h1>

      <RecipeForm recipe={result.data} editNeedsReview={editNeedsReview} />
    </div>
  );
}
