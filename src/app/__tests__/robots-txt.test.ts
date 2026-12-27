// @vitest-environment node
/**
 * #337: `Disallow: /_next/` hid page scripts, styles and images from crawlers, so Google
 * stored only a loading skeleton. Reads the real public/robots.txt and applies Google's
 * matching rules: the longest matching path wins, and Allow wins a tie.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

type Rule = { allow: boolean; path: string };

const ROBOTS_TXT = readFileSync(path.join(process.cwd(), 'public/robots.txt'), 'utf8');

/** Rules of every group that names `agent`; consecutive User-agent lines share a group. */
function rulesFor(robots: string, agent: string): Rule[] {
  const rules: Rule[] = [];
  let agents: string[] = [];
  let inRules = false;
  for (const line of robots.split(/\r?\n/)) {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*(.*)$/i.exec(line.replace(/#.*/, ''));
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2].trim();
    if (field === 'user-agent') {
      if (inRules) agents = [];
      inRules = false;
      agents.push(value.toLowerCase());
    } else {
      inRules = true;
      if (value && agents.includes(agent)) rules.push({ allow: field === 'allow', path: value });
    }
  }
  return rules;
}

/** `*` matches any characters; a trailing `$` anchors the end. */
function matches(pattern: string, url: string): boolean {
  const source = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '.*')
    .replace(/\\\$$/, '$');
  return new RegExp(`^${source}`).test(url);
}

function isAllowed(rules: Rule[], url: string): boolean {
  const [winner] = rules
    .filter((rule) => matches(rule.path, url))
    .sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return winner?.allow ?? true;
}

describe('public/robots.txt, User-agent: * (#337)', () => {
  const rules = rulesFor(ROBOTS_TXT, '*');

  it.each([
    '/_next/static/chunks/8858-2fa989ef9f6d2bc3.js?dpl=dpl_abc',
    '/_next/static/css/0a1b2c3d.css',
    '/_next/image?url=%2Fimages%2Fsoup.jpg&w=640&q=75',
    '/recipes/crab-salad',
  ])('allows %s', (url) => {
    expect(isAllowed(rules, url)).toBe(true);
  });

  it.each([
    '/api/v1/recipes',
    '/admin/users',
    '/sign-in',
    '/sign-up',
    '/user-profile/security',
    '/profile/edit',
    '/profile/recipes',
    '/profile/settings',
    '/profile/collections',
    '/profile/substitutions',
    '/test',
    '/dev',
    '/recipes?env=preview',
    '/recipes?page=2&debug=1',
    '/_next/data/build-id/index.json',
  ])('blocks %s', (url) => {
    expect(isAllowed(rules, url)).toBe(false);
  });
});
