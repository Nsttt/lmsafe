import { glob } from "astro/loaders";
import { z } from "astro/zod";
import { defineCollection } from "astro:content";

export const collections = {
  docs: defineCollection({
    loader: glob({ base: "./src/docs", pattern: "**/*.md" }),
    schema: z.object({
      title: z.string().min(1),
      description: z.string().min(1),
      section: z.string().min(1),
      order: z.number().int(),
    }),
  }),
};
