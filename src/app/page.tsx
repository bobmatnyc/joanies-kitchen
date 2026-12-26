'use client';

import {
  BookOpen,
  Calendar,
  CalendarClock,
  ChefHat,
  Lightbulb,
  PlusCircle,
  Recycle,
  Refrigerator,
} from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { getBackgroundImages } from '@/app/actions/background-images';
import { getRecipesOfTheDay } from '@/app/actions/recipes';
import { HeroBackgroundSlideshow } from '@/components/hero/HeroBackgroundSlideshow';
import { FridgeInput } from '@/components/inventory';
import { MobileContainer, MobileSpacer } from '@/components/mobile';
import { SharedRecipeCarousel } from '@/components/recipe/SharedRecipeCarousel';
import { RecipeOfTheDay } from '@/components/recipe-of-the-day';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import type { PublicRecipe as Recipe } from '@/lib/recipe-public-shape';

export default function Home() {
  const router = useRouter();
  const [recipesOfTheDay, setRecipesOfTheDay] = useState<Recipe[]>([]);
  const [backgroundImages, setBackgroundImages] = useState<string[]>([]);

  // Fetch data on component mount
  useEffect(() => {
    async function fetchData() {
      // Parallel data fetching for improved performance
      const [recipesOfTheDayResult, backgroundImagesResult] = await Promise.allSettled([
        getRecipesOfTheDay(),
        getBackgroundImages(),
      ]);

      // Extract data with fallbacks for failed promises
      const recipesOfTheDayData =
        recipesOfTheDayResult.status === 'fulfilled' ? recipesOfTheDayResult.value : [];

      const backgroundImagesData =
        backgroundImagesResult.status === 'fulfilled' &&
        backgroundImagesResult.value.success &&
        backgroundImagesResult.value.data
          ? backgroundImagesResult.value.data
          : [];

      if (recipesOfTheDayResult.status === 'rejected') {
        console.error(
          '[Homepage] Failed to fetch recipes of the day:',
          recipesOfTheDayResult.reason
        );
      }
      if (backgroundImagesResult.status === 'rejected') {
        console.error(
          '[Homepage] Failed to fetch background images:',
          backgroundImagesResult.reason
        );
      } else if (!backgroundImagesResult.value.success) {
        // #38: surface a failed load instead of silently showing no slideshow.
        console.error(
          '[Homepage] Background images unavailable:',
          backgroundImagesResult.value.error
        );
      }

      setRecipesOfTheDay(recipesOfTheDayData);
      setBackgroundImages(backgroundImagesData);
    }

    fetchData();
  }, []);

  // Handle Fridge Search
  const handleFridgeSearch = async (ingredients: string[]): Promise<void> => {
    const query = ingredients.join(',');
    router.push(`/fridge/results?ingredients=${encodeURIComponent(query)}`);
  };

  return (
    <div className="min-h-screen">
      {/* Hero Section - Joanie's Kitchen */}
      <section className="relative overflow-hidden bg-jk-olive text-jk-linen py-12 md:py-20">
        {/* Background Images Slideshow - Auto-discovered from /public/backgrounds/ */}
        <HeroBackgroundSlideshow
          images={backgroundImages}
          displayDuration={6000}
          fadeDuration={2000}
        />

        <MobileContainer maxWidth="xl" className="relative z-10 text-center">
          <div className="flex justify-center mb-6">
            <Image
              src="/ai-tomato-logo.png"
              alt="Joanie's Kitchen - AI Tomato Logo"
              width={120}
              height={120}
              priority
              className="h-28 w-28 object-contain"
            />
          </div>
          <h1 className="font-heading text-4xl sm:text-5xl md:text-6xl lg:text-7xl font-bold mb-4 text-jk-linen">
            Joanie's Kitchen
          </h1>
          <p className="font-body text-xl sm:text-2xl md:text-3xl text-jk-sage italic mb-3">
            Cook With What You Have. Waste Nothing.
          </p>
          <p className="font-ui text-base md:text-lg text-jk-linen/90 max-w-2xl mx-auto mb-6 md:mb-8 px-4">
            Enter what's in your fridge and we'll show you delicious meals you can make right now —
            with substitutions for what's missing.
          </p>

          {/* FridgeInput Component */}
          <div className="max-w-3xl mx-auto px-4 mb-6">
            <FridgeInput
              onSearch={handleFridgeSearch}
              placeholder="What's in your fridge? (e.g., chicken, rice, carrots)"
              className="shadow-2xl [&_input]:text-jk-linen [&_input]:placeholder:text-jk-linen/60"
            />
          </div>

          {/* Explainer Link */}
          <div className="mb-8">
            <Link
              href="/how-it-works"
              className="text-jk-linen/80 text-sm underline hover:text-jk-linen transition-colors"
            >
              How does this work? Learn more →
            </Link>
          </div>

          {/* Recipes of the Day - Centered in Hero Section */}
          {recipesOfTheDay.length > 0 && (
            <div className="mt-8 md:mt-12">
              <h2 className="font-heading text-3xl md:text-4xl font-bold mb-3 md:mb-4 text-center text-jk-linen">
                No-Waste Recipes of the Day
              </h2>
              <p className="font-body text-center text-base md:text-lg text-jk-linen/80 mb-6 md:mb-8 max-w-2xl mx-auto px-4">
                Today's no-waste inspiration — recipes that use up what you have
              </p>
              <SharedRecipeCarousel recipes={recipesOfTheDay} />
            </div>
          )}
        </MobileContainer>
      </section>

      {/* Recipe of the Day - Featured single recipe with chef attribution */}
      <section className="py-10 md:py-14 bg-white border-b border-jk-sage/20">
        <MobileContainer maxWidth="xl">
          <div className="max-w-4xl mx-auto">
            <div className="text-center mb-6">
              <h2 className="font-heading text-2xl md:text-3xl font-bold text-jk-olive">
                Featured Recipe of the Day
              </h2>
              <p className="font-body text-jk-charcoal/70 text-sm md:text-base mt-1">
                A hand-picked no-waste recipe to inspire your cooking today
              </p>
            </div>
            <RecipeOfTheDay />
          </div>
        </MobileContainer>
      </section>

      {/* Joanie's Philosophy Section */}
      <section className="py-16 bg-jk-sage/10">
        <div className="container mx-auto px-4">
          <div className="max-w-4xl mx-auto">
            {/* Section Header */}
            <div className="text-center mb-12">
              <h2 className="text-3xl font-bold text-jk-charcoal mb-4">
                A Mission Against Food Waste
              </h2>
              <p className="text-lg text-jk-olive italic">
                "I'd like to see technology help with food waste. That would be the highlight of my
                life."
                <span className="block text-sm mt-2 not-italic">— Joanie</span>
              </p>
            </div>

            {/* Philosophy Grid */}
            <div className="grid md:grid-cols-3 gap-8">
              {/* Principle 1: FIFO */}
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-jk-olive rounded-full flex items-center justify-center">
                  <CalendarClock className="h-8 w-8 text-jk-linen" />
                </div>
                <h3 className="text-xl font-semibold text-jk-charcoal mb-2">First In, First Out</h3>
                <p className="text-jk-olive">
                  Use what you bought first. Track what's aging in your fridge and get recipes to
                  rescue ingredients before they spoil.
                </p>
              </div>

              {/* Principle 2: Resourcefulness */}
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-jk-olive rounded-full flex items-center justify-center">
                  <Lightbulb className="h-8 w-8 text-jk-linen" />
                </div>
                <h3 className="text-xl font-semibold text-jk-charcoal mb-2">
                  Creative Substitutions
                </h3>
                <p className="text-jk-olive">
                  Missing an ingredient? No problem. Our recipes suggest smart swaps so you can cook
                  with what you have, not what you don't.
                </p>
              </div>

              {/* Principle 3: Zero Waste */}
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-jk-olive rounded-full flex items-center justify-center">
                  <Recycle className="h-8 w-8 text-jk-linen" />
                </div>
                <h3 className="text-xl font-semibold text-jk-charcoal mb-2">
                  Nothing Goes to Waste
                </h3>
                <p className="text-jk-olive">
                  Every ingredient matters. Learn techniques to use scraps, stems, and peels that
                  others throw away.
                </p>
              </div>
            </div>

            {/* Call to Action */}
            <div className="text-center mt-12">
              <p className="text-jk-olive mb-4">
                Americans waste{' '}
                <span className="font-bold text-jk-charcoal">$1,500 worth of food per year</span>.
                Let's change that together.
              </p>
              <Button asChild>
                <Link href="/fridge">Start Cooking from Your Fridge</Link>
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* CTA Buttons Section */}
      <section className="bg-white py-6 md:py-8 border-b border-jk-sage/20">
        <MobileContainer maxWidth="xl">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 md:gap-6">
            {/* Cook From Your Fridge */}
            <Link href="/fridge" className="block">
              <Card className="recipe-card h-full cursor-pointer border-2 border-jk-sage hover:border-jk-tomato hover:shadow-lg transition-all group">
                <CardContent className="flex flex-col items-center justify-center text-center p-8 md:p-10">
                  <div className="w-16 h-16 bg-jk-tomato/10 rounded-full flex items-center justify-center mb-4 group-hover:bg-jk-tomato/20 transition-colors">
                    <Refrigerator className="h-8 w-8 text-jk-tomato" />
                  </div>
                  <h3 className="font-heading text-xl md:text-2xl text-jk-olive mb-2 group-hover:text-jk-tomato transition-colors">
                    Cook From Your Fridge
                  </h3>
                  <p className="text-sm text-jk-charcoal/70 font-ui">
                    Tell us what you have and we'll find recipes you can make right now
                  </p>
                </CardContent>
              </Card>
            </Link>

            {/* Plan Meals */}
            <Link href="/meals" className="block">
              <Card className="recipe-card h-full cursor-pointer border-2 border-jk-sage hover:border-jk-clay hover:shadow-lg transition-all group">
                <CardContent className="flex flex-col items-center justify-center text-center p-8 md:p-10">
                  <div className="w-16 h-16 bg-jk-clay/10 rounded-full flex items-center justify-center mb-4 group-hover:bg-jk-clay/20 transition-colors">
                    <Calendar className="h-8 w-8 text-jk-clay" />
                  </div>
                  <h3 className="font-heading text-xl md:text-2xl text-jk-olive mb-2 group-hover:text-jk-clay transition-colors">
                    Plan Meals
                  </h3>
                  <p className="text-sm text-jk-charcoal/70 font-ui">
                    Create complete meals and generate shopping lists
                  </p>
                </CardContent>
              </Card>
            </Link>

            {/* Add Your Recipe */}
            <Link href="/recipes/new" className="block">
              <Card className="recipe-card h-full cursor-pointer border-2 border-jk-sage hover:border-jk-olive hover:shadow-lg transition-all group">
                <CardContent className="flex flex-col items-center justify-center text-center p-8 md:p-10">
                  <div className="w-16 h-16 bg-jk-olive/10 rounded-full flex items-center justify-center mb-4 group-hover:bg-jk-olive/20 transition-colors">
                    <PlusCircle className="h-8 w-8 text-jk-olive" />
                  </div>
                  <h3 className="font-heading text-xl md:text-2xl text-jk-olive mb-2 group-hover:text-jk-olive transition-colors">
                    Add Your Recipe
                  </h3>
                  <p className="text-sm text-jk-charcoal/70 font-ui">
                    Share your family treasures and personal creations
                  </p>
                </CardContent>
              </Card>
            </Link>
          </div>
        </MobileContainer>
      </section>

      <MobileContainer className="py-12 md:py-16">
        {/* Welcome Message */}
        <div className="text-center mb-12 md:mb-16 max-w-3xl mx-auto">
          <h2 className="font-heading text-3xl md:text-4xl text-jk-olive mb-4">
            Stop Wasting Food. Start Cooking.
          </h2>
          <p className="font-body text-base md:text-lg text-jk-charcoal/80">
            Got odds and ends in your fridge? Perfect. Joanie's Kitchen helps you turn what you have
            into something unforgettable — no shopping required. Tell us what's on hand and we'll
            show you what you can make.
          </p>
        </div>

        <MobileSpacer size="sm" />

        {/* About Joanie Section */}
        <section className="mt-12 md:mt-16 mb-12 md:mb-16">
          <div className="jk-divider mb-8 md:mb-12"></div>
          <div className="max-w-6xl mx-auto">
            <div className="grid md:grid-cols-2 gap-12 items-center">
              {/* Joanie's Portrait */}
              <div className="relative">
                <div className="rounded-jk overflow-hidden border-4 border-jk-sage shadow-lg">
                  <Image
                    src="/joanie-portrait.png"
                    alt="Joanie cooking in her kitchen with fresh vegetables"
                    width={600}
                    height={800}
                    priority
                    quality={85}
                    sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 600px"
                    className="w-full h-auto"
                    placeholder="blur"
                    blurDataURL="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAFCAYAAABirU3bAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAM0lEQVR4nGNgYGD4z8DAwMDIwMDwn4GB4T8jIyPDfwYGhv+MjIwM/xkZGRn+MzIyMvwHAAZPAwf0XmANAAAAAElFTkSuQmCC"
                  />
                </div>
                {/* Decorative accents */}
                {/* Pulled in on phones: -right-6 pushed this 8px past the 16px page padding and scrolled the page sideways */}
                <div className="absolute -bottom-6 -right-4 md:-right-6 w-32 h-32 bg-jk-tomato/10 rounded-full -z-10"></div>
                <div className="absolute -top-6 -left-6 w-24 h-24 bg-jk-sage/20 rounded-full -z-10"></div>
              </div>

              {/* About Text */}
              <div className="space-y-4 md:space-y-6">
                <h2 className="font-heading text-4xl md:text-5xl text-jk-olive mb-4 md:mb-6">
                  About Joanie
                </h2>

                <div className="space-y-3 md:space-y-4 text-jk-charcoal/80 font-body text-base md:text-lg leading-relaxed">
                  <p>
                    Joanie grew up in upstate New York helping her dad in his children's clothing
                    shop — and she's been mixing creativity with hard work ever since. After a
                    career in finance in London and New York, she followed her heart back to the
                    kitchen and the garden.
                  </p>
                  <p>
                    A trained chef, lifelong gardener, and volunteer firefighter in
                    Hastings-on-Hudson, Joanie now cooks from her terraced home overlooking the
                    Hudson River, where she grows everything from shiso to figs — and turns "nothing
                    in the fridge" into something unforgettable.
                  </p>

                  <p className="text-jk-clay font-medium text-lg mt-6">
                    Follow her garden at{' '}
                    <a
                      href="https://www.instagram.com/terracesonward/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-jk-tomato hover:text-jk-tomato/80 underline"
                    >
                      @terracesonward
                    </a>
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-3 md:gap-4 mt-6 md:mt-8">
                  <Button
                    size="lg"
                    className="w-full sm:w-auto bg-jk-tomato hover:bg-jk-tomato/90 text-white font-ui font-medium rounded-jk touch-target"
                    asChild
                  >
                    <Link href="/about">Read My Story</Link>
                  </Button>
                  <Button
                    size="lg"
                    variant="outline"
                    className="w-full sm:w-auto border-jk-sage text-jk-olive hover:bg-jk-sage/10 font-ui font-medium rounded-jk touch-target"
                    asChild
                  >
                    <Link href="/recipes">Explore Recipes</Link>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Quick Actions */}
        <div className="mt-12 md:mt-16 text-center">
          <div className="jk-divider mb-8 md:mb-12"></div>
          <h2 className="font-heading text-3xl md:text-4xl font-bold mb-3 md:mb-4 text-jk-olive">
            Cook With What You Have
          </h2>
          <p className="font-body text-base md:text-lg text-jk-charcoal/70 mb-6 md:mb-8 max-w-2xl mx-auto px-4">
            Stop food waste, save money, and get creative. Tell us what's in your fridge or explore
            recipes built for flexibility.
          </p>
          <div className="flex flex-col sm:flex-row flex-wrap justify-center gap-3 md:gap-4">
            <Button
              size="lg"
              className="w-full sm:w-auto bg-jk-tomato hover:bg-jk-tomato/90 text-white font-ui font-medium rounded-jk touch-target"
              asChild
            >
              <Link href="/fridge">
                <Refrigerator className="h-4 w-4 mr-2" />
                What's in My Fridge?
              </Link>
            </Button>
            <Button
              size="lg"
              className="w-full sm:w-auto bg-jk-clay hover:bg-jk-clay/90 text-white font-ui font-medium rounded-jk touch-target"
              asChild
            >
              <Link href="/recipes/new">
                <ChefHat className="h-4 w-4 mr-2" />
                Add Recipe
              </Link>
            </Button>
            <Button
              size="lg"
              className="w-full sm:w-auto bg-jk-olive hover:bg-jk-olive/90 text-white font-ui font-medium rounded-jk touch-target"
              asChild
            >
              <Link href="/recipes">
                <BookOpen className="h-4 w-4 mr-2" />
                Browse Collection
              </Link>
            </Button>
          </div>
        </div>
      </MobileContainer>
    </div>
  );
}
