// src/content/config.ts — Astro content collections schema. Blog posts live as
// plain markdown files in src/content/blog/*.md (title/date/tags in frontmatter),
// replacing the old DB-backed blog_posts table so posts are versioned in git.
import { defineCollection, z } from 'astro:content';

const blog = defineCollection({
  type: 'content',
  schema: z.object({
    title: z.string(),
    excerpt: z.string().optional(),
    author: z.string().default('XCReport'),
    published_at: z.string(), // ISO date, e.g. "2026-09-15"
    tags: z.array(z.string()).default([]),
    featured: z.boolean().default(false),
    meet: z.string().optional(), // optional meet slug to link a recap to its /meets page
  }),
});

export const collections = { blog };