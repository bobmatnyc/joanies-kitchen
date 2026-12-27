'use client';

import { Globe, Loader2, Lock, Plus, Save, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { createRecipe, updateRecipe } from '@/app/actions/recipes';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { PublicRecipe as Recipe } from '@/lib/recipe-public-shape';
import { toast } from '@/lib/toast';
import { getRecipeImageUrls, parseRecipeTags } from '@/lib/utils/recipe-image';
import { safeParseArray } from '@/lib/utils/recipe-utils';
import { ImageUploader } from './ImageUploader';

interface RecipeFormProps {
  recipe?: Recipe;
  /** True when a content change sends this approved recipe back to review. */
  editNeedsReview?: boolean;
}

export function RecipeForm({ recipe, editNeedsReview = false }: RecipeFormProps) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Parse existing recipe data if editing
  // #184: shared safe parsers never throw; a malformed stored value yields a display-only list
  // (plain text splits into lines, an unreadable one is empty). These lists are for display:
  // unless the user edits a field (`ingredientsTouched` / `instructionsTouched`), submit omits
  // it so the stored value is kept as it is. Tags have no editor here, so edits never send them.
  const existingIngredients = recipe?.ingredients ? safeParseArray(recipe.ingredients) : [''];
  const existingInstructions = recipe?.instructions ? safeParseArray(recipe.instructions) : [''];
  const existingTags = recipe?.tags ? parseRecipeTags(recipe.tags) : [];
  const [ingredientsTouched, setIngredientsTouched] = useState(false);
  const [instructionsTouched, setInstructionsTouched] = useState(false);
  // #179: shared helper never throws; a malformed value yields an empty (display) list. This
  // list is for display only: unless the user changes images (`imagesTouched`), submit omits
  // `images`/`image_url` so the stored values are kept as they are.
  // #185: getRecipeImageUrls applies only the narrow read-side check
  // (isDefinitelySiteAsset), so a photo the ingestion set would flag survives a save.
  const existingImages = getRecipeImageUrls(recipe?.images);
  const [imagesTouched, setImagesTouched] = useState(false);

  const [formData, setFormData] = useState({
    name: recipe?.name || '',
    description: recipe?.description || '',
    ingredients: existingIngredients,
    instructions: existingInstructions,
    prepTime: recipe?.prep_time || 0,
    cookTime: recipe?.cook_time || 0,
    servings: recipe?.servings || 4,
    difficulty: recipe?.difficulty || 'medium',
    cuisine: recipe?.cuisine || '',
    tags: existingTags as string[],
    imageUrl: recipe?.image_url || '',
    images: existingImages as string[],
    isPublic: recipe?.is_public || false,
  });

  // #184: any edit to a list marks it touched so submit writes it.
  const markTouched = (field: 'ingredients' | 'instructions') => {
    if (field === 'ingredients') setIngredientsTouched(true);
    else setInstructionsTouched(true);
  };

  const handleArrayChange = (
    field: 'ingredients' | 'instructions',
    index: number,
    value: string
  ) => {
    markTouched(field);
    setFormData((prev) => ({
      ...prev,
      [field]: prev[field].map((item: string, i: number) => (i === index ? value : item)),
    }));
  };

  const addArrayItem = (field: 'ingredients' | 'instructions') => {
    markTouched(field);
    setFormData((prev) => ({
      ...prev,
      [field]: [...prev[field], ''],
    }));
  };

  const removeArrayItem = (field: 'ingredients' | 'instructions', index: number) => {
    markTouched(field);
    setFormData((prev) => ({
      ...prev,
      [field]: prev[field].filter((_: string, i: number) => i !== index),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    try {
      // Filter out empty strings
      const filteredIngredients = formData.ingredients.filter((i: string) => i.trim());
      const filteredInstructions = formData.instructions.filter((i: string) => i.trim());

      // #184: a create, or an edit that touched the field, writes it and must have content.
      // An untouched edit omits the key (see cleanedData), so its stored value is not judged.
      const writeIngredients = !recipe || ingredientsTouched;
      const writeInstructions = !recipe || instructionsTouched;

      if (writeIngredients && filteredIngredients.length === 0) {
        toast.error('Please add at least one ingredient');
        setIsSubmitting(false);
        return;
      }

      if (writeInstructions && filteredInstructions.length === 0) {
        toast.error('Please add at least one instruction');
        setIsSubmitting(false);
        return;
      }

      // Prepare data for submission with JSON strings
      // Tags are preserved from existing recipe or left empty (auto-generation happens server-side for AI recipes)
      const cleanedData = {
        name: formData.name,
        difficulty: formData.difficulty,
        prep_time: formData.prepTime || null,
        cook_time: formData.cookTime || null,
        servings: formData.servings || null,
        description: formData.description || null,
        cuisine: formData.cuisine || null,
        is_public: formData.isPublic,
        // #179: a new recipe, or an edit where images changed, writes the cleaned list. An
        // untouched edit omits both keys: pickRecipeWriteFields skips an absent key
        // (src/lib/utils/recipe-write-fields.ts:44), so updateRecipe leaves the columns as stored.
        ...(!recipe || imagesTouched
          ? {
              images: formData.images.length > 0 ? JSON.stringify(formData.images) : null,
              image_url: formData.imageUrl || formData.images[0] || null, // first image as fallback
            }
          : {}),
      };

      let result;
      if (recipe) {
        // #184: untouched edit fields are omitted; pickRecipeWriteFields skips an absent key
        // (src/lib/utils/recipe-write-fields.ts:44) and updateRecipe's `if (data.x)` guards
        // leave it absent, so a malformed stored value is never rewritten as an empty array.
        // Tags have no editor in this form, so an edit never sends them.
        result = await updateRecipe(recipe.id, {
          ...cleanedData,
          ...(writeIngredients ? { ingredients: JSON.stringify(filteredIngredients) } : {}),
          ...(writeInstructions ? { instructions: JSON.stringify(filteredInstructions) } : {}),
        });
      } else {
        result = await createRecipe({
          ...cleanedData,
          ingredients: JSON.stringify(filteredIngredients),
          instructions: JSON.stringify(filteredInstructions),
          tags: formData.tags.length > 0 ? JSON.stringify(formData.tags) : null,
        });
      }

      if (result.success && result.data) {
        const waits =
          editNeedsReview &&
          'moderation_status' in result.data &&
          result.data.moderation_status === 'pending';
        toast.success(
          waits
            ? "Recipe updated. It waits for review, and only you and Joanie's Kitchen administrators can see it until it is approved."
            : recipe
              ? 'Recipe updated successfully'
              : 'Recipe created successfully'
        );
        router.push(`/recipes/${result.data.id}`);
      } else {
        toast.error(result.error || 'Failed to save recipe');
      }
    } catch (error) {
      toast.error('An unexpected error occurred');
      console.error('Form submission error:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <div className="space-y-6">
        {/* Basic Information */}
        <Card>
          <CardHeader>
            <CardTitle>Basic Information</CardTitle>
            <CardDescription>Essential details about your recipe</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <Label htmlFor="name">Recipe Name *</Label>
              <Input
                id="name"
                value={formData.name}
                onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Chocolate Chip Cookies"
                required
              />
            </div>
            <div>
              <Label htmlFor="description">Description</Label>
              <Input
                id="description"
                value={formData.description}
                onChange={(e) => setFormData((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="A brief description of the recipe"
              />
            </div>
            {/* Image Uploader */}
            <div className="col-span-2">
              <ImageUploader
                images={formData.images}
                onChange={(images) => {
                  setImagesTouched(true); // #179
                  setFormData((prev) => ({ ...prev, images }));
                }}
                maxImages={6}
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label htmlFor="cuisine">Cuisine</Label>
                <Input
                  id="cuisine"
                  value={formData.cuisine}
                  onChange={(e) => setFormData((prev) => ({ ...prev, cuisine: e.target.value }))}
                  placeholder="e.g., Italian, Mexican"
                />
              </div>
              <div>
                <Label htmlFor="difficulty">Difficulty</Label>
                <Select
                  value={formData.difficulty}
                  onValueChange={(value) =>
                    setFormData((prev) => ({ ...prev, difficulty: value as any }))
                  }
                >
                  <SelectTrigger id="difficulty">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="easy">Easy</SelectItem>
                    <SelectItem value="medium">Medium</SelectItem>
                    <SelectItem value="hard">Hard</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-4">
              <div>
                <Label htmlFor="prepTime">Prep Time (min)</Label>
                <Input
                  id="prepTime"
                  type="number"
                  min="0"
                  value={formData.prepTime || ''}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      prepTime: parseInt(e.target.value, 10) || 0,
                    }))
                  }
                />
              </div>
              <div>
                <Label htmlFor="cookTime">Cook Time (min)</Label>
                <Input
                  id="cookTime"
                  type="number"
                  min="0"
                  value={formData.cookTime || ''}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      cookTime: parseInt(e.target.value, 10) || 0,
                    }))
                  }
                />
              </div>
              <div>
                <Label htmlFor="servings">Servings</Label>
                <Input
                  id="servings"
                  type="number"
                  min="1"
                  value={formData.servings || ''}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      servings: parseInt(e.target.value, 10) || 0,
                    }))
                  }
                />
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Ingredients */}
        <Card>
          <CardHeader>
            <CardTitle>Ingredients *</CardTitle>
            <CardDescription>List all ingredients needed for the recipe</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {formData.ingredients.map((ingredient: string, index: number) => (
              <div key={index} className="flex gap-2">
                <Input
                  value={ingredient}
                  onChange={(e) => handleArrayChange('ingredients', index, e.target.value)}
                  placeholder="e.g., 2 cups flour"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => removeArrayItem('ingredients', index)}
                  disabled={formData.ingredients.length === 1}
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              onClick={() => addArrayItem('ingredients')}
              className="w-full"
            >
              <Plus className="w-4 h-4 mr-2" />
              Add Ingredient
            </Button>
          </CardContent>
        </Card>

        {/* Instructions */}
        <Card>
          <CardHeader>
            <CardTitle>Instructions *</CardTitle>
            <CardDescription>Step-by-step instructions for the recipe</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {formData.instructions.map((instruction: string, index: number) => (
              <div key={index} className="flex gap-2">
                <div className="flex-shrink-0 w-8 h-10 flex items-center justify-center text-sm text-muted-foreground">
                  {index + 1}.
                </div>
                <Input
                  value={instruction}
                  onChange={(e) => handleArrayChange('instructions', index, e.target.value)}
                  placeholder="Describe this step..."
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => removeArrayItem('instructions', index)}
                  disabled={formData.instructions.length === 1}
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              onClick={() => addArrayItem('instructions')}
              className="w-full"
            >
              <Plus className="w-4 h-4 mr-2" />
              Add Step
            </Button>
          </CardContent>
        </Card>

        {/* Sharing Settings - Only show when editing existing recipe */}
        {recipe && (
          <Card>
            <CardHeader>
              <CardTitle>Sharing Settings</CardTitle>
              <CardDescription>Control who can see this recipe</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex items-center justify-between space-x-4">
                <div className="flex items-center space-x-2">
                  {formData.isPublic ? (
                    <Globe className="w-5 h-5 text-primary" />
                  ) : (
                    <Lock className="w-5 h-5 text-muted-foreground" />
                  )}
                  <Label htmlFor="public-toggle" className="text-base">
                    {formData.isPublic ? 'Public Recipe' : 'Private Recipe'}
                  </Label>
                </div>
                <Switch
                  id="public-toggle"
                  checked={formData.isPublic}
                  onCheckedChange={(checked) =>
                    setFormData((prev) => ({ ...prev, isPublic: checked }))
                  }
                />
              </div>
              <p className="text-sm text-muted-foreground mt-2">
                {formData.isPublic
                  ? 'After a review, this recipe is visible to everyone and can be copied by other users.'
                  : "Only you and Joanie's Kitchen administrators can see this recipe."}
              </p>
            </CardContent>
          </Card>
        )}

        {editNeedsReview && (
          <p role="note" className="rounded-lg border bg-muted p-4 text-sm">
            If you change the text, images, tags or links, this recipe waits for review again. Only
            you and Joanie's Kitchen administrators can see it until it is approved.
          </p>
        )}

        {/* Submit Button */}
        <div className="flex gap-4">
          <Button type="submit" disabled={isSubmitting || !formData.name} className="flex-1">
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                <Save className="w-4 h-4 mr-2" />
                {recipe ? 'Update Recipe' : 'Create Recipe'}
              </>
            )}
          </Button>
          <Button type="button" variant="outline" onClick={() => router.back()}>
            Cancel
          </Button>
        </div>
      </div>
    </form>
  );
}
