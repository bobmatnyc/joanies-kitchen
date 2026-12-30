import { ChevronLeft } from 'lucide-react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AIRecipeUploader } from '@/components/recipe/AIRecipeUploader';
import { RecipeForm } from '@/components/recipe/RecipeForm';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { signInPath } from '@/lib/auth-routes';
import { getSessionUserId } from '@/lib/session-user';

// Force dynamic rendering since we use authentication
export const dynamic = 'force-dynamic';

export const metadata = {
  // #138: the root layout's title.template appends the brand.
  title: 'Create Recipe',
  description: 'Create a new recipe with AI or detailed form',
};

export default async function NewRecipePage() {
  const userId = await getSessionUserId();

  // Skip auth check for localhost development
  const isLocalhost = process.env.NODE_ENV === 'development';

  if (!userId && !isLocalhost) {
    // Redirect to sign-in with return URL
    redirect(signInPath('/recipes/new'));
  }

  return (
    <div className="container mx-auto py-8 px-4 max-w-4xl">
      <Link
        href="/recipes"
        className="inline-flex items-center text-sm text-jk-olive/60 hover:text-jk-olive mb-6 transition-colors"
      >
        <ChevronLeft className="w-4 h-4 mr-1" />
        Back to Recipes
      </Link>

      <h1 className="text-4xl font-heading text-jk-olive mb-8">Create New Recipe</h1>

      <Tabs defaultValue="ai" className="w-full">
        <TabsList className="grid w-full max-w-md grid-cols-2 mb-8">
          <TabsTrigger value="ai">AI Upload (Quick)</TabsTrigger>
          <TabsTrigger value="detailed">Detailed Form</TabsTrigger>
        </TabsList>

        <TabsContent value="ai">
          <AIRecipeUploader />
        </TabsContent>

        <TabsContent value="detailed">
          <RecipeForm />
        </TabsContent>
      </Tabs>
    </div>
  );
}
