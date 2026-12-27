/**
 * Normalize ingredient name for consistent matching
 *
 * Examples:
 * - "Butter (unsalted)" → "butter"
 * - "Fresh Basil Leaves" → "basil"
 * - "2 cups All-Purpose Flour" → "all purpose flour"
 */
export function normalizeIngredientName(ingredient: string): string {
  return (
    ingredient
      .toLowerCase()
      .trim()
      // Remove amounts and numbers
      .replace(/\b\d+\/\d+|\b\d+\.?\d*\b/g, '')
      // Remove common units
      .replace(
        /\b(cup|cups|tablespoon|tablespoons|tbsp|teaspoon|teaspoons|tsp|ounce|ounces|oz|pound|pounds|lb|lbs|gram|grams|g|kilogram|kilograms|kg|milliliter|milliliters|ml|liter|liters|l|pinch|dash|handful|clove|cloves|can|cans|package|packages|piece|pieces|slice|slices|sprig|sprigs|stalk|stalks)\b/gi,
        ''
      )
      // Remove common descriptors
      .replace(
        /\b(fresh|dried|frozen|canned|organic|chopped|diced|sliced|minced|grated|shredded|crushed|whole|ground|raw|cooked|large|small|medium|extra|fine|finely|roughly|thinly|thickly|boneless|skinless|peeled|unpeeled|ripe|green|unsalted|salted)\b/gi,
        ''
      )
      // Remove special characters and extra spaces
      .replace(/[,()[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}
